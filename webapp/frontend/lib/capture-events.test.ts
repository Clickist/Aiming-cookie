import assert from "node:assert/strict";
import { test } from "node:test";

import {
  describeCaptureRunEvent,
  finalizationPendingText,
  summarizeCaptureRunStatus,
  traceErrorCodeLabel,
  TRACE_ERROR_KEYS,
  videoErrorCodeLabel,
  VIDEO_ERROR_KEYS,
} from "./capture-events";
import { translate } from "./i18n/core";

test("every backend video_error code maps to a human phrase", () => {
  const backendVideoCodes = [
    "run_window_mismatch",
    "video_capture_unavailable",
    "video_window_invalid",
    "video_capture_session_mismatch",
    "video_coverage_gap",
    "video_pause_unsupported",
    "video_replay_expired",
    "video_replay_window_out_of_range",
    "video_time_alignment_unavailable",
    "video_hardware_invalid",
    "video_capture_protocol_invalid",
    "video_pending_state_invalid",
    "video_managed_path_invalid",
    "video_receipt_invalid",
    "video_waiting_artifact",
    "removed_by_user",
  ];
  for (const code of backendVideoCodes) {
    const label = videoErrorCodeLabel(code);
    assert.notEqual(label, code, `video_error ${code} must map to a human phrase`);
    assert.ok(label.length > 0);
  }
  assert.deepEqual(
    Object.keys(VIDEO_ERROR_KEYS).sort(),
    [...backendVideoCodes].sort(),
  );
});

test("every backend trace_error code maps to a human phrase", () => {
  const backendTraceCodes = [
    "run_window_mismatch",
    "trace_raw_window_coverage_gap",
    "trace_snapshot_out_of_coverage",
    "trace_raw_queue_dropped",
    "trace_raw_ring_expired",
    "trace_snapshot_stale",
    "trace_capture_unavailable",
    "trace_snapshot_failed",
    "trace_quality_insufficient",
    "trace_attach_failed",
    "trace_legacy_quality_unknown",
    "trace_waiting_snapshot",
    "removed_by_user",
  ];
  for (const code of backendTraceCodes) {
    const label = traceErrorCodeLabel(code);
    assert.notEqual(label, code, `trace_error ${code} must map to a human phrase`);
  }
  assert.deepEqual(
    Object.keys(TRACE_ERROR_KEYS).sort(),
    [...backendTraceCodes].sort(),
  );
});

test("unknown error codes pass through verbatim instead of a invented phrase", () => {
  assert.equal(videoErrorCodeLabel("video_brand_new_code"), "video_brand_new_code");
  assert.equal(traceErrorCodeLabel("trace_brand_new_code"), "trace_brand_new_code");
});

test("healthy run reads as recorded with trace attached", () => {
  const described = describeCaptureRunEvent({
    scenario: "1w2ts reload",
    video_attached: true,
    raw_attached: true,
    video_error: null,
    trace_error: null,
    finalization_state: "finalized",
  });
  assert.equal(described.scenario, "1w2ts reload");
  assert.equal(described.videoLabel, translate("zh-CN", "capture.evidence.videoRecorded"));
  assert.equal(described.traceLabel, translate("zh-CN", "capture.evidence.traceRecorded"));
  assert.equal(described.videoStatus, "attached");
  assert.equal(described.traceStatus, "attached");
  assert.equal(described.healthy, true);
});

test("missing video and trace render the agreed human sentences", () => {
  const described = describeCaptureRunEvent({
    scenario: "1w2ts reload",
    video_attached: false,
    raw_attached: false,
    video_error: "video_capture_unavailable",
    trace_error: "trace_raw_window_coverage_gap",
    finalization_state: "finalized",
  });
  assert.equal(
    described.videoLabel,
    translate("zh-CN", "capture.evidence.videoMissingDetail", { detail: translate("zh-CN", "capture.error.notRecording") }),
  );
  assert.equal(
    described.traceLabel,
    translate("zh-CN", "capture.evidence.traceMissingDetail", { detail: translate("zh-CN", "capture.traceError.coverageGap") }),
  );
  assert.equal(described.videoStatus, "not_recorded");
  assert.equal(described.traceStatus, "missing");
  assert.equal(described.healthy, false);
});

test("window invalid maps to the not-recording attribution and unknown code passes through", () => {
  const described = describeCaptureRunEvent({
    video_attached: false,
    raw_attached: false,
    video_error: "video_window_invalid",
    trace_error: "trace_totally_unknown",
    finalization_state: "finalized",
  });
  assert.equal(
    described.videoLabel,
    translate("zh-CN", "capture.evidence.videoMissingDetail", { detail: translate("zh-CN", "capture.error.notRecording") }),
  );
  assert.equal(
    described.traceLabel,
    translate("zh-CN", "capture.evidence.traceMissingDetail", { detail: "trace_totally_unknown" }),
  );
});

test("waiting codes and in-flight finalization read as organizing, not failed", () => {
  const waiting = describeCaptureRunEvent({
    video_attached: false,
    raw_attached: false,
    video_error: "video_waiting_artifact",
    trace_error: "trace_waiting_snapshot",
    finalization_state: "pending",
  });
  assert.equal(waiting.videoLabel, translate("zh-CN", "capture.evidence.organizing"));
  assert.equal(waiting.traceLabel, translate("zh-CN", "capture.evidence.organizing"));

  const inFlight = describeCaptureRunEvent({
    video_attached: false,
    raw_attached: false,
    video_error: null,
    trace_error: null,
    finalization_state: "finalizing",
  });
  assert.equal(inFlight.videoLabel, translate("zh-CN", "capture.evidence.organizing"));
  assert.equal(inFlight.traceLabel, translate("zh-CN", "capture.evidence.organizing"));
});

test("blank scenario falls back to the dictionary unknown-scenario word", () => {
  const described = describeCaptureRunEvent({ video_attached: true, raw_attached: true });
  assert.equal(described.scenario, translate("zh-CN", "capture.evidence.unknownScenario"));
});

test("a partial recording stays playable in the recent runs list", () => {
  const event = describeCaptureRunEvent({ video_attached: true, video_window_partial: true, raw_attached: true });
  assert.equal(event.videoLabel, "录像可播放，覆盖本局的部分时段");
  assert.deepEqual(summarizeCaptureRunStatus(event.videoStatus, event.traceStatus), { word: "已录制", tone: "ready" });
});

test("row status merges on the structured status enum, not display words (i18n 批 1 解耦)", () => {
  assert.deepEqual(summarizeCaptureRunStatus("pending", "attached"), { word: translate("zh-CN", "capture.status.organizing"), tone: "working" });
  assert.deepEqual(summarizeCaptureRunStatus("attached", "pending"), { word: translate("zh-CN", "capture.status.organizing"), tone: "working" });
  assert.deepEqual(summarizeCaptureRunStatus("attached", "attached"), { word: translate("zh-CN", "capture.status.ready"), tone: "ready" });
  assert.deepEqual(summarizeCaptureRunStatus("not_recorded", "missing"), { word: translate("zh-CN", "capture.status.notRecorded"), tone: "working" });
  assert.deepEqual(summarizeCaptureRunStatus("attached", "missing"), { word: translate("zh-CN", "capture.status.missing"), tone: "missing" });
  const described = describeCaptureRunEvent({
    video_attached: true,
    raw_attached: false,
    video_error: null,
    trace_error: "trace_quality_insufficient",
    finalization_state: "finalized",
  });
  assert.deepEqual(
    summarizeCaptureRunStatus(described.videoStatus, described.traceStatus),
    { word: translate("zh-CN", "capture.status.missing"), tone: "missing" },
  );
});

test("in-flight finalization_error reads as a truthful waiting phrase, unknown codes fall through", () => {
  assert.equal(finalizationPendingText("trace_waiting_snapshot"), translate("zh-CN", "capture.finalization.waitingInputData"));
  assert.equal(finalizationPendingText("waiting_for_sources"), translate("zh-CN", "capture.finalization.waitingTrainingData"));
  assert.equal(finalizationPendingText("video_coverage_gap"), null);
  assert.equal(finalizationPendingText("brand_new_code"), null);
  assert.equal(finalizationPendingText(null), null);
  assert.equal(finalizationPendingText(undefined), null);
});
