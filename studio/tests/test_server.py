"""Tests for Studio's HTTP loopback server, security middleware, and routes."""

from __future__ import annotations

import asyncio
import json
import urllib.error
import urllib.request
import zipfile
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock

import polars as pl
import pytest
from aiohttp.test_utils import TestClient, TestServer
from studio import STUDIO_VERSION, server


@pytest.fixture
async def client(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> AsyncIterator[TestClient[Any, Any]]:
    dist = tmp_path / "dist"
    (dist / "assets").mkdir(parents=True)
    (dist / "index.html").write_text("<!doctype html><title>Panoptes</title>", "utf-8")
    (dist / "favicon.svg").write_text("<svg/>", "utf-8")
    (dist / "assets" / "app.js").write_text("console.log('ok');", "utf-8")

    # Avoid starting background network loops during unit tests by cancelling monitor sleep
    monkeypatch.setattr(server, "MONITOR_SECONDS", 3600)
    app = server.create_app(data_dir=tmp_path / "data", dist=dist, state_dir=tmp_path / "state")
    async with TestClient(TestServer(app)) as test_client:
        yield test_client


@pytest.mark.asyncio
async def test_security_headers_host_origin_and_traversal_protection(
    client: TestClient[Any, Any],
) -> None:
    index = await client.get("/")
    assert index.status == 200
    assert "Content-Security-Policy" in index.headers
    assert index.headers["X-Content-Type-Options"] == "nosniff"
    assert index.headers["X-Frame-Options"] == "DENY"
    assert index.headers["Referrer-Policy"] == "no-referrer"

    asset = await client.get("/assets/app.js")
    assert asset.status == 200
    assert await asset.text() == "console.log('ok');"

    traversal = await client.get("/assets/../../pyproject.toml")
    assert traversal.status == 404

    bad_host = await client.get("/api/health", headers={"Host": "evil.example.com"})
    assert bad_host.status == 403
    assert (await bad_host.json())["error"]["code"] == "invalid_host"

    bad_origin = await client.post(
        "/api/alerts",
        json={"name": "x"},
        headers={"Origin": "http://evil.example.com"},
    )
    assert bad_origin.status == 403
    assert (await bad_origin.json())["error"]["code"] == "invalid_origin"

    bad_fetch_site = await client.post(
        "/api/alerts",
        json={"name": "x"},
        headers={"Sec-Fetch-Site": "cross-site"},
    )
    assert bad_fetch_site.status == 403

    bad_method = await client.put("/api/health")
    assert bad_method.status == 405
    assert (await bad_method.json())["error"]["code"] == "method_not_allowed"

    missing = await client.get("/api/does-not-exist")
    assert missing.status == 404
    assert (await missing.json())["error"]["code"] == "not_found"


@pytest.mark.asyncio
async def test_websocket_origin_validation(client: TestClient[Any, Any]) -> None:
    resp = await client.get(
        "/api/stream?symbol=binance:BTCUSDT",
        headers={"Origin": "http://evil.example.com"},
    )
    assert resp.status == 403
    assert (await resp.json())["error"]["code"] == "invalid_origin"

    stock_resp = await client.get(
        "/api/stock-stream?symbol=NVDA",
        headers={"Origin": "https://attacker.local"},
    )
    assert stock_resp.status == 403

    # Non-WS GET on WS route fails cleanly BEFORE subscribing
    non_ws = await client.get("/api/stock-stream?symbol=NVDA")
    assert non_ws.status == 400
    assert (await non_ws.json())["error"]["code"] == "websocket_required"

    # Cross-site Sec-Fetch-Site rejected on WS route
    cross = await client.get(
        "/api/stock-stream?symbol=NVDA", headers={"Sec-Fetch-Site": "cross-site"}
    )
    assert cross.status == 403


def _pkg_version() -> str:
    pkg = Path(__file__).resolve().parents[1] / "package.json"
    return str(json.loads(pkg.read_text("utf-8"))["version"])


@pytest.mark.asyncio
async def test_health_and_alerts_crud_lifecycle(client: TestClient[Any, Any]) -> None:
    health = await client.get("/api/health")
    assert health.status == 200
    payload = await health.json()
    assert payload["engine"] == "Crocodile"
    assert payload["studioVersion"] == STUDIO_VERSION == _pkg_version()
    assert payload["lake"] is False

    created = await client.post(
        "/api/alerts",
        json={
            "name": "BTC cross",
            "symbol": "binance:BTCUSDT",
            "mode": "live",
            "interval": "1m",
            "repeat": False,
            "match": "all",
            "conditions": [{"field": "close", "operator": "cross-up", "target": 90000}],
        },
    )
    assert created.status == 201
    rule_id = (await created.json())["rule"]["id"]

    listed = await client.get("/api/alerts")
    assert listed.status == 200
    assert len((await listed.json())["rules"]) == 1

    toggled = await client.patch(f"/api/alerts/{rule_id}", json={"enabled": False})
    assert toggled.status == 200
    listed_after = await (await client.get("/api/alerts")).json()
    assert listed_after["rules"][0]["enabled"] is False

    deleted = await client.delete(f"/api/alerts/{rule_id}")
    assert deleted.status == 200
    assert (await (await client.get("/api/alerts")).json())["rules"] == []


@pytest.mark.asyncio
async def test_route_validation_and_mocked_market_endpoints(
    client: TestClient[Any, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    assert (await client.get("/api/bars?mode=bad&symbol=binance:BTCUSDT")).status == 400
    bad_iv = await client.get("/api/bars?mode=live&symbol=binance:BTCUSDT&interval=2m")
    assert bad_iv.status == 400
    assert (await client.get("/api/quote?mode=live&symbol=binance:BTCUSDT")).status == 400
    assert (await client.get("/api/depth?mode=lake&symbol=binance:BTCUSDT")).status == 400
    assert (await client.get("/api/orderflow?mode=lake&symbol=binance:BTCUSDT")).status == 400
    assert (await client.get("/api/flow?mode=stock&symbol=NVDA")).status == 400
    assert (await client.get("/api/archive?channel=not_a_channel")).status == 400
    assert (await client.post("/api/alerts", data="not-json")).status == 415

    market = client.app[server.MARKET]
    monkeypatch.setattr(
        market,
        "bars",
        AsyncMock(return_value={"symbol": "binance:BTCUSDT", "bars": []}),
    )
    ok_bars = await client.get("/api/bars?mode=live&symbol=binance:BTCUSDT&interval=1m")
    assert ok_bars.status == 200
    assert (await ok_bars.json())["symbol"] == "binance:BTCUSDT"

    archive = await client.get("/api/archive?channel=ohlcv")
    assert archive.status == 200
    assert (await archive.json())["rows"] == []


@pytest.mark.asyncio
async def test_websocket_streaming_routes_and_provider_routing(
    client: TestClient[Any, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    @asynccontextmanager
    async def fake_sub(*events: dict[str, Any]) -> AsyncIterator[asyncio.Queue[dict[str, Any]]]:
        q: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        for ev in events:
            await q.put(ev)
        yield q

    # Live stream forwards event and closes on provider_unavailable
    monkeypatch.setattr(
        client.app[server.LIVE],
        "subscribe",
        lambda *_a: fake_sub(
            {"type": "trade", "price": 100.0},
            {"type": "status", "reason": "provider_unavailable"},
        ),
    )
    async with client.ws_connect("/api/stream?symbol=binance:BTCUSDT&interval=1m") as ws:
        assert (await ws.receive_json())["price"] == 100.0
        assert (await ws.receive_json())["reason"] == "provider_unavailable"
        assert (await ws.receive()).type.name in ("CLOSE", "CLOSED")

    # Stock mode routes Yahoo explicitly when provider=yahoo
    monkeypatch.setattr(
        client.app[server.STOCK_STREAM],
        "subscribe",
        lambda sym: fake_sub(
            {"type": "tick", "symbol": sym, "price": 55.0}, {"reason": "provider_unavailable"}
        ),
    )
    async with client.ws_connect("/api/stream?mode=stock&symbol=THYAO@XIST&provider=yahoo") as ws:
        assert (await ws.receive_json())["price"] == 55.0

    # /api/stock-stream happy path
    async with client.ws_connect("/api/stock-stream?symbol=NVDA") as ws:
        assert (await ws.receive_json())["symbol"] == "NVDA"

    # Invalid interval on /api/stream
    bad_iv = await client.get("/api/stream?symbol=binance:BTCUSDT&interval=bad")
    assert bad_iv.status == 400


@pytest.mark.asyncio
async def test_strategy_flow_alerts_import_bist_errors_and_populated_archive(
    client: TestClient[Any, Any], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Strategy busy slot (429) and happy path
    gate = asyncio.Event()

    async def slow_strategy(*_a: object) -> dict[str, object]:
        await gate.wait()
        return {"ok": True}

    monkeypatch.setattr(server, "run_strategy", slow_strategy)
    req1 = asyncio.create_task(client.post("/api/strategy", json={"mode": "live"}))
    req2 = asyncio.create_task(client.post("/api/strategy", json={"mode": "live"}))
    await asyncio.sleep(0.02)
    req3 = await client.post("/api/strategy", json={"mode": "live"})
    assert req3.status == 429
    assert (await req3.json())["error"]["code"] == "test_busy"
    gate.set()
    assert (await req1).status == 200
    assert (await req2).status == 200

    # Alerts legacy import
    imp = await client.post(
        "/api/alerts/import",
        json={
            "rules": [
                {
                    "id": "22222222-2222-2222-2222-222222222222",
                    "symbol": "binance:BTCUSDT",
                    "price": 50000,
                    "direction": "up",
                }
            ]
        },
    )
    assert imp.status == 200

    # /api/symbols, /api/overview, /api/assets, /api/depth, /api/orderflow, /api/flow
    market = client.app[server.MARKET]
    monkeypatch.setattr(market, "symbols", AsyncMock(return_value={"symbols": []}))
    monkeypatch.setattr(market, "overview", AsyncMock(return_value={"rows": []}))
    monkeypatch.setattr(market, "depth", AsyncMock(return_value={"bids": [], "asks": []}))
    monkeypatch.setattr(market, "orderflow", AsyncMock(return_value={"trades": []}))
    monkeypatch.setattr(server, "asset_board", AsyncMock(return_value={"rows": []}))
    monkeypatch.setattr(server, "latest_archive_flow", AsyncMock(return_value={"tradeCount": 0}))
    monkeypatch.setattr(server, "historical_flow", AsyncMock(return_value={"tradeCount": 1}))

    assert (await client.get("/api/symbols?q=btc")).status == 200
    assert (await client.get("/api/overview")).status == 200
    assert (await client.get("/api/assets?kind=stock")).status == 200
    assert (await client.get("/api/depth?mode=live&symbol=binance:BTCUSDT")).status == 200
    assert (await client.get("/api/orderflow?mode=live&symbol=binance:BTCUSDT")).status == 200
    assert (await client.get("/api/flow?mode=lake&latest=1&symbol=binance:BTCUSDT")).status == 200
    assert (
        await client.get("/api/flow?mode=live&symbol=binance:BTCUSDT&start=0&end=60&bar_seconds=60")
    ).status == 200
    assert (
        await client.get(
            "/api/flow?mode=lake&latest=1&window=21600&bar_seconds=60&symbol=binance:BTCUSDT"
        )
    ).status == 400  # too_many_bars

    # BIST import validation & corrupt deflate stream
    assert (
        await client.post(
            "/api/volume-delta/import-bist?symbol=1BAD&filename=PP_GUNICIISLEM.M.202601.csv",
            data=b"x",
            headers={"Content-Type": "application/octet-stream"},
        )
    ).status == 400
    assert (
        await client.post(
            "/api/volume-delta/import-bist?symbol=THYAO&filename=PP_GUNICIISLEM.M.202699.csv",
            data=b"x",
            headers={"Content-Type": "application/octet-stream"},
        )
    ).status == 400

    # Corrupt deflate payload inside valid ZIP structure
    bad_zip = tmp_path / "corrupt.zip"
    with zipfile.ZipFile(bad_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("PP_GUNICIISLEM.M.202601.csv", b"A" * 500)
    raw = bytearray(bad_zip.read_bytes())
    raw[40] ^= 0xFF
    corrupt_resp = await client.post(
        "/api/volume-delta/import-bist?symbol=THYAO&filename=PP_GUNICIISLEM.M.202601.zip",
        data=bytes(raw),
        headers={"Content-Type": "application/octet-stream"},
    )
    assert corrupt_resp.status == 400
    assert (await corrupt_resp.json())["error"]["code"] == "invalid_bist_file"

    # Populated DuckDB archive converts 64-bit ns timestamps (including source_ts) to str
    data_dir = client.app[server.DATA_DIR]
    part = data_dir / "source=binance/channel=ohlcv/date=2026-11-20/bucket=0/part-0.parquet"
    part.parent.mkdir(parents=True)
    pl.DataFrame(
        {
            "source": ["binance"],
            "symbol": ["binance:BTCUSDT"],
            "local_ts": [1_795_132_800_000_000_000],
            "source_ts": [1_795_132_800_000_000_123],
            "open": [100.0],
        }
    ).write_parquet(part)
    arch = await client.get("/api/archive?channel=ohlcv&symbol=binance:BTCUSDT")
    assert arch.status == 200
    row = (await arch.json())["rows"][0]
    assert row["local_ts"] == "1795132800000000000"
    assert row["source_ts"] == "1795132800000000123"


def test_server_probe_existing_and_choose_port(monkeypatch: pytest.MonkeyPatch) -> None:
    class FakeResp:
        status = 200

        def __enter__(self) -> FakeResp:
            return self

        def __exit__(self, *_a: object) -> None:
            pass

        def read(self) -> bytes:
            return b'{"engine":"Crocodile"}'

    monkeypatch.setattr(
        urllib.request,
        "build_opener",
        lambda *_a: type("O", (), {"open": lambda *_a2, **_kw: FakeResp()})(),
    )
    assert server._probe_existing_studio("127.0.0.1", 8787) is True
    monkeypatch.setattr(
        urllib.request,
        "build_opener",
        lambda *_a: type(
            "O",
            (),
            {"open": lambda *_a2, **_kw: (_ for _ in ()).throw(urllib.error.URLError("down"))},
        )(),
    )
    assert server._probe_existing_studio("127.0.0.1", 8787) is False
    chosen = server._choose_port("127.0.0.1", 19300)
    assert 19300 <= chosen < 19333


def test_server_main_cli_paths(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    import sys
    import webbrowser

    from aiohttp import web

    opened: list[str] = []

    def fake_open(url: str) -> bool:
        opened.append(url)
        return True

    monkeypatch.setattr(server, "FROZEN", True)
    monkeypatch.setattr(server, "_probe_existing_studio", lambda *_a: True)
    monkeypatch.setattr(webbrowser, "open", fake_open)
    monkeypatch.setattr(sys, "argv", ["server.py", "--port", "8787"])
    server.main()
    assert opened == ["http://127.0.0.1:8787/"]
    assert "zaten calisiyor" in capsys.readouterr().out

    ran: list[dict[str, Any]] = []

    def fake_run_app(app: Any, *, host: str, port: int, print: Any) -> None:
        print("running")
        ran.append({"app": app, "host": host, "port": port})

    monkeypatch.setattr(server, "_probe_existing_studio", lambda *_a: False)
    monkeypatch.setattr(server, "_choose_port", lambda _h, p: p)
    monkeypatch.setattr(web, "run_app", fake_run_app)
    monkeypatch.setattr(
        sys, "argv", ["server.py", "--no-open", "--state-dir", str(tmp_path / "srv")]
    )
    server.main()
    assert len(ran) == 1
    assert "Panoptes" in capsys.readouterr().out

    monkeypatch.setattr(sys, "argv", ["server.py", "--port", "0"])
    with pytest.raises(SystemExit):
        server.main()


@pytest.mark.asyncio
async def test_server_missing_asset_and_delta_validation(
    client: TestClient[Any, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    assert (await client.get("/assets/missing.js")).status == 404
    assert (await client.get("/favicon.svg")).status == 200
    assert (await client.get("/api/volume-delta?symbol=THYAO@XIST&start=10&end=5")).status == 400
    assert (await client.get("/api/volume-delta?symbol=THYAO@XIST&interval=bad")).status == 400
    assert (await client.get("/api/bars?mode=live&symbol=binance:BTCUSDT&limit=9999")).status == 400
    assert (await client.get(f"/api/symbols?q={'a' * 65}")).status == 400
    assert (await client.post("/api/strategy", json={"mode": "live"})).status == 400
    assert (await client.post("/api/alerts", json={"name": ""})).status == 400

    # /api/bars?full=1 forwards full=True when before is omitted and False when before is set
    market = client.app[server.MARKET]
    bars_mock = AsyncMock(return_value={"symbol": "binance:BTCUSDT", "bars": []})
    monkeypatch.setattr(market, "bars", bars_mock)
    assert (
        await client.get("/api/bars?mode=live&symbol=binance:BTCUSDT&interval=1d&full=1")
    ).status == 200
    assert bars_mock.await_args is not None
    assert bars_mock.await_args.kwargs["full"] is True
    assert (
        await client.get(
            "/api/bars?mode=live&symbol=binance:BTCUSDT&interval=1d&before=1700000000&full=1"
        )
    ).status == 200
    assert bars_mock.await_args is not None
    assert bars_mock.await_args.kwargs["full"] is False

    # Pre-1970 start timestamp on /api/volume-delta is accepted cleanly (no 400)
    monkeypatch.setattr(
        server,
        "stock_volume_delta",
        AsyncMock(return_value={"symbol": "NVDA", "interval": "1d", "bars": []}),
    )
    pre_delta = await client.get(
        "/api/volume-delta?symbol=NVDA&interval=1d&start=-252374400&end=1700000000"
    )
    assert pre_delta.status == 200

    # /api/orderflow forwards interval and full for stocks, rejects unsupported intervals
    flow_mock = AsyncMock(
        return_value={
            "symbol": "NVDA",
            "interval": "1d",
            "full": True,
            "deltaBars": [],
            "trades": [],
            "rangeProfile": [],
        }
    )
    monkeypatch.setattr(server, "stock_orderflow", flow_mock)
    bad_flow = await client.get("/api/orderflow?mode=stock&symbol=NVDA&interval=4h")
    assert bad_flow.status == 400
    ok_flow = await client.get("/api/orderflow?mode=stock&symbol=NVDA&interval=1d&full=1")
    assert ok_flow.status == 200
    assert flow_mock.await_args is not None
    assert flow_mock.await_args.kwargs == {"interval": "1d", "full": True}

    # Gzip compression automatically enabled for JSON responses > 4096 bytes
    large_bars = [
        {
            "time": 1700000000 + i * 60,
            "open": 100.0,
            "high": 101.0,
            "low": 99.0,
            "close": 100.5,
            "volume": 10.0,
        }
        for i in range(120)
    ]
    monkeypatch.setattr(
        market, "bars", AsyncMock(return_value={"symbol": "binance:BTCUSDT", "bars": large_bars})
    )
    gz_resp = await client.get(
        "/api/bars?mode=live&symbol=binance:BTCUSDT&interval=1m",
        headers={"Accept-Encoding": "gzip"},
    )
    assert gz_resp.status == 200
    assert gz_resp.headers.get("Content-Encoding") == "gzip"
    assert len((await gz_resp.json())["bars"]) == 120
