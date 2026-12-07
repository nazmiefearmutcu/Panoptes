"""Loopback HTTP entry point for Panoptes."""

# ruff: noqa: RUF001
from __future__ import annotations

import argparse
import asyncio
import json
import logging
import os
import re
import socket
import sys
import threading
import urllib.error
import urllib.request
import webbrowser
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import AbstractAsyncContextManager
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import TYPE_CHECKING
from zipfile import BadZipFile

import aiohttp
import duckdb
from aiohttp import web

from crocodile import Settings, __version__
from crocodile.core.schema.enums import Channel
from crocodile.core.store.catalog import Catalog

if TYPE_CHECKING:
    from . import STUDIO_VERSION
    from .alert_service import MONITOR_SECONDS, AlertMonitor, AlertStore
    from .bist_tradebook import TradebookError, import_tradebook
    from .equity_live import StudioEquityLive, stock_ticker
    from .flow import LAKE_SECONDS, LIVE_SECONDS, MAX_LEVELS, historical_flow, latest_archive_flow
    from .live import StudioLive
    from .market import INTERVALS, PAGE_SIZE, ApiError, JsonObject, MarketData, _spot_pair
    from .stock_delta import stock_volume_delta
    from .stock_stream import StudioStockStream
    from .stocks import (
        BAR_SECONDS,
        asset_board,
        stock_bars,
        stock_depth,
        stock_orderflow,
        stock_quote,
    )
    from .strategy_data import run_strategy
else:
    if __package__:
        from . import STUDIO_VERSION
        from .alert_service import MONITOR_SECONDS, AlertMonitor, AlertStore
        from .bist_tradebook import TradebookError, import_tradebook
        from .equity_live import StudioEquityLive, stock_ticker
        from .flow import (
            LAKE_SECONDS,
            LIVE_SECONDS,
            MAX_LEVELS,
            historical_flow,
            latest_archive_flow,
        )
        from .live import StudioLive
        from .market import INTERVALS, PAGE_SIZE, ApiError, JsonObject, MarketData, _spot_pair
        from .stock_delta import stock_volume_delta
        from .stock_stream import StudioStockStream
        from .stocks import (
            BAR_SECONDS,
            asset_board,
            stock_bars,
            stock_depth,
            stock_orderflow,
            stock_quote,
        )
        from .strategy_data import run_strategy
    else:
        from __init__ import STUDIO_VERSION
        from alert_service import MONITOR_SECONDS, AlertMonitor, AlertStore
        from bist_tradebook import TradebookError, import_tradebook
        from equity_live import StudioEquityLive, stock_ticker
        from flow import (
            LAKE_SECONDS,
            LIVE_SECONDS,
            MAX_LEVELS,
            historical_flow,
            latest_archive_flow,
        )
        from live import StudioLive
        from market import INTERVALS, PAGE_SIZE, ApiError, JsonObject, MarketData, _spot_pair
        from stock_delta import stock_volume_delta
        from stock_stream import StudioStockStream
        from stocks import (
            BAR_SECONDS,
            asset_board,
            stock_bars,
            stock_depth,
            stock_orderflow,
            stock_quote,
        )
        from strategy_data import run_strategy

log = logging.getLogger(__name__)
HOST = "127.0.0.1"
DEFAULT_PORT = 8787
FROZEN = getattr(sys, "frozen", False)
BUNDLE_ROOT = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parent.parent))
# Retain the original profile and alert database across the Panoptes upgrade.
USER_APP_DIR = Path(os.environ.get("LOCALAPPDATA") or Path.home()) / "Crocodile Studio"
DEFAULT_DIST = (
    (BUNDLE_ROOT / "studio" / "dist") if FROZEN else (Path(__file__).resolve().parent / "dist")
)
DEFAULT_STATE_DIR = (
    (USER_APP_DIR / "studio-data") if FROZEN else (DEFAULT_DIST.parent.parent / "studio-data")
)
INDEX_CSP = (
    "default-src 'self'; "
    "script-src 'self'; "
    "style-src 'self' 'unsafe-inline'; "
    "img-src 'self' data: blob:; "
    "connect-src 'self' ws: wss:; "
    "font-src 'self' data:; "
    "object-src 'none'; "
    "base-uri 'self'; "
    "frame-ancestors 'none'"
)
MARKET = web.AppKey("market", MarketData)
DATA_DIR = web.AppKey("data_dir", Path)
DIST = web.AppKey("dist", Path)
STATE_DIR = web.AppKey("state_dir", Path)
ALERTS = web.AppKey("alerts", AlertMonitor)
LIVE = web.AppKey("live", StudioLive)
EQUITY_LIVE = web.AppKey("equity_live", StudioEquityLive)
STOCK_STREAM = web.AppKey("stock_stream", StudioStockStream)
STRATEGY_SLOTS = web.AppKey("strategy_slots", asyncio.Semaphore)
BIST_IMPORT_SLOT = web.AppKey("bist_import_slot", asyncio.Semaphore)
BIST_IMPORT_LIMIT = 2 * 1024**3
BIST_UPLOAD_CHUNK = 1024**2


def _json(
    data: JsonObject, *, status: int = 200, headers: dict[str, str] | None = None
) -> web.Response:
    return web.json_response(
        data,
        status=status,
        headers={"Cache-Control": "no-store", **(headers or {})},
        dumps=lambda value: json.dumps(
            value, ensure_ascii=False, allow_nan=False, separators=(",", ":")
        ),
    )


def _error(
    status: int, code: str, message: str, headers: dict[str, str] | None = None
) -> web.Response:
    return _json({"error": {"code": code, "message": message}}, status=status, headers=headers)


@web.middleware
async def _local_requests(
    request: web.Request, handler: Callable[[web.Request], Awaitable[web.StreamResponse]]
) -> web.StreamResponse:
    try:
        hosts = request.headers.getall("Host", [])
        sockname = request.transport.get_extra_info("sockname") if request.transport else None
        if sockname and sockname[1] != 80:
            allowed = {f"{HOST}:{sockname[1]}", f"localhost:{sockname[1]}"}
        else:
            allowed = {HOST, "localhost"}
        if len(hosts) != 1 or hosts[0].lower() not in allowed:
            raise ApiError(403, "invalid_host", "Panoptes yalnızca yerel bağlantıları kabul eder.")
        if request.method in {"POST", "PATCH", "DELETE"}:
            origins = request.headers.getall("Origin", [])
            fetch_site = request.headers.get("Sec-Fetch-Site")
            if (
                len(origins) > 1
                or (origins and origins[0].lower() != f"http://{hosts[0].lower()}")
                or fetch_site not in (None, "same-origin", "none")
            ):
                raise ApiError(403, "invalid_origin", "İstek bu çalışma alanından gelmeli.")
        response = await handler(request)
        if (
            isinstance(response, web.Response)
            and response.content_type == "application/json"
            and isinstance(response.body, (bytes, bytearray))
            and len(response.body) > 4096
        ):
            response.enable_compression()
        return response
    except ApiError as exc:
        headers = {"Retry-After": str(exc.retry_after)} if exc.retry_after is not None else None
        return _error(exc.status, exc.code, str(exc), headers)
    except web.HTTPException as exc:
        if exc.status == 405:
            return _error(
                405,
                "method_not_allowed",
                "Bu istek yöntemi desteklenmiyor.",
                {"Allow": exc.headers["Allow"]},
            )
        if exc.status == 404:
            return _error(404, "not_found", "İstenen adres bulunamadı.")
        return _error(exc.status, "request_error", "İstek işlenemedi.")
    except Exception:
        log.exception("Studio request failed: %s", request.path)
        return _error(500, "internal_error", "Veri okunamadı.")


async def _market_session(app: web.Application) -> AsyncIterator[None]:
    timeout = aiohttp.ClientTimeout(total=10, connect=5)
    connector = aiohttp.TCPConnector(limit=4)
    async with aiohttp.ClientSession(timeout=timeout, connector=connector) as session:
        market = MarketData(session, app[DATA_DIR])
        app[MARKET] = market
        try:
            yield
        finally:
            await market.close()


async def _alert_session(app: web.Application) -> AsyncIterator[None]:
    monitor = AlertMonitor(AlertStore(app[STATE_DIR] / "alerts.sqlite3"), app[MARKET])
    app[ALERTS] = monitor
    task = asyncio.create_task(monitor.run())
    try:
        yield
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


async def _live_session(app: web.Application) -> AsyncIterator[None]:
    timeout = aiohttp.ClientTimeout(total=None, connect=7, sock_connect=7)
    async with aiohttp.ClientSession(timeout=timeout) as session:
        live = StudioLive(session)
        equity = StudioEquityLive()
        stock_stream = StudioStockStream(session)
        app[LIVE] = live
        app[EQUITY_LIVE] = equity
        app[STOCK_STREAM] = stock_stream
        try:
            yield
        finally:
            await asyncio.gather(live.close(), equity.close(), stock_stream.close())


async def _pipe_socket(
    request: web.Request,
    subscription: AbstractAsyncContextManager[asyncio.Queue[JsonObject]],
) -> web.WebSocketResponse:
    socket = web.WebSocketResponse(heartbeat=20, max_msg_size=1024)
    if not socket.can_prepare(request).ok:
        raise ApiError(400, "websocket_required", "WebSocket bağlantısı gerekli.")
    async with subscription as queue:
        await socket.prepare(request)

        async def push() -> None:
            while not socket.closed:
                event = await queue.get()
                try:
                    await socket.send_json(
                        event, dumps=lambda value: json.dumps(value, allow_nan=False)
                    )
                    if event.get("reason") == "provider_unavailable":
                        return
                finally:
                    queue.task_done()

        async def receive() -> None:
            async for _ in socket:
                pass

        tasks = (asyncio.create_task(push()), asyncio.create_task(receive()))
        try:
            done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            for task in done:
                exc = task.exception()
                if exc is not None and not isinstance(exc, (ConnectionError, aiohttp.ClientError)):
                    log.warning("Studio WebSocket task ended with error", exc_info=exc)
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            await socket.close()
    return socket


def _check_ws_origin(request: web.Request) -> None:
    origins = request.headers.getall("Origin", [])
    fetch_site = request.headers.get("Sec-Fetch-Site")
    if (
        len(origins) > 1
        or (origins and origins[0].lower() != f"http://{request.host.lower()}")
        or fetch_site not in (None, "same-origin", "none")
    ):
        raise ApiError(403, "invalid_origin", "Akışı bu çalışma alanından aç.")


async def _stream(request: web.Request) -> web.WebSocketResponse:
    _check_ws_origin(request)
    symbol = _symbol(request)
    if request.query.get("mode") == "stock":
        equity = request.app[EQUITY_LIVE]
        use_equity = (
            request.query.get("provider") != "yahoo"
            and equity.configured
            and not equity.rejected
            and stock_ticker(symbol) is not None
        )
        subscription = (
            equity.subscribe(symbol) if use_equity else request.app[STOCK_STREAM].subscribe(symbol)
        )
    else:
        _spot_pair(symbol)
        interval = request.query.get("interval")
        if interval is not None and interval not in INTERVALS:
            raise ApiError(400, "invalid_interval", "Geçerli bir mum aralığı seç.")
        subscription = request.app[LIVE].subscribe(
            symbol, interval, request.query.get("quotes") == "1"
        )
    return await _pipe_socket(request, subscription)


async def _stock_stream(request: web.Request) -> web.WebSocketResponse:
    _check_ws_origin(request)
    return await _pipe_socket(request, request.app[STOCK_STREAM].subscribe(_symbol(request)))


async def _body(request: web.Request) -> object:
    if request.content_type != "application/json":
        raise ApiError(415, "invalid_type", "JSON formu bekleniyor.")
    try:
        return await request.json()
    except (UnicodeError, ValueError) as exc:
        raise ApiError(400, "invalid_json", "Form okunamadı.") from exc


async def _alerts(request: web.Request) -> web.Response:
    monitor = request.app[ALERTS]
    snapshot = await asyncio.to_thread(monitor.store.snapshot)
    return _json(
        {
            **snapshot,
            "monitor": {"lastCycleAt": monitor.last_cycle, "intervalSeconds": MONITOR_SECONDS},
        }
    )


async def _add_alert(request: web.Request) -> web.Response:
    payload = await _body(request)
    rule = await asyncio.to_thread(request.app[ALERTS].store.insert, payload)
    return _json({"rule": rule}, status=201)


async def _toggle_alert(request: web.Request) -> web.Response:
    body = await _body(request)
    if not isinstance(body, dict) or type(body.get("enabled")) is not bool:
        raise ApiError(400, "invalid_alert", "Alarm durumunu seç.")
    await asyncio.to_thread(
        request.app[ALERTS].store.set_enabled, request.match_info["identifier"], body["enabled"]
    )
    return _json({"ok": True})


async def _delete_alert(request: web.Request) -> web.Response:
    await asyncio.to_thread(request.app[ALERTS].store.delete, request.match_info["identifier"])
    return _json({"ok": True})


async def _import_alerts(request: web.Request) -> web.Response:
    body = await _body(request)
    entries = body.get("rules") if isinstance(body, dict) else None
    await asyncio.to_thread(request.app[ALERTS].store.import_legacy, entries)
    return _json({"ok": True})


async def _strategy(request: web.Request) -> web.Response:
    body = await _body(request)
    slots = request.app[STRATEGY_SLOTS]
    if slots.locked():
        raise ApiError(429, "test_busy", "Önceki strateji testinin bitmesini bekle.")
    async with slots:
        return _json(await run_strategy(request.app[MARKET], body))


async def _flow(request: web.Request) -> web.Response:
    mode, symbol = _mode(request), _symbol(request)
    levels = _integer(
        request.query.get("levels", "24"), 1, MAX_LEVELS, "levels", "Geçerli bir kademe sayısı seç."
    )
    source = request.query.get("source")
    if source and (mode != "lake" or len(source) > 64 or not source.isprintable()):
        raise ApiError(400, "invalid_source", "Geçerli bir arşiv sağlayıcısı seç.")
    if mode == "lake" and request.query.get("latest") == "1":
        window = _integer(
            request.query.get("window", "21600"),
            60,
            LAKE_SECONDS,
            "window",
            "Geçerli bir dönem seç.",
        )
        step = _integer(
            request.query.get("bar_seconds", "900"),
            60,
            86_400,
            "step",
            "Geçerli bir mum aralığı seç.",
        )
        if (window + step - 1) // step >= 300:
            raise ApiError(400, "too_many_bars", "Daha büyük bir mum aralığı seç.")
        return _json(
            await latest_archive_flow(
                request.app[MARKET], symbol, levels, source or None, window, step
            )
        )
    if mode == "stock":
        raise ApiError(400, "invalid_flow_mode", "Bu ekranda kayıtlı işlemler kullanılır.")
    epoch_max = 9_223_372_036
    error = "Geçerli bir Unix zaman aralığı seç."
    start = _integer(request.query.get("start", ""), 0, epoch_max, "start", error)
    end = _integer(request.query.get("end", ""), 0, epoch_max, "end", error)
    limit = LIVE_SECONDS if mode == "live" else LAKE_SECONDS
    if not 0 < end - start <= limit:
        message = (
            "Binance için en çok bir saat seç."
            if mode == "live"
            else "Arşiv için en çok yedi gün seç."
        )
        raise ApiError(400, "invalid_window", message)
    bar_seconds = _integer(
        request.query.get("bar_seconds", "60"), 60, 86_400, "step", "Geçerli bir bar aralığı seç."
    )
    if (end - 1) // bar_seconds - start // bar_seconds + 1 > 300:
        raise ApiError(400, "too_many_bars", "En fazla 300 bar için daha büyük bir aralık seç.")
    return _json(
        await historical_flow(
            request.app[MARKET], mode, symbol, start, end, bar_seconds, levels, source or None
        )
    )


def _mode(request: web.Request) -> str:
    mode = request.query.get("mode", "live")
    if mode not in ("live", "stock", "lake"):
        raise ApiError(400, "invalid_mode", "Geçerli bir veri modu seçin.")
    return mode


def _symbol(request: web.Request) -> str:
    symbol = request.query.get("symbol", "")
    if not symbol or len(symbol) > 120 or any(not char.isprintable() for char in symbol):
        raise ApiError(400, "invalid_symbol", "Geçerli bir sembol seçin.")
    return symbol


def _integer(raw: str, minimum: int, maximum: int, name: str, message: str) -> int:
    if re.fullmatch(r"-?[0-9]{1,10}", raw):
        value = int(raw)
        if minimum <= value <= maximum:
            return value
    raise ApiError(400, f"invalid_{name}", message)


async def _health(request: web.Request) -> web.Response:
    equity = request.app[EQUITY_LIVE]
    return _json(
        {
            "engine": "Crocodile",
            "version": __version__,
            "studioVersion": STUDIO_VERSION,
            "lake": await request.app[MARKET].has_lake(),
            "equityLive": equity.feed if equity.configured else None,
            "stockStream": "yahoo",
        }
    )


async def _symbols(request: web.Request) -> web.Response:
    query = request.query.get("q", "")
    if len(query) > 64 or any(not char.isprintable() for char in query):
        raise ApiError(400, "invalid_search", "En fazla 64 karakterle sembol arayın.")
    return _json(await request.app[MARKET].symbols(_mode(request), query.strip().casefold()))


async def _bars(request: web.Request) -> web.Response:
    mode = _mode(request)
    symbol = _symbol(request)
    interval = request.query.get("interval", "1h")
    if interval not in INTERVALS:
        raise ApiError(400, "invalid_interval", "Desteklenen bir zaman aralığı seçin.")
    limit = _integer(
        request.query.get("limit", "600"),
        1,
        PAGE_SIZE,
        "limit",
        f"Bar sayısı 1 ile {PAGE_SIZE} arasında olmalı.",
    )
    before = request.query.get("before")
    cutoff = (
        None
        if before is None
        else _integer(
            before,
            -9_223_372_036,
            9_223_372_036,
            "before",
            "Sayfalama zamanı Unix saniyesi olmalı.",
        )
    )
    full = request.query.get("full") == "1" and cutoff is None
    market = request.app[MARKET]
    if mode == "stock":
        return _json(
            await stock_bars(
                market,
                symbol,
                interval,
                limit,
                cutoff,
                include_open=request.query.get("includeOpen") == "1",
                extended=request.query.get("extended") == "1",
                full=full,
            )
        )
    if mode == "live" and cutoff is None and request.query.get("reconcile") == "1":
        return _json(
            await market.bars(symbol, interval, limit, mode, None, reconcile=True, full=full)
        )
    return _json(await market.bars(symbol, interval, limit, mode, cutoff, full=full))


async def _quote(request: web.Request) -> web.Response:
    if _mode(request) != "stock":
        raise ApiError(400, "invalid_mode", "Son fiyat için bir hisse veya piyasa sembolü seçin.")
    return _json(await stock_quote(request.app[MARKET], _symbol(request)))


async def _volume_delta(request: web.Request) -> web.Response:
    symbol = _symbol(request)
    interval = request.query.get("interval", "")
    if interval not in INTERVALS:
        raise ApiError(400, "invalid_interval", "Desteklenen bir zaman aralığı seçin.")
    message = "Hacim deltası için geçerli bir tarih aralığı seçin."
    start = _integer(
        request.query.get("start", ""), -9_223_372_036, 9_223_372_036, "start", message
    )
    end = _integer(request.query.get("end", ""), start, 9_223_372_036, "end", message)
    return _json(
        await stock_volume_delta(
            request.app[MARKET], symbol, interval, start, end, state_dir=request.app[STATE_DIR]
        )
    )


async def _import_bist_delta(request: web.Request) -> web.Response:
    if (
        request.content_type != "application/octet-stream"
        or request.headers.get("Content-Encoding", "identity").lower() != "identity"
    ):
        raise ApiError(415, "invalid_type", "BIST işlem defteri ZIP veya CSV dosyası seçin.")
    symbol = _symbol(request).strip().upper()
    if not re.fullmatch(r"[A-Z][A-Z0-9]{0,19}(?:@XIST)?", symbol):
        raise ApiError(400, "invalid_symbol", "Geçerli bir BIST pay sembolü girin.")
    filename = request.query.get("filename", "")
    fn_match = re.fullmatch(r"PP_GUNICII?SLEM\.M\.([0-9]{6})\.(zip|csv)", filename, re.IGNORECASE)
    if fn_match is None or not 1 <= int(fn_match[1][4:]) <= 12 or int(fn_match[1][:4]) < 2015:
        raise ApiError(
            400, "invalid_filename", "BIST aylık işlem defteri ZIP veya CSV dosyası seçin."
        )
    limit_message = "İşlem defteri dosyası en fazla 2 GiB olabilir."
    if request.content_length is not None and request.content_length > BIST_IMPORT_LIMIT:
        raise ApiError(413, "bist_file_too_large", limit_message)

    slot = request.app[BIST_IMPORT_SLOT]
    if slot.locked():
        raise ApiError(429, "bist_import_busy", "Önceki BIST dosyasının işlenmesini bekleyin.")
    state_dir = request.app[STATE_DIR]
    async with slot:
        state_dir.mkdir(parents=True, exist_ok=True)
        with TemporaryDirectory(
            prefix="bist-import-", dir=state_dir, ignore_cleanup_errors=True
        ) as batch:
            uploaded = Path(batch) / "tradebook"
            length = 0
            deadline = asyncio.get_running_loop().time() + 600.0
            with uploaded.open("wb") as target:
                try:
                    while True:
                        remaining = deadline - asyncio.get_running_loop().time()
                        if remaining <= 0:
                            raise TimeoutError
                        chunk = await asyncio.wait_for(
                            request.content.read(BIST_UPLOAD_CHUNK), min(30.0, remaining)
                        )
                        if not chunk:
                            break
                        length += len(chunk)
                        if length > BIST_IMPORT_LIMIT:
                            raise ApiError(413, "bist_file_too_large", limit_message)
                        await asyncio.to_thread(target.write, chunk)
                except TimeoutError as exc:
                    raise ApiError(
                        408, "bist_upload_timeout", "İşlem dosyası yüklemesi durdu."
                    ) from exc
            if not length:
                raise ApiError(400, "empty_bist_file", "BIST işlem defteri dosyası boş.")

            worker = asyncio.create_task(
                asyncio.to_thread(import_tradebook, state_dir, uploaded, filename, symbol)
            )
            try:
                summary = await asyncio.shield(worker)
            except asyncio.CancelledError:
                # The worker still owns the upload until it commits or rolls back.
                await asyncio.gather(worker, return_exceptions=True)
                raise
            except TradebookError as exc:
                raise ApiError(400, "invalid_bist_file", str(exc)) from exc
            except (BadZipFile, ValueError) as exc:
                raise ApiError(400, "invalid_bist_file", "BIST işlem defteri okunamadı.") from exc
    return _json(summary, status=201)


async def _overview(request: web.Request) -> web.Response:
    return _json(await request.app[MARKET].overview())


async def _assets(request: web.Request) -> web.Response:
    return _json(await asset_board(request.app[MARKET], request.query.get("kind", "stock")))


def _archive_records(data_dir: Path, channel: Channel | None, symbol: str) -> JsonObject:
    with Catalog(data_dir) as catalog:
        present = catalog.list_channels()
        classes = [{"id": item.value, "available": item.value in present} for item in Channel]
        rows = []
        if channel is not None and channel.value in present:
            where = "WHERE symbol = ?" if symbol else ""
            try:
                data = catalog.query(
                    f'SELECT * FROM "{channel.value}" {where} ORDER BY local_ts DESC LIMIT 75',
                    readonly=True,
                    params=[symbol] if symbol else None,
                )
            except duckdb.CatalogException:
                # An empty partition appears in list_channels before its first Parquet file.
                data = None
            except duckdb.Error as exc:
                raise ApiError(400, "archive_query_failed", "Arşiv kanalı sorgulanamadı.") from exc
            if data is not None:
                rows = json.loads(data.write_json())
                for row in rows:
                    for field in (
                        "local_ts",
                        "exchange_ts",
                        "ts",
                        "source_ts",
                        "expiry",
                        "funding_timestamp",
                        "event_ts",
                    ):
                        if type(row.get(field)) is int:
                            row[field] = str(row[field])
        return {"channels": classes, "rows": rows}


async def _archive(request: web.Request) -> web.Response:
    raw = request.query.get("channel")
    symbol = request.query.get("symbol", "").strip()
    try:
        channel = Channel(raw) if raw else None
    except ValueError as exc:
        raise ApiError(400, "invalid_channel", "Geçerli bir veri sınıfı seç.") from exc
    if len(symbol) > 120 or (symbol and not symbol.isprintable()):
        raise ApiError(400, "invalid_symbol", "Geçerli bir sembol gir.")
    market = request.app[MARKET]
    result = await market.cache.get(
        ("archive", channel, symbol),
        10,
        lambda: asyncio.to_thread(_archive_records, request.app[DATA_DIR], channel, symbol),
    )
    return _json(result)


async def _depth(request: web.Request) -> web.Response:
    mode = _mode(request)
    if mode == "live":
        return _json(await request.app[MARKET].depth(_symbol(request)))
    if mode == "stock":
        return _json(await stock_depth(request.app[MARKET], _symbol(request)))
    raise ApiError(
        400, "unsupported_depth", "Derinlik yalnızca canlı piyasa veya hisse modunda sunulur."
    )


async def _orderflow(request: web.Request) -> web.Response:
    mode = _mode(request)
    if mode == "live":
        return _json(await request.app[MARKET].orderflow(_symbol(request)))
    if mode == "stock":
        interval = request.query.get("interval", "1m")
        if interval not in BAR_SECONDS:
            raise ApiError(400, "invalid_interval", "Desteklenen bir zaman aralığı seçin.")
        return _json(
            await stock_orderflow(
                request.app[MARKET],
                _symbol(request),
                interval=interval,
                full=request.query.get("full") == "1",
            )
        )
    raise ApiError(
        400,
        "unsupported_orderflow",
        "İşlem akışı yalnızca canlı piyasa veya hisse modunda sunulur.",
    )


def _file(directory: Path, relative: str, *, cache: str) -> web.FileResponse:
    try:
        path = (directory / relative).resolve()
    except (OSError, ValueError) as exc:
        raise web.HTTPNotFound() from exc
    if not path.is_relative_to(directory) or not path.is_file():
        raise web.HTTPNotFound()
    return web.FileResponse(
        path, headers={"Cache-Control": cache, "X-Content-Type-Options": "nosniff"}
    )


async def _index(request: web.Request) -> web.Response:
    try:
        index = (request.app[DIST] / "index.html").read_bytes()
    except FileNotFoundError as exc:
        raise ApiError(404, "studio_missing", "Studio ön yüzü henüz derlenmemiş.") from exc
    # Reproducible release archives reuse timestamps across builds.
    return web.Response(
        body=index,
        content_type="text/html",
        charset="utf-8",
        headers={
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "X-Frame-Options": "DENY",
            "Referrer-Policy": "no-referrer",
            "Content-Security-Policy": INDEX_CSP,
        },
    )


async def _favicon(request: web.Request) -> web.FileResponse:
    return _file(request.app[DIST], request.path.removeprefix("/"), cache="no-cache")


async def _asset(request: web.Request) -> web.FileResponse:
    return _file(
        request.app[DIST] / "assets", request.match_info["path"], cache="public, max-age=3600"
    )


def create_app(
    data_dir: Path | None = None, dist: Path | None = None, state_dir: Path | None = None
) -> web.Application:
    if data_dir is None:
        default_data_dir = (USER_APP_DIR / "data") if FROZEN else Settings().data_dir
        data_dir = Path(os.environ.get("CROCODILE_DATA_DIR") or default_data_dir)
    app = web.Application(middlewares=[_local_requests], client_max_size=96_000)
    app[DATA_DIR] = data_dir.expanduser().resolve()
    app[DIST] = (dist or DEFAULT_DIST).expanduser().resolve()
    app[STATE_DIR] = (state_dir or DEFAULT_STATE_DIR).expanduser().resolve()
    app[STRATEGY_SLOTS] = asyncio.Semaphore(2)
    app[BIST_IMPORT_SLOT] = asyncio.Semaphore(1)
    app.cleanup_ctx.append(_market_session)
    app.cleanup_ctx.append(_live_session)
    app.cleanup_ctx.append(_alert_session)
    app.add_routes(
        [
            web.get("/api/health", _health),
            web.get("/api/symbols", _symbols),
            web.get("/api/bars", _bars),
            web.get("/api/quote", _quote),
            web.get("/api/volume-delta", _volume_delta),
            web.post("/api/volume-delta/import-bist", _import_bist_delta),
            web.get("/api/stream", _stream),
            web.get("/api/stock-stream", _stock_stream),
            web.get("/api/overview", _overview),
            web.get("/api/assets", _assets),
            web.get("/api/archive", _archive),
            web.get("/api/depth", _depth),
            web.get("/api/orderflow", _orderflow),
            web.get("/api/flow", _flow),
            web.post("/api/strategy", _strategy),
            web.get("/api/alerts", _alerts),
            web.post("/api/alerts", _add_alert),
            web.post("/api/alerts/import", _import_alerts),
            web.patch("/api/alerts/{identifier:[0-9a-f-]{36}}", _toggle_alert),
            web.delete("/api/alerts/{identifier:[0-9a-f-]{36}}", _delete_alert),
            web.get("/", _index),
            web.get("/favicon.svg", _favicon),
            web.get("/favicon.ico", _favicon),
            web.get("/assets/{path:.+}", _asset),
        ]
    )
    return app


def _probe_existing_studio(host: str, port: int) -> bool:
    """Return True if a Panoptes instance is already answering on host:port."""
    try:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(f"http://{host}:{port}/api/health", timeout=0.8) as resp:
            if resp.status != 200:
                return False
            payload = json.loads(resp.read().decode("utf-8"))
            return bool(payload.get("engine") == "Crocodile")
    except (urllib.error.URLError, TimeoutError, ValueError, OSError):
        return False


def _choose_port(host: str, preferred: int) -> int:
    """Find preferred port if bindable, else the first free port in preferred..preferred+32."""
    for candidate in range(preferred, min(65536, preferred + 33)):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            try:
                sock.bind((host, candidate))
                return candidate
            except OSError:
                continue
    return preferred


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--data-dir", type=Path)
    parser.add_argument("--dist", type=Path)
    parser.add_argument("--state-dir", type=Path)
    parser.add_argument("--open", dest="open_browser", action="store_true")
    parser.add_argument("--no-open", dest="no_open", action="store_true")
    args = parser.parse_args()
    if not 1 <= args.port <= 65535:
        parser.error("--port 1 ile 65535 arasında olmalı.")
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")

    open_browser = (FROZEN or args.open_browser) and not args.no_open
    port = args.port

    if FROZEN and _probe_existing_studio(HOST, port):
        url = f"http://{HOST}:{port}/"
        print(f"Panoptes zaten calisiyor: {url}", flush=True)
        if open_browser:
            webbrowser.open(url)
        return

    if FROZEN:
        port = _choose_port(HOST, port)
        url = f"http://{HOST}:{port}/"
        print(
            "\n".join(
                [
                    "==============================================",
                    f"  Panoptes {STUDIO_VERSION} (Engine {__version__})",
                    f"  Adres : {url}",
                    f"  Veri  : {args.state_dir or DEFAULT_STATE_DIR}",
                    "  Kapatmak icin bu pencereyi kapatin (Ctrl+C)",
                    "==============================================",
                ]
            ),
            flush=True,
        )

    def started(message: str) -> None:
        print(message, flush=True)
        if open_browser:
            url = f"http://{HOST}:{port}/"
            threading.Thread(target=webbrowser.open, args=(url,), daemon=True).start()

    try:
        web.run_app(
            create_app(args.data_dir, args.dist, args.state_dir),
            host=HOST,
            port=port,
            print=started,
        )
    except Exception as exc:
        log.exception("Panoptes baslatilamadi: %s", exc)
        if FROZEN and sys.stdin is not None and sys.stdin.isatty():
            input("\nHata olustu. Cikmak icin Enter'a basin...")
        raise


if __name__ == "__main__":
    main()
