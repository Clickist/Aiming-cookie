"use client";

import { useRouter } from "next/navigation";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { deleteKovaakRun, getCaptureStatus, getHistorySessions, getKovaaKLocalDirectories, listKovaakRuns } from "@/lib/api";
import { shouldShowKovaakInstallGuide } from "@/lib/kovaak-install-guide";
import { KovaakInstallGuideCard } from "@/components/kovaak/KovaakInstallGuideCard";
import { isDesktopRuntime } from "@/lib/desktop";
import { finalizationPendingText } from "@/lib/capture-events";
import { getLocale, t, useT, type MessageKey } from "@/lib/i18n";
import {
  buildCoachAnalysisDraft,
  buildHistorySections,
  COACH_PENDING_INTENT_KEY,
  formatHistoryDate,
  getHistoryStatusText,
  presentRecordLabel,
} from "@/lib/contracts";
import type { KovaaKLocalDirectoriesV1, KovaaKRunListItem, KovaaKWatcherStatusV1, SessionListItem, TelemetryCaptureSummaryV1 } from "@/lib/types";
import { IconAlertCircle, IconCheck, IconChevronDown, IconChevronLeft, IconRefresh, IconTrash } from "@/ui/icons";
import { Button, Empty, ErrorState, IconButton, Notice, Toast } from "@/ui/primitives";
import { startWindowDraggingOnBackground } from "@/components/task3/TauriWindowControls";

type RefreshState = "idle" | "loading" | "unavailable";
type RunDiscoveryState = "loading" | "available" | "browser_unavailable" | "service_unavailable";

const MAX_SELECTED_RUNS = 5;

const MAX_VISIBLE_RUNS = 5;

const RUNS_COLLAPSED_KEY = "aiming-cookie.ui.history-runs-collapsed";

const RUN_EXPAND_KEY = "aiming-cookie.ui.history-run-expand";

type RunExpandState = { pending: boolean; records: boolean; analysis: boolean };

const ANALYSIS_COLLAPSED_KEY = "aiming-cookie.ui.history-analysis-collapsed";

const PENDING_COLLAPSED_KEY = "aiming-cookie.ui.history-pending-collapsed";

const RUN_FINALIZED_STATES = new Set(["finalized", "source_unavailable", "unavailable"]);

const HISTORY_POLL_INTERVAL_MS = 5_000;
const HISTORY_EMPTY_POLL_INTERVAL_MS = 20_000;

const STALE_AFTER_MS = 2 * 60 * 1000;

function sessionTone(status: string): "neutral" | "info" | "success" | "warning" | "error" {
  if (status === "done") return "success";
  if (status === "failed") return "error";
  if (status === "running") return "info";
  return "neutral";
}

const SESSION_STATUS_KEYS: Record<string, MessageKey> = {
  queued: "history.status.queued",
  running: "history.taskState.running",
  done: "history.status.completed",
  failed: "history.status.failed",
};

function sessionStatus(status: string): string {
  const key = SESSION_STATUS_KEYS[status];
  return key === undefined ? getHistoryStatusText(status) : t(key);
}

const INPUT_MODE_KEYS: Record<string, MessageKey> = {
  input_native: "analysis.input.native",
  multimodal: "analysis.input.multimodal",
  telemetry_multimodal: "analysis.input.multimodal",
  video_fallback: "analysis.input.videoFallback",
};

function inputModeLabel(mode: string): string {
  const key = INPUT_MODE_KEYS[mode];
  return key === undefined ? mode : t(key);
}

const ANALYSIS_TYPE_KEYS: Record<string, MessageKey> = {
  dynamic_clicking: "analysis.family.dynamicClicking",
  continuous_tracking: "analysis.family.continuousTracking",
  target_switching: "analysis.family.targetSwitching",
  flicking: "analysis.type.flicking",
  input_kinematics: "analysis.type.inputKinematics",
};

function analysisTypeLabel(type: string): string {
  const key = ANALYSIS_TYPE_KEYS[type];
  return key === undefined ? type : t(key);
}

const LIMITATION_KIND_KEYS: Record<string, MessageKey> = {
  stats: "history.limitation.kindStats",
  performance: "history.limitation.kindPerformance",
  raw: "history.limitation.kindRaw",
  video: "history.limitation.kindVideo",
};

const LIMITATION_AVAILABILITY_KEYS: Record<string, MessageKey> = {
  failed: "history.limitation.readFailed",
  invalid: "history.limitation.contentChanged",
  missing: "history.status.notPresent",
  not_present: "history.status.notPresent",
  unavailable: "history.status.sourceUnavailable",
};

function limitationLabel(limitation: string): string {
  if (limitation === "video_window_partial") return t("capture.evidence.videoPartial");
  if (limitation === "canonical_window_missing") return t("history.limitation.canonicalWindowMissing");
  const separator = limitation.lastIndexOf("_");
  if (separator <= 0) return limitation;
  const kindKey = LIMITATION_KIND_KEYS[limitation.slice(0, separator)];
  const kind = kindKey === undefined ? limitation.slice(0, separator) : t(kindKey);
  const availability = limitation.slice(separator + 1);
  const availabilityKey = LIMITATION_AVAILABILITY_KEYS[availability];
  return `${kind} ${availabilityKey === undefined ? availability : t(availabilityKey)}`;
}

function runIssueText(run: KovaaKRunListItem): string | null {
  if (run.finalization_state === "source_unavailable" || run.finalization_state === "unavailable") {
    return t("history.issue.sourceUnavailable");
  }
  const pending = finalizationPendingText(run.finalization_error);
  if (pending) return pending;
  if (run.limitations.length === 0) return null;
  return run.limitations.map(limitationLabel).join(t("common.separator.semicolon"));
}

function runRecordBadge(run: KovaaKRunListItem) {
  if (run.analysis_count > 0 || run.readiness_state === "analyzed") {
    return <span className="task4-badge task4-badge-neu">{t("history.run.analyzed")}</span>;
  }
  return null;
}

function trainingTimeLabel(iso: string | null | undefined): string {
  if (!iso) return "--:--";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "--:--";
  const timeLocale = getLocale() === "en-US" ? "en-US" : "zh-CN";
  return date.toLocaleTimeString(timeLocale, { hour: "2-digit", minute: "2-digit" });
}

function formatScore(score: number): string {
  return score.toLocaleString("en-US", { maximumFractionDigits: 1 });
}

function relativeUpdatedAt(nowMs: number, atMs: number): string {
  const seconds = Math.max(0, Math.floor((nowMs - atMs) / 1000));
  if (seconds < 60) return t("history.relative.secondsAgo", { n: seconds });
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return t("history.relative.minutesAgo", { n: minutes });
  return t("history.relative.hoursAgo", { n: Math.floor(minutes / 60) });
}

function trainingDayLabel(iso: string | null | undefined): string {
  if (!iso) return t("history.time.unknown");
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return t("history.time.unknown");
  const now = new Date();
  const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  if (sameDay(date, now)) return t("history.day.today");
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (sameDay(date, yesterday)) return t("history.day.yesterday");
  return t("history.day.monthDay", { month: date.getMonth() + 1, day: date.getDate() });
}

function groupByDay<T>(items: T[], getDate: (item: T) => string | null | undefined): Array<{ label: string; items: T[] }> {
  const groups: Array<{ label: string; items: T[] }> = [];
  const lastIndex = new Map<string, number>();
  for (const item of items) {
    const label = trainingDayLabel(getDate(item));
    const index = lastIndex.get(label);
    if (index === undefined) {
      lastIndex.set(label, groups.length);
      groups.push({ label, items: [item] });
    } else {
      groups[index].items.push(item);
    }
  }
  return groups;
}

export function RunRow({
  run,
  disabled,
  onToggle,
  onDelete,
  selected,
}: {
  run: KovaaKRunListItem;
  disabled?: boolean;
  onToggle?: (run: KovaaKRunListItem) => void;
  onDelete?: (run: KovaaKRunListItem) => void;
  selected?: boolean;
}) {
  const t = useT();
  const [deleteArmed, setDeleteArmed] = useState(false);
  const deleteControls = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!deleteArmed) return;
    const cancelOutside = (event: PointerEvent) => {
      if (!deleteControls.current || !event.composedPath().includes(deleteControls.current)) {
        setDeleteArmed(false);
      }
    };
    const cancelOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing) setDeleteArmed(false);
    };
    document.addEventListener("pointerdown", cancelOutside, true);
    document.addEventListener("keydown", cancelOnEscape, true);
    return () => {
      document.removeEventListener("pointerdown", cancelOutside, true);
      document.removeEventListener("keydown", cancelOnEscape, true);
    };
  }, [deleteArmed]);
  const isPending = run.readiness_state === "pending_analysis";
  const trainingAt = run.training_at ?? run.created_at;
  const issue = runIssueText(run);
  const pendingText = finalizationPendingText(run.finalization_error);
  const interactive = Boolean(onToggle) && !disabled;
  const deleteLabel = presentRecordLabel({ scenario: run.scenario, titleOnly: true });
  return (
    <div
      className="task4-rowline task4-run-row"
      data-interactive={interactive || undefined}
    >
      {onToggle ? (
        <div className="task4-row-actions">
          <input
            aria-label={t("history.aria.selectRun", {
              scenario: run.scenario ?? t("capture.evidence.unknownScenario"),
              when: formatHistoryDate(trainingAt),
            })}
            checked={Boolean(selected)}
            className="task4-check"
            disabled={disabled}
            onChange={() => onToggle(run)}
            title={disabled ? t("history.run.disabledReason") : undefined}
            type="checkbox"
          />
        </div>
      ) : null}
      <button
        aria-pressed={Boolean(selected)}
        className="task4-row-body"
        disabled={!interactive}
        onClick={() => onToggle?.(run)}
        type="button"
      >
        <span className="task4-name">{deleteLabel}</span>
        {pendingText ? <span className="task4-run-pending">{pendingText}</span> : null}
        {!isPending ? runRecordBadge(run) : null}
        {run.score != null ? <span className="task4-run-score">{formatScore(run.score)}</span> : null}
        <span className="task4-run-time">{trainingTimeLabel(trainingAt)}</span>
        {issue && !pendingText ? (
          <span
            aria-label={t("history.aria.runIssue", { issue })}
            className="task4-run-issue"
            role="img"
            title={issue}
          >
            <IconAlertCircle height={14} width={14} />
          </span>
        ) : null}
      </button>
      {onDelete && !disabled ? (
        <div className="task4-row-delete" ref={deleteControls}>
          {deleteArmed ? (
            <button
              aria-label={t("history.run.deleteConfirmAria", { scenario: deleteLabel })}
              className="task4-row-delete__button task4-row-delete__button--confirm"
              onClick={() => {
                setDeleteArmed(false);
                onDelete(run);
              }}
              title={t("history.run.deleteConfirmTitle")}
              type="button"
            >
              <IconCheck height={14} width={14} />
            </button>
          ) : (
            <button
              aria-label={t("history.run.deleteAria", { scenario: deleteLabel })}
              className="task4-row-delete__button"
              onClick={() => setDeleteArmed(true)}
              title={t("history.run.deleteTitle")}
              type="button"
            >
              <IconTrash height={14} width={14} />
            </button>
          )}
        </div>
      ) : null}
    </div>
  );
}

export function AnalysisRow({
  disabled,
  onToggle,
  selected,
  session,
}: {
  disabled?: boolean;
  onToggle?: (session: SessionListItem) => void;
  selected?: boolean;
  session: SessionListItem;
}) {
  const t = useT();
  const tone = sessionTone(session.status);
  const interactive = Boolean(onToggle) && !disabled;
  const analysisAt = session.analysis_completed_at ?? session.finished_at;
  const hoverText = [
    t("history.hover.mode", {
      mode: inputModeLabel(session.input_mode) + (session.input_mode === "input_native" ? t("history.hover.modePreviewSuffix") : ""),
    }),
    session.training_at ? t("history.hover.training", { when: formatHistoryDate(session.training_at) }) : null,
    analysisAt ? t("history.hover.analysis", { when: formatHistoryDate(analysisAt) }) : null,
    session.summary_label ? t("history.hover.summary", { label: session.summary_label }) : null,
  ].filter(Boolean).join(" · ");
  return (
    <div
      className="task4-rowline task4-analysis-row"
      data-interactive={interactive || undefined}
      title={hoverText || undefined}
    >
      {onToggle ? (
        <div className="task4-row-actions">
          <input
            aria-label={t("history.aria.selectAnalysis", {
              scenario: session.scenario ?? t("capture.evidence.unknownScenario"),
              when: formatHistoryDate(session.training_at ?? session.created_at),
            })}
            checked={Boolean(selected)}
            className="task4-check"
            disabled={disabled}
            onChange={() => onToggle(session)}
            title={disabled ? t("history.analysis.disabledReason") : undefined}
            type="checkbox"
          />
        </div>
      ) : null}
      <button
        aria-pressed={Boolean(selected)}
        className="task4-row-body"
        disabled={!interactive}
        onClick={() => onToggle?.(session)}
        type="button"
      >
        <span className="task4-name">{presentRecordLabel({ scenario: session.scenario, titleOnly: true })}</span>
        {tone !== "success" ? (
          <span className={`task4-badge task4-badge-${tone === "error" ? "err" : "neu"}`}>
            {sessionStatus(session.status)}
          </span>
        ) : null}
        <span className="task4-badge task4-badge-neu">{analysisTypeLabel(session.analysis_type)}</span>
        {session.summary_label ? (
          <span className="task4-analysis-summary">{session.summary_label}</span>
        ) : (
          <span className="task4-analysis-gap" />
        )}
        <span className="task4-analysis-time">{analysisAt ? formatHistoryDate(analysisAt) : "—"}</span>
      </button>
    </div>
  );
}

function RunSectionState({
  kind,
  runDiscovery,
}: {
  kind: "pending" | "records";
  runDiscovery: RunDiscoveryState;
}) {
  const t = useT();
  const pending = kind === "pending";
  if (runDiscovery === "browser_unavailable" || runDiscovery === "service_unavailable") {
    const browserUnavailable = runDiscovery === "browser_unavailable";
    const title = pending
      ? browserUnavailable ? t("history.discovery.cannotFindPendingTitle") : t("history.discovery.pendingUnavailableTitle")
      : browserUnavailable ? t("history.discovery.cannotFindRunsTitle") : t("history.discovery.runsUnavailableTitle");
    const detail = browserUnavailable
      ? pending
        ? t("history.discovery.browserDetailPending")
        : t("history.discovery.browserDetailRuns")
      : t("history.discovery.serviceDetail");
    return <Notice tone="warning" title={title}>{detail}</Notice>;
  }

  return (
    <Empty className="task4-panel task4-state-panel" title={runDiscovery === "loading" ? pending ? t("history.discovery.loadingPending") : t("history.discovery.loadingRuns") : pending ? t("history.discovery.emptyPendingTitle") : t("history.discovery.emptyRunsTitle")}>
      {pending ? t("history.discovery.emptyPendingBody") : t("history.discovery.emptyRunsBody")}
    </Empty>
  );
}

export function HistoryClient() {
  const router = useRouter();
  const t = useT();
  const [runs, setRuns] = useState<KovaaKRunListItem[]>([]);
  const [sessions, setSessions] = useState<SessionListItem[]>([]);
  const [refresh, setRefresh] = useState<RefreshState>("loading");
  const [runDiscovery, setRunDiscovery] = useState<RunDiscoveryState>("loading");
  const [initialError, setInitialError] = useState(false);
  const [watcherStatus, setWatcherStatus] = useState<KovaaKWatcherStatusV1 | null>(null);
  const [kovaakDirectories, setKovaakDirectories] = useState<KovaaKLocalDirectoriesV1 | null>(null);
  const [selectedRunIds, setSelectedRunIds] = useState<number[]>([]);
  const [selectedAnalysisIds, setSelectedAnalysisIds] = useState<number[]>([]);
  const [selectionNotice, setSelectionNotice] = useState<string | null>(null);
  const [scenarioFilter, setScenarioFilter] = useState("");
  const [runRecordsOpen, setRunRecordsOpen] = useState(false);
  const [analysisRecordsOpen, setAnalysisRecordsOpen] = useState(true);
  const [pendingRecordsOpen, setPendingRecordsOpen] = useState(true);
  const [runExpand, setRunExpand] = useState<RunExpandState>({ pending: false, records: false, analysis: false });
  const [lastLoadedAt, setLastLoadedAt] = useState<number | null>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [telemetrySummary, setTelemetrySummary] = useState<TelemetryCaptureSummaryV1 | null>(null);
  const [readyNoticeSeq, setReadyNoticeSeq] = useState(0);
  const selectedCount = selectedRunIds.length + selectedAnalysisIds.length;
  const allListsEmpty = runs.length === 0 && sessions.length === 0;
  const organizingCount = telemetrySummary?.run_cuts_in_flight ?? 0;

  const loadHistory = useCallback(async (initial = false) => {
    setRefresh("loading");
    const canDiscoverRuns = isDesktopRuntime();
    setRunDiscovery(canDiscoverRuns ? "loading" : "browser_unavailable");
    const [runResult, sessionResult, captureResult] = await Promise.allSettled([
      canDiscoverRuns ? listKovaakRuns() : Promise.reject(new Error("Run discovery is desktop-only")),
      getHistorySessions(),
      canDiscoverRuns ? getCaptureStatus() : Promise.reject(new Error("Capture status is desktop-only")),
    ]);
    setRunDiscovery(runResult.status === "fulfilled" ? "available" : canDiscoverRuns ? "service_unavailable" : "browser_unavailable");
    const anySuccess = runResult.status === "fulfilled" || sessionResult.status === "fulfilled";
    if (runResult.status === "fulfilled") setRuns(runResult.value.runs);
    if (sessionResult.status === "fulfilled") setSessions(sessionResult.value.sessions);
    setTelemetrySummary(
      captureResult.status === "fulfilled" ? captureResult.value.telemetry_capture ?? null : null,
    );
    if (!anySuccess) {
      setRefresh("unavailable");
      if (initial) setInitialError(true);
    } else {
      const loadedAt = Date.now();
      setLastLoadedAt(loadedAt);
      setNowTick(loadedAt);
      setRefresh("idle");
      setInitialError(false);
    }
    if (!canDiscoverRuns) {
      setWatcherStatus(null);
      setKovaakDirectories(null);
    } else if (allListsEmpty) {
      try {
        const directories: KovaaKLocalDirectoriesV1 = await getKovaaKLocalDirectories();
        setWatcherStatus(directories.watcher_status ?? null);
        setKovaakDirectories(directories);
      } catch {
        setWatcherStatus(null);
        setKovaakDirectories(null);
      }
    }
  }, [allListsEmpty]);

  useEffect(() => {
    void loadHistory(true);
  }, [loadHistory]);

  useEffect(() => {
    try {
      setRunRecordsOpen(window.localStorage.getItem(RUNS_COLLAPSED_KEY) === "1");
    } catch {
    }
  }, []);

  const toggleRunRecords = useCallback(() => {
    setRunRecordsOpen((open) => {
      const next = !open;
      try {
        window.localStorage.setItem(RUNS_COLLAPSED_KEY, next ? "1" : "0");
      } catch {
      }
      return next;
    });
  }, []);

  useEffect(() => {
    try {
      setAnalysisRecordsOpen(window.localStorage.getItem(ANALYSIS_COLLAPSED_KEY) !== "1");
    } catch {
    }
  }, []);

  const toggleAnalysisRecords = useCallback(() => {
    setAnalysisRecordsOpen((open) => {
      const next = !open;
      try {
        window.localStorage.setItem(ANALYSIS_COLLAPSED_KEY, next ? "0" : "1");
      } catch {
      }
      return next;
    });
  }, []);

  useEffect(() => {
    try {
      setPendingRecordsOpen(window.localStorage.getItem(PENDING_COLLAPSED_KEY) !== "1");
    } catch {
    }
  }, []);

  const togglePendingRecords = useCallback(() => {
    setPendingRecordsOpen((open) => {
      const next = !open;
      try {
        window.localStorage.setItem(PENDING_COLLAPSED_KEY, next ? "0" : "1");
      } catch {
      }
      return next;
    });
  }, []);

  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(RUN_EXPAND_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<RunExpandState>;
        setRunExpand({ pending: parsed.pending === true, records: parsed.records === true, analysis: parsed.analysis === true });
      }
    } catch {
    }
  }, []);

  const toggleRunExpand = useCallback((kind: keyof RunExpandState) => {
    setRunExpand((current) => {
      const next = { ...current, [kind]: !current[kind] };
      try {
        window.localStorage.setItem(RUN_EXPAND_KEY, JSON.stringify(next));
      } catch {
      }
      return next;
    });
  }, []);

  const handleDeleteRun = useCallback(async (run: KovaaKRunListItem) => {
    try {
      await deleteKovaakRun(run.id);
      setSelectedRunIds((ids) => ids.filter((id) => id !== run.id));
      setSelectionNotice(t("history.run.deletedNotice"));
      await loadHistory();
    } catch {
      setSelectionNotice(t("history.run.deleteFailedNotice"));
    }
  }, [loadHistory, t]);

  const sections = useMemo(() => buildHistorySections({ runs, sessions }), [runs, sessions]);

  const normalizedFilter = scenarioFilter.trim().toLocaleLowerCase();
  const filteredSections = useMemo(() => {
    if (!normalizedFilter) return sections;
    const matches = (scenario: string | null | undefined) => Boolean(scenario?.toLocaleLowerCase().includes(normalizedFilter));
    return {
      pendingRuns: sections.pendingRuns.filter((run) => matches(run.scenario)),
      runRecords: sections.runRecords.filter((run) => matches(run.scenario)),
      analysisRecords: sections.analysisRecords.filter((session) => matches(session.scenario)),
    };
  }, [sections, normalizedFilter]);

  const visiblePendingRuns = runExpand.pending
    ? filteredSections.pendingRuns
    : filteredSections.pendingRuns.slice(0, MAX_VISIBLE_RUNS);
  const visibleRunRecords = runExpand.records
    ? filteredSections.runRecords
    : filteredSections.runRecords.slice(0, MAX_VISIBLE_RUNS);
  const visibleAnalysisRecords = runExpand.analysis
    ? filteredSections.analysisRecords
    : filteredSections.analysisRecords.slice(0, MAX_VISIBLE_RUNS);

  const watcherGuidance: KovaaKWatcherStatusV1 | null =
    runDiscovery === "available" && allListsEmpty && (watcherStatus === "no_candidates" || watcherStatus === "not_exporting")
      ? watcherStatus
      : null;

  const shouldPollHistory = useMemo(
    () => isDesktopRuntime() && (runs.length === 0 || runs.some((run) => !RUN_FINALIZED_STATES.has(run.finalization_state))),
    [runs],
  );

  useEffect(() => {
    if (!shouldPollHistory) return undefined;
    const interval = runs.length === 0 ? HISTORY_EMPTY_POLL_INTERVAL_MS : HISTORY_POLL_INTERVAL_MS;
    const timer = window.setInterval(() => { setNowTick(Date.now()); void loadHistory(); }, interval);
    return () => window.clearInterval(timer);
  }, [shouldPollHistory, runs, loadHistory]);

  const prevAnalyticRef = useRef<Map<string, boolean> | null>(null);
  useEffect(() => {
    const prev = prevAnalyticRef.current;
    const analytic = new Map(
      runs.map((run) => [run.run_ref, run.finalization_state === "finalized" && run.supported_input_modes.length > 0]),
    );
    if (prev !== null && [...analytic].some(([runRef, now]) => now && prev.get(runRef) === false)) {
      setReadyNoticeSeq((seq) => seq + 1);
    }
    prevAnalyticRef.current = analytic;
  }, [runs]);

  const toggleRun = (run: KovaaKRunListItem) => {
    if (selectedRunIds.includes(run.id)) {
      setSelectionNotice(null);
      setSelectedRunIds(selectedRunIds.filter((id) => id !== run.id));
    } else if (selectedCount >= MAX_SELECTED_RUNS) {
      setSelectionNotice(t("history.coachPill.limitNotice", { n: MAX_SELECTED_RUNS }));
    } else {
      setSelectionNotice(null);
      setSelectedRunIds([...selectedRunIds, run.id]);
    }
  };

  const toggleAnalysis = (session: SessionListItem) => {
    if (selectedAnalysisIds.includes(session.id)) {
      setSelectionNotice(null);
      setSelectedAnalysisIds(selectedAnalysisIds.filter((id) => id !== session.id));
    } else if (selectedCount >= MAX_SELECTED_RUNS) {
      setSelectionNotice(t("history.coachPill.limitNotice", { n: MAX_SELECTED_RUNS }));
    } else {
      setSelectionNotice(null);
      setSelectedAnalysisIds([...selectedAnalysisIds, session.id]);
    }
  };

  const startCoachAnalysis = () => {
    const draft = buildCoachAnalysisDraft({
      runs: runs.filter((run) => selectedRunIds.includes(run.id)),
      analyses: sessions
        .filter((session) => selectedAnalysisIds.includes(session.id))
        .map((session) => ({
          run_ref: session.analysis_ref,
          scenario: session.scenario ?? null,
          created_at: session.training_at ?? session.created_at ?? null,
        })),
    });
    if (!draft) return;
    window.sessionStorage.setItem(COACH_PENDING_INTENT_KEY, JSON.stringify({ draft }));
    router.push("/?intent=coach-analysis");
  };

  const updatedLabel = lastLoadedAt === null ? t("history.refresh.loading") : t("history.refresh.updatedAt", { ago: relativeUpdatedAt(nowTick, lastLoadedAt) });
  const updatedStale = lastLoadedAt !== null && nowTick - lastLoadedAt >= STALE_AFTER_MS;

  if (initialError && runs.length === 0 && sessions.length === 0) {
    return (
      <div className="task4-page-shell">
        <div className="task4-page-head" onMouseDown={startWindowDraggingOnBackground}>
          <div className="task4-col task4-head-col">
          <div className="task4-topbar-left">
            <IconButton label={t("history.page.backToCoach")} onClick={() => router.push("/")} size="compact" title={t("history.page.backToCoach")}><IconChevronLeft /></IconButton>
            <div className="task4-page-title">{t("history.page.title")}</div>
          </div>
          </div>
        </div>
        <div className="task4-page">
        <div className="task4-col">
          <ErrorState title={t("history.error.title")}>
            <p>{t("history.error.body")}</p>
            <Button onClick={() => void loadHistory(true)} variant="secondary">{t("history.error.retry")}</Button>
          </ErrorState>
        </div>
        </div>
      </div>
    );
  }

  return (
      <div className="task4-page-shell">
        <div className="task4-page-head" onMouseDown={startWindowDraggingOnBackground}>
          <div className="task4-col task4-head-col">
          <div className="task4-topbar-left">
            <IconButton label={t("history.page.backToCoach")} onClick={() => router.push("/")} size="compact" title={t("history.page.backToCoach")}><IconChevronLeft /></IconButton>
            <div className="task4-page-title">{t("history.page.title")}</div>
            <input
              aria-label={t("history.filter.ariaLabel")}
              className="task4-filter-input"
              onChange={(event) => setScenarioFilter(event.target.value)}
              placeholder={t("history.filter.placeholder")}
              type="text"
              value={scenarioFilter}
            />
            <button
              aria-label={lastLoadedAt === null ? t("history.refresh.ariaLoading") : t("history.refresh.ariaUpdatedAt", { ago: relativeUpdatedAt(nowTick, lastLoadedAt) })}
              className="task4-refresh-status"
              data-stale={updatedStale || undefined}
              onClick={() => void loadHistory()}
              title={t("history.refresh.title")}
              type="button"
            >
              <span aria-hidden="true" className="task4-refresh-icon" data-loading={refresh === "loading" || undefined}>
                <IconRefresh height={14} width={14} />
              </span>
              <span className="task4-refresh-text">{updatedLabel}</span>
            </button>
          </div>
          <button
            className="task4-coach-pill"
            data-active={selectedCount > 0 || undefined}
            disabled={selectedCount === 0}
            onClick={startCoachAnalysis}
            type="button"
          >
            {selectedCount > 0 ? t("history.coachPill.withCount", { n: selectedCount }) : t("history.coachPill.idle")}
          </button>
          {selectionNotice ? <Notice className="task4-head-notice" tone="info">{selectionNotice}</Notice> : null}
          </div>
        </div>
        <div className="task4-page">
        <div className="task4-col">
      {refresh === "unavailable" ? <Notice tone="warning" title={t("history.notice.refreshUnavailableTitle")}>{t("history.notice.refreshUnavailableBody")}</Notice> : null}
      {runDiscovery === "browser_unavailable" ? <Notice tone="info" title={t("history.notice.runDiscoveryDesktopTitle")}>{t("history.notice.runDiscoveryDesktopBody")}</Notice> : null}
      {runDiscovery === "service_unavailable" ? <Notice tone="warning" title={t("history.notice.runUnavailableTitle")}>{t("history.notice.runUnavailableBody")}</Notice> : null}
      {runDiscovery === "available" && allListsEmpty && shouldShowKovaakInstallGuide(kovaakDirectories) ? (
        <KovaakInstallGuideCard variant="notice" />
      ) : null}

      {watcherGuidance === "no_candidates" ? (
        <Empty className="task4-panel task4-state-panel" title={t("history.watcher.noCandidatesTitle")}>
          <p>{t("history.watcher.noCandidatesBody")}</p>
          <Button onClick={() => router.push("/settings#kovaak-directories")} size="compact" variant="secondary">
            {t("history.watcher.goSettings")}
          </Button>
        </Empty>
      ) : null}
      {watcherGuidance === "not_exporting" ? (
        <Empty className="task4-panel task4-state-panel" title={t("history.watcher.notExportingTitle")}>
          <p>{t("history.watcher.notExportingBody")}</p>
        </Empty>
      ) : null}

      <section className="task4-sec" aria-labelledby="pending-title">
        <div className="task4-sec-head task4-sec-collapsible" onClick={togglePendingRecords}>
          <h2 id="pending-title" className="task4-sec-title">{t("history.section.pending")}</h2>
          <span className="task4-sec-count">{filteredSections.pendingRuns.length}</span>
          <button
            aria-expanded={pendingRecordsOpen}
            aria-label={pendingRecordsOpen ? t("history.section.collapsePending") : t("history.section.expandPending")}
            className="task4-sec-caret"
            onClick={(event) => {
              event.stopPropagation();
              togglePendingRecords();
            }}
            type="button"
          >
            <IconChevronDown />
          </button>
        </div>
        {organizingCount > 0 ? (
          <p className="task4-queue-note">{t("history.finalization.organizing", { n: organizingCount })}</p>
        ) : null}
        {pendingRecordsOpen ? (filteredSections.pendingRuns.length === 0 ? (
          normalizedFilter ? (
            <Empty className="task4-panel task4-state-panel" title={t("history.filter.emptyTitle")}>{t("history.filter.emptyBody")}</Empty>
          ) : (
            <RunSectionState kind="pending" runDiscovery={runDiscovery} />
          )
        ) : (
          <div className="task4-panel">
            {groupByDay(visiblePendingRuns, (run) => run.training_at ?? run.created_at).map((group, groupIndex) => (
              <Fragment key={`${group.label}-${groupIndex}`}>
                <div className="task4-day-label">{t("history.day.group", { label: group.label, n: group.items.length })}</div>
                {group.items.map((run) => (
                  <RunRow
                    key={run.run_ref}
                    onDelete={handleDeleteRun}
                    onToggle={toggleRun}
                    run={run}
                    selected={selectedRunIds.includes(run.id)}
                  />
                ))}
              </Fragment>
            ))}
            {filteredSections.pendingRuns.length > MAX_VISIBLE_RUNS ? (
              <button
                className="task4-expand-toggle"
                onClick={() => toggleRunExpand("pending")}
                type="button"
              >
                {runExpand.pending ? t("history.expand.collapse") : t("history.expand.showAll", { n: filteredSections.pendingRuns.length })}
              </button>
            ) : null}
          </div>
        )) : null}
      </section>

      <section className="task4-sec" aria-labelledby="analysis-title">
        <div className="task4-sec-head task4-sec-collapsible" onClick={toggleAnalysisRecords}>
          <h2 id="analysis-title" className="task4-sec-title">{t("history.section.analysis")}</h2>
          <span className="task4-sec-count">{filteredSections.analysisRecords.length}</span>
          <button
            aria-expanded={analysisRecordsOpen}
            aria-label={analysisRecordsOpen ? t("history.section.collapseAnalysis") : t("history.section.expandAnalysis")}
            className="task4-sec-caret"
            onClick={(event) => {
              event.stopPropagation();
              toggleAnalysisRecords();
            }}
            type="button"
          >
            <IconChevronDown />
          </button>
        </div>
        {analysisRecordsOpen ? (
          filteredSections.analysisRecords.length === 0 ? (
            normalizedFilter ? (
              <Empty className="task4-panel task4-state-panel" title={t("history.filter.emptyTitle")}>{t("history.filter.emptyBody")}</Empty>
            ) : (
              <Empty className="task4-panel task4-state-panel" title={t("history.analysis.emptyTitle")}>
                {t("history.analysis.emptyBody")}
              </Empty>
            )
          ) : (
            <div className="task4-panel">
              {groupByDay(visibleAnalysisRecords, (session) => session.analysis_completed_at ?? session.finished_at ?? session.created_at).map((group, groupIndex) => (
                <Fragment key={`${group.label}-${groupIndex}`}>
                  <div className="task4-day-label">{t("history.day.group", { label: group.label, n: group.items.length })}</div>
                  {group.items.map((session) => (
                    <AnalysisRow
                      disabled={session.status !== "done"}
                      key={session.analysis_ref}
                      onToggle={toggleAnalysis}
                      selected={selectedAnalysisIds.includes(session.id)}
                      session={session}
                    />
                  ))}
                </Fragment>
              ))}
              {filteredSections.analysisRecords.length > MAX_VISIBLE_RUNS ? (
                <button
                  className="task4-expand-toggle"
                  onClick={() => toggleRunExpand("analysis")}
                  type="button"
                >
                  {runExpand.analysis ? t("history.expand.collapse") : t("history.expand.showAll", { n: filteredSections.analysisRecords.length })}
                </button>
              ) : null}
            </div>
          )
        ) : null}
      </section>

      <section className="task4-sec" aria-labelledby="runs-title">
        <div className="task4-sec-head task4-sec-collapsible" onClick={toggleRunRecords}>
          <h2 id="runs-title" className="task4-sec-title">{t("history.section.runs")}</h2>
          <span className="task4-sec-count">{filteredSections.runRecords.length}</span>
          <button
            aria-expanded={runRecordsOpen}
            aria-label={runRecordsOpen ? t("history.section.collapseRuns") : t("history.section.expandRuns")}
            className="task4-sec-caret"
            onClick={(event) => {
              event.stopPropagation();
              toggleRunRecords();
            }}
            type="button"
          >
            <IconChevronDown />
          </button>
        </div>
        {runRecordsOpen ? (
          filteredSections.runRecords.length === 0 ? (
            normalizedFilter ? (
              <Empty className="task4-panel task4-state-panel" title={t("history.filter.emptyTitle")}>{t("history.filter.emptyBody")}</Empty>
            ) : (
              <RunSectionState kind="records" runDiscovery={runDiscovery} />
            )
          ) : (
            <div className="task4-panel">
              {groupByDay(visibleRunRecords, (run) => run.training_at ?? run.created_at).map((group, groupIndex) => (
                <Fragment key={`${group.label}-${groupIndex}`}>
                  <div className="task4-day-label">{t("history.day.group", { label: group.label, n: group.items.length })}</div>
                  {group.items.map((run) => (
                    <RunRow
                      disabled={run.supported_input_modes.length === 0}
                      key={run.run_ref}
                      onDelete={handleDeleteRun}
                      onToggle={toggleRun}
                      run={run}
                      selected={selectedRunIds.includes(run.id)}
                    />
                  ))}
                </Fragment>
              ))}
              {filteredSections.runRecords.length > MAX_VISIBLE_RUNS ? (
                <button
                  className="task4-expand-toggle"
                  onClick={() => toggleRunExpand("records")}
                  type="button"
                >
                  {runExpand.records ? t("history.expand.collapse") : t("history.expand.showAll", { n: filteredSections.runRecords.length })}
                </button>
              ) : null}
            </div>
          )
        ) : null}
      </section>
        </div>
        </div>
      {readyNoticeSeq > 0 ? (
        <Toast
          key={readyNoticeSeq}
          onClose={() => setReadyNoticeSeq((current) => (current === readyNoticeSeq ? 0 : current))}
        >
          {t("history.notice.runsReady")}
        </Toast>
      ) : null}
      </div>
  );
}
