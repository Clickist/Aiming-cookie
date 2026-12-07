"""加载慢专项（工作流 A/B/C）的记账、缓存与解耦合同测试。

- A：run 存储台账（storage_ledger）持久化、legacy 自愈、外部删除兜底重算；
  incomplete 列表改用 stat 身份并跳过 meta.json。
- B：meta.json / sessions 轻缓存的指纹校验与单文件重读。
- C：capture-status 1s 轮询与全量 session 解析解耦。
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
import time
from types import SimpleNamespace

import pytest
from httpx import ASGITransport, AsyncClient

from webapp.backend import config, file_store, kovaak_run_store, queue
import webapp.backend.routes as routes_mod
from webapp.backend.app import app
from webapp.backend.schemas import IncompleteCaptureItemOut

TEST_WORKER = "ledger-worker"


def _write_video_bundle(video_path, *, run_id: int, contents: bytes = b"run-owned-mp4"):
    receipt = {
        "version": "capture_receipt.v1",
        "requestDigest": "a" * 64,
        "requestId": "request-1",
        "runId": run_id,
        "captureSessionId": "session-1",
        "startEpochMs": 1_000,
        "endEpochMs": 2_000,
        "replay": {
            "requestedStart100ns": 20_000_000,
            "requestedEnd100ns": 30_000_000,
            "decodeStart100ns": 19_000_000,
            "visibleDuration100ns": 10_000_000,
            "decodePreroll100ns": 1_000_000,
            "packetCount": 60,
            "encodedBytes": len(contents),
            "reencodedFrames": 0,
            "captureClock": {
                "utcEpochMs": 1_000,
                "qpcNs": 2_000_000_000,
                "clockSource": "utc_epoch_ms+qpc+wgc_system_relative_time",
                "timebaseVersion": "time_alignment.v2",
            },
        },
        "file": {
            "size": len(contents),
            "digest": hashlib.sha256(contents).hexdigest(),
        },
    }
    receipt_path = video_path.with_name(f"{video_path.stem}.receipt.json")
    receipt_path.write_text(json.dumps(receipt, separators=(",", ":")), encoding="utf-8")
    return receipt_path


async def _seed_run_with_evidence(owner_id: str = "u1") -> dict:
    """One run with an attached Raw trace, an attached video and one leftover
    partial artifact — the full storage-bucket matrix."""
    run = await kovaak_run_store.upsert_kovaak_run(user_id=owner_id, source_key="ledger")
    run_root = config.DATA_ROOT / "runs" / str(run["id"])
    run_root.mkdir(parents=True, exist_ok=True)

    trace = run_root / "trace-ledger.bin"
    kovaak_run_store.write_mouse_snapshot(trace, [
        {"timestamp_ms": 1_000, "dx": 1, "dy": 2, "buttons": 0},
    ])
    await kovaak_run_store.begin_mouse_trace_attach(run["id"], owner_id, trace)
    await kovaak_run_store.attach_mouse_trace(
        run["id"], owner_id, str(trace), expected_pending_trace_path=trace,
    )

    video = run_root / "video-request-1.mp4"
    video.write_bytes(b"run-owned-mp4")
    _write_video_bundle(video, run_id=run["id"])
    await kovaak_run_store.begin_run_video_attach(
        run["id"], owner_id,
        pending_video_path=video,
        request_digest="a" * 64,
        capture_session_id="session-1",
        start_epoch_ms=1_000,
        end_epoch_ms=2_000,
        data_root=config.DATA_ROOT,
    )
    await kovaak_run_store.attach_run_video(
        run["id"], owner_id, video,
        expected_pending_video_path=video,
        expected_request_digest="a" * 64,
        data_root=config.DATA_ROOT,
    )

    partial = run_root / ".video-request-1.partial-recovery.mp4"
    partial.write_bytes(b"partial-bytes")
    return run




@pytest.mark.asyncio
async def test_storage_ledger_written_after_attach_with_correct_buckets() -> None:
    run = await _seed_run_with_evidence()
    run_root = config.DATA_ROOT / "runs" / str(run["id"])

    usage = await kovaak_run_store.run_storage_usage("u1", config.DATA_ROOT)

    assert usage["run_video_bytes"] == (
        (run_root / "video-request-1.mp4").stat().st_size
        + (run_root / "video-request-1.receipt.json").stat().st_size
    )
    assert usage["run_raw_bytes"] == (run_root / "trace-ledger.bin").stat().st_size
    assert usage["incomplete_recovery_bytes"] == len(b"partial-bytes")

    persisted = file_store.read_json(f"runs/{run['id']}/meta.json")
    ledger = persisted["storage_ledger"]
    assert ledger["schema_version"] == "run_storage_ledger.v1"
    assert ledger["video_bytes"] == usage["run_video_bytes"]
    assert ledger["raw_bytes"] == usage["run_raw_bytes"]
    assert ledger["other_bytes"] == usage["incomplete_recovery_bytes"]
    for entry in ledger["files"].values():
        assert set(entry) == {"bucket", "size", "mtime_ns"}

    calls = {"scan": 0}
    real_scan = kovaak_run_store._scan_run_storage

    def counting_scan(run_dict, data_root):
        calls["scan"] += 1
        return real_scan(run_dict, data_root)

    original = kovaak_run_store._scan_run_storage
    kovaak_run_store._scan_run_storage = counting_scan
    try:
        warm = await kovaak_run_store.run_storage_usage("u1", config.DATA_ROOT)
    finally:
        kovaak_run_store._scan_run_storage = original
    assert warm == usage
    assert calls["scan"] == 0, "a current ledger must be served without rescanning"


@pytest.mark.asyncio
async def test_legacy_run_without_ledger_self_heals_once_on_first_read() -> None:
    run = await kovaak_run_store.upsert_kovaak_run(user_id="u1", source_key="legacy")
    run_root = config.DATA_ROOT / "runs" / str(run["id"])
    run_root.mkdir(parents=True, exist_ok=True)
    (run_root / "trace-old.bin").write_bytes(b"raw-bytes")
    legacy_meta = file_store.read_json(f"runs/{run['id']}/meta.json")
    legacy_meta.pop("storage_ledger", None)
    file_store.write_json(f"runs/{run['id']}/meta.json", legacy_meta)
    kovaak_run_store._RUN_META_CACHE.clear()
    kovaak_run_store._LEDGER_VALIDATED_DIR_MTIME.clear()

    usage = await kovaak_run_store.run_storage_usage("u1", config.DATA_ROOT)

    assert usage == {
        "run_video_bytes": 0,
        "run_raw_bytes": 0,
        "incomplete_recovery_bytes": len(b"raw-bytes"),
        "orphan_quarantine_bytes": 0,
    }
    healed = file_store.read_json(f"runs/{run['id']}/meta.json")
    assert healed["storage_ledger"]["schema_version"] == "run_storage_ledger.v1"
    assert healed["storage_ledger"]["other_bytes"] == len(b"raw-bytes")
    calls = {"scan": 0}
    real_scan = kovaak_run_store._scan_run_storage

    def counting_scan(run_dict, data_root):
        calls["scan"] += 1
        return real_scan(run_dict, data_root)

    original = kovaak_run_store._scan_run_storage
    kovaak_run_store._scan_run_storage = counting_scan
    try:
        await kovaak_run_store.run_storage_usage("u1", config.DATA_ROOT)
    finally:
        kovaak_run_store._scan_run_storage = original
    assert calls["scan"] == 0


@pytest.mark.asyncio
async def test_external_deletion_is_detected_and_ledger_recomputed() -> None:
    run = await _seed_run_with_evidence()
    run_root = config.DATA_ROOT / "runs" / str(run["id"])
    partial = run_root / ".video-request-1.partial-recovery.mp4"

    before = await kovaak_run_store.run_storage_usage("u1", config.DATA_ROOT)
    assert before["incomplete_recovery_bytes"] == len(b"partial-bytes")

    time.sleep(0.02)
    partial.unlink()
    after = await kovaak_run_store.run_storage_usage("u1", config.DATA_ROOT)

    assert after["incomplete_recovery_bytes"] == 0
    healed = file_store.read_json(f"runs/{run['id']}/meta.json")
    assert (
        f"runs/{run['id']}/.video-request-1.partial-recovery.mp4"
        not in healed["storage_ledger"]["files"]
    )




@pytest.mark.asyncio
async def test_incomplete_items_use_stat_identity_skip_meta_and_remove_safely() -> None:
    run = await _seed_run_with_evidence()

    items = await kovaak_run_store.list_incomplete_capture_items("u1", config.DATA_ROOT)

    assert [item["_relative_path"] for item in items] == [
        f"runs/{run['id']}/.video-request-1.partial-recovery.mp4",
    ], "attached video/receipt/raw and store-internal meta.json are never listed"
    item = items[0]
    assert item["schema_version"] == "incomplete_capture_item.v1"
    assert set(IncompleteCaptureItemOut.model_fields) <= set(item)
    assert item["item_ref"].startswith("incomplete:") and len(item["item_ref"]) == 43
    assert item["size_bytes"] == len(b"partial-bytes")
    assert item["reason"] == "interrupted_finalization"

    result = await kovaak_run_store.remove_incomplete_capture_item(
        "u1", str(item["item_ref"]), config.DATA_ROOT,
    )
    assert result["removal_state"] == "completed"
    assert result["reclaimed_bytes"] == len(b"partial-bytes")
    assert not (config.DATA_ROOT / "runs" / str(run["id"]) / ".video-request-1.partial-recovery.mp4").exists()

    again = await kovaak_run_store.remove_incomplete_capture_item(
        "u1", str(item["item_ref"]), config.DATA_ROOT,
    )
    assert again["removal_state"] == "already_unavailable"




@pytest.mark.asyncio
async def test_run_meta_cache_revalidates_a_single_rewritten_file() -> None:
    run = await kovaak_run_store.upsert_kovaak_run(user_id="cache-user", source_key="cache")
    assert len(kovaak_run_store._all_runs("cache-user")) == 1

    calls = {"read_json": 0}
    real_read_json = file_store.read_json

    def counting_read_json(relative_path: str):
        calls["read_json"] += 1
        return real_read_json(relative_path)

    original = file_store.read_json
    file_store.read_json = counting_read_json
    try:
        assert kovaak_run_store._all_runs("cache-user")
        assert calls["read_json"] == 0, "writes pre-warm the meta cache"
    finally:
        file_store.read_json = original

    meta = file_store.read_json(f"runs/{run['id']}/meta.json")
    meta["scenario"] = "externally renamed"
    file_store.write_json(f"runs/{run['id']}/meta.json", meta)

    original = file_store.read_json
    file_store.read_json = counting_read_json
    try:
        runs = kovaak_run_store._all_runs("cache-user")
    finally:
        file_store.read_json = original
    assert calls["read_json"] == 1, "exactly the rewritten meta must be re-parsed"
    assert runs[0]["scenario"] == "externally renamed"

    meta["finalization_state"] = "finalized"
    file_store.write_json(f"runs/{run['id']}/meta.json", meta)
    summaries = await kovaak_run_store.list_kovaak_run_summaries("cache-user")
    assert summaries[0]["finalization_state"] == "finalized"
    attachments = await kovaak_run_store.list_kovaak_run_attachments("cache-user")
    assert attachments[0]["finalization_state"] == "finalized"


@pytest.mark.asyncio
async def test_analysis_counts_cache_revalidates_a_single_rewritten_session() -> None:
    run = await kovaak_run_store.upsert_kovaak_run(user_id="counts-user", source_key="counts")
    sid = await queue.enqueue("counts-user", "v.mp4", "s.csv", kovaak_run_id=run["id"])
    counts = kovaak_run_store._analysis_counts_by_run("counts-user")
    assert counts == {run["id"]: 1}

    calls = {"read_json": 0}
    real_read_json = file_store.read_json

    def counting_read_json(relative_path: str):
        calls["read_json"] += 1
        return real_read_json(relative_path)

    original = file_store.read_json
    file_store.read_json = counting_read_json
    try:
        assert kovaak_run_store._analysis_counts_by_run("counts-user") == {run["id"]: 1}
        assert calls["read_json"] == 0, "warm scans must not re-parse sessions"
    finally:
        file_store.read_json = original

    session = file_store.read_json(f"sessions/{sid}.json")
    session["kovaak_run_id"] = None
    file_store.write_json(f"sessions/{sid}.json", session)

    original = file_store.read_json
    file_store.read_json = counting_read_json
    try:
        counts = kovaak_run_store._analysis_counts_by_run("counts-user")
    finally:
        file_store.read_json = original
    assert calls["read_json"] == 1
    assert counts == {}




@pytest.mark.asyncio
async def test_capture_status_triggers_zero_full_session_parses(monkeypatch) -> None:
    run = await kovaak_run_store.upsert_kovaak_run(
        user_id=config.DESKTOP_LOCAL_PROFILE, source_key="decoupled",
    )
    await queue.enqueue(
        config.DESKTOP_LOCAL_PROFILE, "v.mp4", "s.csv", kovaak_run_id=run["id"],
    )
    request = SimpleNamespace(
        app=SimpleNamespace(state=SimpleNamespace(desktop_shutdown_requested=False)),
    )

    first = await routes_mod.get_capture_status(request=request, _=None)
    assert first.availability == "available"

    calls = {"session_parses": 0, "meta_reads": 0}
    real_read_json = file_store.read_json

    def counting_read_json(relative_path: str):
        if relative_path.startswith("sessions/"):
            calls["session_parses"] += 1
        elif relative_path.startswith("runs/"):
            calls["meta_reads"] += 0
        return real_read_json(relative_path)

    monkeypatch.setattr(file_store, "read_json", counting_read_json)
    second = await routes_mod.get_capture_status(request=request, _=None)

    assert second.availability == "available"
    assert calls["session_parses"] == 0, (
        "1s capture-status polls must never trigger a full session re-parse"
    )
    assert [entry.run_ref for entry in second.runs] == [f"run:{run['id']}"]




@pytest.mark.asyncio
async def test_storage_incomplete_endpoint_shape_is_unchanged(monkeypatch) -> None:
    monkeypatch.setattr(config, "DESKTOP_LAUNCH_TOKEN", "ledger-token")
    await _seed_run_with_evidence(owner_id=config.DESKTOP_LOCAL_PROFILE)
    headers = {"X-Aiming-Cookie-Desktop-Token": "ledger-token"}

    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test",
    ) as client:
        response = await client.get("/api/storage/incomplete", headers=headers)

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["schema_version"] == "incomplete_capture_list.v1"
    assert body["total_bytes"] == len(b"partial-bytes")
    assert len(body["items"]) == 1
    item = body["items"][0]
    assert set(item) == set(IncompleteCaptureItemOut.model_fields)
    IncompleteCaptureItemOut.model_validate(item)
    assert item["item_ref"].startswith("incomplete:")
    assert item["run_ref"].startswith("run:")
    assert item["removable"] is True




@pytest.mark.asyncio
async def test_workspace_size_excludes_run_hardlinks() -> None:
    """session 的视频别名是 run 视频的硬链接，不能在工作区里再算一遍。

    否则 /api/storage 把同一份字节算进 analysis_artifacts 和 run_video
    两个分类（实测虚报 35%），自动清理也会按虚高用量提前触发。
    """
    from webapp.backend.workspace import session_dir, workspace_size_bytes

    run = await kovaak_run_store.upsert_kovaak_run(user_id="u1", source_key="hardlink")
    sid = await queue.enqueue(
        "u1", "", "", input_mode="telemetry_multimodal", kovaak_run_id=run["id"],
    )
    run_root = config.DATA_ROOT / "runs" / str(run["id"])
    run_root.mkdir(parents=True, exist_ok=True)
    shared = run_root / "video-shared.mp4"
    shared.write_bytes(b"v" * 64)
    workspace = session_dir(sid)
    workspace.mkdir(parents=True, exist_ok=True)
    (workspace / "derived.bin").write_bytes(b"d" * 10)
    os.link(shared, workspace / "video.mp4")

    assert workspace_size_bytes(sid) == 10


@pytest.mark.asyncio
async def test_storage_usage_counts_orphan_quarantine() -> None:
    """runs/orphans/ 的隔离产物不属于任何 run，但确实占盘，必须可见。

    实测线上有 72 个 mp4 共 3.0GB 躺在这里，storage 完全看不到。
    """
    orphans = config.DATA_ROOT / "runs" / "orphans"
    orphans.mkdir(parents=True, exist_ok=True)
    (orphans / "video-dead.mp4").write_bytes(b"o" * 32)
    (orphans / "trace-dead.bin").write_bytes(b"t" * 8)

    usage = await kovaak_run_store.run_storage_usage("u1", config.DATA_ROOT)

    assert usage == {
        "run_video_bytes": 0,
        "run_raw_bytes": 0,
        "incomplete_recovery_bytes": 0,
        "orphan_quarantine_bytes": 40,
    }


@pytest.mark.asyncio
async def test_external_edits_visible_on_next_status_poll(tmp_path):
    from pathlib import Path

    root = Path(config.DATA_ROOT)
    owner = "cache-user"
    run = await kovaak_run_store.upsert_kovaak_run(user_id=owner, source_key="outside")
    meta = root / "runs" / str(run["id"]) / "meta.json"
    video = meta.parent / "video.mp4"
    video.write_bytes(b"abc")
    data = json.loads(meta.read_text(encoding="utf-8"))
    data.update(video_state="attached", video_path=str(video), finalization_state="first",
                video_summary={"fingerprint": {"sha256": "a" * 64, "size": 3}})
    meta.write_text(json.dumps(data), encoding="utf-8")

    async def row():
        [item] = await kovaak_run_store.list_kovaak_run_attachments(owner)
        return item

    assert (await row())["video_artifact_ref"]
    initial = meta.stat()
    data["finalization_state"] = "later"
    meta.write_text(json.dumps(data), encoding="utf-8")
    os.utime(meta, ns=(initial.st_atime_ns, initial.st_mtime_ns))
    assert (await row())["finalization_state"] == "later"
    video.write_bytes(b"truncated")
    assert (await row())["video_artifact_ref"] is None
    video.write_bytes(b"abc")
    assert (await row())["video_artifact_ref"]
    video.unlink()
    assert (await row())["video_artifact_ref"] is None

    external_video = tmp_path / "external.mp4"
    external_video.write_bytes(b"abc")
    data["video_path"] = str(external_video)
    meta.write_text(json.dumps(data), encoding="utf-8")
    assert (await row())["video_artifact_ref"]
    external_video.unlink()
    assert (await row())["video_artifact_ref"] is None

    file_store.write_json("runs/999/meta.json", {**data, "id": 999})
    assert len(await kovaak_run_store.list_kovaak_run_attachments(owner)) == 2
    meta.unlink()
    assert (await row())["run_ref"] == "run:999"

    file_store.write_json("sessions/17.json", {"user_id": owner, "kovaak_run_id": 4})
    assert kovaak_run_store._analysis_counts_by_run(owner) == {4: 1}
    session = root / "sessions/17.json"
    initial = session.stat()
    session.write_bytes(session.read_bytes().replace(b'4', b'5'))
    os.utime(session, ns=(initial.st_atime_ns, initial.st_mtime_ns))
    assert kovaak_run_store._analysis_counts_by_run(owner) == {5: 1}
    session.unlink()
    assert kovaak_run_store._analysis_counts_by_run(owner) == {}
