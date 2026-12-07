from __future__ import annotations

import importlib.util
import os
from datetime import datetime, timezone
from pathlib import Path


_SERVER_PATH = Path(__file__).with_name("ac_logs_server.py")
_SPEC = importlib.util.spec_from_file_location("ac_logs_server", _SERVER_PATH)
assert _SPEC is not None and _SPEC.loader is not None
server = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(server)


def test_startup_counts_today_bytes_and_keeps_total_directory_usage(
    monkeypatch, tmp_path: Path,
) -> None:
    day_start = datetime(2026, 11, 25, 16, tzinfo=timezone.utc).timestamp()
    today = tmp_path / "today.json"
    yesterday = tmp_path / "yesterday.json"
    today.write_bytes(b"today")
    yesterday.write_bytes(b"yesterday")
    os.utime(today, (day_start + 1, day_start + 1))
    os.utime(yesterday, (day_start - 1, day_start - 1))

    class FakeThread:
        def __init__(self, *, target, daemon):
            self.target = target
            self.daemon = daemon

        def start(self) -> None:
            pass

    class FakeServer:
        def serve_forever(self) -> None:
            pass

    monkeypatch.setattr(server, "INCOMING_DIR", str(tmp_path))
    monkeypatch.setattr(server, "TOKEN", "test-token")
    monkeypatch.setattr(server.time, "time", lambda: day_start + 2)
    monkeypatch.setattr(server.threading, "Thread", FakeThread)
    monkeypatch.setattr(server, "ThreadingHTTPServer", lambda *_args: FakeServer())

    server.main()

    assert server._daily_key == "20261126"
    assert server._daily_bytes == len(b"today")
    assert server.dir_size(str(tmp_path)) == len(b"today") + len(b"yesterday")
