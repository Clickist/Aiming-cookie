"""外部遥测源注入分析输入快照（telemetry_multimodal 切片）。

覆盖：配对轮 → external_telemetry 源可用且 tier 选 telemetry_multimodal；
无配对 → 不可用 + 原因，tier 落回 input_native（CV 档已退役，2026-10-24）；
导入清单与冻结侧不符 → sidecars_stale。producer 本切片不接。
"""

from __future__ import annotations

import hashlib
from pathlib import Path

import pytest

from webapp.backend import external_telemetry_store as store
from webapp.backend import file_store, kovaak_run_store
from webapp.backend.source_requirements import validate_source_requirements
from webapp.tests.test_kovaak_runs import (
    _complete_multimodal_run,
    _write_capture_video_bundle,
)


def _sha256(payload: bytes) -> str:
    return hashlib.sha256(payload).hexdigest()


async def _attach_run_video(run: dict, *, contents: bytes = b"run-owned-mp4") -> None:
    """给 run 冻结一份可用视频（走真实 begin/attach 收据校验路径）。"""
    data_root = file_store._data_root()
    video = data_root / "runs" / str(run["id"]) / "video-request-1.mp4"
    _write_capture_video_bundle(video, run_id=run["id"], contents=contents)
    request_digest = "a" * 64
    await kovaak_run_store.begin_run_video_attach(
        run["id"], run["user_id"],
        pending_video_path=video,
        request_digest=request_digest,
        capture_session_id="session-1",
        start_epoch_ms=1_000,
        end_epoch_ms=2_000,
        alignment_summary=run["alignment_summary"],
        data_root=data_root,
    )
    attached = await kovaak_run_store.attach_run_video(
        run["id"], run["user_id"], video,
        expected_pending_video_path=video,
        expected_request_digest=request_digest,
        data_root=data_root,
    )
    assert attached is not None and attached["video_state"] == "attached"


@pytest.mark.asyncio
async def test_replacing_video_drops_native_receipt_and_legacy_read_fallback(tmp_path, monkeypatch):
    from httpx import ASGITransport, AsyncClient

    from webapp.backend import config, queue, routes
    from webapp.backend.app import app
    from webapp.backend.read_models import video_decode_preroll_ms

    monkeypatch.setattr(config, "DESKTOP_LAUNCH_TOKEN", "test-replay")
    owner = config.DESKTOP_LOCAL_PROFILE
    run, *_ = await _complete_multimodal_run(tmp_path, user_id=owner, source_key="replace")
    await _attach_run_video(run)
    other = tmp_path / "external.mp4"
    other.write_bytes(b"external-video")
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test",
        headers={"X-Aiming-Cookie-Desktop-Token": "test-replay"},
    ) as client:
        response = await client.post(
            f"/api/kovaak-runs/{run['id']}/analyze", json={"video_path": str(other)},
        )
    assert response.status_code == 200, response.text
    session = await queue.get_session(response.json()["session_id"])
    assert Path(session["video_path"]).read_bytes() == other.read_bytes()
    assert session["video_receipt"] is None
    assert await routes._session_replay_window(session, owner) is None

    current_run = await kovaak_run_store.get_kovaak_run(run["id"], owner)
    receipt = current_run["video_receipt"]
    snapshot = session["input_snapshot"]
    native_snapshot = {
        **snapshot,
        "canonical_time_window": {"start_ms": 900, "end_ms": 2100},
        "sources": {**snapshot["sources"], "video": {
            "availability": "available", "fingerprint": current_run["video_summary"]["fingerprint"],
        }},
    }
    assert await routes._session_replay_window({**session, "input_snapshot": native_snapshot}, owner) == (100, 1100)
    legacy = {**session, "video_receipt": receipt}
    assert video_decode_preroll_ms(legacy) is None
    assert await routes._session_replay_window(legacy, owner) is None


def _fingerprint(payload: bytes) -> dict[str, object]:
    return {"present": True, "sha256": _sha256(payload), "size": len(payload)}


def _write_paired_external_run(
    run_id: int,
    user_id: str,
    *,
    external_run_id: str,
    imported_at: str,
    t_start: float = 0.0,
    t_end: float = 0.031,
    epoch_start_est: float | None = None,
    matched_run_ids: list[int] | None = None,
    perf_official: dict | None = None,
) -> dict:
    """写一个配对到指定 KovaaK run 的 ExternalTelemetryRun（meta + 冻结件）。

    epoch_start_est 给出时写入 time.epoch_anchor，使选轮逻辑可用绝对纪元窗
    做挑战窗贴合度比较；matched_run_ids/perf_official 默认照旧（单匹配、
    无主指认）。
    """
    frames = b'{"ev":"frame","t":0.0}\n{"ev":"frame","t":0.031}\n'
    sidecar_sources = {
        "bb": b'{"bb": [1, 2, 3]}',
        "merge_manifest": b'{"rounds": [3]}',
    }
    store.write_frozen_frames(external_run_id, frames)
    for key, payload in sidecar_sources.items():
        name = store.sidecar_source_name(key, "round_03.jsonl")
        assert name is not None
        store.write_frozen_sidecar(external_run_id, name, payload)
    time_meta: dict = {"t_start": t_start, "t_end": t_end, "duration": t_end - t_start}
    if epoch_start_est is not None:
        time_meta["epoch_anchor"] = {
            "epoch_start_est": epoch_start_est,
            "method": "filename_stamp",
        }
    meta = {
        "schema_version": store.SCHEMA_VERSION,
        "external_run_id": external_run_id,
        "user_id": user_id,
        "origin": {
            "source_file": "demo_0801_101010.jsonl",
            "round": 3,
            "round_file": "upstream/demo/round_03.jsonl",
            "index_file": "upstream/demo/rounds_index.json",
            "generator": None,
            "format_version": store.SUPPORTED_FORMAT_VERSION,
            "params": None,
        },
        "fingerprints": {
            "round_sha256": _sha256(frames),
            "round_size": len(frames),
            "round_mtime_ns": 0,
            "import_parser_version": store.IMPORT_PARSER_VERSION,
        },
        "time": time_meta,
        "scenario_proposal": {"source": "pending"},
        "pairing": {
            "matched_run_ids": (
                [run_id] if matched_run_ids is None else matched_run_ids
            ),
            "pair_confidence": "coarse",
            "perf_official": perf_official,
            "label_agreement": "unverifiable",
        },
        "sidecars": {
            key: _fingerprint(payload) for key, payload in sidecar_sources.items()
        },
        "frames_path": store.frames_path(external_run_id),
        "imported_at": imported_at,
        "revisions": [],
    }
    store.save_meta(external_run_id, meta)
    ledger = store.read_ledger()
    ledger[f"demo|3|{external_run_id}"] = {
        "status": "imported",
        "external_run_id": external_run_id,
        "content_hash": _sha256(frames),
        "imported_at": imported_at,
    }
    store.write_ledger(ledger)
    return meta


@pytest.mark.asyncio
async def test_paired_run_snapshot_carries_available_external_telemetry(
    tmp_path: Path,
):
    run, _, _, _ = await _complete_multimodal_run(
        tmp_path, user_id="u1", source_key="telemetry-run",
    )
    meta = _write_paired_external_run(
        run["id"], "u1", external_run_id="ext-paired01", imported_at="2026-08-31T00:00:00Z",
    )

    snapshot = await kovaak_run_store.build_analysis_input_snapshot(run["id"], "u1")
    source = snapshot["sources"]["external_telemetry"]

    assert source["availability"] == "available"
    assert source["reason"] is None
    assert source["external_run_id"] == "ext-paired01"
    assert source["round"] == 3
    assert source["frames_path"] is not None
    assert source["pairing_confidence"] == "coarse"
    assert source["sidecars"]["bb"] == _fingerprint(b'{"bb": [1, 2, 3]}')
    assert source["sidecars"]["merge_manifest"] == _fingerprint(b'{"rounds": [3]}')

    gate = validate_source_requirements(snapshot)
    assert gate["selected_mode"] == "telemetry_multimodal"
    assert gate["supported_modes"][0] == "telemetry_multimodal"

    public = kovaak_run_store.public_analysis_input_snapshot(snapshot)
    public_source = public["sources"]["external_telemetry"]
    assert "frames_path" not in public_source
    assert public_source["external_run_id"] == "ext-paired01"
    assert public_source["availability"] == "available"
    assert meta is not None


@pytest.mark.asyncio
async def test_unpaired_run_snapshot_marks_telemetry_unavailable(tmp_path: Path):
    run, _, _, _ = await _complete_multimodal_run(
        tmp_path, user_id="u1", source_key="no-telemetry-run",
    )
    await _attach_run_video(run)

    snapshot = await kovaak_run_store.build_analysis_input_snapshot(run["id"], "u1")
    source = snapshot["sources"]["external_telemetry"]

    assert source["availability"] == "unavailable"
    assert source["reason"] == "telemetry_not_paired"
    assert source["external_run_id"] is None

    gate = validate_source_requirements(snapshot)
    assert gate["selected_mode"] == "input_native"
    assert gate["supported_modes"] == ["input_native"]
    assert "telemetry_multimodal" not in gate["supported_modes"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("damage", "damaged"),
    [
        ("sidecar", "bb"),
        ("frames", "round"),
    ],
)
async def test_frozen_side_divergence_fails_closed_as_sidecars_stale(
    tmp_path: Path, damage: str, damaged: str,
):
    run, _, _, _ = await _complete_multimodal_run(
        tmp_path, user_id="u1", source_key=f"stale-telemetry-{damage}",
    )
    await _attach_run_video(run)
    _write_paired_external_run(
        run["id"], "u1", external_run_id="ext-stale01", imported_at="2026-08-31T00:00:00Z",
    )

    if damaged == "bb":
        frozen = (
            store.file_store._data_root()
            / store.sidecar_path("ext-stale01", "bb.json")
        )
        frozen.write_bytes(b'{"bb": ["tampered"]}')
    else:
        frozen = (
            store.file_store._data_root()
            / store.frames_path("ext-stale01")
        )
        frozen.write_bytes(b'{"ev":"frame","t":9.9}\n')

    snapshot = await kovaak_run_store.build_analysis_input_snapshot(run["id"], "u1")
    source = snapshot["sources"]["external_telemetry"]

    assert source["availability"] == "unavailable"
    assert source["reason"] == "sidecars_stale"
    assert source["external_run_id"] == "ext-stale01"

    gate = validate_source_requirements(snapshot)
    assert gate["selected_mode"] == "input_native"


@pytest.mark.asyncio
async def test_newest_paired_external_run_wins(tmp_path: Path):
    run, _, _, _ = await _complete_multimodal_run(
        tmp_path, user_id="u1", source_key="newest-telemetry-run",
    )
    _write_paired_external_run(
        run["id"], "u1", external_run_id="ext-old0001", imported_at="2026-08-30T00:00:00Z",
    )
    _write_paired_external_run(
        run["id"], "u1", external_run_id="ext-new0001", imported_at="2026-08-31T12:00:00Z",
    )

    snapshot = await kovaak_run_store.build_analysis_input_snapshot(run["id"], "u1")

    assert snapshot["sources"]["external_telemetry"]["external_run_id"] == "ext-new0001"


@pytest.mark.asyncio
async def test_multiple_matched_rounds_pick_best_window_fit(tmp_path: Path):
    """多 ext 轮匹配同一 run：按挑战窗覆盖度选优，不按最新导入。

    回归 0901 真机 54044：相邻轮窗交叠使粗配对同时命中 round 2/round 3，
    旧逻辑按 imported_at 取 latest 错选 round 2（1wall6 的靶子数据）。
    """
    run, _, _, _ = await _complete_multimodal_run(
        tmp_path, user_id="u1", source_key="multi-match-telemetry-run",
    )
    _write_paired_external_run(
        run["id"], "u1",
        external_run_id="ext-fullcov1", imported_at="2026-08-30T00:00:00Z",
        t_start=0.0, t_end=4.0, epoch_start_est=0.0,
    )
    _write_paired_external_run(
        run["id"], "u1",
        external_run_id="ext-edgecov1", imported_at="2026-08-31T12:00:00Z",
        t_start=1.9, t_end=3.0, epoch_start_est=0.0,
    )

    snapshot = await kovaak_run_store.build_analysis_input_snapshot(run["id"], "u1")

    assert snapshot["sources"]["external_telemetry"]["external_run_id"] == "ext-fullcov1"


@pytest.mark.asyncio
async def test_window_tie_prefers_run_unique_primary_match(tmp_path: Path):
    """覆盖率平手：优先“该 run 是其唯一/主要匹配”的 ext，而非最新导入。"""
    run, _, _, _ = await _complete_multimodal_run(
        tmp_path, user_id="u1", source_key="tie-telemetry-run",
    )
    _write_paired_external_run(
        run["id"], "u1",
        external_run_id="ext-uniq0001", imported_at="2026-08-30T00:00:00Z",
        t_start=0.5, t_end=2.5, epoch_start_est=0.0,
        perf_official={"run_id": run["id"], "scenario_name": "Fixture"},
    )
    _write_paired_external_run(
        run["id"], "u1",
        external_run_id="ext-shared01", imported_at="2026-08-31T12:00:00Z",
        t_start=0.5, t_end=2.5, epoch_start_est=0.0,
        matched_run_ids=[run["id"], 999_999],
    )

    snapshot = await kovaak_run_store.build_analysis_input_snapshot(run["id"], "u1")

    assert snapshot["sources"]["external_telemetry"]["external_run_id"] == "ext-uniq0001"


@pytest.mark.asyncio
async def test_single_and_no_match_selection_unchanged(tmp_path: Path):
    """单匹配照选唯一轮；无匹配照旧 unavailable + telemetry_not_paired。"""
    run, _, _, _ = await _complete_multimodal_run(
        tmp_path, user_id="u1", source_key="single-match-telemetry-run",
    )
    _write_paired_external_run(
        run["id"], "u1",
        external_run_id="ext-single01", imported_at="2026-08-30T00:00:00Z",
        t_start=0.0, t_end=4.0, epoch_start_est=0.0,
    )
    snapshot = await kovaak_run_store.build_analysis_input_snapshot(run["id"], "u1")
    assert snapshot["sources"]["external_telemetry"]["external_run_id"] == "ext-single01"
    assert snapshot["sources"]["external_telemetry"]["availability"] == "available"

    unpaired, _, _, _ = await _complete_multimodal_run(
        tmp_path, user_id="u1", source_key="no-match-telemetry-run",
    )
    snapshot = await kovaak_run_store.build_analysis_input_snapshot(unpaired["id"], "u1")
    assert snapshot["sources"]["external_telemetry"]["availability"] == "unavailable"
    assert snapshot["sources"]["external_telemetry"]["reason"] == "telemetry_not_paired"


async def _stats_only_run(tmp_path: Path, *, user_id: str, source_key: str) -> dict:
    """stats+performance 就绪、无 trace、无视频的 run（遥测档的目标形态）。"""
    stats = tmp_path / f"{source_key}-Stats.csv"
    performance = tmp_path / f"{source_key}-Performance.perf"
    stats.write_bytes(b"stats")
    performance.write_bytes(b"performance")
    run = await kovaak_run_store.upsert_kovaak_run(
        user_id=user_id,
        source_key=source_key,
        scenario="Complete test scenario",
        stats_path=str(stats),
        performance_path=str(performance),
        stats_summary={
            "source": kovaak_run_store._source_metadata(
                stats, kovaak_run_store.STATS_PARSER_VERSION,
            ),
        },
        performance_summary={
            "source": kovaak_run_store._source_metadata(
                performance, kovaak_run_store.PERFORMANCE_PARSER_VERSION,
            ),
        },
    )
    return await kovaak_run_store.set_run_alignment(
        run["id"],
        user_id,
        state="resolved",
        summary={
            "start_ms": 1_000,
            "end_ms": 2_000,
            "duration_ms": 1_000,
            "start_source": "test_start",
            "end_source": "test_end",
            "timebase_version": "time_alignment.v2",
            "warnings": [],
        },
        start_epoch_ms=1_000,
        end_epoch_ms=2_000,
    ) or run


@pytest.mark.asyncio
async def test_create_analysis_passes_with_telemetry_and_stats_only(tmp_path: Path):
    """回归 0901 真机 54052-54055：遥测+stats、无视频/raw 的 run 创建分析
    不再被源门以 raw_input_missing/video_missing 拦截，入队 telemetry_multimodal。"""
    from webapp.backend import analysis_service, queue

    run = await _stats_only_run(
        tmp_path, user_id="u1", source_key="telemetry-only-create",
    )
    _write_paired_external_run(
        run["id"], "u1",
        external_run_id="ext-telemonly1", imported_at="2026-09-01T00:00:00Z",
    )

    created = await analysis_service.create_analysis_from_run("u1", run["id"])

    assert "reused" not in created
    session = await queue.get_session(created["session_id"])
    assert session["input_mode"] == "telemetry_multimodal"
    assert not session.get("video_path")
    ext = session["input_snapshot"]["sources"]["external_telemetry"]
    assert ext["availability"] == "available"
    assert ext["external_run_id"] == "ext-telemonly1"


@pytest.mark.asyncio
@pytest.mark.parametrize("has_replay", [False, True])
async def test_create_analysis_stays_fail_closed_without_telemetry(tmp_path: Path, has_replay):
    """stats 有、遥测无、无视频/raw：无可用档，源门保持 fail-closed。"""
    from webapp.backend import analysis_service

    run = await _stats_only_run(
        tmp_path, user_id="u1", source_key="no-telemetry-create",
    )
    if has_replay:
        await _attach_run_video(run)

    with pytest.raises(analysis_service.ProductCommandError) as exc_info:
        await analysis_service.create_analysis_from_run("u1", run["id"])

    assert exc_info.value.code == "input_unavailable"
    assert "external_telemetry_missing" in exc_info.value.message
    assert "raw_input_missing" in exc_info.value.message
    assert ("video_missing" in exc_info.value.message) is not has_replay


@pytest.mark.asyncio
async def test_attached_receipt_requires_same_owner_and_overlap_on_either_edge(tmp_path):
    run, *_ = await _complete_multimodal_run(tmp_path, user_id="u1", source_key="edges")
    await _attach_run_video(run)
    run = await kovaak_run_store.get_kovaak_run(run["id"], "u1")
    # The validated MP4 spans [1000, 2000).
    for left, right, expected in (
        (800, 2_000, "partial"), (1_000, 2_200, "partial"), (1_100, 1_900, "covering"),
        (2_000, 3_000, "disjoint"), (0, 1_000, "disjoint"),
    ):
        shifted = {**run, "window_start_epoch_ms": left, "window_end_epoch_ms": right}
        assert kovaak_run_store.capture_window_relation(shifted) == expected
        dto = kovaak_run_store.public_kovaak_run(shifted)
        assert bool(dto["video_artifact_ref"]) == (expected != "disjoint")
        assert ("video_window_partial" in dto["limitations"]) == (expected == "partial")
    for change in ({"runId": run["id"] + 1}, {"captureSessionId": "other-session"}, {"endEpochMs": None}):
        invalid = {**run, "video_receipt": {**run["video_receipt"], **change}}
        assert not kovaak_run_store.public_kovaak_run(invalid)["video_artifact_ref"]


@pytest.mark.asyncio
@pytest.mark.parametrize("explicit_managed_source", [False, True])
async def test_new_analysis_excludes_run_sources_with_mismatched_capture_window(
    tmp_path: Path, monkeypatch, explicit_managed_source: bool,
):
    from webapp.backend import analysis_service, config, queue

    monkeypatch.setattr(config, "DATA_ROOT", tmp_path / "managed")
    run, _, _, trace = await _complete_multimodal_run(
        tmp_path, user_id="u1", source_key="mismatched-capture-window",
    )
    await _attach_run_video(run)
    attached = await kovaak_run_store.get_kovaak_run(run["id"], "u1")
    assert attached is not None
    video_path = Path(attached["video_path"])
    video_bytes = video_path.read_bytes()
    trace_bytes = trace.read_bytes()
    stale_receipt = attached["video_receipt"]

    await kovaak_run_store.set_run_alignment(
        run["id"],
        "u1",
        state="resolved",
        summary={
            "start_ms": 2_000,
            "end_ms": 62_000,
            "duration_ms": 60_000,
            "start_source": "test_start",
            "end_source": "timer_profile",
            "timebase_version": "time_alignment.v2",
            "warnings": [],
        },
        start_epoch_ms=2_000,
        end_epoch_ms=62_000,
    )
    def pair(external_run_id: str, t_end: float):
        _write_paired_external_run(
            run["id"],
            "u1",
            external_run_id=external_run_id,
            imported_at="2026-09-01T00:00:00Z",
            t_start=0.0,
            t_end=t_end,
            epoch_start_est=2.0,
        )

    pair("ext-short-window", 13.0663)
    summary = (await kovaak_run_store.list_kovaak_run_summaries("u1"))[0]
    assert summary["supported_input_modes"] == []
    assert summary["video_error"] == summary["trace_error"] == "run_window_mismatch"
    assert summary["evidence_availability"]["external_telemetry"] == "unavailable"
    with pytest.raises(analysis_service.ProductCommandError) as error:
        await analysis_service.create_analysis_from_run("u1", run["id"])
    assert error.value.code == "input_unavailable"
    pair("ext-long-window", 105.6195)

    observed: dict[str, object] = {}

    def capture_shape_source(_run, snapshot):
        observed["trace"] = snapshot.get("trace")
        return None

    with monkeypatch.context() as patch:
        patch.setattr(analysis_service, "_challenge_shape_for_run", capture_shape_source)
        await analysis_service.build_scenario_evidence(run["id"], "u1")
    trace_snapshot = observed.get("trace")
    assert isinstance(trace_snapshot, dict)
    assert trace_snapshot["availability"] == "unavailable"

    created = await analysis_service.create_analysis_from_run(
        "u1",
        run["id"],
        managed_video_source=video_path if explicit_managed_source else None,
    )

    session = await queue.get_session(created["session_id"])
    snapshot = session["input_snapshot"]
    assert session["input_mode"] == "telemetry_multimodal"
    assert snapshot["sources"]["external_telemetry"]["availability"] == "available"
    assert snapshot["sources"]["external_telemetry"]["external_run_id"] == "ext-long-window"
    assert snapshot["sources"]["video"]["availability"] == "unavailable"
    assert snapshot["sources"]["video"]["reason"] == "run_window_mismatch"
    assert snapshot["trace"]["availability"] == "unavailable"
    assert snapshot["trace"]["reason"] == "run_window_mismatch"
    assert not session.get("video_path")
    assert not session.get("video_receipt")

    persisted = await kovaak_run_store.get_kovaak_run(run["id"], "u1")
    assert persisted is not None
    assert persisted["window_end_epoch_ms"] == 62_000
    assert persisted["video_state"] == "attached"
    assert persisted["video_receipt"] == stale_receipt
    assert Path(persisted["video_path"]).read_bytes() == video_bytes
    assert trace.read_bytes() == trace_bytes


@pytest.mark.asyncio
async def test_create_analysis_input_native_links_run_video_for_replay(tmp_path: Path):
    """input_native 也要冻结视频别名：回放与档位解耦（PRD §14）。

    档位收敛后 input_native 接手"有视频但无遥测"的局，视频不再参与分析，
    但必须能给人看——session 工作区要有 run 视频的硬链接。
    """
    from webapp.backend import analysis_service, queue
    from webapp.backend.workspace import session_dir

    run, _, _, _ = await _complete_multimodal_run(
        tmp_path, user_id="u1", source_key="native-replay-create",
    )
    await _attach_run_video(run)

    created = await analysis_service.create_analysis_from_run("u1", run["id"])

    session = await queue.get_session(created["session_id"])
    assert session["input_mode"] == "input_native"
    alias = session_dir(created["session_id"]) / "video.mp4"
    assert Path(session["video_path"]) == alias
    assert alias.is_file()
    run_video = Path((await kovaak_run_store.get_kovaak_run(run["id"], "u1"))["video_path"])
    assert alias.samefile(run_video)


@pytest.mark.asyncio
@pytest.mark.parametrize(("mode", "fault"), [
    ("input_native", "healthy-retry"),
    ("input_native", "partial-window"),
    ("input_native", "create-link"),
    ("input_native", "route-invalid"),
    ("input_native", "retry-copy"),
    ("input_native", "worker-unmanaged"),
    ("telemetry_multimodal", "healthy"),
    ("telemetry_multimodal", "rejected-alignment"),
    ("telemetry_multimodal", "worker-missing"),
    ("telemetry_multimodal", "worker-replaced"),
    ("telemetry_multimodal", "worker-late"),
    ("telemetry_multimodal", "stats-missing"),
])
async def test_replay_faults_preserve_analysis_and_coach_evidence(
    tmp_path: Path, monkeypatch, caplog, mode: str, fault: str,
):
    from httpx import ASGITransport, AsyncClient
    from kovaak_tracker.csv_parser import parse_stats_csv
    from webapp.backend import analysis_service, config, queue, worker
    from webapp.backend.app import app

    owner = config.DESKTOP_LOCAL_PROFILE if fault == "route-invalid" else "replay-matrix"
    run, stats, performance, trace = await _complete_multimodal_run(
        tmp_path, user_id=owner, source_key=fault,
    )
    fixtures = Path(__file__).resolve().parents[2] / "examples"
    official_stats = fixtures / "1wall 6targets small - Challenge - 2026.06.23-23.44.51 Stats.csv"
    stats.write_bytes(official_stats.read_bytes())
    performance.unlink()
    truth = parse_stats_csv(official_stats)
    await kovaak_run_store.upsert_kovaak_run(
        user_id=owner, source_key=fault,
        stats_summary={
            "source": kovaak_run_store._source_metadata(stats, kovaak_run_store.STATS_PARSER_VERSION),
            "summary": dict(truth.summary),
        },
    )
    if mode == "telemetry_multimodal":
        from webapp.tests.test_worker_telemetry import _write_frozen_external_run

        trace.unlink()
        external_id = _write_frozen_external_run(
            file_store._data_root(), alignment_accepted=fault != "rejected-alignment",
        ).name
        meta = store.load_meta(external_id)
        meta["user_id"] = owner
        meta["pairing"]["matched_run_ids"] = [run["id"]]
        store.save_meta(external_id, meta)
        store.write_ledger({"replay-matrix": {
            "status": "imported",
            "external_run_id": external_id,
            "content_hash": meta["fingerprints"]["round_sha256"],
            "imported_at": meta["imported_at"],
        }})
    clip = (fixtures / "high-level-1w6ts.mp4").read_bytes()
    if fault != "route-invalid":
        await _attach_run_video(run, contents=clip)
    if fault == "partial-window":
        await kovaak_run_store.set_run_alignment(
            run["id"], owner, state="resolved", start_epoch_ms=1_000, end_epoch_ms=2_594,
            summary={**run["alignment_summary"], "end_ms": 2_594, "duration_ms": 1_594},
        )

    def file_fault(*_args):
        raise PermissionError("injected replay filesystem failure")

    if fault == "route-invalid":
        monkeypatch.setattr(config, "DESKTOP_LAUNCH_TOKEN", "replay-token")
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            response = await client.post(
                f"/api/kovaak-runs/{run['id']}/analyze",
                headers={"X-Aiming-Cookie-Desktop-Token": "replay-token"},
                json={"aim_family": "static_clicking", "cm_per_360": 30, "fov": 90,
                      "video_path": str(tmp_path / "missing.mp4")},
            )
        assert response.status_code == 200, response.text
        created = response.json()
    else:
        with monkeypatch.context() as patch:
            if fault == "create-link":
                patch.setattr(analysis_service.os, "link", file_fault)
            created = await analysis_service.create_analysis_from_run(
                owner, run["id"], aim_family="static_clicking", cm_per_360=30, fov=90,
            )
    sid = created["session_id"]
    session = await queue.get_session(sid)
    assert session["status"] == "queued" and session["input_mode"] == mode

    if fault in {"healthy-retry", "retry-copy"}:
        assert (await queue.claim_next("fixture"))["id"] == sid
        assert await queue.mark_failed(sid, "fixture failure", worker_id="fixture")
        with monkeypatch.context() as patch:
            if fault == "retry-copy":
                patch.setattr(queue, "copy_path_to_path", file_fault)
            session = await queue.requeue_for_retry(sid)
        assert session["parent_session_id"] == sid
        assert session["status"] == "queued"
        sid = session["id"]

    if fault == "create-link":
        assert "video_missing" in created["limitations"]
    if fault in {"create-link", "retry-copy", "route-invalid"}:
        assert not session["video_path"]
    else:
        assert Path(session["video_path"]).is_file()
    if fault == "worker-missing":
        Path(session["video_path"]).unlink()
    elif fault == "worker-replaced":
        alias = Path(session["video_path"])
        alias.unlink()
        alias.write_bytes(b"x" * len(clip))
    elif fault == "worker-unmanaged":
        outside = tmp_path / "unmanaged.mp4"
        outside.write_bytes(clip)
        stored = file_store.read_json(f"sessions/{sid}.json")
        stored["video_path"] = str(outside)
        file_store.write_json(f"sessions/{sid}.json", stored)
    elif fault == "worker-late":
        build_result = worker._build_native_result_v2

        def remove_replay_after_result(*args, **kwargs):
            result = build_result(*args, **kwargs)
            Path(session["video_path"]).unlink()
            return result

        monkeypatch.setattr(worker, "_build_native_result_v2", remove_replay_after_result)
    elif fault == "stats-missing":
        stats.unlink()

    assert await worker.process_one()
    completed = await queue.get_session(sid)
    if fault == "stats-missing":
        assert completed["status"] == "failed"
        assert completed["error"]["code"] == "source_unavailable"
        return
    assert completed["status"] == "done", caplog.text
    playable = fault in {"healthy", "healthy-retry", "partial-window", "rejected-alignment"}
    replay_status = "available" if playable else "unavailable"
    result = completed["result"]
    assert result["evidence"]["availability"]["mp4"] == replay_status
    assert result["evidence"]["sources"]["mp4"]["role"] == "visual_replay_only"
    if fault == "rejected-alignment":
        assert {"code": "external_telemetry_unavailable:telemetry_alignment_not_accepted"} in result["warnings"]
        alignment = result["evidence"]["alignment"]
        assert alignment["status"] == "unavailable" and alignment["coverage_ratio"] is None
        assert (alignment["challenge_start_epoch_ms"], alignment["challenge_end_epoch_ms"]) == (1_000, 2_000)
    elif mode == "telemetry_multimodal":
        visual = result["deterministic"]["visual_validation"]
        assert visual["producer_version"] == "telemetry_signals.v1"
        assert "mouse_trajectory_from_external_telemetry" in result["deterministic"]["limitations"]
    assert (await analysis_service.list_runs(owner))[0]["score"] == float(truth.summary["Score"])
    assert bool(completed["video_path"]) == playable
    overview = file_store.read_json(f"analyses/{sid}/overview.json")
    assert overview["status"] == "done"
    assert overview["evidence_availability"]["sources"]["mp4"] == replay_status
    assert overview["evidence_availability"]["sources"]["stats"] == "available"
    assert bool(overview["metrics_summary"]) == (fault != "rejected-alignment")
    if not playable:
        reason = "upload.video.path_invalid" if fault == "route-invalid" else "video_unavailable"
        assert overview["video_evidence"]["reason"] == reason
        assert f"code={reason}" in caplog.text

    monkeypatch.setattr(config, "DESKTOP_LAUNCH_TOKEN", "")
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test", headers={"X-User-Id": owner},
    ) as client:
        detail = await client.get(f"/api/sessions/{sid}")
        media = await client.get(f"/api/sessions/{sid}/video", headers={"Range": "bytes=0-31"})
    assert detail.status_code == 200
    assert detail.json()["history"]["visual_replay"]["available"] is playable
    if playable:
        assert media.status_code == 206 and media.content == clip[:32]
    else:
        assert media.status_code == 410
        assert media.json()["reason"] == "run_owned_video_unavailable"




@pytest.mark.asyncio
async def test_wait_for_in_flight_telemetry_cut_no_pending_is_free(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import time as _time

    from webapp.backend import analysis_service, telemetry_capture_service

    probes = []

    def _probe_ready(run_id, owner_id):
        probes.append(run_id)
        return False

    monkeypatch.setattr(
        analysis_service, "_TELEMETRY_CUT_WAIT_SECONDS", 5.0,
    )
    monkeypatch.setattr(
        telemetry_capture_service, "run_cut_pending", lambda run_id: False,
    )
    monkeypatch.setattr(
        analysis_service.kovaak_run_store,
        "external_telemetry_ready", _probe_ready,
    )
    started = _time.monotonic()
    await analysis_service._wait_for_in_flight_telemetry_cut(1, "u1")
    assert _time.monotonic() - started < 1.0, "无在途切窗必须零等待直过"
    assert probes == []


@pytest.mark.asyncio
async def test_wait_for_in_flight_telemetry_cut_returns_when_import_lands(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    import threading

    from webapp.backend import analysis_service, telemetry_capture_service

    monkeypatch.setattr(analysis_service, "_TELEMETRY_CUT_WAIT_SECONDS", 2.0)
    monkeypatch.setattr(analysis_service, "_TELEMETRY_CUT_POLL_SECONDS", 0.05)

    event = threading.Event()
    with telemetry_capture_service._RUN_CUT_LOCK:
        telemetry_capture_service._RUN_CUT_EVENTS[4242] = event
    threading.Timer(0.1, event.set).start()

    polls = {"n": 0}

    def _fake_ready(run_id, owner_id):
        polls["n"] += 1
        if polls["n"] >= 3:
            with telemetry_capture_service._RUN_CUT_LOCK:
                telemetry_capture_service._RUN_CUT_EVENTS.pop(4242, None)
            return True
        return False

    monkeypatch.setattr(
        telemetry_capture_service, "run_cut_pending",
        lambda run_id: run_id == 4242,
    )
    monkeypatch.setattr(
        analysis_service.kovaak_run_store, "external_telemetry_ready", _fake_ready,
    )

    await analysis_service._wait_for_in_flight_telemetry_cut(4242, "u1")
    assert polls["n"] == 3


@pytest.mark.asyncio
async def test_wait_for_in_flight_telemetry_cut_times_out_cleanly(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import threading
    import time as _time

    from webapp.backend import analysis_service, telemetry_capture_service

    monkeypatch.setattr(analysis_service, "_TELEMETRY_CUT_WAIT_SECONDS", 0.15)
    monkeypatch.setattr(analysis_service, "_TELEMETRY_CUT_POLL_SECONDS", 0.05)

    event = threading.Event()
    with telemetry_capture_service._RUN_CUT_LOCK:
        telemetry_capture_service._RUN_CUT_EVENTS[777] = event

    monkeypatch.setattr(
        telemetry_capture_service, "run_cut_pending",
        lambda run_id: run_id == 777,
    )
    monkeypatch.setattr(
        analysis_service.kovaak_run_store,
        "external_telemetry_ready", lambda run_id, owner_id: False,
    )
    started = _time.monotonic()
    await analysis_service._wait_for_in_flight_telemetry_cut(777, "u1")
    assert _time.monotonic() - started < 2.0, "超时必须放行而不是死等"

    with telemetry_capture_service._RUN_CUT_LOCK:
        telemetry_capture_service._RUN_CUT_EVENTS.pop(777, None)



@pytest.mark.asyncio
async def test_readiness_poll_reuses_fingerprint_cache(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
):
    """就绪轮询反复全量哈希冻结旁车 → (size, mtime_ns) 指纹未变即零哈希复用；
    冻结侧被改写（stat 漂移）→ 重哈希一次并按合同 fail-closed。"""
    run, _, _, _ = await _complete_multimodal_run(
        tmp_path, user_id="u1", source_key="fp-cache-run",
    )
    _write_paired_external_run(
        run["id"], "u1", external_run_id="ext-fpcache1",
        imported_at="2026-08-31T00:00:00Z",
    )
    kovaak_run_store._FILE_FINGERPRINT_CACHE.clear()
    calls = {"n": 0}
    real_fingerprint = kovaak_run_store._file_fingerprint

    def counting_fingerprint(path):
        calls["n"] += 1
        return real_fingerprint(path)

    monkeypatch.setattr(kovaak_run_store, "_file_fingerprint", counting_fingerprint)

    assert kovaak_run_store.external_telemetry_ready(run["id"], "u1") is True
    first_round_hashes = calls["n"]
    assert first_round_hashes >= 1

    assert kovaak_run_store.external_telemetry_ready(run["id"], "u1") is True
    assert calls["n"] == first_round_hashes

    frozen = store.file_store._data_root() / store.frames_path("ext-fpcache1")
    frozen.write_bytes(b'{"ev":"frame","t":9.9}\n')
    assert kovaak_run_store.external_telemetry_ready(run["id"], "u1") is False
    assert calls["n"] == first_round_hashes + 1
