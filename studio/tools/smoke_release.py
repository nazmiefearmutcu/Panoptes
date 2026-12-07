"""Check an installed Studio package and preserve a disposable alert across restart."""

from __future__ import annotations

import argparse
import json
import os
import socket
import subprocess
import sys
import tempfile
import time
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import TYPE_CHECKING
from urllib.error import URLError
from urllib.request import ProxyHandler, Request, build_opener
from zipfile import ZipFile

if TYPE_CHECKING:
    from .package_release import release_prefix, verify_release
else:
    if __package__:
        from .package_release import release_prefix, verify_release
    else:
        from package_release import release_prefix, verify_release

HTTP = build_opener(ProxyHandler({}))
RULE = {
    "name": "Isolated package smoke",
    "symbol": "binance:BTCUSDT",
    "mode": "lake",
    "interval": "1m",
    "repeat": False,
    "match": "all",
    "conditions": [{"field": "close", "operator": "cross-up", "target": 100}],
}


def http(
    origin: str, path: str, method: str = "GET", body: dict[str, object] | None = None
) -> bytes:
    payload = json.dumps(body).encode() if body is not None else None
    request = Request(origin + path, data=payload, method=method)
    if payload is not None:
        request.add_header("Content-Type", "application/json")
        request.add_header("Origin", origin)
    with HTTP.open(request, timeout=3) as response:
        return bytes(response.read())


@contextmanager
def server(project: Path, state: Path, data: Path) -> Iterator[str]:
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
    origin = f"http://127.0.0.1:{port}"
    env = {
        name: value
        for name, value in os.environ.items()
        if not name.upper().startswith(("ALPACA_", "BINANCE_", "CROCODILE_", "FINNHUB_"))
    }
    env["PYTHONPATH"] = str(project / "src")
    with (
        tempfile.TemporaryFile() as log,
        subprocess.Popen(
            [
                sys.executable,
                "studio/server.py",
                "--port",
                str(port),
                "--state-dir",
                str(state),
                "--data-dir",
                str(data),
            ],
            cwd=project,
            stdout=log,
            stderr=subprocess.STDOUT,
            env=env,
        ) as process,
    ):
        try:
            limit = time.monotonic() + 15
            while time.monotonic() < limit and process.poll() is None:
                try:
                    health = json.loads(http(origin, "/api/health"))
                except URLError:
                    time.sleep(0.08)
                    continue
                if (
                    health["engine"] != "Crocodile"
                    or health["equityLive"] is not None
                    or not isinstance(health.get("version"), str)
                ):
                    raise RuntimeError("Unexpected isolated package health")
                break
            else:
                log.seek(0)
                raise RuntimeError("Studio did not start:\n" + log.read().decode(errors="replace"))
            yield origin
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()


def smoke(archive: Path, legacy: Path | None) -> dict[str, object]:
    manifest = verify_release(archive)
    with tempfile.TemporaryDirectory(prefix="studio-release-smoke-") as directory:
        work = Path(directory)
        state = work / "state"
        data = work / "data"
        data.mkdir()
        with ZipFile(archive) as release:
            current = work / release_prefix(release).removesuffix("/")
            release.extractall(work)
        with server(legacy or current, state, data) as origin:
            created = json.loads(http(origin, "/api/alerts", "POST", RULE))["rule"]
            http(origin, f"/api/alerts/{created['id']}", "PATCH", {"enabled": False})
            saved = json.loads(http(origin, "/api/alerts"))["rules"]
        with server(current, state, data) as origin:
            html = http(origin, "/")
            if not any(title in html for title in (b"Panoptes", b"Crocodile Studio")):
                raise RuntimeError("Packaged HTML did not load")
            verified_assets = 0
            for path in manifest["sha256"]:
                if path.startswith("studio/dist/assets/"):
                    served = http(origin, path.removeprefix("studio/dist"))
                    if served != (current / path).read_bytes():
                        raise RuntimeError(f"Packaged asset differs from HTTP: {path}")
                    verified_assets += 1
            restored = json.loads(http(origin, "/api/alerts"))["rules"]
            if len(saved) != 1 or saved != restored or restored[0]["enabled"]:
                raise RuntimeError("The saved alert did not survive restart")
            if not (state / "alerts.sqlite3").is_file() or (current / "studio-data").exists():
                raise RuntimeError("Unexpected Studio state path")
    return {"version": manifest["studioVersion"], "assets": verified_assets, "alertsRestored": 1}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument(
        "--legacy-root", type=Path, help="Seed the test state with this earlier build"
    )
    args = parser.parse_args()
    legacy_root = args.legacy_root.resolve(strict=True) if args.legacy_root else None
    print(json.dumps(smoke(args.archive, legacy_root)))
