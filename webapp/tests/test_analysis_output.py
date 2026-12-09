"""Progressive-disclosure output tests for visible replay and Coach anchors."""
from __future__ import annotations

import json
import shutil
import subprocess

import pytest

from webapp.backend.analysis_output import _build_overview


def _result_with_timeline(timeline: list[dict], issues: list[dict], **extra) -> dict:
    return {
        "analysis_id": "analysis:9",
        "input_mode": "multimodal",
        "completed_at": "2026-08-16T00:00:00Z",
        "deterministic": {
            "metrics": {},
            "timeline": timeline,
            "diagnosis": {"issues": issues},
        },
        "evidence": {"sources": {}, "coverage": 1.0},
        "input_snapshot": {"scenario": "fixture"},
        "scenario": {},
        **extra,
    }


def test_overview_anchor_uses_visible_mp4_time_after_edit_list():
    issue = {
        "signal": "overshoot",
        "event_refs": ["analysis:9:event:static-flick:1"],
        "metric_refs": ["path_length"],
    }
    timeline = [
        {"id": "shot:1", "peak_ms": 10},
        {
            "id": "flick:1",
            "peak_ms": 500.0,
            "relative_ms": 480.0,
            "metrics": {"path_length": 120.0},
        },
    ]

    stamped = _build_overview(
        9, _result_with_timeline(
            timeline, [issue], video_decode_preroll_ms=121.97,
        ),
    )
    unstamped = _build_overview(9, _result_with_timeline(timeline, [issue]))

    assert stamped["video_decode_preroll_ms"] == pytest.approx(121.97)
    assert "video_decode_preroll_ms" not in unstamped
    stamped_anchor = stamped["diagnosis"]["issues"][0]["time_anchors"][0]
    unstamped_anchor = unstamped["diagnosis"]["issues"][0]["time_anchors"][0]
    # Edit list: media time 621.97 ms is visible at movie time 500 ms.
    assert unstamped_anchor["ms"] == pytest.approx(500.0)
    assert stamped_anchor["ms"] == pytest.approx(500.0)
    assert stamped_anchor["path_length"] == pytest.approx(120.0)


@pytest.mark.skipif(not shutil.which("ffmpeg") or not shutil.which("ffprobe"), reason="requires FFmpeg tools")
def test_coach_anchor_matches_presentation_time_of_edited_mp4_packet(tmp_path):
    source, clip = tmp_path / "source.mp4", tmp_path / "clip.mp4"
    subprocess.run([
        "ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=32x32:rate=25:duration=2",
        "-c:v", "libx264", "-bf", "0", "-g", "50", "-sc_threshold", "0", str(source),
    ], check=True)
    subprocess.run([
        "ffmpeg", "-v", "error", "-ss", "0.32", "-i", str(source), "-c", "copy",
        "-use_editlist", "1", str(clip),
    ], check=True)

    def packets(ignore_edits):
        output = subprocess.check_output([
            "ffprobe", "-v", "error", "-ignore_editlist", str(int(ignore_edits)),
            "-show_packets", "-show_entries", "packet=pts_time,pos", "-of", "json", str(clip),
        ])
        return {p["pos"]: round(float(p["pts_time"]) * 1000) for p in json.loads(output)["packets"]}

    media, movie = packets(True), packets(False)
    pos = next(pos for pos, pts in media.items() if pts == 800)
    assert movie[pos] == 480
    timeline = [{"id": "flick:1", "peak_ms": 480}]
    issue = {"event_refs": ["analysis:9:event:flick:1"]}
    result = _result_with_timeline(timeline, [issue], video_decode_preroll_ms=320)
    anchors = _build_overview(9, result, replay_window=(0, 1680))["diagnosis"]["issues"][0]["time_anchors"]
    assert anchors == [{"ms": movie[pos]}]


@pytest.mark.parametrize(("event_ms", "expected"), [(79, []), (80, [{"ms": 0}]), (105, [{"ms": 25}]), (160, [])])
def test_overview_anchor_respects_visible_half_open_window(event_ms, expected):
    issue = {
        "signal": "overshoot",
        "event_refs": ["analysis:9:event:flick:1"],
        "metric_refs": [],
    }
    timeline = [{"id": "flick:1", "relative_ms": event_ms}]
    overview = _build_overview(
        9,
        _result_with_timeline(
            timeline, [issue], video_decode_preroll_ms=121.97,
        ),
        replay_window=(80, 160),
    )
    assert overview["diagnosis"]["issues"][0].get("time_anchors", []) == expected


def test_overview_exposes_video_evidence_unavailability_reason():
    # Coach 读 overview.json：录制失败原因必须在这里可见，
    # 否则只能按“用户没录视频”自顾自降级讲解。
    unavailable = _result_with_timeline([], [])
    unavailable["input_snapshot"]["sources"] = {
        "video": {
            "artifact_ref": "run:42:video",
            "availability": "unavailable",
            "reason": "video_coverage_gap",
            "ownership": "run",
        },
    }
    overview = _build_overview(9, unavailable)
    assert overview["video_evidence"] == {
        "availability": "unavailable",
        "reason": "video_coverage_gap",
    }

    # 无视频源或 legacy 结果不输出该键。
    assert "video_evidence" not in _build_overview(
        9, _result_with_timeline([], []),
    )


def test_metrics_and_summary_carry_the_generic_knowledge_refs():
    """generic 视觉指标的知识桥必须透传到 metrics.json 和 overview 摘要。"""
    from webapp.backend.analysis_output import _build_metrics

    result = _result_with_timeline([], []).copy()
    result["deterministic"]["metrics"] = {
        "path_length": {"value": 100.0, "unit": "raw_counts"},
        "tracking.generic.error_median_deg": {
            "value": 1.5,
            "unit": "degrees",
            "metric_version": "generic_aim_families.v1",
            "classification": "deterministic",
            "availability": "available",
            "knowledge_refs": ["metric:tracking_error"],
        },
    }

    metrics = _build_metrics(result)
    assert metrics["tracking.generic.error_median_deg"]["knowledge_refs"] == [
        "metric:tracking_error",
    ]
    # 不带桥的指标保持原形态。
    assert "knowledge_refs" not in metrics["path_length"]

    overview = _build_overview(9, result)
    assert overview["metrics_summary"]["tracking.generic.error_median_deg"][
        "knowledge_refs"
    ] == ["metric:tracking_error"]


def test_overview_passes_through_data_quality_signals(
    monkeypatch: pytest.MonkeyPatch, tmp_path,
) -> None:
    """[lives 2026-10-05d] data_quality 透传：外部遥测源 known_issues + 结果层/
    指标层 limitations（事实信号字段原样透传，Coach 据此说"这局数字别当真"）；
    无遥测源/无 limitations 时退化为空列表，绝不抛错。"""
    from webapp.backend import config, external_telemetry_store as telemetry_store

    monkeypatch.setattr(config, "DATA_ROOT", tmp_path)
    run_id = "ext-0123456789abcdef"
    telemetry_store.save_meta(run_id, {
        "schema_version": telemetry_store.SCHEMA_VERSION,
        "external_run_id": run_id,
        "quality": {"known_issues": ["cleaner_short_respawn_merge"], "gates": {}},
    })
    result = _result_with_timeline([], [], input_snapshot={
        "scenario": "fixture",
        "sources": {"external_telemetry": {
            "availability": "available", "external_run_id": run_id,
        }},
    })
    result["deterministic"]["limitations"] = ["mouse_trajectory_from_external_telemetry"]
    result["deterministic"]["metrics"] = {
        "t2k_p50": {"value": 0.5, "unit": "s",
                    "limitations": ["mouse_trajectory_from_external_telemetry",
                                    "alignment_partial"]},
    }

    data_quality = _build_overview(9, result)["data_quality"]
    assert data_quality["known_issues"] == ["cleaner_short_respawn_merge"]
    # 去重并保持首次出现顺序
    assert data_quality["limitations"] == [
        "mouse_trajectory_from_external_telemetry", "alignment_partial",
    ]

    # 无外部遥测源、无 limitations → 空列表（确定性形状，不抛错）
    bare = _build_overview(9, _result_with_timeline([], []))
    assert bare["data_quality"] == {"known_issues": [], "limitations": []}


# ---------------------------------------------------------------------------
# 施工单④：诊断读图语境摘要进 overview 主读取面 + 详单文件按需展开
# ---------------------------------------------------------------------------

_AVAILABLE_DESCRIPTOR = {
    "schema_version": "scenario_reading_descriptor.v1",
    "display_name": "Tile Frenzy",
    "availability": "available",
    "parameter_facts": {"targets": [{"character": {"main_bb_radius": 100.0}}]},
    "training": {
        "semantics": "static_clicking",
        "semantics_basis": "reposition_style",
        "primary_domain": "static_positioning",
        "domains": ["static_positioning"],
    },
    "economy": {"scoring_camp": "kill", "structures": ["multiplier_dilution"]},
    "space": {"tier": "medium"},
}


def test_overview_carries_scenario_reading_summary():
    from webapp.backend.analysis_output import _build_overview

    result = _result_with_timeline([], [])
    result["input_snapshot"] = {
        "scenario": "Tile Frenzy",
        "scenario_reading_descriptor": _AVAILABLE_DESCRIPTOR,
    }
    overview = _build_overview(9, result)
    reading = overview["scenario_reading"]
    assert reading["availability"] == "available"
    assert reading["reading_scope"] == "speed_throughput"
    assert reading["training"]["semantics"] == "static_clicking"
    assert reading["economy"]["scoring_camp"] == "kill"
    assert reading["detail_file"] == "scenario_reading.json"
    assert 3 <= len(reading["lines"]) <= 5
    # 全量描述符不内嵌进 overview（摘要面保持精炼）
    assert "parameter_facts" not in reading


def test_overview_scenario_reading_respects_locale():
    from webapp.backend.analysis_output import _build_overview

    result = _result_with_timeline([], [])
    result["input_snapshot"] = {
        "scenario": "Tile Frenzy",
        "scenario_reading_descriptor": _AVAILABLE_DESCRIPTOR,
    }
    en = _build_overview(9, result, locale="en-US")
    assert any("Reading scope" in line for line in en["scenario_reading"]["lines"])


def test_overview_omits_scenario_reading_without_descriptor():
    from webapp.backend.analysis_output import _build_overview

    result = _result_with_timeline([], [])
    result["input_snapshot"] = {"scenario": "fixture"}
    assert "scenario_reading" not in _build_overview(9, result)


def test_overview_scenario_reading_unavailable_is_faithful():
    from webapp.backend.analysis_output import _build_overview

    result = _result_with_timeline([], [])
    result["input_snapshot"] = {
        "scenario": "No Such Map",
        "scenario_reading_descriptor": {
            "availability": "unavailable", "reason": "sce_not_found",
        },
    }
    reading = _build_overview(9, result)["scenario_reading"]
    assert reading["availability"] == "unavailable"
    assert reading["reason"] == "sce_not_found"
    assert reading["reading_scope"] == "generic"


def test_write_progressive_disclosure_emits_scenario_reading_detail(tmp_path):
    from webapp.backend.analysis_output import write_progressive_disclosure

    result = _result_with_timeline([], [])
    result["input_snapshot"] = {
        "scenario": "Tile Frenzy",
        "scenario_reading_descriptor": _AVAILABLE_DESCRIPTOR,
    }
    write_progressive_disclosure(str(tmp_path), 9, result)
    detail = tmp_path / "analyses" / "9" / "scenario_reading.json"
    assert detail.exists()
    assert detail.read_text(encoding="utf-8").strip().startswith("{")
    overview = tmp_path / "analyses" / "9" / "overview.json"
    assert overview.exists()


def test_write_progressive_disclosure_skips_detail_when_unavailable(tmp_path):
    from webapp.backend.analysis_output import write_progressive_disclosure

    result = _result_with_timeline([], [])
    result["input_snapshot"] = {"scenario": "fixture"}
    write_progressive_disclosure(str(tmp_path), 9, result)
    assert not (tmp_path / "analyses" / "9" / "scenario_reading.json").exists()
