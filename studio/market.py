"""Read-only market data for Panoptes."""

# ruff: noqa: RUF001
from __future__ import annotations

import asyncio
import logging
import math
from collections import OrderedDict
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from email.utils import parsedate_to_datetime
from pathlib import Path
from time import monotonic
from typing import TYPE_CHECKING, Any, cast

import aiohttp
import duckdb

from crocodile import Catalog
from crocodile.core.analytics.indicators import (
    calculate_bollinger_bands,
    calculate_ema,
    calculate_macd,
    calculate_rsi,
    calculate_sma,
)
from crocodile.core.schema.enums import Channel
from crocodile.core.util.time import now_ns
from crocodile.crypto.exchanges.binance.backfill import parse_aggtrades_page, parse_klines_page
from crocodile.crypto.exchanges.binance.book import parse_rest_depth_snapshot
from crocodile.equity.universal.live.feed import LiveFeed
from crocodile.equity.universal.yahoo_chart import YahooChartClient

if TYPE_CHECKING:
    from .identity import binance_spot_feed
else:
    if __package__:
        from .identity import binance_spot_feed
    else:
        from identity import binance_spot_feed

log = logging.getLogger(__name__)

BINANCE = "https://data-api.binance.vision/api/v3"
INTERVALS = frozenset({"1s", "1m", "5m", "15m", "30m", "1h", "4h", "1d", "1w"})
PAGE_SIZE = 1000
WARMUP = 160
FULL_SPOT_INTERVALS = frozenset({"1d", "1w"})
MAX_SPOT_FULL_PAGES = 15
MAX_FULL_BARS = 50_000
SYMBOL_LIMIT = 60
OVERVIEW_TTL = 25
NS_PER_SECOND = 1_000_000_000
WATCH_BASES = (
    "BTC",
    "ETH",
    "SOL",
    "BNB",
    "XRP",
    "DOGE",
    "ADA",
    "AVAX",
    "LINK",
    "DOT",
    "LTC",
    "BCH",
    "SUI",
    "TRX",
    "TON",
    "NEAR",
)

JsonObject = dict[str, Any]


class ApiError(Exception):
    def __init__(
        self, status: int, code: str, message: str, *, retry_after: int | None = None
    ) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.retry_after = retry_after


@dataclass(frozen=True, slots=True)
class Symbol:
    id: str
    label: str
    exchange: str
    kind: str
    currency: str | None

    def wire(self) -> JsonObject:
        return {
            "id": self.id,
            "label": self.label,
            "exchange": self.exchange,
            "kind": self.kind,
            "currency": self.currency,
        }


def _spot_symbol(base: str) -> Symbol:
    return Symbol(f"binance:{base}USDT", f"{base}/USDT", "Binance", "crypto", "USDT")


WATCHLIST = tuple(_spot_symbol(base) for base in WATCH_BASES)


def _spot_pair(symbol: str) -> str:
    raw = symbol.removeprefix("binance:")
    if (
        symbol == raw
        or not raw.endswith("USDT")
        or not 4 < len(raw) <= 50
        or not all(char.isalnum() or char in "-._" for char in raw)
    ):
        raise ApiError(400, "unsupported_symbol", "Binance Spot USDT çifti seçin.")
    return raw


def _finite(value: object) -> float | None:
    if not isinstance(value, (int, float, str)) or isinstance(value, bool):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError, OverflowError):
        return None
    return number if math.isfinite(number) else None


def _indicators(bars: list[JsonObject], limit: int) -> list[JsonObject]:
    if not bars:
        return bars
    closes = [bar["close"] for bar in bars]
    macd, signal, histogram = calculate_macd(closes)
    upper, middle, lower = calculate_bollinger_bands(closes, 20, 2)
    series = {
        "ema20": calculate_ema(closes, 20),
        "sma50": calculate_sma(closes, 50),
        "rsi14": calculate_rsi(closes, 14),
        "macd": macd,
        "signal": signal,
        "histogram": histogram,
        "upper": upper,
        "middle": middle,
        "lower": lower,
    }
    for i in range(max(0, len(bars) - limit), len(bars)):
        bars[i].update({name: _finite(values[i]) for name, values in series.items()})
    return bars[-limit:]


class ResponseCache:
    """Short-lived LRU entries and one pending operation per cache key."""

    def __init__(self) -> None:
        self._values: OrderedDict[tuple[object, ...], tuple[float, object]] = OrderedDict()
        self._pending: dict[tuple[object, ...], asyncio.Task[Any]] = {}

    async def get[T](
        self, key: tuple[object, ...], ttl: float, load: Callable[[], Awaitable[T]]
    ) -> T:
        if cached := self._values.get(key):
            expiry, value = cached
            if expiry > monotonic():
                self._values.move_to_end(key)
                return cast(T, value)
            del self._values[key]

        task = self._pending.get(key)
        if task is None:
            if len(self._pending) >= 32:
                raise ApiError(503, "busy", "Çok fazla istek bekliyor. Biraz sonra tekrar deneyin.")
            task = asyncio.create_task(self._load(key, ttl, load))
            self._pending[key] = task
            task.add_done_callback(self._consume_exception)
        return cast(T, await asyncio.shield(task))

    async def _load[T](
        self, key: tuple[object, ...], ttl: float, load: Callable[[], Awaitable[T]]
    ) -> T:
        try:
            result = await load()
            self._values[key] = monotonic() + ttl, result
            self._values.move_to_end(key)
            if len(self._values) > 128:
                self._values.popitem(last=False)
            return result
        finally:
            self._pending.pop(key, None)

    @staticmethod
    def _consume_exception(task: asyncio.Task[Any]) -> None:
        if not task.cancelled():
            exc = task.exception()
            if exc is not None and not isinstance(exc, ApiError):
                log.warning("Cached Studio request failed unexpectedly", exc_info=exc)

    async def close(self) -> None:
        pending = list(self._pending.items())
        for key, task in pending:
            task.cancel()
            self._pending.pop(key, None)
        await asyncio.gather(*(task for _, task in pending), return_exceptions=True)


def _retry_delay(value: str | None) -> int:
    if value:
        cleaned = value.strip()
        if cleaned.isascii() and cleaned.isdecimal():
            return min(300, max(1, int(cleaned)))
        try:
            date = parsedate_to_datetime(cleaned)
            return min(300, max(1, math.ceil((date - datetime.now(UTC)).total_seconds())))
        except (TypeError, ValueError, OverflowError):
            pass
    return 30


def _bad_response(endpoint: str) -> ApiError:
    log.warning("Binance returned unexpected market data for %s", endpoint, exc_info=True)
    return ApiError(502, "invalid_upstream", "Binance beklenmeyen veri döndürdü.")


class MarketData:
    def __init__(self, session: aiohttp.ClientSession, data_dir: Path) -> None:
        self.session = session
        self.data_dir = data_dir
        self.cache = ResponseCache()
        self.stock_chart = YahooChartClient()
        self.live_feed = LiveFeed()
        self._spot_cooldown = 0.0
        self._catalog_cooldown = 0.0
        self._last_server_ms: int | None = None

    async def close(self) -> None:
        await self.cache.close()
        await self.stock_chart.close()
        await self.live_feed.close()

    async def _get(self, endpoint: str, params: dict[str, str | int]) -> Any:
        delay = math.ceil(self._spot_cooldown - monotonic())
        if delay > 0:
            raise ApiError(429, "rate_limit", "Binance istek sınırına ulaşıldı.", retry_after=delay)
        try:
            async with self.session.get(
                f"{BINANCE}/{endpoint}", params=params, allow_redirects=False
            ) as response:
                if raw_date := response.headers.get("Date"):
                    try:
                        parsed_date = parsedate_to_datetime(raw_date)
                        self._last_server_ms = int(parsed_date.timestamp() * 1000)
                    except (TypeError, ValueError, OverflowError):
                        pass
                if response.status in (418, 429):
                    delay = _retry_delay(response.headers.get("Retry-After"))
                    self._spot_cooldown = max(self._spot_cooldown, monotonic() + delay)
                    log.warning("Binance limited requests to %s (%s)", endpoint, response.status)
                    raise ApiError(
                        429, "rate_limit", "Binance istek sınırına ulaşıldı.", retry_after=delay
                    )
                if response.status == 400 and endpoint in ("klines", "depth", "aggTrades"):
                    body = await response.json(content_type=None)
                    if isinstance(body, dict) and body.get("code") == -1121:
                        raise ApiError(404, "unknown_symbol", "Binance bu sembolü tanımıyor.")
                if response.status != 200:
                    log.warning(
                        "Binance request to %s failed with HTTP %s", endpoint, response.status
                    )
                    raise ApiError(502, "upstream_error", "Binance şu anda veri sağlayamıyor.")
                return await response.json()
        except TimeoutError as exc:
            log.warning("Binance request to %s timed out", endpoint, exc_info=True)
            raise ApiError(504, "upstream_timeout", "Binance zamanında yanıt vermedi.") from exc
        except (aiohttp.ClientError, ValueError) as exc:
            log.warning("Binance request to %s failed", endpoint, exc_info=True)
            raise ApiError(502, "upstream_error", "Binance bağlantısı kurulamadı.") from exc

    async def _spot_catalog(self) -> dict[str, Symbol]:
        return await self.cache.get(("spot-catalog",), 1800, self._load_spot_catalog)

    async def _load_spot_catalog(self) -> dict[str, Symbol]:
        data = await self._get(
            "exchangeInfo", {"permissions": "SPOT", "showPermissionSets": "false"}
        )
        try:
            return {
                entry["symbol"]: _spot_symbol(entry["baseAsset"])
                for entry in data["symbols"]
                if entry["status"] == "TRADING"
                and entry["isSpotTradingAllowed"]
                and entry["quoteAsset"] == "USDT"
                and entry["symbol"] == entry["baseAsset"] + "USDT"
            }
        except (KeyError, TypeError) as exc:
            raise _bad_response("exchangeInfo") from exc

    async def symbols(self, mode: str, query: str) -> JsonObject:
        if mode == "stock":
            if TYPE_CHECKING:
                from .stocks import stock_symbols
            else:
                if __package__:
                    from .stocks import stock_symbols
                else:
                    from stocks import stock_symbols
            return await stock_symbols(self, query)
        if mode == "lake":
            return {
                "symbols": await self.cache.get(
                    ("lake-symbols", query),
                    20,
                    lambda: asyncio.to_thread(lake_symbols, self.data_dir, query),
                )
            }
        if not query:
            return {"symbols": [symbol.wire() for symbol in WATCHLIST]}

        catalog: tuple[Symbol, ...] = WATCHLIST
        if monotonic() >= self._catalog_cooldown:
            try:
                loaded = await asyncio.wait_for(self._spot_catalog(), timeout=3.0)
                catalog = tuple(loaded.values())
            except (ApiError, TimeoutError):
                self._catalog_cooldown = monotonic() + 20
        matches = [
            symbol
            for symbol in catalog
            if (
                query in symbol.id.casefold()
                or query in symbol.label.casefold()
                or query in "binance"
            )
        ]
        matches.sort(
            key=lambda symbol: (
                not symbol.label.casefold().startswith(query),
                symbol.label,
            )
        )
        return {"symbols": [symbol.wire() for symbol in matches[:SYMBOL_LIMIT]]}

    async def has_lake(self) -> bool:
        return await self.cache.get(
            ("lake-health",), 10, lambda: asyncio.to_thread(has_lake_bars, self.data_dir)
        )

    async def bars(
        self,
        symbol: str,
        interval: str,
        limit: int,
        mode: str,
        before: int | None,
        *,
        reconcile: bool = False,
        full: bool = False,
    ) -> JsonObject:
        full = full and before is None
        if mode == "stock":
            if TYPE_CHECKING:
                from .stocks import stock_bars
            else:
                if __package__:
                    from .stocks import stock_bars
                else:
                    from stocks import stock_bars
            return await stock_bars(self, symbol, interval, limit, before, full=full)
        if mode == "lake":
            key: tuple[object, ...] = ("bars", mode, symbol, interval, limit, before, full)
            return await self.cache.get(
                key,
                15,
                lambda: asyncio.to_thread(
                    lake_bars, self.data_dir, symbol, interval, limit, before, full=full
                ),
            )
        raw = _spot_pair(symbol)
        if full and interval in FULL_SPOT_INTERVALS:
            full_key: tuple[object, ...] = (
                "bars",
                mode,
                symbol,
                interval,
                "full",
                "reconcile" if reconcile else None,
            )
            ttl = 2 if reconcile else (60 if interval == "1w" else 20)
            return await self.cache.get(full_key, ttl, lambda: self._spot_full_bars(raw, interval))
        key = ("bars", mode, symbol, interval, limit, before)
        if reconcile and before is None:
            # Reconnects need a new head, shared by panes that observe the same interruption.
            key = (*key, "reconcile")
            return await self.cache.get(key, 2, lambda: self._spot_bars(raw, interval, limit, None))
        ttl = 8 if before is None else 60
        return await self.cache.get(key, ttl, lambda: self._spot_bars(raw, interval, limit, before))

    async def _spot_bars(
        self, raw: str, interval: str, limit: int, before: int | None
    ) -> JsonObject:
        symbol = _spot_symbol(raw[:-4])
        rows: dict[int, JsonObject] = {}
        observed_at = None
        complete = before is not None and before <= 0
        if before is None or before > 0:
            req_limit = min(PAGE_SIZE, limit + WARMUP)
            params: dict[str, str | int] = {
                "symbol": raw,
                "interval": interval,
                "limit": req_limit,
            }
            if before is not None:
                params["endTime"] = before * 1000 - 1
            requested_ms = now_ns() // 1_000_000
            self._last_server_ms = None
            data = await self._get("klines", params)
            clock_ms = (
                min(requested_ms, self._last_server_ms)
                if self._last_server_ms is not None
                else requested_ms
            )
            observed_ns = now_ns()
            observed_at = observed_ns // NS_PER_SECOND
            rows = _parse_spot_klines(raw, interval, data, clock_ms, observed_ns, before)
            complete = len(data) < req_limit
        page = _bars_response(
            symbol,
            "binance",
            "live",
            interval,
            observed_at,
            _indicators([rows[timestamp] for timestamp in sorted(rows)], limit),
        )
        page["feed"] = binance_spot_feed("poll")
        page["complete"] = complete
        return page

    async def _spot_full_bars(self, raw: str, interval: str) -> JsonObject:
        symbol = _spot_symbol(raw[:-4])
        rows: dict[int, JsonObject] = {}
        observed_at: int | None = None
        before: int | None = None
        complete = False
        clock_ms = now_ns() // 1_000_000
        pages_fetched = 0

        async def fetch_page(cutoff: int | None) -> tuple[list[Any], int, int]:
            params: dict[str, str | int] = {
                "symbol": raw,
                "interval": interval,
                "limit": PAGE_SIZE,
            }
            if cutoff is not None:
                params["endTime"] = cutoff * 1000 - 1
            req_ms = now_ns() // 1_000_000
            if cutoff is None:
                self._last_server_ms = None
            data = await self._get("klines", params)
            page_clock = (
                min(req_ms, self._last_server_ms)
                if cutoff is None and self._last_server_ms is not None
                else clock_ms
            )
            return list(data) if isinstance(data, list) else [], page_clock, now_ns()

        while pages_fetched < MAX_SPOT_FULL_PAGES:
            wave_size = 4 if before is not None and interval == "1d" and PAGE_SIZE >= 100 else 1
            remaining_pages = MAX_SPOT_FULL_PAGES - pages_fetched
            wave_count = min(wave_size, remaining_pages)
            step_seconds = 604_800 if interval == "1w" else 86_400
            cutoffs = [
                None if before is None else max(1, before - idx * PAGE_SIZE * step_seconds)
                for idx in range(wave_count)
            ]
            # Stop if consecutive cutoffs collapse below epoch 1
            unique_cutoffs: list[int | None] = []
            for c in cutoffs:
                if c is not None and unique_cutoffs and unique_cutoffs[-1] == c:
                    break
                unique_cutoffs.append(c)
            pages_fetched += len(unique_cutoffs)
            responses = await asyncio.gather(
                *(fetch_page(c) for c in unique_cutoffs), return_exceptions=True
            )
            reached_end = False
            next_before = before
            for cutoff, result in zip(unique_cutoffs, responses, strict=True):
                if isinstance(result, BaseException):
                    if cutoff is None or len(unique_cutoffs) == 1:
                        raise result
                    reached_end = True
                    break
                data, page_clock, obs_ns = result
                if cutoff is None:
                    clock_ms = page_clock
                if observed_at is None:
                    observed_at = obs_ns // NS_PER_SECOND
                batch = _parse_spot_klines(raw, interval, data, page_clock, obs_ns, cutoff)
                if not data or not batch:
                    complete = True
                    reached_end = True
                    break
                earliest = min(batch)
                if cutoff is not None and earliest >= cutoff:
                    reached_end = True
                    break
                rows.update(batch)
                if len(data) < PAGE_SIZE or earliest <= 0:
                    complete = True
                    reached_end = True
                    break
                next_before = earliest
            if reached_end or next_before is None:
                break
            before = next_before

        sorted_bars = [rows[timestamp] for timestamp in sorted(rows)]
        page = _bars_response(
            symbol,
            "binance",
            "live",
            interval,
            observed_at,
            _indicators(sorted_bars, len(sorted_bars)),
        )
        page["feed"] = binance_spot_feed("poll")
        page["complete"] = complete
        return page

    async def overview(self) -> JsonObject:
        return await self.cache.get(("overview",), OVERVIEW_TTL, self._overview)

    async def _overview(self) -> JsonObject:
        symbols = await self._spot_catalog()
        # Binance charges 80 request weight for either all symbols or a batch
        # of more than 100. The unfiltered request avoids a long parameter list.
        data = await self._get("ticker/24hr", {})
        fields = {
            "price": "lastPrice",
            "change": "priceChangePercent",
            "high": "highPrice",
            "low": "lowPrice",
            "volume": "volume",
            "quoteVolume": "quoteVolume",
        }
        try:
            if not isinstance(data, list):
                raise TypeError("ticker response must be a list")
            rows = {}
            feed = binance_spot_feed("poll")
            for item in data:
                if (symbol := symbols.get(item["symbol"])) is None:
                    continue
                values = {name: _finite(item[field]) for name, field in fields.items()}
                if all(value is not None for value in values.values()):
                    rows[symbol.id] = {**symbol.wire(), **values, "feed": feed}
        except (KeyError, TypeError) as exc:
            raise _bad_response("ticker/24hr") from exc
        return {
            "source": "binance",
            "observedAt": now_ns() // NS_PER_SECOND,
            "rows": sorted(rows.values(), key=lambda row: (-row["quoteVolume"], row["id"])),
        }

    async def depth(self, symbol: str) -> JsonObject:
        raw = _spot_pair(symbol)
        return await self.cache.get(("depth", raw), 3, lambda: self._depth(raw))

    async def _depth(self, raw: str) -> JsonObject:
        data = await self._get("depth", {"symbol": raw, "limit": 20})
        try:
            if not isinstance(data["bids"], list) or not isinstance(data["asks"], list):
                raise TypeError("depth sides must be lists")
            snapshot = parse_rest_depth_snapshot(data, symbol_raw=raw, venue="binance")
        except (KeyError, TypeError, ValueError, OverflowError) as exc:
            raise _bad_response("depth") from exc

        def levels(side: list[tuple[float, float]], reverse: bool) -> list[tuple[float, float]]:
            valid = [
                (price, size)
                for price, size in side
                if math.isfinite(price) and price > 0 and math.isfinite(size) and size > 0
            ]
            return sorted(valid, reverse=reverse)[:12]

        return {
            "symbol": snapshot.symbol,
            "source": snapshot.source,
            "observedAt": snapshot.local_ts // NS_PER_SECOND,
            "bids": levels(snapshot.bids, True),
            "asks": levels(snapshot.asks, False),
        }

    async def orderflow(self, symbol: str) -> JsonObject:
        raw = _spot_pair(symbol)
        return await self.cache.get(("orderflow", raw), 10, lambda: self._orderflow(raw))

    async def _orderflow(self, raw: str) -> JsonObject:
        data = await self._get("aggTrades", {"symbol": raw, "limit": 1000})
        observed_ns = now_ns()
        try:
            if not isinstance(data, list) or any(
                not isinstance(entry, dict) or not isinstance(entry.get("m"), bool)
                for entry in data
            ):
                raise TypeError("aggregate trades must contain a maker flag")
            records = parse_aggtrades_page(data, "binance", raw, observed_ns)
        except (KeyError, TypeError, ValueError, OverflowError) as exc:
            raise _bad_response("aggTrades") from exc

        trades: list[JsonObject] = []
        for record in records:
            if (
                record.source_ts is None
                or not math.isfinite(record.price)
                or not math.isfinite(record.amount)
                or record.price <= 0
                or record.amount <= 0
            ):
                continue
            trades.append(
                {
                    "id": record.id,
                    "time": record.source_ts / NS_PER_SECOND,
                    "sourceTimeNs": str(record.source_ts),
                    "price": record.price,
                    "amount": record.amount,
                    "side": record.side.value,
                }
            )
        trades.sort(key=lambda trade: float(trade["time"]))
        return {
            "symbol": f"binance:{raw}",
            "source": "binance",
            "feed": binance_spot_feed("poll"),
            "observedAt": observed_ns // NS_PER_SECOND,
            "firstAt": trades[0]["time"] if trades else None,
            "lastAt": trades[-1]["time"] if trades else None,
            "trades": trades,
        }


def _parse_spot_klines(
    raw: str,
    interval: str,
    data: Any,
    clock_ms: int,
    observed_ns: int,
    before: int | None,
) -> dict[int, JsonObject]:
    try:
        if not isinstance(data, list):
            raise TypeError("kline response must be a list")
        records = parse_klines_page(data, "binance", raw, interval, observed_ns)
        ends_ms = [int(item[6]) for item in data]
    except (IndexError, TypeError, ValueError, OverflowError) as exc:
        raise _bad_response("klines") from exc
    rows: dict[int, JsonObject] = {}
    for record, end_ms in zip(records, ends_ms, strict=True):
        if record.source_ts is None:
            continue
        timestamp = record.source_ts // NS_PER_SECOND
        prices = {
            "open": record.open,
            "high": record.high,
            "low": record.low,
            "close": record.close,
        }
        if before is not None and timestamp >= before:
            continue
        if (
            not all(math.isfinite(value) and value > 0 for value in prices.values())
            or not prices["low"]
            <= min(prices["open"], prices["close"])
            <= max(prices["open"], prices["close"])
            <= prices["high"]
            or not math.isfinite(record.volume)
            or record.volume < 0
            or (
                record.buy_volume is not None
                and not (
                    math.isfinite(record.buy_volume) and 0 <= record.buy_volume <= record.volume
                )
            )
        ):
            continue
        rows[timestamp] = {
            "time": timestamp,
            "sourceTimeNs": str(record.source_ts),
            "closed": clock_ms > end_ms,
            **prices,
            "volume": record.volume,
            "buyVolume": _finite(record.buy_volume),
            "sellVolume": _finite(record.sell_volume),
            "trades": record.num_trades,
        }
    return rows


def _bars_response(
    symbol: Symbol,
    source: str | None,
    mode: str,
    interval: str,
    observed_at: int | None,
    bars: list[JsonObject],
) -> JsonObject:
    return {
        "symbol": symbol.id,
        "source": source,
        "label": symbol.label,
        "kind": symbol.kind,
        "currency": symbol.currency,
        "mode": mode,
        "interval": interval,
        "observedAt": observed_at,
        "bars": bars,
    }


def _bar_projection(channel: str, fields: set[str]) -> str:
    def field(name: str, default: str = "NULL") -> str:
        return f'"{name}"' if name in fields else default

    native = field("prov")
    synthetic = field("is_synthetic", "FALSE")
    basis = field("basis")
    legacy_class = f"""
        CASE WHEN {field("provider")} IS NOT NULL OR '{channel}' = 'bar'
             OR NOT contains(symbol, ':') THEN 'equity' ELSE 'crypto' END
    """
    return f"""
        SELECT source, symbol, interval, {field("symbol_raw")} AS symbol_raw,
               coalesce({field("asset_class")}, {legacy_class}) AS asset_class,
               {field("currency")} AS currency, {field("local_ts")} AS local_ts,
               coalesce({field("source_ts")}, {field("exchange_ts")}) AS bar_ns,
               coalesce({field("price_scale")}, 0) AS price_scale,
               open, high, low, close, volume, {field("buy_volume")} AS buy_volume,
               {field("sell_volume")} AS sell_volume,
               coalesce({field("num_trades")}, {field("trade_count")}) AS trades
        FROM "{channel}"
        WHERE coalesce({native},
               CASE WHEN NOT coalesce({synthetic}, FALSE)
                    AND ({basis} IS NULL OR {basis} = 'native')
                    THEN 'native' ELSE 'derived' END) = 'native'
          AND source IS NOT NULL AND symbol IS NOT NULL
    """


def _lake_relation(catalog: Catalog) -> str:
    """Project the known bar schemas without merging origins or resampling."""
    columns: dict[str, set[str]] = {}
    result = catalog.connection.execute("""
        SELECT table_name, column_name
        FROM information_schema.columns
        WHERE table_schema = 'main' AND table_name IN ('ohlcv', 'bar')
    """)
    for table, column in result.fetchall():
        columns.setdefault(table, set()).add(column)

    queries = []
    required = {"source", "symbol", "interval", "open", "high", "low", "close", "volume"}
    for channel in (Channel.OHLCV.value, Channel.BAR.value):
        fields = columns.get(channel, set())
        if not required.issubset(fields) or not fields.intersection({"source_ts", "exchange_ts"}):
            continue

        queries.append(_bar_projection(channel, fields))
    return " UNION ALL BY NAME ".join(queries)


def _usable_rows(relation: str) -> str:
    # Catalog rows store prices in their original units. Normalize only when
    # the adapter recorded a price_scale and filter non-finite measurements AFTER scaling.
    return f"""
        SELECT *
        FROM (
            SELECT * EXCLUDE (open, high, low, close),
                   open / pow(10, price_scale) AS open, high / pow(10, price_scale) AS high,
                   low / pow(10, price_scale) AS low, close / pow(10, price_scale) AS close
            FROM ({relation}) AS lake_rows
            WHERE bar_ns IS NOT NULL AND price_scale BETWEEN -18 AND 18
        ) AS scaled_rows
        WHERE isfinite(open) AND isfinite(high) AND isfinite(low) AND isfinite(close)
          AND isfinite(volume)
    """


def _lake_symbol(
    symbol: str, source: str | None, raw: str | None, asset_class: str | None, currency: str | None
) -> Symbol:
    unprefixed = symbol.rsplit(":", 1)[-1]
    label = (raw or unprefixed).rsplit(":", 1)[-1]
    if asset_class == "equity":
        ticker, _, mic = unprefixed.partition("@")
        return Symbol(symbol, ticker, mic or source or "", "equity", currency)
    if source == "binance" and label.endswith("USDT") and label[:-4].isalnum():
        return Symbol(symbol, f"{label[:-4]}/USDT", "Binance", "crypto", currency)
    return Symbol(symbol, label, source or "", "crypto", currency)


def has_lake_bars(data_dir: Path) -> bool:
    if not data_dir.is_dir():
        return False
    try:
        with Catalog(data_dir) as catalog:
            catalog.connection.execute("SET threads = 2")
            return bool(_lake_relation(catalog))
    except (duckdb.Error, OSError):
        log.warning("Failed to probe Studio archive directory %s", data_dir, exc_info=True)
        return False


def lake_symbols(data_dir: Path, query: str) -> list[JsonObject]:
    if not data_dir.is_dir():
        return []
    try:
        with Catalog(data_dir) as catalog:
            catalog.connection.execute("SET threads = 2")
            relation = _lake_relation(catalog)
            if not relation:
                return []
            sql = f"""
                SELECT symbol, source, symbol_raw, asset_class, currency
                FROM ({_usable_rows(relation)}) AS bars
                WHERE interval IN ({", ".join("?" for _ in INTERVALS)})
                  AND (contains(lower(symbol), ?) OR contains(lower(symbol_raw), ?)
                       OR contains(lower(source), ?))
                QUALIFY row_number() OVER (
                    PARTITION BY symbol
                    ORDER BY source, bar_ns DESC, local_ts DESC NULLS LAST,
                             symbol_raw, asset_class, currency
                ) = 1
                ORDER BY lower(symbol) = ? DESC, starts_with(lower(symbol), ?) DESC,
                         asset_class = 'equity' DESC, symbol
                LIMIT ?
            """
            params = [*sorted(INTERVALS), query, query, query, query, query, SYMBOL_LIMIT]
            rows = catalog.connection.execute(sql, params).fetchall()
        return [_lake_symbol(*row).wire() for row in rows]
    except (duckdb.Error, OSError) as exc:
        raise ApiError(503, "archive_unavailable", "Arşiv sembolleri şu anda okunamıyor.") from exc


def lake_bars(
    data_dir: Path,
    symbol: str,
    interval: str,
    limit: int,
    before: int | None,
    *,
    source_eligible: Callable[[JsonObject, JsonObject], bool] | None = None,
    full: bool = False,
) -> JsonObject:
    rows = []
    full = full and before is None
    fetch_limit = (MAX_FULL_BARS + 1) if full else (limit + WARMUP)
    if data_dir.is_dir():
        try:
            with Catalog(data_dir) as catalog:
                catalog.connection.execute("SET threads = 2")
                relation = _lake_relation(catalog)
                if relation:
                    rows = _lake_page(
                        catalog,
                        relation,
                        symbol,
                        interval,
                        fetch_limit,
                        before,
                        source_eligible=source_eligible,
                    )
        except (duckdb.Error, OSError) as exc:
            raise ApiError(503, "archive_unavailable", "Arşiv mumları şu anda okunamıyor.") from exc
    if not rows:
        empty = _bars_response(
            _lake_symbol(symbol, None, None, None, None), None, "lake", interval, None, []
        )
        empty["complete"] = True
        return empty

    if full:
        complete = len(rows) <= MAX_FULL_BARS
        if not complete:
            rows = rows[:MAX_FULL_BARS]
        target_limit = len(rows)
    else:
        complete = len(rows) < fetch_limit
        target_limit = limit

    first = rows[0]
    metadata = _lake_symbol(
        symbol, first["source"], first["symbol_raw"], first["asset_class"], first["currency"]
    )
    bars = []
    for row in reversed(rows):
        if row["time"] is None:
            continue
        buy, sell = _finite(row["buy_volume"]), _finite(row["sell_volume"])
        # Older writers used a zero pair for a spot bar whose volume had no side split.
        if row["volume"] > 0 and buy == sell == 0:
            buy = sell = None
        bars.append(
            {
                "time": row["time"],
                "sampledAt": row["local_ts"] // NS_PER_SECOND if row["local_ts"] else None,
                "open": row["open"],
                "high": row["high"],
                "low": row["low"],
                "close": row["close"],
                "volume": row["volume"],
                "buyVolume": buy,
                "sellVolume": sell,
                "trades": row["trades"],
            }
        )
    latest_observed = max(
        (row["local_ts"] for row in rows[:target_limit] if row["local_ts"] and row["local_ts"] > 0),
        default=None,
    )
    observed_at = latest_observed // NS_PER_SECOND if latest_observed is not None else None
    page = _bars_response(
        metadata,
        first["source"],
        "lake",
        interval,
        observed_at,
        _indicators(bars, target_limit),
    )
    page["complete"] = complete
    return page


def _lake_page(
    catalog: Catalog,
    relation: str,
    symbol: str,
    interval: str,
    limit: int,
    before: int | None,
    *,
    source_eligible: Callable[[JsonObject, JsonObject], bool] | None = None,
) -> list[JsonObject]:
    matching = f"""
        WITH matching AS (
            SELECT *, CASE WHEN bar_ns < 0 THEN ((bar_ns + 1) // 1000000000) - 1
                           ELSE bar_ns // 1000000000 END AS bar_time
            FROM ({_usable_rows(relation)}) AS bars
            WHERE symbol = ? AND interval = ?
              AND isfinite(open) AND isfinite(high) AND isfinite(low) AND isfinite(close)
        )
    """
    chosen = None
    if source_eligible is not None and before is not None:
        candidates = catalog.connection.execute(
            matching
            + """
            SELECT source, symbol_raw, asset_class, currency, bar_time, local_ts
            FROM matching
            WHERE bar_time < ? AND local_ts IS NOT NULL
              AND low > 0 AND low <= least(open, close) AND high >= greatest(open, close)
            QUALIFY row_number() OVER (
                PARTITION BY source, bar_time ORDER BY local_ts DESC, bar_ns DESC
            ) = 1
            ORDER BY bar_time DESC, source, bar_ns DESC
            LIMIT ?
            """,
            [symbol, interval, before, limit],
        )
        while chosen is None and (batch := candidates.fetchmany(128)):
            for source, raw, kind, currency, at, observed in batch:
                identity = _lake_symbol(symbol, source, raw, kind, currency)
                bar = {"time": at, "sampledAt": observed // NS_PER_SECOND}
                if source_eligible(bar, identity.wire()):
                    chosen = source
                    break
        if chosen is None:
            return []

    # Chart paging keeps the global source. A historical run uses its chosen closed source.
    sql = (
        matching
        + f""",
        selected AS (
            SELECT source, symbol_raw, asset_class, currency
            FROM matching
            {"WHERE source = ? AND bar_time < ?" if chosen is not None else ""}
            ORDER BY source, bar_ns DESC, local_ts DESC NULLS LAST,
                     symbol_raw, asset_class, currency
            LIMIT 1
        ),
        page AS (
            SELECT bar_time AS time, local_ts, open, high, low, close, volume,
                   buy_volume, sell_volume, trades
            FROM matching JOIN selected USING (source)
            {"WHERE bar_time < ?" if before is not None else ""}
            QUALIFY row_number() OVER (
                PARTITION BY bar_time
                ORDER BY local_ts DESC NULLS LAST, bar_ns DESC, open, high, low, close,
                         volume, buy_volume, sell_volume, trades
            ) = 1
            ORDER BY bar_time DESC
            LIMIT ?
        )
        SELECT selected.*, page.*
        FROM selected LEFT JOIN page ON TRUE
        ORDER BY page.time DESC NULLS LAST
    """
    )
    params: list[object] = [symbol, interval]
    if chosen is not None:
        params.extend((chosen, before))
    if before is not None:
        params.append(before)
    params.append(limit)
    result = catalog.connection.execute(sql, params)
    columns = [column[0] for column in result.description]
    return [dict(zip(columns, row, strict=True)) for row in result.fetchall()]
