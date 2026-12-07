"""Shared keyless Yahoo Finance WebSocket stream for Panoptes equities & markets."""

# ruff: noqa: RUF001
from __future__ import annotations

import asyncio
import base64
import json
import logging
import math
import struct
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager, suppress
from dataclasses import dataclass
from typing import TYPE_CHECKING

import aiohttp

from crocodile.core.markets.currency import parse_quote_unit
from crocodile.core.markets.errors import MarketError, UnknownCurrencyError
from crocodile.core.markets.exchanges import ExchangeRegistry
from crocodile.core.util.time import now_ns

if TYPE_CHECKING:
    from .identity import yahoo_chart_feed
    from .live import NS_PER_MS, _Subscriber
    from .market import ApiError, JsonObject
    from .stocks import RAW_PREFIX, _selection
else:
    if __package__:
        from .identity import yahoo_chart_feed
        from .live import NS_PER_MS, _Subscriber
        from .market import ApiError, JsonObject
        from .stocks import RAW_PREFIX, _selection
    else:
        from identity import yahoo_chart_feed
        from live import NS_PER_MS, _Subscriber
        from market import ApiError, JsonObject
        from stocks import RAW_PREFIX, _selection

log = logging.getLogger(__name__)

YAHOO_STREAM = "wss://streamer.finance.yahoo.com/?version=2"
CONNECT_TIMEOUT = 8.0
MAX_SYMBOLS = 32

_MARKET_PHASE = {
    0: "pre",
    1: "regular",
    2: "post",
    3: "post",
}


def _read_varint(buf: bytes, pos: int) -> tuple[int, int]:
    val = 0
    shift = 0
    while pos < len(buf):
        byte = buf[pos]
        pos += 1
        val |= (byte & 0x7F) << shift
        if not (byte & 0x80):
            return val, pos
        shift += 7
        if shift > 70:
            raise ValueError("varint too long")
    raise ValueError("truncated varint")


def _zigzag(val: int) -> int:
    return (val >> 1) ^ -(val & 1)


def decode_pricing(raw: bytes) -> dict[str, object]:
    """Decode a Yahoo Finance ``PricingData`` protobuf payload without external bindings."""
    pos = 0
    out: dict[str, object] = {}
    length = len(raw)
    while pos < length:
        tag, pos = _read_varint(raw, pos)
        field = tag >> 3
        wire = tag & 0x07
        if wire == 0:
            val, pos = _read_varint(raw, pos)
            if field == 3:
                out["time"] = _zigzag(val)
            elif field == 7:
                out["market_hours"] = val
            elif field == 9:
                out["day_volume"] = _zigzag(val)
            elif field == 22:
                out["last_size"] = _zigzag(val)
            elif field == 27:
                out["price_hint"] = _zigzag(val)
        elif wire == 1:
            if pos + 8 > length:
                raise ValueError("truncated fixed64")
            pos += 8
        elif wire == 2:
            size, pos = _read_varint(raw, pos)
            if size < 0 or pos + size > length:
                raise ValueError("truncated length-delimited field")
            chunk = raw[pos : pos + size]
            pos += size
            if field == 1:
                out["id"] = chunk.decode("utf-8", "replace")
            elif field == 4:
                out["currency"] = chunk.decode("utf-8", "replace")
            elif field == 5:
                out["exchange"] = chunk.decode("utf-8", "replace")
        elif wire == 5:
            if pos + 4 > length:
                raise ValueError("truncated fixed32")
            (fval,) = struct.unpack_from("<f", raw, pos)
            pos += 4
            if field == 2:
                out["price"] = fval
            elif field == 8:
                out["change_percent"] = fval
            elif field == 10:
                out["day_high"] = fval
            elif field == 11:
                out["day_low"] = fval
            elif field == 12:
                out["change"] = fval
            elif field == 23:
                out["bid"] = fval
            elif field == 25:
                out["ask"] = fval
        else:
            break
    return out


def _clean_price(value: object, hint: int | None, scale: int) -> float | None:
    if not isinstance(value, (int, float)) or not math.isfinite(value) or value <= 0:
        return None
    scaled = float(value) / (10**scale)
    eff_hint = 4 if hint is None else hint
    digits = max(0, min(8, eff_hint + scale))
    return float(round(scaled, digits))


def _price_scale(currency: object, default_scale: int) -> int:
    if isinstance(currency, str) and currency:
        try:
            return parse_quote_unit(currency).price_scale
        except UnknownCurrencyError:
            pass
    return default_scale


def yahoo_stream_symbol(symbol: str) -> tuple[str, str, int]:
    """Resolve any Studio stock/index/FX symbol to (canonical, yahoo_symbol, default_scale)."""
    canonical, listing, _ = _selection(symbol)
    if listing is not None:
        default_scale = 0
        if listing.calendar_mic:
            try:
                default_scale = ExchangeRegistry().get(listing.calendar_mic).quote_scale
            except MarketError:
                default_scale = 0
        return canonical, listing.yahoo_symbol, default_scale
    return canonical, canonical.removeprefix(RAW_PREFIX), 0


@dataclass(eq=False, slots=True)
class _StockRegistration:
    listener: _Subscriber
    canonical: str
    default_scale: int


class StudioStockStream:
    """One keyless Yahoo Finance WebSocket shared across all open stock charts."""

    def __init__(self, session: aiohttp.ClientSession) -> None:
        self._session = session
        self._listeners: dict[str, set[_StockRegistration]] = {}
        self._active: set[str] = set()
        self._changed = asyncio.Event()
        self._worker: asyncio.Task[None] | None = None
        self._closing = False

    def _start_worker(self) -> None:
        if (self._worker is None or self._worker.done()) and self._listeners and not self._closing:
            self._worker = asyncio.create_task(self._run())
            self._worker.add_done_callback(self._worker_done)

    def _worker_done(self, worker: asyncio.Task[None]) -> None:
        if self._worker is worker:
            self._worker = None
        if not worker.cancelled():
            exc = worker.exception()
            if exc is not None:
                log.error("Yahoo stock stream worker crashed", exc_info=exc)
        self._start_worker()

    @asynccontextmanager
    async def subscribe(self, symbol: str) -> AsyncIterator[asyncio.Queue[JsonObject]]:
        canonical, yahoo_sym, default_scale = yahoo_stream_symbol(symbol)
        if self._closing:
            raise ApiError(503, "stream_closing", "Canlı hisse akışı kapanıyor.")
        if yahoo_sym not in self._listeners and len(self._listeners) >= MAX_SYMBOLS:
            raise ApiError(503, "busy", "Açık canlı hisse akışı sınırına ulaşıldı.")
        listener = _Subscriber(frozenset({yahoo_sym}), feed=yahoo_chart_feed(transport="stream"))
        reg = _StockRegistration(
            listener=listener, canonical=canonical, default_scale=default_scale
        )
        self._listeners.setdefault(yahoo_sym, set()).add(reg)
        listener.status("live" if yahoo_sym in self._active else "connecting")
        self._changed.set()
        self._start_worker()
        try:
            yield listener.queue
        finally:
            regs = self._listeners.get(yahoo_sym)
            if regs is not None:
                regs.discard(reg)
                if not regs:
                    del self._listeners[yahoo_sym]
                    self._active.discard(yahoo_sym)
            self._changed.set()

    async def close(self) -> None:
        self._closing = True
        self._changed.set()
        if self._worker is not None:
            self._worker.cancel()
            await asyncio.gather(self._worker, return_exceptions=True)

    async def _run(self) -> None:
        backoff = 1
        while self._listeners and not self._closing:
            connected = False
            idle_exit = False
            try:
                connected, idle_exit = await self._session_loop()
            except asyncio.CancelledError:
                raise
            except (aiohttp.ClientError, TimeoutError, OSError, ValueError):
                log.info("Yahoo stock stream interrupted", exc_info=True)
            finally:
                self._active.clear()
            if connected:
                backoff = 1
            if self._listeners and not self._closing and not idle_exit:
                for regs in self._listeners.values():
                    for reg in regs:
                        reg.listener.status("reconnecting")
                await asyncio.sleep(backoff)
                backoff = min(16, backoff * 2)

    async def _session_loop(self) -> tuple[bool, bool]:
        async with asyncio.timeout(CONNECT_TIMEOUT):
            socket = await self._session.ws_connect(YAHOO_STREAM, heartbeat=15)
        idle_exit = False
        try:
            current: set[str] = set()
            writer = asyncio.create_task(self._sync(socket, current))
            reader = asyncio.create_task(self._read(socket))
            try:
                done, _ = await asyncio.wait((writer, reader), return_when=asyncio.FIRST_COMPLETED)
                idle_exit = writer in done
                for task in done:
                    task.result()
            finally:
                for task in (writer, reader):
                    task.cancel()
                with suppress(asyncio.CancelledError):
                    await asyncio.gather(writer, reader, return_exceptions=True)
            return True, idle_exit
        finally:
            with suppress(OSError, aiohttp.ClientError):
                async with asyncio.timeout(2.0):
                    await socket.close()

    async def _sync(self, socket: aiohttp.ClientWebSocketResponse, current: set[str]) -> None:
        while not self._closing:
            self._changed.clear()
            desired = set(self._listeners)
            if not desired:
                await socket.close()
                return
            to_remove = sorted(current - desired)
            if to_remove:
                await socket.send_json({"unsubscribe": to_remove})
                current.difference_update(to_remove)
                self._active.difference_update(to_remove)
            to_add = sorted(desired - current)
            if to_add:
                await socket.send_json({"subscribe": to_add})
                current.update(to_add)
                self._active.update(to_add)
                for sym in to_add:
                    for reg in self._listeners.get(sym, ()):
                        reg.listener.status("live")
            await self._changed.wait()

    async def _read(self, socket: aiohttp.ClientWebSocketResponse) -> None:
        async for msg in socket:
            if msg.type in (
                aiohttp.WSMsgType.CLOSED,
                aiohttp.WSMsgType.CLOSING,
                aiohttp.WSMsgType.ERROR,
            ):
                break
            if msg.type != aiohttp.WSMsgType.TEXT:
                continue
            try:
                envelope = json.loads(msg.data)
            except ValueError:
                continue
            encoded = envelope.get("message") if isinstance(envelope, dict) else None
            if not isinstance(encoded, str) or not encoded:
                continue
            try:
                raw = base64.b64decode(encoded)
                decoded = decode_pricing(raw)
            except (ValueError, struct.error):
                continue
            ticker = decoded.get("id")
            if not isinstance(ticker, str):
                continue
            regs = list(self._listeners.get(ticker, ()))
            if not regs:
                continue

            received_ms = now_ns() // NS_PER_MS
            raw_time = decoded.get("time")
            time_ms = raw_time if isinstance(raw_time, int) and raw_time > 0 else received_ms
            hint_raw = decoded.get("price_hint")
            hint: int | None = (
                hint_raw if isinstance(hint_raw, int) and 0 <= hint_raw <= 8 else None
            )
            raw_phase = decoded.get("market_hours")
            phase = (
                _MARKET_PHASE.get(raw_phase, "regular") if isinstance(raw_phase, int) else "regular"
            )
            chg = decoded.get("change_percent")
            chg_pct = (
                round(float(chg), 4)
                if isinstance(chg, (int, float)) and math.isfinite(chg)
                else None
            )
            day_vol = decoded.get("day_volume")
            last_size = decoded.get("last_size")
            currency = decoded.get("currency")
            feed = yahoo_chart_feed(extended=(phase != "regular"), transport="stream")

            for reg in regs:
                scale = _price_scale(currency, reg.default_scale)
                price = _clean_price(decoded.get("price"), hint, scale)
                if price is None:
                    continue
                event: JsonObject = {
                    "type": "tick",
                    "symbol": reg.canonical,
                    "feed": feed,
                    "price": price,
                    "changePercent": chg_pct,
                    "time": time_ms,
                    "sourceTimeNs": str(time_ms * NS_PER_MS),
                    "receivedAt": received_ms,
                    "session": phase,
                    "dayVolume": (day_vol if isinstance(day_vol, int) and day_vol >= 0 else None),
                    "lastSize": (
                        last_size if isinstance(last_size, int) and last_size >= 0 else None
                    ),
                    "bid": _clean_price(decoded.get("bid"), hint, scale),
                    "ask": _clean_price(decoded.get("ask"), hint, scale),
                }
                listener = reg.listener
                needed = 1 if listener.state == "live" else 2
                if listener.queue.qsize() > listener.queue.maxsize - needed:
                    listener.mark_gap("queue_overflow")
                else:
                    listener.status("live")
                    listener.queue.put_nowait(event)
