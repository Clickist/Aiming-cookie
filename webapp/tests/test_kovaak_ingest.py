import logging
import os
import time
from pathlib import Path

import pytest

from webapp.backend.kovaak_ingest import (
    KovaaKDirectoryWatcher,
    NonRetryableIngestionError,
    is_performance_path,
    is_stats_path,
    normalize_kovaak_stem,
)


def test_supported_paths_and_stem_pairing():
    assert is_stats_path("1wall Stats.csv")
    assert is_stats_path("legacy.stats")
    assert not is_stats_path("notes.csv")
    assert is_performance_path("1wall Performance.perf")
    assert not is_performance_path("1wall.csv")
    assert normalize_kovaak_stem("1wall 6targets - Challenge - 2026 Stats.csv") == (
        "1wall 6targets - challenge - 2026"
    )
    assert normalize_kovaak_stem("1wall 6targets - Challenge - 2026 Performance.perf") == (
        "1wall 6targets - challenge - 2026"
    )


def test_watcher_waits_for_stable_file_and_deduplicates(tmp_path: Path):
    events = []
    watcher = KovaaKDirectoryWatcher(tmp_path, events.append, stable_scans=2)
    stats = tmp_path / "1wall Stats.csv"
    stats.write_text("first", encoding="utf-8")

    assert watcher.scan_once() == []
    first = watcher.scan_once()
    assert len(first) == 1
    assert first[0].stats_path == stats
    assert first[0].performance_path is None
    assert watcher.scan_once() == []
    assert events == first


def test_watcher_pairs_later_performance_file(tmp_path: Path):
    events = []
    watcher = KovaaKDirectoryWatcher(tmp_path, events.append, stable_scans=1)
    stats = tmp_path / "1wall Stats.csv"
    perf = tmp_path / "1wall Performance.perf"
    stats.write_text("stats", encoding="utf-8")
    assert len(watcher.scan_once()) == 1

    perf.write_bytes(b"perf")
    paired = watcher.scan_once()
    assert len(paired) == 1
    assert paired[0].stats_path == stats
    assert paired[0].performance_path == perf
    assert watcher.scan_once() == []


def test_watcher_reemits_same_path_when_observed_revision_changes(tmp_path: Path):
    events = []
    watcher = KovaaKDirectoryWatcher(tmp_path, events.append, stable_scans=1)
    stats = tmp_path / "1wall Stats.csv"
    stats.write_text("first", encoding="utf-8")

    assert len(watcher.scan_once()) == 1
    stats.write_text("second revision", encoding="utf-8")

    changed = watcher.scan_once()
    assert len(changed) == 1
    assert changed[0].stats_path == stats
    assert len(events) == 2


def test_watcher_only_emits_latest_fifty_supported_files_in_frozen_order(tmp_path: Path):
    events = []
    watcher = KovaaKDirectoryWatcher(
        tmp_path,
        events.append,
        stable_scans=1,
        candidate_limit=50,
    )
    newest_mtime = time.time_ns()
    expected_names = set()
    for index in range(49):
        path = tmp_path / f"new-{index:02d}.stats"
        path.write_text(str(index), encoding="utf-8")
        os.utime(path, ns=(newest_mtime - index, newest_mtime - index))
        expected_names.add(path.name)

    boundary_paths = [
        tmp_path / "Alpha.stats",
        tmp_path / "beta.stats",
        tmp_path / "Zulu.stats",
    ]
    for path in boundary_paths:
        path.write_text(path.name, encoding="utf-8")
        os.utime(path, ns=(newest_mtime - 1_000, newest_mtime - 1_000))
    expected_names.add("Alpha.stats")
    unsupported = tmp_path / "newest-but-unsupported.txt"
    unsupported.write_text("ignored", encoding="utf-8")
    os.utime(unsupported, ns=(newest_mtime + 1_000, newest_mtime + 1_000))

    discoveries = watcher.scan_once()
    emitted_names = {item.stats_path.name for item in discoveries if item.stats_path}

    assert len(discoveries) == 50
    assert emitted_names == expected_names
    assert {item.stats_path.name for item in events if item.stats_path} == expected_names
    assert boundary_paths[1].exists()
    assert boundary_paths[2].exists()


def test_watcher_emits_outside_window_file_after_new_revision_enters_window(tmp_path: Path):
    events = []
    watcher = KovaaKDirectoryWatcher(
        tmp_path,
        events.append,
        stable_scans=1,
        candidate_limit=50,
    )
    newest_mtime = time.time_ns()
    paths = []
    for index in range(51):
        path = tmp_path / f"scenario-{index:02d}.stats"
        path.write_text(str(index), encoding="utf-8")
        os.utime(path, ns=(newest_mtime - index, newest_mtime - index))
        paths.append(path)

    first = watcher.scan_once()
    outside = paths[-1]
    assert len(first) == 50
    assert all(item.stats_path != outside for item in first)
    assert outside.exists()

    outside.write_text("new revision", encoding="utf-8")
    os.utime(outside, ns=(newest_mtime + 1_000, newest_mtime + 1_000))
    changed = watcher.scan_once()

    assert len(changed) == 1
    assert changed[0].stats_path == outside
    assert watcher.scan_once() == []
    assert outside.exists()


def test_watcher_retries_when_callback_raises_after_file_is_stable(tmp_path: Path):
    attempts = []

    def fail_once(discovery):
        attempts.append(discovery)
        if len(attempts) == 1:
            raise RuntimeError("transient ingestion failure")

    watcher = KovaaKDirectoryWatcher(tmp_path, fail_once, stable_scans=1)
    (tmp_path / "1wall Stats.csv").write_text("stats", encoding="utf-8")

    assert watcher.scan_once() == []
    retried = watcher.scan_once()

    assert len(attempts) == 2
    assert len(retried) == 1
    assert watcher.scan_once() == []


def test_watcher_retries_after_async_callback_future_fails(tmp_path: Path):
    from concurrent.futures import Future

    futures = []

    def ingest_later(_discovery):
        future = Future()
        futures.append(future)
        return future

    watcher = KovaaKDirectoryWatcher(tmp_path, ingest_later, stable_scans=1)
    (tmp_path / "1wall Stats.csv").write_text("stats", encoding="utf-8")

    first = watcher.scan_once()
    assert len(first) == 1
    assert watcher.scan_once() == []

    futures[0].set_exception(RuntimeError("async ingestion failure"))
    retried = watcher.scan_once()

    assert len(futures) == 2
    assert retried == first
    futures[1].set_result(None)
    assert watcher.scan_once() == []


def test_watcher_keeps_retrying_during_retention_window(
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
):
    attempts = []

    def always_fail(discovery):
        attempts.append(discovery)
        raise RuntimeError("deterministic ingestion failure")

    watcher = KovaaKDirectoryWatcher(tmp_path, always_fail, stable_scans=1)
    (tmp_path / "1wall Stats.csv").write_text("stats", encoding="utf-8")
    caplog.set_level(logging.WARNING, logger="webapp.backend.kovaak_ingest")

    for _ in range(8):
        watcher.scan_once()

    assert len(attempts) == 8
    assert not [record for record in caplog.records if "gave up" in record.getMessage()]

    emitted = []
    watcher.callback = emitted.append
    (tmp_path / "2wall Stats.csv").write_text("stats-2", encoding="utf-8")

    discoveries = watcher.scan_once()

    # 2wall is new and succeeds; 1wall remains inside its retention window.
    assert {item.stats_path for item in discoveries} == {tmp_path / "1wall Stats.csv", tmp_path / "2wall Stats.csv"}
    assert len(attempts) == 8


def test_watcher_expected_os_error_retries_without_traceback(
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
):
    def busy(discovery):
        raise OSError("file is locked")

    watcher = KovaaKDirectoryWatcher(tmp_path, busy, stable_scans=1)
    (tmp_path / "3wall Stats.csv").write_text("stats", encoding="utf-8")
    caplog.set_level(logging.WARNING, logger="webapp.backend.kovaak_ingest")

    watcher.scan_once()

    retrying = [
        record for record in caplog.records
        if "retrying" in record.getMessage()
    ]
    assert retrying
    # OSError 属预期 IO 抖动，单行 warning 即可，避免重试窗口内每轮刷堆栈。
    assert all(record.exc_info is None for record in retrying)


def test_watcher_stops_retrying_when_retry_window_expires(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    from webapp.backend import kovaak_ingest

    attempts = []

    def always_fail(_discovery):
        attempts.append(1)
        raise RuntimeError("still failing")

    monkeypatch.setattr(kovaak_ingest, "_RETRY_WINDOW_SECONDS", 0.0)
    watcher = KovaaKDirectoryWatcher(tmp_path, always_fail, stable_scans=1)
    (tmp_path / "1wall Stats.csv").write_text("stats", encoding="utf-8")

    watcher.scan_once()
    watcher.scan_once()

    assert len(attempts) == 1


def test_watcher_expected_async_state_logs_without_traceback(
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
):
    from concurrent.futures import Future

    future = Future()
    watcher = KovaaKDirectoryWatcher(
        tmp_path,
        lambda _discovery: future,
        stable_scans=1,
    )
    (tmp_path / "1wall Stats.csv").write_text("stats", encoding="utf-8")
    caplog.set_level(logging.INFO, logger="webapp.backend.kovaak_ingest")

    assert len(watcher.scan_once()) == 1
    future.set_exception(NonRetryableIngestionError(
        "waiting_for_sources", code="waiting_for_sources",
    ))

    records = [
        record for record in caplog.records
        if "KovaaK ingestion" in record.getMessage()
    ]
    assert len(records) == 1
    assert records[0].levelno == logging.INFO
    assert records[0].exc_info is None
    assert watcher.scan_once() == []


def test_desktop_ingestion_bridge_returns_future_to_watcher(tmp_path: Path, monkeypatch):
    import asyncio
    from concurrent.futures import Future

    from webapp.backend import desktop_runtime

    future = Future()
    monkeypatch.setattr(desktop_runtime.config, "KOVAAK_STATS_DIR", tmp_path)
    monkeypatch.setattr(desktop_runtime.config, "KOVAAK_PERFORMANCE_DIR", None)
    monkeypatch.setattr(desktop_runtime.config, "KOVAAK_STATS_DIRS", [tmp_path])
    monkeypatch.setattr(desktop_runtime.config, "KOVAAK_PERFORMANCE_DIRS", [])

    class FakeFinalizer:
        async def finalize(self, _discovery):
            return {}

    def fake_run_coroutine_threadsafe(coroutine, _loop):
        coroutine.close()
        return future

    monkeypatch.setattr(
        asyncio,
        "run_coroutine_threadsafe",
        fake_run_coroutine_threadsafe,
    )

    loop = asyncio.new_event_loop()
    try:
        service = desktop_runtime.create_kovaak_ingestion_service(loop, FakeFinalizer())
        watcher = service._watchers[0]
        stats = tmp_path / "1wall Stats.csv"
        stats.write_text("stats", encoding="utf-8")

        assert watcher.scan_once() == []
        assert len(watcher.scan_once()) == 1
        future.set_exception(RuntimeError("async ingestion failure"))
        assert len(watcher.scan_once()) == 1
    finally:
        loop.close()


def test_desktop_ingestion_service_wires_frozen_candidate_limit(tmp_path: Path, monkeypatch):
    import asyncio

    from webapp.backend import desktop_runtime

    captured = {}

    class FakeIngestionService:
        def __init__(self, **kwargs):
            captured.update(kwargs)

    monkeypatch.setattr(desktop_runtime.config, "KOVAAK_STATS_DIR", tmp_path / "stats")
    monkeypatch.setattr(
        desktop_runtime.config,
        "KOVAAK_PERFORMANCE_DIR",
        tmp_path / "performances",
    )
    monkeypatch.setattr(
        desktop_runtime.kovaak_ingest,
        "KovaaKIngestionService",
        FakeIngestionService,
    )

    loop = asyncio.new_event_loop()
    try:
        desktop_runtime.create_kovaak_ingestion_service(loop, object())
    finally:
        loop.close()

    assert captured["candidate_limit"] == 50


def test_watcher_does_not_retry_non_retryable_identity_conflict(tmp_path: Path):
    from concurrent.futures import Future

    future = Future()
    watcher = KovaaKDirectoryWatcher(tmp_path, lambda _item: future, stable_scans=1)
    stats = tmp_path / "1wall Stats.csv"
    stats.write_text("stats", encoding="utf-8")

    assert len(watcher.scan_once()) == 1
    future.set_exception(NonRetryableIngestionError("pairing_conflict"))
    assert watcher.scan_once() == []


@pytest.mark.asyncio
async def test_runtime_reconciles_traces_before_starting_ingestion(monkeypatch):
    import asyncio

    from webapp.backend import desktop_runtime

    events: list[str] = []
    stop = asyncio.Event()

    class FakeServer:
        should_exit = False
        started = True
        servers = [type("Bound", (), {"sockets": [type("Socket", (), {
            "getsockname": lambda self: ("127.0.0.1", 43127),
        })()]})()]

        async def serve(self):
            while not self.should_exit:
                await asyncio.sleep(0)

    class FakeIngestionService:
        def start(self):
            events.append("ingestion-start")
            stop.set()

        def stop(self):
            events.append("ingestion-stop")

    async def fake_worker(worker_stop):
        await worker_stop.wait()

    async def fake_reconcile(_data_root):
        events.append("reconcile")
        return {"attached": 0, "unavailable": 0, "quarantined": 0}

    def fake_print(*_args, **_kwargs):
        events.append("ready")

    monkeypatch.setattr(desktop_runtime, "create_server", lambda _port: FakeServer())
    monkeypatch.setattr(desktop_runtime, "run_worker", fake_worker)
    monkeypatch.setattr(
        desktop_runtime, "create_kovaak_ingestion_service",
        lambda _loop, _finalizer, _finalizer_futures: FakeIngestionService(),
    )
    monkeypatch.setattr(
        desktop_runtime.kovaak_run_store,
        "reconcile_mouse_traces",
        fake_reconcile,
    )
    monkeypatch.setattr("builtins.print", fake_print)

    await asyncio.wait_for(desktop_runtime.run_runtime(stop_event=stop), timeout=1)

    assert events[:3] == ["ready", "reconcile", "ingestion-start"]
