
import { t, type MessageKey } from "./i18n/core";

export const CAPTURE_PENDING_VIDEO_ERRORS = new Set([
  "video_waiting_artifact",
]);

export const CAPTURE_PENDING_TRACE_ERRORS = new Set([
  "trace_waiting_snapshot",
]);

const FINALIZATION_PENDING_KEYS: Record<string, MessageKey> = {
  trace_waiting_snapshot: "capture.finalization.waitingInputData",
  waiting_for_sources: "capture.finalization.waitingTrainingData",
};

export function finalizationPendingText(error: string | null | undefined): string | null {
  if (!error) return null;
  const key = FINALIZATION_PENDING_KEYS[error];
  return key === undefined ? null : t(key);
}

export const VIDEO_ERROR_KEYS: Record<string, MessageKey> = {
  run_window_mismatch: "capture.error.windowMismatch",
  video_capture_unavailable: "capture.error.notRecording",
  video_window_invalid: "capture.error.notRecording",
  video_capture_session_mismatch: "capture.videoError.sessionMismatch",
  video_coverage_gap: "capture.videoError.coverageGap",
  video_pause_unsupported: "capture.videoError.pauseUnsupported",
  video_replay_expired: "capture.videoError.replayExpired",
  video_replay_window_out_of_range: "capture.videoError.windowOutOfRange",
  video_time_alignment_unavailable: "capture.videoError.timeAlignmentUnavailable",
  video_hardware_invalid: "capture.videoError.hardwareInvalid",
  video_capture_protocol_invalid: "capture.videoError.protocolInvalid",
  video_pending_state_invalid: "capture.videoError.fileInvalid",
  video_managed_path_invalid: "capture.videoError.fileInvalid",
  video_receipt_invalid: "capture.videoError.fileInvalid",
  video_waiting_artifact: "capture.videoError.waitingArtifact",
  removed_by_user: "capture.error.removedByUser",
};

export const TRACE_ERROR_KEYS: Record<string, MessageKey> = {
  run_window_mismatch: "capture.error.windowMismatch",
  trace_raw_window_coverage_gap: "capture.traceError.coverageGap",
  trace_snapshot_out_of_coverage: "capture.traceError.coverageGap",
  trace_raw_queue_dropped: "capture.traceError.queueDropped",
  trace_raw_ring_expired: "capture.traceError.ringExpired",
  trace_snapshot_stale: "capture.traceError.snapshotStale",
  trace_capture_unavailable: "capture.error.notRecording",
  trace_snapshot_failed: "capture.traceError.snapshotFailed",
  trace_quality_insufficient: "capture.traceError.qualityInsufficient",
  trace_attach_failed: "capture.traceError.attachFailed",
  trace_legacy_quality_unknown: "capture.traceError.qualityUnknown",
  trace_waiting_snapshot: "capture.traceError.waitingSnapshot",
  removed_by_user: "capture.error.removedByUser",
};

export interface CaptureRunEventInput {
  scenario?: string | null;
  video_attached?: boolean | null;
  video_window_partial?: boolean;
  raw_attached?: boolean | null;
  video_error?: string | null;
  trace_error?: string | null;
  finalization_state?: string | null;
}

export type CaptureEvidenceStatus = "attached" | "partial" | "pending" | "not_recorded" | "missing";

export interface CaptureRunEventDescription {
  scenario: string;
  videoLabel: string;
  traceLabel: string;
  videoStatus: CaptureEvidenceStatus;
  traceStatus: CaptureEvidenceStatus;
  healthy: boolean;
}

function finalizationInProgress(state: string | null | undefined): boolean {
  return state === "pending" || state === "capturing" || state === "finalizing";
}

export function videoErrorCodeLabel(code: string): string {
  const key = VIDEO_ERROR_KEYS[code];
  return key === undefined ? code : t(key);
}

export function traceErrorCodeLabel(code: string): string {
  const key = TRACE_ERROR_KEYS[code];
  return key === undefined ? code : t(key);
}

export type CaptureRunStatusTone = "ready" | "working" | "missing";

export function summarizeCaptureRunStatus(
  videoStatus: CaptureEvidenceStatus,
  traceStatus: CaptureEvidenceStatus,
): { word: string; tone: CaptureRunStatusTone } {
  if (videoStatus === "partial") {
    return { word: t("capture.evidence.videoRecorded"), tone: "ready" };
  }
  if (videoStatus === "pending" || traceStatus === "pending") {
    return { word: t("capture.status.organizing"), tone: "working" };
  }
  if (videoStatus === "attached" && traceStatus === "attached") {
    return { word: t("capture.status.ready"), tone: "ready" };
  }
  if (videoStatus === "not_recorded") {
    return { word: t("capture.status.notRecorded"), tone: "working" };
  }
  return { word: t("capture.status.missing"), tone: "missing" };
}

export function describeCaptureRunEvent(run: CaptureRunEventInput): CaptureRunEventDescription {
  const pending = finalizationInProgress(run.finalization_state);

  let videoStatus: CaptureEvidenceStatus;
  let videoLabel: string;
  if (run.video_attached) {
    videoStatus = run.video_window_partial ? "partial" : "attached";
    videoLabel = t(run.video_window_partial ? "capture.evidence.videoPartial" : "capture.evidence.videoRecorded");
  } else if (run.video_error && !CAPTURE_PENDING_VIDEO_ERRORS.has(run.video_error)) {
    videoStatus = "not_recorded";
    videoLabel = t("capture.evidence.videoMissingDetail", { detail: videoErrorCodeLabel(run.video_error) });
  } else if (run.video_error || pending) {
    videoStatus = "pending";
    videoLabel = t("capture.evidence.organizing");
  } else {
    videoStatus = "not_recorded";
    videoLabel = t("capture.evidence.videoMissing");
  }

  let traceStatus: CaptureEvidenceStatus;
  let traceLabel: string;
  if (run.raw_attached) {
    traceStatus = "attached";
    traceLabel = t("capture.evidence.traceRecorded");
  } else if (run.trace_error && !CAPTURE_PENDING_TRACE_ERRORS.has(run.trace_error)) {
    traceStatus = "missing";
    traceLabel = t("capture.evidence.traceMissingDetail", { detail: traceErrorCodeLabel(run.trace_error) });
  } else if (run.trace_error || pending) {
    traceStatus = "pending";
    traceLabel = t("capture.evidence.organizing");
  } else {
    traceStatus = "missing";
    traceLabel = t("capture.evidence.traceMissing");
  }

  return {
    scenario: run.scenario?.trim() || t("capture.evidence.unknownScenario"),
    videoLabel,
    traceLabel,
    videoStatus,
    traceStatus,
    healthy: Boolean(run.video_attached) && Boolean(run.raw_attached),
  };
}
