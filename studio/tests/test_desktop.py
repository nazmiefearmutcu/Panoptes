"""Tests for desktop logging rotation, single-instance lock, and background server."""

from __future__ import annotations

import ctypes
import json
import logging
import sys
import time
import types
import urllib.error
import urllib.request
from logging.handlers import RotatingFileHandler
from pathlib import Path
from typing import Any

import pytest
from studio import desktop
from studio import server as studio_server


def test_configure_logging_uses_rotating_file_handler(tmp_path: Path) -> None:
    state = tmp_path / "state"
    log_path = desktop._configure_logging(state, headless=False)
    assert log_path == state / "studio.log"
    handlers = logging.getLogger().handlers
    rotating = [h for h in handlers if isinstance(h, RotatingFileHandler)]
    assert len(rotating) == 1
    assert rotating[0].maxBytes == 5 * 1024 * 1024
    assert rotating[0].backupCount == 3
    for h in handlers:
        h.close()
    logging.getLogger().handlers.clear()


def test_single_instance_lock_blocks_second_acquire_same_state(tmp_path: Path) -> None:
    s1 = tmp_path / "state-a"
    s2 = tmp_path / "state-b"
    lock1 = desktop._SingleInstanceLock(s1)
    lock2 = desktop._SingleInstanceLock(s1)
    lock_other = desktop._SingleInstanceLock(s2)

    assert lock1.acquire() is True
    try:
        if sys.platform == "win32":
            assert lock2.acquire() is False
        assert lock_other.acquire() is True
        lock_other.release()
    finally:
        lock1.release()

    # Re-acquiring after release succeeds
    assert lock2.acquire() is True
    lock2.release()


def test_background_server_starts_serves_health_and_stops(tmp_path: Path) -> None:
    port = studio_server._choose_port(studio_server.HOST, 18900)
    backend = desktop._BackgroundServer(
        port=port,
        data_dir=tmp_path / "data",
        dist=tmp_path / "dist",
        state_dir=tmp_path / "state",
    )
    backend.start(timeout=10.0)
    try:
        url = f"http://{studio_server.HOST}:{port}/api/health"
        with urllib.request.urlopen(url, timeout=3) as r:
            assert r.status == 200
            body = r.read().decode("utf-8")
            assert json.loads(body)["engine"] == "Crocodile"
    finally:
        backend.stop(timeout=5.0)
        # Idempotent stop after shutdown should not raise
        backend.stop(timeout=1.0)


def test_background_server_error_and_timeout_stop(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def boom(*_args: object, **_kwargs: object) -> object:
        raise OSError("bind failed")

    monkeypatch.setattr(studio_server, "create_app", boom)
    bad = desktop._BackgroundServer(18911, tmp_path, tmp_path, tmp_path)
    with pytest.raises(OSError, match="bind failed"):
        bad.start(timeout=5.0)

    # Timeout path stops the worker thread cleanly
    slow = desktop._BackgroundServer(18912, tmp_path, tmp_path, tmp_path)
    stopped = False

    def fake_start_thread() -> None:
        pass

    def nonlocal_stop() -> None:
        nonlocal stopped
        stopped = True

    monkeypatch.setattr(slow._thread, "start", fake_start_thread)
    monkeypatch.setattr(slow, "stop", nonlocal_stop)

    with pytest.raises(TimeoutError):
        slow.start(timeout=0.01)
    assert stopped is True


def test_lock_normalization_access_denied_and_focus_mock(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    lock_a = desktop._SingleInstanceLock(Path(r"C:\Temp\Crocodile\State"))
    lock_b = desktop._SingleInstanceLock(Path("c:/temp/crocodile/state/"))
    if sys.platform == "win32":
        assert lock_a.name == lock_b.name

    calls: list[tuple[object, ...]] = []

    class FakeFn:
        def __init__(self, name: str, ret: Any) -> None:
            self._name = name
            self._ret = ret
            self.argtypes: list[object] = []
            self.restype: object = None

        def __call__(self, *args: object) -> Any:
            calls.append((self._name, *args))
            return self._ret

    class FakeKernel32:
        def __init__(self) -> None:
            self.CreateMutexW = FakeFn("CreateMutexW", 0)

    class FakeUser32:
        def __init__(self) -> None:
            self.FindWindowW = FakeFn("FindWindowW", 1234)
            self.ShowWindow = FakeFn("ShowWindow", True)
            self.SetForegroundWindow = FakeFn("SetForegroundWindow", True)
            self.MessageBoxW = FakeFn("MessageBoxW", 1)

    monkeypatch.setattr(sys, "platform", "win32")
    monkeypatch.setattr(
        ctypes,
        "WinDLL",
        lambda name, use_last_error=True: FakeKernel32() if name == "kernel32" else FakeUser32(),
        raising=False,
    )
    monkeypatch.setattr(
        ctypes, "get_last_error", lambda: desktop._ERROR_ACCESS_DENIED, raising=False
    )
    assert lock_a.acquire() is False
    assert desktop._focus_existing_window("Panoptes") is True
    desktop._show_error_box("test err")
    assert any(c[0] == "SetForegroundWindow" and c[1] == 1234 for c in calls)
    assert any(c[0] == "MessageBoxW" for c in calls)


def test_desktop_main_cli_headless_collision_and_gui_lifecycle(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    # Invalid port -> SystemExit(2)
    monkeypatch.setattr(sys, "argv", ["desktop.py", "--port", "0"])
    with pytest.raises(SystemExit):
        desktop.main()

    # Headless lifecycle with KeyboardInterrupt
    stops: list[bool] = []

    class FakeBackend:
        def __init__(self, *_a: object) -> None:
            pass

        def start(self) -> None:
            pass

        def stop(self) -> None:
            stops.append(True)

    monkeypatch.setattr(desktop, "_BackgroundServer", FakeBackend)
    monkeypatch.setattr(studio_server, "_choose_port", lambda _h, p: p)
    monkeypatch.setattr(time, "sleep", lambda _s: (_ for _ in ()).throw(KeyboardInterrupt()))
    monkeypatch.setattr(
        sys, "argv", ["desktop.py", "--headless", "--state-dir", str(tmp_path / "h")]
    )
    desktop.main()
    for h in logging.getLogger().handlers:
        h.close()
    logging.getLogger().handlers.clear()
    assert stops == [True]
    assert "http://127.0.0.1:8787/" in capsys.readouterr().out

    # GUI collision must NOT configure logging or open studio.log
    log_calls: list[Path] = []
    focused: list[str] = []

    def fake_configure_logging(state_dir: Path, _headless: bool) -> Path:
        log_calls.append(state_dir)
        return state_dir / "studio.log"

    def fake_focus(title: str = "Panoptes") -> bool:
        focused.append(title)
        return True

    monkeypatch.setattr(desktop, "_configure_logging", fake_configure_logging)
    monkeypatch.setattr(desktop, "_focus_existing_window", fake_focus)

    class BusyLock:
        def __init__(self, _state_dir: Path) -> None:
            pass

        def __enter__(self) -> BusyLock:
            return self

        def __exit__(self, *_a: object) -> None:
            pass

        def acquire(self) -> bool:
            return False

    monkeypatch.setattr(desktop, "_SingleInstanceLock", BusyLock)
    monkeypatch.setattr(sys, "argv", ["desktop.py", "--state-dir", str(tmp_path / "busy")])
    desktop.main()
    assert log_calls == []
    assert focused == ["Panoptes"]

    # Mocked GUI launch invokes webview and stops backend cleanly
    class ReadyLock(BusyLock):
        def acquire(self) -> bool:
            return True

    started_wv: list[dict[str, object]] = []
    fake_webview = types.SimpleNamespace(
        settings={},
        create_window=lambda **kw: started_wv.append({"create": kw}),
        start=lambda **kw: started_wv.append({"start": kw}),
    )
    monkeypatch.setitem(sys.modules, "webview", fake_webview)
    monkeypatch.setattr(desktop, "_SingleInstanceLock", ReadyLock)
    stops.clear()
    monkeypatch.setattr(sys, "argv", ["desktop.py", "--state-dir", str(tmp_path / "gui")])
    desktop.main()
    assert len(started_wv) == 2
    assert stops == [True]

    # Frozen startup failure triggers _show_error_box and re-raises
    boxes: list[str] = []
    monkeypatch.setattr(studio_server, "FROZEN", True)
    monkeypatch.setattr(desktop, "_show_error_box", lambda msg: boxes.append(msg))
    monkeypatch.setattr(
        studio_server, "_choose_port", lambda *_a: (_ for _ in ()).throw(RuntimeError("no port"))
    )
    with pytest.raises(RuntimeError, match="no port"):
        desktop.main()
    assert any("no port" in b for b in boxes)
