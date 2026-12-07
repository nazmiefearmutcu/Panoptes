"""Native Windows desktop wrapper for Panoptes using Edge WebView2."""

# ruff: noqa: RUF001
from __future__ import annotations

import argparse
import asyncio
import ctypes
import hashlib
import logging
import os
import sys
import threading
import time
from logging.handlers import RotatingFileHandler
from pathlib import Path
from types import TracebackType
from typing import TYPE_CHECKING

from aiohttp import web

if TYPE_CHECKING:
    from . import server
else:
    if __package__:
        from . import server
    else:
        import server

log = logging.getLogger("crocodile.studio.desktop")
_ERROR_ACCESS_DENIED = 5
_ERROR_ALREADY_EXISTS = 183
_SW_RESTORE = 9


def _configure_logging(state_dir: Path, headless: bool) -> Path:
    """Set up rotating UTF-8 file logging (and console logging only when headless)."""
    state_dir.mkdir(parents=True, exist_ok=True)
    log_path = state_dir / "studio.log"
    handlers: list[logging.Handler] = [
        RotatingFileHandler(
            log_path,
            maxBytes=5 * 1024 * 1024,
            backupCount=3,
            encoding="utf-8",
        )
    ]
    if headless and sys.stderr is not None:
        handlers.append(logging.StreamHandler(sys.stderr))
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
        handlers=handlers,
        force=True,
    )
    return log_path


class _SingleInstanceLock:
    """Prevent multiple GUI instances from sharing the same state_dir on Windows."""

    def __init__(self, state_dir: Path) -> None:
        normalized = os.path.normcase(os.path.normpath(str(state_dir)))
        digest = hashlib.sha256(normalized.encode("utf-8")).hexdigest()[:16]
        self.name = f"Local\\CrocodileStudio-{digest}"
        self._handle: int | None = None

    def acquire(self) -> bool:
        if sys.platform != "win32":
            return True
        if self._handle is not None:
            return True
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.CreateMutexW.argtypes = [ctypes.c_void_p, ctypes.c_bool, ctypes.c_wchar_p]
        kernel32.CreateMutexW.restype = ctypes.c_void_p
        handle = kernel32.CreateMutexW(None, False, self.name)
        last_error = ctypes.get_last_error()
        if not handle:
            if last_error == _ERROR_ACCESS_DENIED:
                return False
            log.warning("CreateMutexW failed for %s (win32 error %s)", self.name, last_error)
            return True
        if last_error == _ERROR_ALREADY_EXISTS:
            kernel32.CloseHandle.argtypes = [ctypes.c_void_p]
            kernel32.CloseHandle.restype = ctypes.c_bool
            kernel32.CloseHandle(ctypes.c_void_p(handle))
            return False
        self._handle = int(handle)
        return True

    def release(self) -> None:
        if self._handle is not None and sys.platform == "win32":
            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            kernel32.CloseHandle.argtypes = [ctypes.c_void_p]
            kernel32.CloseHandle.restype = ctypes.c_bool
            kernel32.CloseHandle(ctypes.c_void_p(self._handle))
            self._handle = None

    def __enter__(self) -> _SingleInstanceLock:
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> None:
        self.release()


def _user32() -> ctypes.CDLL:
    if sys.platform != "win32":
        raise OSError("Windows window management requires user32.dll")
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    user32.FindWindowW.argtypes = [ctypes.c_wchar_p, ctypes.c_wchar_p]
    user32.FindWindowW.restype = ctypes.c_void_p
    user32.ShowWindow.argtypes = [ctypes.c_void_p, ctypes.c_int]
    user32.ShowWindow.restype = ctypes.c_bool
    user32.SetForegroundWindow.argtypes = [ctypes.c_void_p]
    user32.SetForegroundWindow.restype = ctypes.c_bool
    user32.MessageBoxW.argtypes = [
        ctypes.c_void_p,
        ctypes.c_wchar_p,
        ctypes.c_wchar_p,
        ctypes.c_uint,
    ]
    user32.MessageBoxW.restype = ctypes.c_int
    return user32


def _focus_existing_window(title: str = "Panoptes") -> bool:
    if sys.platform != "win32":
        return False
    user32 = _user32()
    hwnd = user32.FindWindowW(None, title)
    if not hwnd:
        return False
    user32.ShowWindow(hwnd, _SW_RESTORE)
    user32.SetForegroundWindow(hwnd)
    return True


class _BackgroundServer:
    """Runs the aiohttp Studio backend on a background daemon thread."""

    def __init__(
        self,
        port: int,
        data_dir: Path | None,
        dist: Path | None,
        state_dir: Path | None,
    ) -> None:
        self.port = port
        self.data_dir = data_dir
        self.dist = dist
        self.state_dir = state_dir
        self._ready = threading.Event()
        self._error: BaseException | None = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self._stop_event: asyncio.Event | None = None
        self._thread = threading.Thread(target=self._run, name="studio-server", daemon=True)

    def _run(self) -> None:
        loop = asyncio.new_event_loop()
        asyncio.set_event_loop(loop)
        self._loop = loop
        try:
            loop.run_until_complete(self._serve())
        except BaseException as exc:
            self._error = exc
            self._ready.set()
        finally:
            pending = [t for t in asyncio.all_tasks(loop) if not t.done()]
            for task in pending:
                task.cancel()
            if pending:
                loop.run_until_complete(asyncio.gather(*pending, return_exceptions=True))
            loop.close()

    async def _serve(self) -> None:
        self._stop_event = asyncio.Event()
        app = server.create_app(self.data_dir, self.dist, self.state_dir)
        runner = web.AppRunner(app, access_log=None)
        await runner.setup()
        try:
            site = web.TCPSite(runner, server.HOST, self.port)
            await site.start()
            log.info("Panoptes backend listening on http://%s:%s/", server.HOST, self.port)
            self._ready.set()
            await self._stop_event.wait()
        finally:
            await runner.cleanup()

    def start(self, timeout: float = 20.0) -> None:
        self._thread.start()
        if not self._ready.wait(timeout):
            self.stop()
            raise TimeoutError(f"Arka uc sunucusu {timeout:.0f} saniyede baslatilamadi.")
        if self._error is not None:
            raise self._error

    def stop(self, timeout: float = 5.0) -> None:
        if self._loop is not None and self._stop_event is not None and not self._loop.is_closed():
            try:
                self._loop.call_soon_threadsafe(self._stop_event.set)
            except RuntimeError:
                pass
        if self._thread.is_alive():
            self._thread.join(timeout=timeout)


def _show_error_box(message: str) -> None:
    if sys.platform == "win32":
        _user32().MessageBoxW(None, message, "Panoptes", 0x10)


def main() -> None:
    parser = argparse.ArgumentParser(description="Panoptes native desktop app")
    parser.add_argument("--port", type=int, default=server.DEFAULT_PORT)
    parser.add_argument("--data-dir", type=Path)
    parser.add_argument("--dist", type=Path)
    parser.add_argument("--state-dir", type=Path)
    parser.add_argument("--headless", action="store_true")
    parser.add_argument("--debug", action="store_true")
    args = parser.parse_args()
    if not 1 <= args.port <= 65535:
        parser.error("--port 1 ile 65535 arasında olmalı.")

    state_dir = (args.state_dir or server.DEFAULT_STATE_DIR).expanduser().resolve()
    log_path: Path | None = None

    try:
        if args.headless:
            log_path = _configure_logging(state_dir, True)
            port = server._choose_port(server.HOST, args.port)
            url = f"http://{server.HOST}:{port}/"
            backend = _BackgroundServer(port, args.data_dir, args.dist, state_dir)
            backend.start()
            log.info("Headless mode started at %s", url)
            if sys.stdout is not None:
                print(f"Panoptes headless server: {url}", flush=True)
            try:
                while True:
                    time.sleep(0.5)
            except KeyboardInterrupt:
                pass
            finally:
                backend.stop()
            return

        with _SingleInstanceLock(state_dir) as lock:
            if not lock.acquire():
                if not _focus_existing_window("Panoptes"):
                    _focus_existing_window("Crocodile Studio")
                return

            log_path = _configure_logging(state_dir, False)
            port = server._choose_port(server.HOST, args.port)
            url = f"http://{server.HOST}:{port}/"
            backend = _BackgroundServer(port, args.data_dir, args.dist, state_dir)

            import webview

            webview_storage = (state_dir / "webview2").resolve()
            webview_storage.mkdir(parents=True, exist_ok=True)
            webview.settings["ALLOW_DOWNLOADS"] = True
            webview.settings["OPEN_EXTERNAL_LINKS_IN_BROWSER"] = True

            backend.start()
            try:
                icon_path = server.BUNDLE_ROOT / "studio" / "public" / "favicon.ico"
                webview.create_window(
                    title="Panoptes",
                    url=url,
                    width=1440,
                    height=900,
                    min_size=(1024, 680),
                    background_color="#0b1522",
                    resizable=True,
                    text_select=True,
                )
                webview.start(
                    gui="edgechromium",
                    private_mode=False,
                    storage_path=str(webview_storage),
                    debug=args.debug,
                    icon=str(icon_path) if icon_path.exists() else None,
                )
            finally:
                backend.stop()
    except Exception as exc:
        log.exception("Panoptes baslatilamadi: %s", exc)
        if server.FROZEN and not args.headless:
            detail = f"\n\nDetaylar: {log_path}" if log_path is not None else ""
            _show_error_box(f"Panoptes baslatilamadi:\n{exc}{detail}")
        raise


if __name__ == "__main__":
    main()
