"use client";

import { useRouter } from "next/navigation";
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";

import {
  createCoachAgentRun,
  deleteCurrentTraining,
  getCoachAgentRun,
  getCoachAgentRunStreamUrl,
  getCoachSession,
  getCurrentTraining,
  listSessions,
  presentErrorV1Message,
  retryCoachAgentRun,
  stopCoachAgentRun,
} from "@/lib/api";
import { isDesktopRuntime, openExternalUrl, openKovaakScenario } from "@/lib/desktop";
import { logFrontendError } from "@/lib/frontend-log";
import { ANALYSIS_AUTO_TEACH_EVENT, COACH_PENDING_INTENT_KEY, COACH_SESSION_UPDATED_EVENT, TRIAL_QUESTION_ANSWERED_EVENT, computeAnalysisEtaSeconds, formatHistoryDate } from "@/lib/contracts";
import { discussionChipLabel, groupDiscussionChips, DISCUSSION_BAR_MAX_PINNED } from "@/lib/discussion-bar";
import { MEMBER_COPY, bothPoolsEmpty, classifyMemberGatewayError, formatMemberDate, gatewayErrorNotice } from "@/lib/member";
import { useMemberState } from "@/lib/member-state";
import { useTrialProvisioningWait } from "@/lib/trial-provisioning-wait";
import { MemberNotice, memberEndDate, memberNotice, memberNoticeText } from "@/components/task3/MemberChrome";
import { t, useT, type MessageKey } from "@/lib/i18n";
import { ACCOUNTS_BASE_URL } from "@/lib/infra-urls";
import { coachGreeting, coachHomeChips } from "@/lib/coach-home";
import { useKovaakInstallGuide } from "@/lib/kovaak-install-guide";
import { KovaakInstallGuideCard } from "@/components/kovaak/KovaakInstallGuideCard";
import { activeRunRefForSession, clearActiveRunRef, pinActiveRunRef } from "@/lib/coach-run-resume";
import {
  countReplacementChars,
  detectCorruptedReply,
  COACH_SEND_MIN_REPLACEMENT_CHARS,
  type CoachDisplayGuardResult,
} from "@/lib/coach-display-guard";
import { resolveCoachMessageAnalysisRefs } from "@/lib/coach-timepoints";
import {
  loadCoachSessionIfCurrent,
  mergeCoachSessionMessages,
  removeOptimisticCoachMessage,
  restoreCoachDraftAfterFailure,
  restoreCoachSelectionAfterFailure,
} from "@/lib/coach-session-state";
import {
  COACH_DRAFT_DEBOUNCE_MS,
  activeMentionQuery,
  applyMentionSelection,
  buildMentionCandidates,
  coachDraftStorageKey,
  filterMentionCandidates,
  hasStopRequestedEvent,
  readCoachDraftEnvelope,
  removeQueuedChip,
  stepSentHistory,
  truncateQueuePreview,
  writeCoachDraftEnvelope,
  type CoachDraftScope,
  type MentionCandidate,
  type QueuedChip,
} from "@/lib/composer";
import {
  QUOTE_MAX_CHARS,
  SEND_BUDGET_CHARS,
  composeQuotedContent,
  evaluateAssistantSelection,
  isWithinSendBudget,
  quoteHeader,
  messageArticleFromNode,
  parseQuotedContent,
  selectionAnchorRect,
  snapshotQuote,
  type CoachQuote,
} from "@/lib/quote";
import { CoachPresentationText } from "@/components/task7/CoachPresentationText";
import {
  asCoachPresentation,
  generationStatusFromMessage,
  generationStatusFromRunStatus,
  mergeCoachPartialSnapshot,
  type CoachPresentation,
  type CoachUiActionV1,
} from "@/lib/openui/presentation";
import { CoachModelMenu } from "./CoachModelMenu";
import {
  CoachWorkStream,
  ElapsedTicker,
  freezeThinkingSegment,
  mergeThinkingTextPartial,
  settleTerminalWorkSegments,
  startThinkingTurn,
  type CoachToolStep,
  type CoachWorkSegment,
} from "./CoachRunActivity";
import type {
  CoachAgentRunEventV1,
  CoachAgentRunV1,
  CoachAnalysisMount,
  CoachThreadMessageOut,
  CurrentTrainingItemV1,
  CurrentTrainingV1,
  ProviderProfileState,
  SessionListItem,
} from "@/lib/types";
import { IconChevronDown, IconClose, IconHistory, IconPlus, IconSend, IconStop } from "@/ui/icons";
import { Button, ErrorState, IconButton, Status, Toast, useAnimatedPresence } from "@/ui/primitives";

type CoachCapability = "loading" | ProviderProfileState | "unavailable";

const TRIAL_SUBSCRIBE_URL = `${ACCOUNTS_BASE_URL}/pay`;

function capabilityLabel(capability: Exclude<CoachCapability, "loading" | "ready">): string {
  switch (capability) {
    case "unconfigured": return t("coach.capability.unconfigured");
    case "auth_expired": return t("coach.capability.authExpired");
    case "needs_reauth": return t("coach.capability.needsReauth");
    case "model_unavailable": return t("coach.capability.modelUnavailable");
    case "connection_failed": return t("coach.capability.connectionFailed");
    case "unavailable": return t("coach.capability.unavailable");
  }
}


function runPresentation(run: CoachAgentRunV1): CoachPresentation | null {
  return asCoachPresentation(run.partial_presentation);
}

function runErrorTitle(error: CoachAgentRunV1["error"]): string {
  switch (error?.domain) {
    case "network": return t("coach.runError.network");
    case "model": return t("coach.runError.model");
    case "permission": return t("coach.runError.permission");
    case "tool": return t("coach.runError.tool");
    default: return t("coach.runError.default");
  }
}

function requestFeedback(error: unknown): string {
  if (!(error instanceof Error)) return t("coach.send.failedRetry");
  if (error.name === "DesktopRuntimeUnavailableError") {
    return t("coach.send.desktopRuntimeUnavailable");
  }
  if (error.name.startsWith("ApiError_") && error.message.trim()) {
    return t("coach.send.failedWithReason", { reason: error.message });
  }
  return t("coach.send.failedRetry");
}

function trainingStatusLabel(status: CurrentTrainingItemV1["status"]): string {
  switch (status) {
    case "active": return t("coach.training.statusActive");
    case "planned": return t("coach.training.statusPlanned");
    case "completed": return t("coach.training.statusCompleted");
    case "cancelled": return t("coach.training.statusCancelled");
  }
}

function trainingSummaryItem(training: CurrentTrainingV1): CurrentTrainingItemV1 | null {
  return training.items.find((item) => item.status === "active") ?? training.items[0] ?? null;
}

function validKovaaKItemName(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.trim().length <= 120;
}

const SELECTION_TOOLBAR_HALF_WIDTH = 84;

type ToolStep = CoachToolStep;

type MentionRefChip = { token: string; label: string };

const TOOL_COMMAND_KEYS: Record<string, MessageKey> = {
  get_analysis_summary: "coach.tool.getAnalysisSummary",
  get_coach_knowledge: "coach.tool.getCoachKnowledge",
  run_product_command: "coach.tool.runProductCommand",
  read: "coach.tool.readFile",
  write: "coach.tool.writeFile",
  ls: "coach.tool.browseFiles",
  "run.list": "coach.tool.runList",
  "run.get": "coach.tool.runGet",
  "history.list": "coach.tool.historyList",
  "history.trend": "coach.tool.historyTrend",
  "analysis.get": "coach.tool.analysisGet",
  "analysis.compare": "coach.tool.analysisCompare",
  "analysis.create_from_run": "coach.tool.analysisCreateFromRun",
  "analysis.retry": "coach.tool.analysisRetry",
  "analysis.delete": "coach.tool.analysisDelete",
  "analysis.evidence.list": "coach.tool.evidenceList",
  "analysis.evidence.signal_window": "coach.tool.signalWindow",
  "analysis.evidence.compare": "coach.tool.evidenceCompare",
  "analysis.run_facts.get": "coach.tool.runFacts",
  "analysis.outcomes.timeline": "coach.tool.outcomesTimeline",
  "analysis.metrics.distribution": "coach.tool.metricsDistribution",
  "analysis.events.list": "coach.tool.eventsList",
  "analysis.events.get": "coach.tool.eventGet",
  "analysis.events.rank": "coach.tool.eventsRank",
  "analysis.events.filter": "coach.tool.eventsFilter",
  "analysis.events.aggregate": "coach.tool.eventsAggregate",
  "analysis.events.co_occurrence": "coach.tool.eventsCoOccurrence",
  "analysis.events.sequence": "coach.tool.eventsSequence",
  "training_plan.generate_draft": "coach.tool.planGenerateDraft",
  "training_plan.save": "coach.tool.planSave",
  "training_plan.activate": "coach.tool.planActivate",
  "training_plan.pause": "coach.tool.planPause",
  "training_plan.adjust": "coach.tool.planAdjust",
  "training_plan.review": "coach.tool.planReview",
  "training_plan.item.add": "coach.tool.planItemAdd",
  "training_plan.execution.record": "coach.tool.planExecutionRecord",
  "training_plan.retest.record": "coach.tool.planRetestRecord",
  "profile.aiming.snapshot": "coach.tool.aimingSnapshot",
  "kovaak_scores.lookup": "coach.tool.kovaakScoresLookup",
  "kovaak_scores.refresh_connected": "coach.tool.kovaakScoresRefresh",
  "eloshapes.query": "coach.tool.eloshapesQuery",
  "purchase_links.lookup": "coach.tool.purchaseLinks",
  "peripheral_profile.get": "coach.tool.peripheralGet",
  "peripheral_profile.update": "coach.tool.peripheralUpdate",
  "product.readiness.get": "coach.tool.productReadiness",
  "navigation.open": "coach.tool.navigationOpen",
};

function toolCommandLabel(name: string): string {
  const key = TOOL_COMMAND_KEYS[name];
  return key === undefined ? name : t(key);
}

function stepFromToolEvent(event: CoachAgentRunEventV1, previous: CoachToolStep | null): CoachToolStep {
  const payload = event.payload ?? {};
  const toolCallId = typeof payload.tool_call_id === "string" ? payload.tool_call_id : null;
  const toolName = typeof payload.tool_name === "string" ? payload.tool_name : null;
  const commandName = typeof payload.command_name === "string" ? payload.command_name : null;
  const topic = typeof payload.topic === "string" ? payload.topic : null;
  const activityState = typeof payload.state === "string" ? payload.state : null;
  const argsPreview = typeof payload.args_preview === "string" ? payload.args_preview : null;
  const resultPreview = typeof payload.result_preview === "string" ? payload.result_preview : null;
  const durationMs =
    typeof payload.duration_ms === "number" && Number.isFinite(payload.duration_ms)
      ? Math.round(payload.duration_ms)
      : null;
  const createdAtMs = Date.parse(event.created_at);
  const warning = payload.warning_or_error;
  const warningMessage = warning && typeof warning === "object" && typeof (warning as { message?: unknown }).message === "string"
    ? (warning as { message: string }).message
    : null;
  const failed = activityState === "failed" || event.code === "failed" || event.code === "cancelled" || event.code === "unavailable";
  return {
    key: toolCallId ?? event.event_ref ?? `tool-${event.sequence}`,
    label: commandName
      ? toolCommandLabel(commandName)
      : previous?.label ?? (toolName
        ? toolCommandLabel(toolName)
        : topic ? t("coach.tool.getCoachKnowledge") : event.message),
    meta: warningMessage ?? (commandName ? null : topic ?? previous?.meta ?? null),
    state: (failed ? "fail" : activityState === "started" ? "active" : "done") as CoachToolStep["state"],
    command: commandName ?? previous?.command ?? null,
    durationMs: durationMs ?? previous?.durationMs ?? null,
    startedAtMs:
      activityState === "started" && Number.isFinite(createdAtMs)
        ? createdAtMs
        : previous?.startedAtMs ?? null,
    argsPreview: argsPreview ?? previous?.argsPreview ?? null,
    resultPreview: resultPreview ?? previous?.resultPreview ?? null,
  };
}

function deriveWorkSegments(run: CoachAgentRunV1 | null): CoachWorkSegment[] {
  if (!run) return [];
  const segments: CoachWorkSegment[] = [];
  const runStartMs = Number.isFinite(Date.parse(run.created_at)) ? Date.parse(run.created_at) : null;
  const stepIndex = new Map<string, number>();
  let thinkingCount = 0;
  const freezeLastThinking = (text: string | null, frozenAtMs: number | null) => {
    for (let i = segments.length - 1; i >= 0; i -= 1) {
      const segment = segments[i];
      if (segment.kind !== "thinking") continue;
      if (segment.streaming) {
        segments[i] = freezeThinkingSegment(segment, text, frozenAtMs);
      } else if (text) {
        segments[i] = { ...segment, text };
      }
      return;
    }
  };
  for (const event of run.events) {
    const payload = event.payload ?? {};
    if (event.type === "phase" && event.code === "compaction_started") {
      const startedAtMs = Date.parse(event.created_at);
      const segment: CoachWorkSegment = {
        kind: "compaction",
        key: event.event_ref ?? `compaction-${event.sequence}`,
        startedAtMs: Number.isFinite(startedAtMs) ? startedAtMs : null,
      };
      const index = segments.findIndex((item) => item.kind === "compaction");
      if (index >= 0) segments[index] = segment;
      else segments.push(segment);
      continue;
    }
    if (event.type === "phase" && (event.code === "compaction_completed" || event.code === "compaction_failed")) {
      const index = segments.findIndex((item) => item.kind === "compaction");
      if (index >= 0) segments.splice(index, 1);
      continue;
    }
    if (event.type === "phase" && event.code === "thinking_started") {
      if (payload.thinking_text === undefined) continue;
      const settledText = typeof payload.thinking_text === "string" ? payload.thinking_text : null;
      freezeLastThinking(settledText, Date.parse(event.created_at) || null);
      thinkingCount += 1;
      const startedAtMs = Date.parse(event.created_at);
      segments.push({
        kind: "thinking",
        key: event.event_ref ?? `think-${event.sequence}-${thinkingCount}`,
        text: "",
        streaming: true,
        startedAtMs: Number.isFinite(startedAtMs) ? startedAtMs : null,
        frozenMs: null,
      });
      continue;
    }
    if (event.type === "tool") {
      const key = typeof payload.tool_call_id === "string" ? payload.tool_call_id : event.event_ref ?? `tool-${event.sequence}`;
      const previousIndex = stepIndex.get(key);
      const previous = previousIndex != null ? segments[previousIndex] : undefined;
      const step = stepFromToolEvent(event, previous?.kind === "tool" ? previous.step : null);
      freezeLastThinking(null, Date.parse(event.created_at) || null);
      if (previousIndex != null && previous?.kind === "tool") {
        segments[previousIndex] = { kind: "tool", step };
      } else {
        stepIndex.set(step.key, segments.length);
        segments.push({ kind: "tool", step });
      }
      continue;
    }
    if (event.type === "text") {
      freezeLastThinking(null, Date.parse(event.created_at) || null);
    }
  }
  if ((run.status === "queued" || run.status === "running") && !segments.some((segment) => segment.kind === "tool" && segment.step.state === "active")) {
    if (run.status === "queued") {
      segments.push({
        kind: "tool",
        step: {
          key: "coach-active",
          label: t("coach.step.waitStart"),
          meta: null,
          state: "active",
          command: null,
          startedAtMs: runStartMs,
        },
      });
    } else if (segments.length === 0) {
      segments.push({
        kind: "tool",
        step: {
          key: "coach-running-placeholder",
          label: t("coach.step.understanding"),
          meta: null,
          state: "active",
          command: null,
          startedAtMs: runStartMs,
        },
      });
    }
  }
  return segments;
}

function videoTimeTargetFromRun(run: CoachAgentRunV1 | null): {
  analysisRef: string;
  timeMs: number;
  eventKey: string;
} | null {
  if (!run) return null;
  for (const event of run.events) {
    const payload = event.payload;
    if (!payload || typeof payload !== "object") continue;
    const candidate = (payload as Record<string, unknown>).ui_event ?? payload;
    if (
      candidate
      && typeof candidate === "object"
      && (candidate as Record<string, unknown>).schema_version === "coach_ui_event.v1"
      && (candidate as Record<string, unknown>).kind === "video_time"
    ) {
      const analysisRef = (candidate as Record<string, unknown>).analysis_ref;
      const timeMs = (candidate as Record<string, unknown>).time_ms;
      if (typeof analysisRef === "string" && typeof timeMs === "number" && Number.isFinite(timeMs)) {
        return {
          analysisRef,
          timeMs,
          eventKey: `${event.event_ref ?? event.sequence}:${analysisRef}:${timeMs}`,
        };
      }
    }
  }
  return null;
}
function scenarioTargetFromRun(run: CoachAgentRunV1 | null): {
  scenarioName: string;
  eventKey: string;
} | null {
  if (!run) return null;
  for (const event of run.events) {
    const payload = event.payload;
    if (!payload || typeof payload !== "object") continue;
    const candidate = (payload as Record<string, unknown>).ui_event ?? payload;
    if (
      candidate
      && typeof candidate === "object"
      && (candidate as Record<string, unknown>).schema_version === "coach_ui_event.v1"
      && (candidate as Record<string, unknown>).kind === "scenario"
    ) {
      const scenarioName = (candidate as Record<string, unknown>).scenario_name;
      if (typeof scenarioName === "string" && scenarioName.trim()) {
        const name = scenarioName.trim();
        return { scenarioName: name, eventKey: `${event.event_ref ?? event.sequence}:${name}` };
      }
    }
  }
  return null;
}

function kovaakIntentDraft(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const itemName = (value as { item_name?: unknown }).item_name;
  return validKovaaKItemName(itemName)
    ? t("coach.intent.kovaakItem", { name: itemName.trim() })
    : null;
}

function pendingIntentDraft(value: unknown): string | null {
  if (value && typeof value === "object") {
    const draft = (value as { draft?: unknown }).draft;
    if (typeof draft === "string" && draft.trim().length > 0 && draft.trim().length <= 240) {
      return draft.trim();
    }
  }
  return kovaakIntentDraft(value);
}

function UserMessageBody({ content }: { content: string }): ReactNode {
  const parsed = parseQuotedContent(content);
  return (
    <>
      {parsed.quotes.map((text, index) => (
        <blockquote className="task6-quote-block" key={index}>
          <span className="task6-quote-head">{quoteHeader()}</span>
          <p className="task6-quote-body">{text}</p>
        </blockquote>
      ))}
      <p>{parsed.text}</p>
    </>
  );
}

type ArchivedTurn = { segments: CoachWorkSegment[] };
const ARCHIVED_TURNS_KEY = "aiming-cookie.coach-archived-turns";
const ARCHIVED_TURNS_MAX = 24;

function archivedTurnFromLegacy(value: unknown): ArchivedTurn | null {
  if (!value || typeof value !== "object") return null;
  const record = value as { segments?: unknown; thinkingText?: unknown; thinkingMs?: unknown; steps?: unknown };
  if (Array.isArray(record.segments)) return { segments: record.segments as CoachWorkSegment[] };
  const thinkingText = typeof record.thinkingText === "string" && record.thinkingText.trim().length > 0
    ? record.thinkingText
    : null;
  const steps = Array.isArray(record.steps) ? (record.steps as CoachToolStep[]) : [];
  if (!thinkingText && steps.length === 0) return null;
  const segments: CoachWorkSegment[] = [];
  if (thinkingText) {
    segments.push({
      kind: "thinking",
      key: "legacy-think",
      text: thinkingText,
      streaming: false,
      startedAtMs: null,
      frozenMs: typeof record.thinkingMs === "number" ? record.thinkingMs : null,
    });
  }
  for (const step of steps) segments.push({ kind: "tool", step });
  return { segments };
}

function readArchivedTurns(): Map<string, ArchivedTurn> {
  if (typeof window === "undefined") return new Map();
  try {
    const raw = window.localStorage.getItem(ARCHIVED_TURNS_KEY);
    if (!raw) return new Map();
    const entries = Object.entries(JSON.parse(raw) as Record<string, unknown>);
    const restored = new Map<string, ArchivedTurn>();
    for (const [key, value] of entries) {
      const turn = archivedTurnFromLegacy(value);
      if (turn) restored.set(key, turn);
    }
    return restored;
  } catch {
    return new Map();
  }
}

function persistArchivedTurns(map: Map<string, ArchivedTurn>) {
  if (typeof window === "undefined") return;
  try {
    let entries = [...map.entries()];
    if (entries.length > ARCHIVED_TURNS_MAX) entries = entries.slice(-ARCHIVED_TURNS_MAX);
    window.localStorage.setItem(ARCHIVED_TURNS_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
  }
}

function useExitAnimation<K extends number | string>(
  onFinalize: (key: K) => void,
  fallbackMs: number,
) {
  const [exitingKeys, setExitingKeys] = useState<K[]>([]);
  const timersRef = useRef(new Map<K, ReturnType<typeof setTimeout>>());

  const finalize = useCallback((key: K) => {
    const timer = timersRef.current.get(key);
    if (timer) {
      clearTimeout(timer);
      timersRef.current.delete(key);
    }
    setExitingKeys((current) => current.filter((item) => item !== key));
    onFinalize(key);
  }, [onFinalize]);

  const requestExit = useCallback((key: K) => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      finalize(key);
      return;
    }
    setExitingKeys((current) => (current.includes(key) ? current : [...current, key]));
    if (!timersRef.current.has(key)) {
      timersRef.current.set(key, setTimeout(() => finalize(key), fallbackMs));
    }
  }, [finalize, fallbackMs]);

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      timers.forEach(clearTimeout);
      timers.clear();
    };
  }, []);

  return { exitingKeys, requestExit, finalize };
}

function isMissingRunError(error: unknown): boolean {
  return error instanceof Error && error.name === "ApiError_404";
}

export function CoachPanel({
  capability,
  draftSession = false,
  sessionId = null,
  handoverSessionId = null,
  onEnsureSession,
  onHomeShellChange,
  onOpenVideo,
  pathname = "/history",
  softStartRun = null,
  onActiveRunChange,
  onCoachMessagesChange,
  trialPaywall = false,
}: {
  capability: CoachCapability;
  draftSession?: boolean;
  sessionId?: number | null;
  handoverSessionId?: number | null;
  onEnsureSession?: () => Promise<number | null>;
  onHomeShellChange?: (active: boolean) => void;
  onOpenVideo?: (analysisRef: string, timeMs?: number) => void;
  pathname?: string;
  softStartRun?: CoachAgentRunV1 | null;
  onActiveRunChange?: (active: boolean) => void;
  onCoachMessagesChange?: (texts: ReadonlyArray<string>) => void;
  trialPaywall?: boolean;
}) {
  const router = useRouter();
  const t = useT();
  const [messages, setMessages] = useState<CoachThreadMessageOut[]>([]);
  const [draft, setDraft] = useState("");
  const [run, setRun] = useState<CoachAgentRunV1 | null>(null);
  const member = useMemberState();
  const trialRetryRef = useRef<(runRef: string) => void>(() => {});
  const trialWait = useTrialProvisioningWait({
    refresh: () => member.refresh(),
    onArrived: (ref) => { trialRetryRef.current(ref); },
    onTimedOut: () => { logFrontendError("trial-provisioning", "trial_provisioning_timeout"); },
  });
  const [memberNoticeDismissed, setMemberNoticeDismissed] = useState(false);
  const [memberSoftNoticeDismissed, setMemberSoftNoticeDismissed] = useState(false);
  const memberQuotaOut = member.me !== null && member.me.member && bothPoolsEmpty(member.me);
  const memberConnectionLost = member.me !== null
    && (member.me.status === "expired" || member.me.status === "refunded")
    && bothPoolsEmpty(member.me);
  const trialWaitBlocking = trialWait.phase === "waiting";
  const sendBlockedByMember = memberQuotaOut || memberConnectionLost || trialWaitBlocking;
  const memberPeriodEnd = formatMemberDate(member.me?.period_end ?? null);
  const memberBlockNotice = memberQuotaOut
    ? MEMBER_COPY.quotaExhausted
    : memberConnectionLost
      ? MEMBER_COPY.connectionLost(memberPeriodEnd)
      : null;
  const memberSoftNoticeKey = memberBlockNotice ? null : memberNotice(member.me);
  const memberSoftNotice = memberSoftNoticeKey && memberSoftNoticeKey !== "lost" && member.me
    ? memberNoticeText(memberSoftNoticeKey, member.me, memberEndDate(member.me))
    : null;
  const [loadError, setLoadError] = useState(false);
  const [messagesSessionId, setMessagesSessionId] = useState<number | "draft" | null>(null);
  const refreshAbortRef = useRef<AbortController | null>(null);
  const [feedback, setFeedback] = useState<{ text: string; seq: number } | null>(null);
  const feedbackSeqRef = useRef(0);
  const notify = useCallback((message: string) => {
    feedbackSeqRef.current += 1;
    const seq = feedbackSeqRef.current;
    setFeedback({ text: message, seq });
  }, []);
  const [currentTraining, setCurrentTraining] = useState<CurrentTrainingV1 | null>(null);
  const [currentTrainingError, setCurrentTrainingError] = useState(false);
  const [trainingExpanded, setTrainingExpanded] = useState(false);
  const trainingPresence = useAnimatedPresence(trainingExpanded, 260);
  const [launchingScenarioRef, setLaunchingScenarioRef] = useState<string | null>(null);
  const [analysisSessionIds, setAnalysisSessionIds] = useState<number[]>([]);
  const [analysisRefs, setAnalysisRefs] = useState<CoachAnalysisMount[]>([]);
  const [deepReadAnalysisSessionIds, setDeepReadAnalysisSessionIds] = useState<number[]>([]);
  const pollRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const messagesRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const seenFeedCountRef = useRef(0);
  const [unreadCount, setUnreadCount] = useState(0);
  const appliedSoftStartRef = useRef<string | null>(null);
  const refreshRevisionRef = useRef(0);
  const trainingRefreshRevisionRef = useRef(0);
  const optimisticMessageIdRef = useRef(-1);
  const sendingRef = useRef(false);
  const [liveSegments, setLiveSegments] = useState<CoachWorkSegment[]>([]);
  const liveSegmentsRef = useRef<CoachWorkSegment[]>([]);
  liveSegmentsRef.current = liveSegments;
  const partialKeyRef = useRef(0);
  const segmentedThinkingRef = useRef(false);

  const clearThinkingStream = useCallback(() => {
    setLiveSegments([]);
  }, []);

  const [failedCard, setFailedCard] = useState<
    null | { sessionId: number; runRef: string; title: string; message: string; code: string | null; retryable: boolean }
  >(null);
  useEffect(() => {
    if (run && ["queued", "running"].includes(run.status)) {
      setFailedCard(null);
      return;
    }
    if (run?.status === "failed" && run.error) {
      setFailedCard({
        sessionId: run.session_id,
        runRef: run.run_ref,
        title: runErrorTitle(run.error),
        message: run.error.message,
        code: run.error.code ?? null,
        retryable: run.error.retryable,
      });
    }
  }, [run]);

  useEffect(() => {
    const failedCode = run?.status === "failed"
      ? run.error?.code ?? null
      : failedCard?.code ?? null;
    if (failedCode === "trial_provisioning" && trialWait.phase === "idle") {
      const ref = run?.run_ref ?? failedCard?.runRef ?? null;
      if (ref) trialWait.begin(ref);
    }
    if (failedCode !== "trial_provisioning" && (trialWait.phase === "waiting" || trialWait.phase === "arrived")) {
      trialWait.reset();
    }
  }, [run?.status, run?.error?.code, run?.run_ref, failedCard?.code, failedCard?.runRef, trialWait.phase]);

  const [archivedTurns, setArchivedTurns] = useState<Map<string, ArchivedTurn>>(readArchivedTurns);
  const archivedTurnsRef = useRef(archivedTurns);
  archivedTurnsRef.current = archivedTurns;

  const applyLiveActivity = useCallback((event: CoachAgentRunEventV1) => {
    const payload = event.payload ?? {};
    const createdAtMs = Date.parse(event.created_at);
    if (event.type === "phase" && event.code === "compaction_started") {
      const segment: CoachWorkSegment = {
        kind: "compaction",
        key: event.event_ref ?? `live-compaction-${event.sequence}`,
        startedAtMs: Number.isFinite(createdAtMs) ? createdAtMs : Date.now(),
      };
      setLiveSegments((current) => {
        const index = current.findIndex((item) => item.kind === "compaction");
        if (index >= 0) {
          const next = [...current];
          next[index] = segment;
          return next;
        }
        return [...current, segment];
      });
      return;
    }
    if (event.type === "phase" && (event.code === "compaction_completed" || event.code === "compaction_failed")) {
      setLiveSegments((current) => {
        if (!current.some((item) => item.kind === "compaction")) return current;
        return current.filter((item) => item.kind !== "compaction");
      });
      return;
    }
    if (event.type === "phase" && event.code === "thinking_started") {
      if (payload.thinking_text === undefined) return;
      segmentedThinkingRef.current = true;
      const settledText = typeof payload.thinking_text === "string" ? payload.thinking_text : null;
      setLiveSegments((current) => startThinkingTurn(current, {
        key: event.event_ref ?? `live-think-${event.sequence}`,
        previousText: settledText,
        frozenAtMs: createdAtMs || Date.now(),
        startedAtMs: Number.isFinite(createdAtMs) ? createdAtMs : Date.now(),
      }));
      return;
    }
    if (event.type === "tool") {
      const step = stepFromToolEvent(event, null);
      const frozenAt = Number.isFinite(createdAtMs) ? createdAtMs : Date.now();
      setLiveSegments((current) => {
        const next = [...current];
        for (let i = next.length - 1; i >= 0; i -= 1) {
          const segment = next[i];
          if (segment.kind !== "thinking") continue;
          if (segment.streaming) next[i] = freezeThinkingSegment(segment, null, frozenAt);
          break;
        }
        const index = next.findIndex((segment) => segment.kind === "tool" && segment.step.key === step.key);
        if (index >= 0) {
          const existing = next[index];
          if (existing.kind === "tool") next[index] = { kind: "tool", step: stepFromToolEvent(event, existing.step) };
        } else {
          next.push({ kind: "tool", step });
        }
        return next;
      });
    }
  }, []);

  const [queuedChipsBySession, setQueuedChipsBySession] = useState<Record<number, QueuedChip[]>>({});
  const queuedChipsRef = useRef<Record<number, QueuedChip[]>>({});
  queuedChipsRef.current = queuedChipsBySession;
  const chipSeqRef = useRef(0);
  const queueSessionId = sessionId ?? run?.session_id ?? null;
  const queuedChips = queueSessionId != null ? queuedChipsBySession[queueSessionId] ?? [] : [];
  const enqueueQueuedItem = useCallback((sessionId: number, text: string, refs?: string[]) => {
    const content = text.trim();
    if (!content) return;
    chipSeqRef.current += 1;
    const id = chipSeqRef.current;
    setQueuedChipsBySession((chips) => ({
      ...chips,
      [sessionId]: [...chips[sessionId] ?? [], { id, text: content, ...(refs?.length ? { refs } : {}) }],
    }));
  }, []);
  const removeQueuedChipIn = useCallback((sessionId: number, id: number) => {
    setQueuedChipsBySession((chips) => ({ ...chips, [sessionId]: removeQueuedChip(chips[sessionId] ?? [], id) }));
  }, []);
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const mentionCaretRef = useRef<number | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const trainingPopRef = useRef<HTMLDivElement | null>(null);
  const trainingChipRef = useRef<HTMLButtonElement | null>(null);
  const trainingChipLabelRef = useRef<HTMLSpanElement | null>(null);

  const composerInputRef = useRef<HTMLDivElement | null>(null);
  const autosizeComposer = useCallback(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    const cs = getComputedStyle(ta);
    const line = parseFloat(cs.lineHeight) || 18;
    const max = parseFloat(cs.paddingTop) + line * 8 + parseFloat(cs.paddingBottom);
    ta.style.height = "auto";
    ta.style.height = `${Math.min(ta.scrollHeight, max)}px`;
    ta.style.overflowY = ta.scrollHeight > max + 1 ? "auto" : "hidden";
  }, []);
  useLayoutEffect(() => {
    autosizeComposer();
  }, [draft, autosizeComposer]);
  useEffect(() => {
    const input = composerInputRef.current;
    if (!input) return undefined;
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => autosizeComposer()) : null;
    if (ro) ro.observe(input);
    const cornerEl = input.querySelector(".task6-composer-corner");
    const mo = typeof MutationObserver !== "undefined" && cornerEl ? new MutationObserver(() => autosizeComposer()) : null;
    if (mo && cornerEl) mo.observe(cornerEl, { childList: true, subtree: true });
    return () => {
      ro?.disconnect();
      mo?.disconnect();
    };
  }, [autosizeComposer]);
  const [quotes, setQuotes] = useState<CoachQuote[]>([]);
  const quoteSeqRef = useRef(0);
  const [selectionBar, setSelectionBar] = useState<
    { text: string; left: number; top: number; flipBelow: boolean } | null
  >(null);
  const selectionToolbarRef = useRef<HTMLDivElement | null>(null);
  const sentHistoryRef = useRef<string[]>([]);
  const historyIndexRef = useRef<number | null>(null);
  const historyBackupRef = useRef<string | null>(null);
  const activeRunRef = useRef<CoachAgentRunV1 | null>(null);
  useEffect(() => {
    activeRunRef.current = run;
  }, [run]);
  const composerBusy = Boolean(run && ["queued", "running"].includes(run.status));

  const [optimisticStopRunRef, setOptimisticStopRunRef] = useState<string | null>(null);
  const runStopping = Boolean(
    composerBusy && run && (optimisticStopRunRef === run.run_ref || hasStopRequestedEvent(run.events)),
  );
  const runStoppingRef = useRef(runStopping);
  runStoppingRef.current = runStopping;
  const latestRunRef = useRef<CoachAgentRunV1 | null>(run);
  latestRunRef.current = run;
  useEffect(() => {
    if (optimisticStopRunRef == null) return;
    if (!run || run.run_ref !== optimisticStopRunRef || !composerBusy) setOptimisticStopRunRef(null);
  }, [run, composerBusy, optimisticStopRunRef]);

  const interruptedRetryText = (index: number): string | null => {
    for (let i = index - 1; i >= 0; i -= 1) {
      if (messages[i].role === "user") return messages[i].content;
    }
    return null;
  };

  const draftScope: CoachDraftScope = draftSession
    ? { kind: "new-convo" }
    : sessionId == null
      ? { kind: "pending-convo" }
      : { kind: "session", sessionId };
  const draftStorageKey = coachDraftStorageKey(draftScope);
  const draftRestoredRef = useRef(false);
  useEffect(() => {
    const restored = readCoachDraftEnvelope(window.localStorage, draftStorageKey);
    setDraft(restored.text);
    setQuotes(restored.quotes);
    historyIndexRef.current = null;
    historyBackupRef.current = null;
  }, [draftStorageKey]);
  useEffect(() => {
    if (!draftRestoredRef.current) {
      draftRestoredRef.current = true;
      return;
    }
    const timer = setTimeout(
      () => writeCoachDraftEnvelope(window.localStorage, draftStorageKey, { text: draft, quotes }),
      COACH_DRAFT_DEBOUNCE_MS,
    );
    return () => clearTimeout(timer);
  }, [draft, quotes, draftStorageKey]);
  const clearComposerDraftStorage = () => {
    const empty = { text: "", quotes: [] as CoachQuote[] };
    writeCoachDraftEnvelope(window.localStorage, draftStorageKey, empty);
    writeCoachDraftEnvelope(window.localStorage, coachDraftStorageKey({ kind: "new-convo" }), empty);
    writeCoachDraftEnvelope(window.localStorage, coachDraftStorageKey({ kind: "pending-convo" }), empty);
  };

  const activeSessionKey = draftSession ? "draft" : `session:${sessionId ?? "primary"}`;
  const activeSessionKeyRef = useRef(activeSessionKey);
  const runBySessionRef = useRef(new Map<string, CoachAgentRunV1>());
  activeSessionKeyRef.current = activeSessionKey;
  const archivedTurn = archivedTurns.get(activeSessionKey) ?? null;
  const clearArchivedTurn = useCallback(() => {
    setArchivedTurns((current) => {
      const nextTurns = new Map(current);
      nextTurns.delete(activeSessionKeyRef.current);
      persistArchivedTurns(nextTurns);
      return nextTurns;
    });
  }, []);

  const topicRunRef = run?.analysis_refs?.length ? run.analysis_refs[0] : null;
  const topicSessionRef = analysisSessionIds.length ? `analysis:${analysisSessionIds[0]}` : null;
  const deepReadRunRef = run?.deep_read_analysis_refs?.length
    ? run.deep_read_analysis_refs[run.deep_read_analysis_refs.length - 1]
    : null;
  const deepReadSessionRef = deepReadAnalysisSessionIds.length
    ? `analysis:${deepReadAnalysisSessionIds[deepReadAnalysisSessionIds.length - 1]}`
    : null;
  const defaultAnalysisRef = topicRunRef ?? topicSessionRef ?? deepReadRunRef ?? deepReadSessionRef;

  const messageAnalysisRefs = useMemo(
    () => resolveCoachMessageAnalysisRefs(messages, analysisRefs),
    [messages, analysisRefs],
  );

  const messageGuardHits = useMemo(() => {
    const hits = new Map<number, CoachDisplayGuardResult>();
    for (const message of messages) {
      if (message.role !== "assistant") continue;
      const result = detectCorruptedReply(message.content);
      if (result.hit) hits.set(message.id, result);
    }
    return hits;
  }, [messages]);
  const guardReportedIdsRef = useRef<Set<number>>(new Set());
  useEffect(() => {
    for (const [messageId, result] of messageGuardHits) {
      if (guardReportedIdsRef.current.has(messageId)) continue;
      guardReportedIdsRef.current.add(messageId);
      logFrontendError(
        "coach-display-guard",
        `message=${messageId} maxRun=${result.maxRun} density=${result.density.toFixed(4)} len=${result.len}`,
      );
    }
  }, [messageGuardHits]);

  const optimisticOwnerRef = useRef<Map<number, number[]>>(new Map());

  const refresh = useCallback(async () => {
    if (capability !== "ready") return;
    if (draftSession) {
      setMessages([]);
      setMessagesSessionId("draft");
      setAnalysisSessionIds([]);
      setAnalysisRefs([]);
      setDeepReadAnalysisSessionIds([]);
      setLoadError(false);
      return;
    }
    if (sessionId == null) {
      if (handoverSessionId == null) {
        setMessages([]);
        setMessagesSessionId(null);
        setRun(null);
        setFailedCard(null);
        setAnalysisSessionIds([]);
        setAnalysisRefs([]);
        setDeepReadAnalysisSessionIds([]);
        setLoadError(false);
        return;
      }
      setMessages((current) => current.filter((message) => message.id < 0));
      setMessagesSessionId(null);
      setAnalysisSessionIds([]);
      setAnalysisRefs([]);
      setDeepReadAnalysisSessionIds([]);
      setLoadError(false);
      return;
    }
    const revision = ++refreshRevisionRef.current;
    refreshAbortRef.current?.abort();
    const controller = new AbortController();
    refreshAbortRef.current = controller;
    try {
      await loadCoachSessionIfCurrent({
        sessionId,
        revision,
        currentRevision: () => refreshRevisionRef.current,
        signal: controller.signal,
        load: (id, signal) => getCoachSession(id, { signal }),
        commit: (detail) => {
          setMessages((current) => mergeCoachSessionMessages(
            current,
            detail.messages ?? [],
            optimisticOwnerRef.current.get(sessionId) ?? [],
          ));
          setMessagesSessionId(sessionId);
          setAnalysisSessionIds(detail.analysis_session_ids ?? []);
          setAnalysisRefs(detail.analysis_refs ?? []);
          setDeepReadAnalysisSessionIds(detail.deep_read_analysis_session_ids ?? []);
          setLoadError(false);
        },
      });
    } catch {
      if (!controller.signal.aborted && revision === refreshRevisionRef.current) setLoadError(true);
    }
  }, [capability, draftSession, sessionId, handoverSessionId]);

  const prevSessionKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const prevKey = prevSessionKeyRef.current;
    prevSessionKeyRef.current = activeSessionKey;
    const migrating = prevKey !== null && prevKey !== activeSessionKey
      ? runBySessionRef.current.get(prevKey)
      : null;
    if (
      prevKey !== null
      && migrating
      && ["queued", "running"].includes(migrating.status)
      && sessionId != null
      && migrating.session_id === sessionId
    ) {
      runBySessionRef.current.delete(prevKey);
      runBySessionRef.current.set(activeSessionKey, migrating);
      setRun(migrating);
      setUnreadCount(0);
      stickToBottomRef.current = true;
      return;
    }
    const restored = runBySessionRef.current.get(activeSessionKey) ?? null;
    setRun(restored != null && ["queued", "running"].includes(restored.status) ? restored : null);
    setUnreadCount(0);
    stickToBottomRef.current = true;
    clearThinkingStream();
  }, [activeSessionKey, clearThinkingStream, sessionId]);

  useEffect(() => {
    if (run) {
      runBySessionRef.current.set(activeSessionKeyRef.current, run);
    } else {
      runBySessionRef.current.delete(activeSessionKeyRef.current);
    }
  }, [run]);

  const activeRunRefKey = run?.run_ref ?? null;
  const activeRunSessionId = run?.session_id ?? null;
  const activeRunStatus = run?.status ?? null;
  const pinnedRunRef = useRef<{ sessionId: number; runRef: string } | null>(null);
  useEffect(() => {
    if (activeRunRefKey != null && activeRunSessionId != null) {
      if (activeRunStatus === "queued" || activeRunStatus === "running") {
        const already = pinnedRunRef.current;
        if (already && already.sessionId === activeRunSessionId && already.runRef === activeRunRefKey) return;
        pinActiveRunRef(window.localStorage, activeRunSessionId, activeRunRefKey);
        pinnedRunRef.current = { sessionId: activeRunSessionId, runRef: activeRunRefKey };
        return;
      }
      if (pinnedRunRef.current?.runRef === activeRunRefKey) {
        clearActiveRunRef(window.localStorage, pinnedRunRef.current.sessionId);
        pinnedRunRef.current = null;
      }
      return;
    }
    const pinned = pinnedRunRef.current;
    if (pinned && (sessionId == null || pinned.sessionId === sessionId)) {
      clearActiveRunRef(window.localStorage, pinned.sessionId);
      pinnedRunRef.current = null;
    }
  }, [activeRunRefKey, activeRunSessionId, activeRunStatus, sessionId]);

  const resumedRunKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (capability !== "ready" || draftSession || sessionId == null) return undefined;
    const pinned = activeRunRefForSession(window.localStorage, sessionId);
    if (!pinned) return undefined;
    if (activeRunRefKey === pinned && (activeRunStatus === "queued" || activeRunStatus === "running")) {
      return undefined;
    }
    const resumeKey = `${sessionId}:${pinned}`;
    if (resumedRunKeyRef.current === resumeKey) return undefined;
    let cancelled = false;
    void (async () => {
      try {
        const restored = await getCoachAgentRun(pinned, { sessionId });
        if (cancelled) return;
        if (activeRunRefForSession(window.localStorage, sessionId) !== pinned) return;
        resumedRunKeyRef.current = resumeKey;
        if (["queued", "running"].includes(restored.status)) {
          stickToBottomRef.current = true;
          setRun(restored);
          return;
        }
        clearActiveRunRef(window.localStorage, sessionId);
        if (restored.status === "failed") setRun(restored);
        void refresh();
      } catch (error) {
        if (cancelled) return;
        if (isMissingRunError(error)) {
          clearActiveRunRef(window.localStorage, sessionId);
          void refresh();
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [activeRunRefKey, activeRunStatus, capability, draftSession, refresh, sessionId]);

  const handledVideoEventsRef = useRef(new Set<string>());
  useEffect(() => {
    if (!onOpenVideo) return;
    const target = videoTimeTargetFromRun(run);
    if (!target || handledVideoEventsRef.current.has(target.eventKey)) return;
    handledVideoEventsRef.current.add(target.eventKey);
    onOpenVideo(target.analysisRef, target.timeMs);
  }, [onOpenVideo, run]);

  const handledScenarioEventsRef = useRef(new Set<string>());
  useEffect(() => {
    const target = scenarioTargetFromRun(run);
    if (!target || handledScenarioEventsRef.current.has(target.eventKey)) return;
    handledScenarioEventsRef.current.add(target.eventKey);
    void openKovaakScenario(target.scenarioName)
      .then((result) => {
        if (result.status !== "scenario_dispatched") notify(result.message);
      })
      .catch(() => notify(t("coach.toast.kovaakOpenFailed")));
  }, [notify, run]);

  const discussionAnalysisIds = useMemo(() => {
    const ids = new Set<number>();
    for (const ref of run?.analysis_refs ?? []) {
      const match = /^analysis:([1-9][0-9]*)$/.exec(ref);
      if (match) ids.add(Number(match[1]));
    }
    for (const id of analysisSessionIds) ids.add(id);
    return [...ids];
  }, [analysisSessionIds, run?.analysis_refs]);

  type DiscussionAnalysisInfo = { scenario: string | null; runId: number | null; when: string | null };
  const [analysisScenarios, setAnalysisScenarios] = useState<Record<number, DiscussionAnalysisInfo>>({});
  const discussionAnalysisKey = discussionAnalysisIds.join(",");
  useEffect(() => {
    if (!discussionAnalysisKey) {
      setAnalysisScenarios({});
      return;
    }
    let cancelled = false;
    void listSessions()
      .then((response) => {
        if (cancelled) return;
        const map: Record<number, DiscussionAnalysisInfo> = {};
        for (const item of response.sessions) {
          map[item.id] = {
            scenario: item.scenario ?? null,
            runId: item.kovaak_run_id ?? null,
            when: item.training_at ?? item.created_at ?? null,
          };
        }
        setAnalysisScenarios(map);
      })
      .catch(() => {
        if (!cancelled) setAnalysisScenarios({});
      });
    return () => { cancelled = true; };
  }, [discussionAnalysisKey]);

  const [discussionOverflowOpen, setDiscussionOverflowOpen] = useState(false);
  const discussionBarRef = useRef<HTMLDivElement | null>(null);
  const [discussionPinnedCount, setDiscussionPinnedCount] = useState(DISCUSSION_BAR_MAX_PINNED);
  const discussionChipsRef = useRef<HTMLDivElement | null>(null);
  const discussionShrinkFailedRowWidthRef = useRef<number | null>(null);
  const [discussionRowWidthTick, setDiscussionRowWidthTick] = useState(0);
  useEffect(() => {
    if (!discussionOverflowOpen) return undefined;
    const onPointerDown = (event: MouseEvent) => {
      if (discussionBarRef.current && !discussionBarRef.current.contains(event.target as Node)) {
        setDiscussionOverflowOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") setDiscussionOverflowOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [discussionOverflowOpen]);
  const discussionChips = discussionAnalysisIds.map((id) => ({
    id,
    label: discussionChipLabel(id, analysisScenarios[id]),
  }));
  const discussionLabelsKey = discussionChips.map((chip) => chip.label).join("\n");
  const { pinned: pinnedDiscussionChips, overflow: overflowDiscussionChips } = groupDiscussionChips(discussionChips, discussionPinnedCount);

  const [pendingAnalyses, setPendingAnalyses] = useState<
    { id: number; scenario: string | null; runId: number | null; startedAtMs: number | null }[]
  >([]);
  const [sessionsSnapshot, setSessionsSnapshot] = useState<SessionListItem[]>([]);
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const seenRunning = new Set<number>();
    const tick = async () => {
      if (cancelled) return;
      let fast = false;
      try {
        const response = await listSessions();
        if (cancelled) return;
        setSessionsSnapshot(response.sessions);
        const pending = response.sessions
          .filter((item) => item.status === "queued" || item.status === "running")
          .sort((a, b) => b.id - a.id)
          .map((item) => ({
            id: item.id,
            scenario: item.scenario ?? null,
            runId: item.kovaak_run_id ?? null,
            startedAtMs: (() => {
              const parsed = Date.parse(item.started_at ?? item.created_at);
              return Number.isFinite(parsed) ? parsed : null;
            })(),
          }));
        setPendingAnalyses(pending);
        fast = pending.length > 0;
        const finished: number[] = [];
        for (const item of response.sessions) {
          if (item.status === "queued" || item.status === "running") {
            seenRunning.add(item.id);
          } else if (item.status === "done" && seenRunning.has(item.id)) {
            seenRunning.delete(item.id);
            finished.push(item.id);
          } else {
            seenRunning.delete(item.id);
          }
        }
        for (const id of finished) {
          window.dispatchEvent(new CustomEvent(ANALYSIS_AUTO_TEACH_EVENT, {
            detail: { analysis_ref: `analysis:${id}` },
          }));
        }
      } catch {
        if (!cancelled) setPendingAnalyses([]);
      } finally {
        if (!cancelled) timer = setTimeout(tick, fast ? 3000 : 10000);
      }
    };
    void tick();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, []);

  const ANALYSIS_ETA_COMMANDS = new Set(["analysis.create_from_run", "analysis.retry"]);
  const currentAnalysisType = useMemo(
    () =>
      sessionsSnapshot.find((item) => item.status === "queued" || item.status === "running")
        ?.analysis_type ?? null,
    [sessionsSnapshot],
  );
  const analysisEtaSeconds = useMemo(
    () => computeAnalysisEtaSeconds(sessionsSnapshot, { currentAnalysisType }),
    [sessionsSnapshot, currentAnalysisType],
  );

  const refreshCurrentTraining = useCallback(async () => {
    const revision = ++trainingRefreshRevisionRef.current;
    try {
      const training = await getCurrentTraining();
      if (revision !== trainingRefreshRevisionRef.current) return;
      if (training.schema_version !== "current_training.v1") {
        setCurrentTraining(null);
        setCurrentTrainingError(true);
        return;
      }
      setCurrentTraining(training);
      setCurrentTrainingError(false);
    } catch {
      if (revision === trainingRefreshRevisionRef.current) setCurrentTrainingError(true);
    }
  }, []);

  const handleDeleteTrainingPlan = useCallback(async () => {
    try {
      await deleteCurrentTraining();
    } finally {
      await refreshCurrentTraining();
    }
  }, [refreshCurrentTraining]);

  useEffect(() => {
    void refresh();
    return () => {
      if (pollRef.current) clearTimeout(pollRef.current);
      refreshAbortRef.current?.abort();
    };
  }, [refresh]);

  useEffect(() => {
    if (
      !softStartRun
      || (sessionId !== null && softStartRun.session_id !== sessionId)
      || appliedSoftStartRef.current === softStartRun.run_ref
    ) return;
    appliedSoftStartRef.current = softStartRun.run_ref;
    stickToBottomRef.current = true;
    if (["queued", "running"].includes(softStartRun.status)) {
      clearArchivedTurn();
      clearThinkingStream();
      setRun(softStartRun);
      return;
    }
    setRun(null);
    void refresh();
  }, [refresh, softStartRun, clearThinkingStream, clearArchivedTurn]);

  useEffect(() => {
    onActiveRunChange?.(run !== null && ["queued", "running"].includes(run.status));
  }, [onActiveRunChange, run]);

  const assistantTexts = useMemo(
    () => messages.filter((message) => message.role === "assistant").map((message) => message.content),
    [messages],
  );
  useEffect(() => {
    onCoachMessagesChange?.(assistantTexts);
  }, [onCoachMessagesChange, assistantTexts]);

  useEffect(() => {
    void refreshCurrentTraining();
  }, [refreshCurrentTraining]);

  const isCoachWorkspace = pathname === "/" || pathname === "/s" || pathname === "/s/";

  useEffect(() => {
    const applyPendingIntent = (value: unknown) => {
      const nextDraft = pendingIntentDraft(value);
      if (nextDraft) setDraft(nextDraft);
    };
    const handleKovaaKIntent = (event: Event) => {
      if (!isCoachWorkspace) return;
      applyPendingIntent((event as CustomEvent<unknown>).detail);
    };
    const handleCoachDraft = (event: Event) => {
      if (!isCoachWorkspace) return;
      applyPendingIntent((event as CustomEvent<unknown>).detail);
      window.sessionStorage.removeItem(COACH_PENDING_INTENT_KEY);
    };
    if (isCoachWorkspace) {
      const pending = window.sessionStorage.getItem(COACH_PENDING_INTENT_KEY);
      if (pending) {
        window.sessionStorage.removeItem(COACH_PENDING_INTENT_KEY);
        try {
          applyPendingIntent(JSON.parse(pending));
        } catch {
        }
      }
    }
    window.addEventListener("aiming-cookie:coach-kovaak-intent", handleKovaaKIntent);
    window.addEventListener("aiming-cookie:coach-draft", handleCoachDraft);
    return () => {
      window.removeEventListener("aiming-cookie:coach-kovaak-intent", handleKovaaKIntent);
      window.removeEventListener("aiming-cookie:coach-draft", handleCoachDraft);
    };
  }, [isCoachWorkspace]);

  const liveRunRef = run && ["queued", "running"].includes(run.status) ? run.run_ref : null;

  useEffect(() => {
    if (!liveRunRef) return;
    let cancelled = false;
    let eventSource: EventSource | null = null;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;
    let streamActive = false;
    let finished = false;
    const runRef = liveRunRef;

    const clearPollTimer = () => {
      if (pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
    };

    let polledRun: CoachAgentRunV1 | null = null;
    let pollEventsSince: number | null = null;

    const fetchRun = async (): Promise<CoachAgentRunV1> => {
      const next = await getCoachAgentRun(runRef, {
        ...(sessionId == null ? {} : { sessionId }),
        ...(pollEventsSince !== null ? { eventsSince: pollEventsSince } : {}),
      });
      if (polledRun && polledRun.run_ref === next.run_ref) {
        const known = new Set(polledRun.events.map((item) => item.sequence));
        polledRun = {
          ...next,
          events: [...polledRun.events, ...next.events.filter((item) => !known.has(item.sequence))]
            .sort((a, b) => a.sequence - b.sequence),
        };
      } else {
        polledRun = next;
      }
      pollEventsSince = next.latest_sequence
        ?? (polledRun.events.length > 0 ? polledRun.events[polledRun.events.length - 1]!.sequence : 0);
      return polledRun;
    };

    const settleSucceeded = (next: CoachAgentRunV1) => {
      window.dispatchEvent(new CustomEvent(TRIAL_QUESTION_ANSWERED_EVENT, { detail: { run_ref: next.run_ref } }));
      const settledAt = Date.now();
      const source = liveSegmentsRef.current.length > 0 ? liveSegmentsRef.current : deriveWorkSegments(next);
      const settledSegments = source
        .map((segment) =>
          segment.kind === "thinking" && segment.streaming
            ? freezeThinkingSegment(segment, null, settledAt)
            : segment,
        )
        .filter((segment) => segment.kind !== "compaction" && (segment.kind !== "thinking" || segment.text.trim().length > 0));
      const nextTurns = new Map(archivedTurnsRef.current);
      nextTurns.set(activeSessionKeyRef.current, { segments: settledSegments });
      setArchivedTurns(nextTurns);
      persistArchivedTurns(nextTurns);
      if (latestRunRef.current == null || latestRunRef.current.run_ref === next.run_ref) {
        clearThinkingStream();
      }
      setRun((prev) => (prev != null && prev.run_ref === next.run_ref ? null : prev));
    };

    const POLL_MAX_FAILURES = 8;
    const POLL_BASE_INTERVAL_MS = 1000;
    const POLL_MAX_INTERVAL_MS = 10_000;
    let pollFailures = 0;

    const finalizeRun = async () => {
      const settleKey = activeSessionKeyRef.current;
      try {
        const next = await fetchRun();
        if (cancelled) return;
        setRun(next);
        if (!["queued", "running"].includes(next.status)) {
          window.dispatchEvent(new CustomEvent(COACH_SESSION_UPDATED_EVENT));
        }
        await Promise.all([refresh(), refreshCurrentTraining()]);
        if (activeSessionKeyRef.current !== settleKey) return;
        if (next.status === "succeeded") settleSucceeded(next);
      } catch (error) {
        if (cancelled) return;
        if (isMissingRunError(error)) {
          markInterrupted();
          return;
        }
        pollFailures += 1;
        if (pollFailures >= POLL_MAX_FAILURES) {
          markInterrupted();
          return;
        }
        schedulePoll();
      }
    };

    const schedulePoll = () => {
      if (cancelled) return;
      clearPollTimer();
      const delay = Math.min(POLL_BASE_INTERVAL_MS * 2 ** pollFailures, POLL_MAX_INTERVAL_MS);
      pollTimer = setTimeout(async () => {
        const settleKey = activeSessionKeyRef.current;
        try {
          const next = await fetchRun();
          if (cancelled) return;
          pollFailures = 0;
          setRun(next);
          if (["queued", "running"].includes(next.status)) {
            schedulePoll();
          } else {
            window.dispatchEvent(new CustomEvent(COACH_SESSION_UPDATED_EVENT));
            await Promise.all([refresh(), refreshCurrentTraining()]);
            if (activeSessionKeyRef.current !== settleKey) return;
            if (next.status === "succeeded") settleSucceeded(next);
          }
        } catch (error) {
          if (cancelled) return;
          if (isMissingRunError(error)) {
            markInterrupted();
            return;
          }
          pollFailures += 1;
          if (pollFailures >= POLL_MAX_FAILURES) {
            markInterrupted();
            return;
          }
          schedulePoll();
        }
      }, delay);
    };

    const closeStream = () => {
      if (eventSource) {
        eventSource.close();
        eventSource = null;
      }
    };

    const markInterrupted = () => {
      if (cancelled || finished) return;
      finished = true;
      clearPollTimer();
      closeStream();
      streamActive = false;
      clearThinkingStream();
      setRun((prev) => prev
        ? {
          ...prev,
          status: "failed",
          error: {
            domain: "network",
            code: "run_interrupted",
            message: t("coach.run.interruptedMessage"),
            retryable: true,
          },
        }
        : prev);
      notify(t("coach.run.interruptedToast"));
    };

    const startPolling = () => {
      if (cancelled || finished) return;
      closeStream();
      streamActive = false;
      schedulePoll();
    };

    const setupStream = async () => {
      if (cancelled) return;
      if (!isDesktopRuntime()) {
        schedulePoll();
        return;
      }
      let es: EventSource;
      try {
        const streamUrl = await getCoachAgentRunStreamUrl(runRef);
        if (cancelled) return;
        es = new EventSource(streamUrl);
      } catch {
        if (!cancelled) schedulePoll();
        return;
      }
      eventSource = es;
      let opened = false;

      es.onopen = () => {
        if (cancelled) return;
        opened = true;
        streamActive = true;
        clearPollTimer();
      };

      es.addEventListener("partial", (event: MessageEvent) => {
        if (cancelled || !opened) return;
        try {
          const data = JSON.parse(event.data) as { text?: unknown; thinking_text?: unknown; presentation?: unknown };
          const thinking = typeof data.thinking_text === "string" ? data.thinking_text : "";
          if (thinking.trim()) {
            const segmented = segmentedThinkingRef.current;
            setLiveSegments((current) => {
              return mergeThinkingTextPartial(current, thinking, {
                segmented,
                createKey: () => `live-think-${segmented ? "p" : "legacy"}${partialKeyRef.current += 1}`,
                nowMs: Date.now(),
              });
            });
          }
          setRun((prev) => prev?.run_ref === runRef ? mergeCoachPartialSnapshot(prev, data) : prev);
        } catch {
        }
      });

      es.addEventListener("activity", (event: MessageEvent) => {
        if (cancelled || !opened) return;
        try {
          const data = JSON.parse(event.data) as { event?: CoachAgentRunEventV1 };
          const streamedEvent = data.event;
          if (streamedEvent) {
            setRun((prev) => {
              if (!prev) return prev;
              if (prev.events.some((item) => item.sequence === streamedEvent.sequence)) return prev;
              return {
                ...prev,
                phase: streamedEvent.phase,
                events: [...prev.events, streamedEvent],
              };
            });
            applyLiveActivity(streamedEvent);
          }
        } catch {
        }
      });

      es.addEventListener("done", () => {
        if (cancelled || finished) return;
        finished = true;
        closeStream();
        streamActive = false;
        void finalizeRun();
      });

      es.onerror = () => {
        if (cancelled || finished) return;
        startPolling();
      };
    };

    void setupStream();

    pollTimer = setTimeout(() => {
      if (cancelled || finished) return;
      if (!streamActive && eventSource) startPolling();
    }, 1500);

    return () => {
      cancelled = true;
      clearPollTimer();
      closeStream();
    };
  }, [liveRunRef, refresh, refreshCurrentTraining, sessionId, clearThinkingStream, applyLiveActivity]);

  const workSegments = useMemo(() => {
    const source = liveSegments.length > 0 ? liveSegments : deriveWorkSegments(run);
    const terminal = run != null && !["queued", "running"].includes(run.status);
    return (terminal ? settleTerminalWorkSegments(source, Date.now()) : source).map((segment) =>
      segment.kind === "tool"
        && segment.step.command
        && ANALYSIS_ETA_COMMANDS.has(segment.step.command)
        ? { ...segment, step: { ...segment.step, etaSeconds: analysisEtaSeconds } }
        : segment,
    );
  }, [liveSegments, run, analysisEtaSeconds]);
  const feedCount = messages.length + (run ? 1 : 0);

  useEffect(() => {
    const el = messagesRef.current;
    if (!el) return;
    if (stickToBottomRef.current) {
      el.scrollTop = el.scrollHeight;
      seenFeedCountRef.current = feedCount;
      setUnreadCount((count) => (count ? 0 : count));
    } else if (feedCount > seenFeedCountRef.current) {
      setUnreadCount(feedCount - seenFeedCountRef.current);
    }
  }, [feedCount, messages, run]);

  const handleMessagesScroll = () => {
    const el = messagesRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 32;
    stickToBottomRef.current = atBottom;
    if (atBottom) {
      seenFeedCountRef.current = feedCount;
      setUnreadCount(0);
    }
  };

  const scrollToLatest = () => {
    const el = messagesRef.current;
    if (!el) return;
    stickToBottomRef.current = true;
    el.scrollTop = el.scrollHeight;
    seenFeedCountRef.current = feedCount;
    setUnreadCount(0);
  };

  const closeSelectionBar = useCallback(() => {
    setSelectionBar(null);
  }, []);

  const handleMessagesMouseUp = (event: ReactMouseEvent<HTMLElement>) => {
    const scroller = messagesRef.current;
    const hostRect = event.currentTarget.getBoundingClientRect();
    const selection = typeof window.getSelection === "function" ? window.getSelection() : null;
    const anchor = messageArticleFromNode(selection?.anchorNode ?? null);
    const focus = messageArticleFromNode(selection?.focusNode ?? null);
    const target = evaluateAssistantSelection({
      collapsed: !selection || selection.isCollapsed,
      selectedText: selection?.toString() ?? "",
      anchorArticle: anchor,
      focusArticle: focus,
    });
    if (!target || !scroller || !selection) {
      closeSelectionBar();
      return;
    }
    const rect = selectionAnchorRect(selection);
    if (!rect) {
      closeSelectionBar();
      return;
    }
    const rawLeft = rect.cx - hostRect.left;
    const clampedLeft = Math.min(
      Math.max(rawLeft, Math.min(SELECTION_TOOLBAR_HALF_WIDTH, hostRect.width / 2)),
      Math.max(hostRect.width - SELECTION_TOOLBAR_HALF_WIDTH, SELECTION_TOOLBAR_HALF_WIDTH),
    );
    const localTop = rect.top - hostRect.top;
    setSelectionBar({
      text: target.text,
      left: clampedLeft,
      top: localTop,
      flipBelow: rect.top < 64,
    });
  };

  useEffect(() => {
    if (!selectionBar) return undefined;
    const scroller = messagesRef.current;
    const onScroll = () => setSelectionBar(null);
    const onSelectionChange = () => {
      const sel = document.getSelection();
      if (!sel || sel.isCollapsed) setSelectionBar(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") setSelectionBar(null);
    };
    const onPointerDown = (event: MouseEvent) => {
      if (selectionToolbarRef.current && !selectionToolbarRef.current.contains(event.target as Node)) {
        setSelectionBar(null);
      }
    };
    scroller?.addEventListener("scroll", onScroll, { passive: true });
    document.addEventListener("selectionchange", onSelectionChange);
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("mousedown", onPointerDown);
    return () => {
      scroller?.removeEventListener("scroll", onScroll);
      document.removeEventListener("selectionchange", onSelectionChange);
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("mousedown", onPointerDown);
    };
  }, [selectionBar]);

  const addQuoteFromSelection = () => {
    const snapshot = selectionBar ? snapshotQuote(selectionBar.text) : null;
    setSelectionBar(null);
    window.getSelection()?.removeAllRanges();
    if (!snapshot) return;
    if (!snapshot.ok) {
      notify(t("coach.quote.tooLong", { max: QUOTE_MAX_CHARS }));
      return;
    }
    quoteSeqRef.current += 1;
    setQuotes((current) => [...current, { id: quoteSeqRef.current, text: snapshot.text }]);
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });
  };

  const { exitingKeys: exitingQuoteIds, requestExit: removeQuote, finalize: finalizeQuoteRemoval } =
    useExitAnimation<number>((id) => setQuotes((current) => current.filter((item) => item.id !== id)), 220);

  const summaryItem = currentTraining ? trainingSummaryItem(currentTraining) : null;
  const visibleTrainingItems = currentTraining?.items.slice(0, 3) ?? [];
  const noCurrentPlan = currentTraining?.reason === "no_current_plan";

  const writeTrainingQuestion = (item: CurrentTrainingItemV1) => {
    if (!item.display_name || capability !== "ready") return;
    setDraft(t("coach.training.askQuestionDraft", { name: item.display_name }));
  };

  const requestTrainingPlan = () => {
    setDraft(t("coach.training.requestPlanDraft"));
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const startTrainingScenario = async (item: CurrentTrainingItemV1) => {
    const scenarioName = item.display_name;
    if (!scenarioName) {
      notify(t("coach.training.noScenario"));
      return;
    }
    setLaunchingScenarioRef(scenarioName);
    try {
      const result = await openKovaakScenario(scenarioName);
      notify(result.message);
    } catch {
      notify(t("coach.toast.kovaakOpenFailed"));
    } finally {
      setLaunchingScenarioRef(null);
    }
  };

  const renderTrainingLaunch = (item: CurrentTrainingItemV1) => {
    if (!item.display_name || item.scenario_availability !== "available") {
      return null;
    }
    return (
      <Button
        disabled={launchingScenarioRef !== null}
        onClick={() => void startTrainingScenario(item)}
        size="compact"
        variant="primary"
      >
        {launchingScenarioRef === item.display_name ? t("coach.training.opening") : t("coach.training.startInKovaak")}
      </Button>
    );
  };

  const trainingUnavailable =
    currentTraining?.availability === "unavailable" && currentTraining.reason !== "no_current_plan";

  const trainingChipLabel =
    currentTrainingError && !currentTraining
      ? t("coach.training.chipUnreadable")
      : trainingUnavailable
        ? t("coach.training.chipUnavailable")
        : noCurrentPlan
          ? t("coach.training.chipNoPlan")
          : summaryItem
            ? summaryItem.display_name ?? t("coach.training.unnamedItem")
            :
              currentTraining
              ? t("coach.training.chipFallback")
              : null;
  const trainingExpandable = Boolean(summaryItem) || (currentTrainingError && !currentTraining) || trainingUnavailable || noCurrentPlan;

  const trainingHeaderLabel = trainingExpanded && summaryItem ? t("coach.training.headerCurrent") : trainingChipLabel;

  const measureTrainingPopWidth = useCallback(() => {
    const pop = trainingPopRef.current;
    const chip = trainingChipRef.current;
    const label = trainingChipLabelRef.current;
    if (!pop || !chip || !label) return;
    const chipStyle = window.getComputedStyle(chip);
    const padding = parseFloat(chipStyle.paddingLeft) + parseFloat(chipStyle.paddingRight);
    const gap = parseFloat(chipStyle.columnGap) || 0;
    const popBorder = parseFloat(window.getComputedStyle(pop).borderLeftWidth) * 2;
    const caret = trainingExpandable ? 16 : 0;
    const suffix = trainingExpandable ? gap + caret : 0;
    const maxLabel = Math.max(0, 150 - padding - suffix - popBorder);
    const truncated = label.scrollWidth > maxLabel;
    const labelWidth = Math.min(label.scrollWidth, maxLabel);
    pop.dataset.truncated = truncated ? "true" : "false";
    pop.style.setProperty("--pop-folded-w", `${Math.ceil(labelWidth + padding + suffix + popBorder)}px`);
  }, [trainingExpandable]);

  const setTrainingPopRef = useCallback((node: HTMLDivElement | null) => {
    trainingPopRef.current = node;
    if (node) measureTrainingPopWidth();
  }, [measureTrainingPopWidth]);

  useLayoutEffect(() => {
    measureTrainingPopWidth();
  }, [measureTrainingPopWidth, trainingHeaderLabel]);

  const trainingReveal = (
    <div
      aria-hidden={!trainingExpanded || undefined}
      className="task6-training-reveal"
      data-state={trainingPresence.state}
      inert={!trainingExpanded || undefined}
    >
      <div className="task6-training-reveal-inner">
        {currentTrainingError && !currentTraining ? (
          <p className="task6-training-pop-note">{t("coach.training.popNoteReadError")}</p>
        ) : null}
        {trainingUnavailable ? (
          <p className="task6-training-pop-note">{t("coach.training.popNoteUnavailable")}</p>
        ) : null}
        {noCurrentPlan && !summaryItem ? (
          <div className="task6-training-pop-empty">
            <p>{t("coach.training.emptyBody")}</p>
            <Button onClick={requestTrainingPlan} size="compact" variant="primary">{t("coach.training.requestPlanButton")}</Button>
          </div>
        ) : null}
        {summaryItem ? (
          <section aria-label={t("coach.training.planAria")} className="task6-training-details">
            <div className="task6-current-training-scenario">
              <strong>{summaryItem.display_name ?? t("coach.training.unnamedItem")}</strong>
            </div>
            <dl className="task6-training-kv">
              <dt>{t("coach.training.what")}</dt>
              <dd title={summaryItem.practice_condition ?? undefined}>{summaryItem.practice_condition ?? t("coach.training.unspecified")}</dd>
              <dt>{t("coach.training.howMuch")}</dt>
              <dd title={summaryItem.dose_guardrail ?? undefined}>{summaryItem.dose_guardrail ?? t("coach.training.unspecified")}</dd>
              <dt>{t("coach.training.retest")}</dt>
              <dd title={summaryItem.retest ?? undefined}>{summaryItem.retest ?? t("coach.training.unspecified")}</dd>
            </dl>
            {visibleTrainingItems.length > 1 ? (
              <div className="task6-training-list">
                {visibleTrainingItems
                  .filter((item) => item !== summaryItem)
                  .map((item, index) => (
                    <div className="task6-training-item-row" key={`${item.display_name ?? "item"}-${index}`}>
                      <strong>{item.display_name ?? t("coach.training.unnamedItem")}</strong>
                      <Status tone={item.status === "completed" ? "success" : item.status === "cancelled" ? "warning" : "neutral"}>{trainingStatusLabel(item.status)}</Status>
                    </div>
                  ))}
              </div>
            ) : null}
            <div className="task6-training-item-actions">
              {renderTrainingLaunch(summaryItem)}
              <Button disabled={capability !== "ready" || !summaryItem.display_name} onClick={() => writeTrainingQuestion(summaryItem)} size="compact" variant="secondary">{t("coach.training.askCoach")}</Button>
              <Button disabled={capability !== "ready"} onClick={handleDeleteTrainingPlan} size="compact" variant="ghost">{t("coach.training.deletePlan")}</Button>
            </div>
          </section>
        ) : null}
      </div>
    </div>
  );

  const trainingChip = trainingChipLabel === null ? null : (
    <div
      className="task6-training-pop"
      data-open={trainingExpanded || undefined}
      ref={setTrainingPopRef}
    >
      <button
        aria-expanded={trainingExpandable ? trainingExpanded : undefined}
        aria-label={t("coach.training.planAria")}
        className="task6-training-chip"
        onClick={() => setTrainingExpanded((expanded) => !expanded)}
        ref={trainingChipRef}
        title={trainingChipLabel}
        type="button"
      >
        <span className="task6-training-chip-label" ref={trainingChipLabelRef}>{trainingHeaderLabel}</span>
        {trainingExpandable ? <IconChevronDown className="task6-training-chip-caret" /> : null}
      </button>
      {trainingReveal}
    </div>
  );


  const pushSentHistory = useCallback((text: string) => {
    sentHistoryRef.current = [...sentHistoryRef.current, text].slice(-50);
    historyIndexRef.current = null;
    historyBackupRef.current = null;
  }, []);

  const appendOptimisticUserMessage = useCallback((content: string) => {
    const optimisticMessageId = optimisticMessageIdRef.current--;
    stickToBottomRef.current = true;
    setMessages((current) => [...current, {
      id: optimisticMessageId,
      role: "user",
      content,
      created_at: new Date().toISOString(),
      legacy_session_id: null,
    }]);
    return optimisticMessageId;
  }, []);

  const rollbackOptimisticSend = (optimisticId: number, content: string, quotesSnapshot: CoachQuote[], refsSnapshot: MentionRefChip[]) => {
    setMessages((current) => removeOptimisticCoachMessage(current, optimisticId));
    setDraft((current) => restoreCoachDraftAfterFailure(current, content));
    setQuotes((current) => restoreCoachSelectionAfterFailure(current, quotesSnapshot));
    setMentionRefs((current) => restoreCoachSelectionAfterFailure(current, refsSnapshot));
  };

  const sendText = async (
    contentRaw: string,
    opts: { force?: boolean; refs?: string[]; uiAction?: CoachUiActionV1 } = {},
  ): Promise<boolean> => {
    const content = contentRaw.trim();
    if (!content || sendingRef.current) return false;
    if (runStoppingRef.current) {
      notify(t("coach.send.stoppingBlocked"));
      return false;
    }
    if (countReplacementChars(content) >= COACH_SEND_MIN_REPLACEMENT_CHARS) {
      setDraft(contentRaw);
      notify(t("api.error.invalidEncoding"));
      return false;
    }
    const refs = opts.refs ?? mentionRefsRef.current.map((ref) => ref.token);
    const refsSnapshot = mentionRefsRef.current;
    const active = activeRunRef.current;
    if (!opts.force && active && ["queued", "running"].includes(active.status)) {
      enqueueQueuedItem(active.session_id, content, refs.length ? refs : undefined);
      setDraft("");
      setQuotes([]);
      if (!opts.refs) setMentionRefs([]);
      clearComposerDraftStorage();
      notify(t("coach.queue.enqueued"));
      return true;
    }
    sendingRef.current = true;
    pendingRunStartAtRef.current = Date.now();
    setPendingRunStart(true);
    clearArchivedTurn();
    clearThinkingStream();
    const optimisticId = appendOptimisticUserMessage(content);
    const quotesSnapshot = quotes;
    setDraft("");
    setQuotes([]);
    if (!opts.refs) setMentionRefs([]);
    clearComposerDraftStorage();
    stickToBottomRef.current = true;
    pushSentHistory(content);
    try {
      const effectiveSessionId = sessionId ?? (onEnsureSession ? await onEnsureSession() : null);
      if (sessionId === null && onEnsureSession && effectiveSessionId === null) {
        setPendingRunStart(false);
        rollbackOptimisticSend(optimisticId, content, quotesSnapshot, refsSnapshot);
        notify(t("coach.send.sessionFailed"));
        return false;
      }
      const ownerSessionId = (effectiveSessionId ?? sessionId) as number;
      const owners = optimisticOwnerRef.current.get(ownerSessionId) ?? [];
      owners.push(optimisticId);
      optimisticOwnerRef.current.set(ownerSessionId, owners);
      const created = await createCoachAgentRun(
        content,
        {
          ...(effectiveSessionId == null ? {} : { sessionId: effectiveSessionId }),
          ...(refs.length ? { contextRefs: refs } : {}),
          ...(opts.uiAction ? { uiAction: opts.uiAction } : {}),
        },
      );
      setPendingRunStart(false);
      setRun(created);
      return true;
    } catch (error) {
      setPendingRunStart(false);
      rollbackOptimisticSend(optimisticId, content, quotesSnapshot, refsSnapshot);
      notify(requestFeedback(error));
      return false;
    } finally {
      sendingRef.current = false;
    }
  };

  const handleCoachUiAction = (action: CoachUiActionV1): void => {
    if (composerBusy || pendingRunStart || !action.message.trim()) return;
    void sendText(action.message, { refs: [], uiAction: action });
  };

  const composeOutgoing = (): string | null => {
    const body = draft.trim();
    if (quotes.length === 0) {
      if (!body) return null;
      if (body.length > SEND_BUDGET_CHARS) {
        notify(t("coach.send.tooLong", { length: body.length, max: SEND_BUDGET_CHARS }));
        return null;
      }
      return body;
    }
    const composed = composeQuotedContent({ quotes, text: draft });
    if (composed === null) {
      notify(t("coach.send.quoteOnly"));
      return null;
    }
    if (!isWithinSendBudget(composed)) {
      notify(t("coach.send.quotedTooLong", { length: composed.length, max: SEND_BUDGET_CHARS }));
      return null;
    }
    return composed;
  };

  const submitComposer = () => {
    if (!draft.trim() && quotes.length === 0) return;
    const content = composeOutgoing();
    if (content === null) return;
    beginHomeExit(content);
    setMentionQuery(null);
    void sendText(content);
  };

  const pendingPromoteRef = useRef<{ sessionId: number; runRef: string; chipId: number } | null>(null);

  const promoteChipToSendNow = async (chip: QueuedChip) => {
    if (queueSessionId == null) return;
    if (runStoppingRef.current) return;
    const active = activeRunRef.current;
    if (!active || !["queued", "running"].includes(active.status)) {
      if (await sendText(chip.text, { refs: chip.refs })) removeQueuedChipIn(queueSessionId, chip.id);
      return;
    }
    const settleKey = activeSessionKeyRef.current;
    setOptimisticStopRunRef(active.run_ref);
    pendingPromoteRef.current = { sessionId: active.session_id, runRef: active.run_ref, chipId: chip.id };
    try {
      const stopped = await stopCoachAgentRun(active.run_ref, sessionId == null ? {} : { sessionId });
      if (activeSessionKeyRef.current === settleKey) {
        setRun(stopped);
        void refresh().catch(() => {});
      }
    } catch {
      pendingPromoteRef.current = null;
      setOptimisticStopRunRef(null);
      notify(t("coach.send.stopCurrentFailed"));
      return;
    }
  };

  const backfillChipToDraft = (chip: QueuedChip) => {
    if (queueSessionId == null) return;
    removeQueuedChipIn(queueSessionId, chip.id);
    setDraft(chip.text);
    if (chip.refs?.length) {
      setMentionRefs((current) => {
        const known = new Set(current.map((ref) => ref.token));
        const restored = chip.refs!
          .filter((token) => !known.has(token))
          .map((token) => {
            const label = mentionCandidates.find((candidate) => candidate.token === token)?.label
              ?? t("coach.analysis.fallbackLabel", { id: token.slice("analysis:".length) });
            return { token, label };
          });
        return [...current, ...restored];
      });
    }
    setMentionQuery(null);
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });
  };

  const prevStatusRef = useRef<CoachAgentRunV1["status"] | null>(null);
  useEffect(() => {
    const status = run?.status ?? null;
    const prev = prevStatusRef.current;
    prevStatusRef.current = status;
    if (!prev || !["queued", "running"].includes(prev)) return;
    if (status == null || ["queued", "running"].includes(status)) return;
    const runSessionId = run?.session_id;
    const runRef = run?.run_ref;
    if (runSessionId == null || runRef == null) return;
    const pending = pendingPromoteRef.current;
    if (pending && pending.sessionId === runSessionId && pending.runRef === runRef) {
      pendingPromoteRef.current = null;
      const chip = queuedChipsRef.current[runSessionId]?.find((item) => item.id === pending.chipId);
      if (chip) {
        void sendText(chip.text, { force: true, refs: chip.refs }).then((accepted) => {
          if (accepted) removeQueuedChipIn(runSessionId, chip.id);
        });
        return;
      }
    }
    if (status !== "succeeded") return;
    const first = queuedChipsRef.current[runSessionId]?.[0];
    if (!first) return;
    void sendText(first.text, { refs: first.refs }).then((accepted) => {
      if (accepted) removeQueuedChipIn(runSessionId, first.id);
    });
  }, [run]);

  const navigateSentHistory = useCallback(
    (direction: "up" | "down") => {
      const history = sentHistoryRef.current;
      if (history.length === 0) return;
      if (direction === "up" && historyIndexRef.current === null) {
        historyBackupRef.current = draft;
      }
      const next = stepSentHistory(history.length, historyIndexRef.current, direction);
      historyIndexRef.current = next;
      setDraft(next === null ? (historyBackupRef.current ?? "") : history[next] ?? "");
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        el?.setSelectionRange(el.value.length, el.value.length);
      });
    },
    [draft],
  );

  const [homeExit, setHomeExit] = useState<null | { composerRect: DOMRect; text: string }>(null);
  const [pendingRunStart, setPendingRunStart] = useState(false);
  const pendingRunStartAtRef = useRef(Date.now());
  const homeComposerRef = useRef<HTMLDivElement | null>(null);
  const footerComposerRef = useRef<HTMLElement | null>(null);
  const homeFlyRef = useRef<HTMLDivElement | null>(null);
  const homeExitTimerRef = useRef<number | null>(null);
  const prefersReducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  useLayoutEffect(() => {
    if (!homeExit) return;
    const finish = () => {
      homeExitTimerRef.current = null;
      textareaRef.current?.focus();
      setHomeExit(null);
    };
    const fly = homeFlyRef.current;
    const footer = footerComposerRef.current;
    if (!fly || !footer || prefersReducedMotion()) {
      finish();
      return;
    }
    const easing = "cubic-bezier(0.2, 0.7, 0.2, 1)";
    const from = homeExit.composerRect;
    const target = messagesRef.current?.querySelector<HTMLElement>('.task6-message-entry[data-role="user"]');
    if (target) {
      const to = target.getBoundingClientRect();
      fly.style.left = `${to.left}px`;
      fly.style.top = `${to.top}px`;
      fly.style.width = `${to.width}px`;
      const dx = from.left + from.width / 2 - (to.left + to.width / 2);
      const dy = from.top + from.height / 2 - (to.top + to.height / 2);
      fly.animate(
        [
          { transform: `translate(${dx}px, ${dy}px)`, opacity: 1 },
          { transform: "translate(0px, 0px)", opacity: 1 },
        ],
        { duration: 340, easing, fill: "forwards" },
      );
    }
    const drop = from.top - footer.getBoundingClientRect().top;
    if (Math.abs(drop) > 4) {
      footer.animate(
        [
          { transform: `translateY(${drop}px)`, opacity: 1 },
          { transform: "translateY(0px)", opacity: 1 },
        ],
        { duration: 300, easing, fill: "forwards" },
      );
    }
    homeExitTimerRef.current = window.setTimeout(finish, 380);
    return () => {
      if (homeExitTimerRef.current !== null) window.clearTimeout(homeExitTimerRef.current);
    };
  }, [homeExit]);

  const syncMentionQuery = useCallback(() => {
    const el = textareaRef.current;
    if (!el) {
      setMentionQuery(null);
      return;
    }
    setMentionQuery(activeMentionQuery(el.value, el.selectionStart ?? el.value.length));
    setMentionIndex(0);
  }, []);

  const mentionCandidates = useMemo(
    () =>
      buildMentionCandidates({
        analysisIds: [
          ...new Set([
            ...discussionAnalysisIds,
            ...pendingAnalyses.map((analysis) => analysis.id),
            ...sessionsSnapshot
              .filter((item) => item.status === "done")
              .sort((a, b) => b.id - a.id)
              .slice(0, 8)
              .map((item) => item.id),
          ]),
        ].sort((a, b) => b - a),
        analysisLabels: Object.fromEntries(
          sessionsSnapshot.map((item) => {
            const scenario = item.scenario ?? t("coach.analysis.fallbackLabel", { id: item.id });
            const when = item.training_at ?? item.created_at ?? null;
            return [item.id, when ? `${scenario} · ${formatHistoryDate(when)}` : scenario];
          }),
        ),
        scenarioNames: [
          ...(currentTraining?.items.map((item) => item.display_name) ?? []),
          ...sessionsSnapshot.map((session) => session.scenario),
        ],
      }),
    [discussionAnalysisIds, pendingAnalyses, sessionsSnapshot, currentTraining],
  );
  const filteredMentionCandidates = useMemo(
    () => filterMentionCandidates(mentionCandidates, mentionQuery ?? ""),
    [mentionCandidates, mentionQuery],
  );
  const mentionOpen = mentionQuery !== null && filteredMentionCandidates.length > 0;

  const [mentionRefs, setMentionRefs] = useState<MentionRefChip[]>([]);
  const mentionRefsRef = useRef<MentionRefChip[]>([]);
  mentionRefsRef.current = mentionRefs;

  const { exitingKeys: exitingMentionTokens, requestExit: removeMentionRef, finalize: finalizeMentionRefRemoval } =
    useExitAnimation<string>(
      (token) => setMentionRefs((refs) => refs.filter((item) => item.token !== token)),
      220,
    );

  const selectMentionCandidate = (candidate: MentionCandidate) => {
    const el = textareaRef.current;
    const caret = el?.selectionStart ?? mentionCaretRef.current ?? draft.length;
    const typedFragmentAt = draft.slice(0, caret).lastIndexOf("@");
    const hasTypedFragment = typedFragmentAt >= 0 && activeMentionQuery(draft, caret) !== null;

    if (candidate.token.startsWith("analysis:")) {
      setMentionRefs((refs) =>
        refs.some((ref) => ref.token === candidate.token)
          ? refs
          : [...refs, { token: candidate.token, label: candidate.label }],
      );
      if (hasTypedFragment) {
        setDraft(draft.slice(0, typedFragmentAt) + draft.slice(caret));
        requestAnimationFrame(() => {
          el?.focus();
          el?.setSelectionRange(typedFragmentAt, typedFragmentAt);
        });
      }
      setMentionQuery(null);
      return;
    }
    if (hasTypedFragment) {
      const next = applyMentionSelection(draft, caret, candidate.token);
      setDraft(next.text);
      requestAnimationFrame(() => {
        el?.focus();
        el?.setSelectionRange(next.caret, next.caret);
      });
    } else {
      const nextCaret = caret + candidate.token.length + 1;
      setDraft(`${draft.slice(0, caret)}${candidate.token} ${draft.slice(caret)}`);
      requestAnimationFrame(() => {
        el?.focus();
        el?.setSelectionRange(nextCaret, nextCaret);
      });
    }
    setMentionQuery(null);
  };

  useEffect(() => {
    if (!mentionOpen) return undefined;
    const onDocMouseDown = (event: MouseEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest(".task6-mention-menu")) return;
      if (target?.closest(".task6-composer-mention")) return;
      setMentionQuery(null);
    };
    document.addEventListener("mousedown", onDocMouseDown);
    return () => document.removeEventListener("mousedown", onDocMouseDown);
  }, [mentionOpen]);

  const retry = async (runRefOverride?: string) => {
    const runRef = runRefOverride ?? run?.run_ref;
    if (!runRef) return;
    try {
      setRun(await retryCoachAgentRun(runRef, sessionId == null ? {} : { sessionId }));
      return;
    } catch (error) {
      const name = error instanceof Error ? error.name : "";
      if (name !== "ApiError_409" && name !== "ApiError_404") {
        notify(t("coach.retry.startFailed"));
        return;
      }
      if (name === "ApiError_409") {
        try {
          const resynced = await getCoachAgentRun(runRef, sessionId == null ? {} : { sessionId });
          if (["queued", "running"].includes(resynced.status)) {
            setRun(resynced);
            return;
          }
          if (resynced.status === "succeeded") {
            window.dispatchEvent(new CustomEvent(TRIAL_QUESTION_ANSWERED_EVENT, { detail: { run_ref: resynced.run_ref } }));
            setRun(null);
            setFailedCard(null);
            void refresh();
            notify(t("coach.retry.completedLoaded"));
            return;
          }
          setRun(resynced);
          notify(t("coach.retry.notRetryable"));
          return;
        } catch {
        }
      }
    }
    const lastUser = [...messages].reverse().find((message) => message.role === "user");
    if (lastUser) setDraft(lastUser.content);
    setRun(null);
    setFailedCard(null);
    void refresh();
    notify(t("coach.retry.runLost"));
  };

  trialRetryRef.current = (runRef: string) => { void retry(runRef); };

  const stop = async () => {
    if (!run || runStoppingRef.current) return;
    setOptimisticStopRunRef(run.run_ref);
    const settleKey = activeSessionKeyRef.current;
    try {
      const stopped = await stopCoachAgentRun(run.run_ref, sessionId == null ? {} : { sessionId });
      if (activeSessionKeyRef.current === settleKey) {
        setRun(stopped);
        void refresh().catch(() => {});
      }
    } catch {
      setOptimisticStopRunRef(null);
      notify(t("coach.send.stopFailed"));
    }
  };

  const headerState = capability === "loading"
    ? { state: "neutral", label: t("coach.status.loading") }
    : capability === "ready"
      ? { state: "success", label: t("coach.status.ready") }
      : capability === "unavailable"
        ? { state: "error", label: capabilityLabel(capability) }
        : { state: "warning", label: capabilityLabel(capability) };

  const homeGreeting = coachGreeting(new Date());
  const homeChips = coachHomeChips();
  const kovaakInstallGuideMissing = useKovaakInstallGuide();
  const switchingSession =
    sessionId != null
    && messagesSessionId != null
    && messagesSessionId !== sessionId
    && messages.length > 0
    && !loadError;
  const homeMode = messages.length === 0 && !run && !homeExit;
  const homeShell = messages.length === 0 && !run;
  useEffect(() => {
    onHomeShellChange?.(homeShell);
  }, [homeShell, onHomeShellChange, messages.length, run, homeExit]);
  const [discussionBarHost, setDiscussionBarHost] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (homeShell) {
      if (discussionBarHost !== null) setDiscussionBarHost(null);
      return;
    }
    const host = document.getElementById("task3-coach-topbar-slot");
    if (host !== discussionBarHost) setDiscussionBarHost(host);
  });
  useEffect(() => {
    if (discussionBarHost === null) return undefined;
    const row = discussionBarHost.parentElement;
    if (!row || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(() => setDiscussionRowWidthTick((tick) => tick + 1));
    observer.observe(row);
    return () => observer.disconnect();
  }, [discussionBarHost]);
  const discussionCollapseKeysRef = useRef<string | null>(null);
  const discussionPinnedCap = Math.min(DISCUSSION_BAR_MAX_PINNED, discussionChips.length);
  useLayoutEffect(() => {
    const chips = discussionChipsRef.current;
    if (!chips) return;
    const row = discussionBarHost?.parentElement ?? null;
    const collapseKeys = `${discussionAnalysisKey}\u0000${discussionLabelsKey}`;
    if (discussionCollapseKeysRef.current !== collapseKeys) {
      discussionCollapseKeysRef.current = collapseKeys;
      if (discussionPinnedCount !== discussionPinnedCap) {
        setDiscussionPinnedCount(discussionPinnedCap);
        return;
      }
    }
    if (chips.scrollWidth - chips.clientWidth > 1) {
      if (discussionPinnedCount <= 0) return;
      if (row) discussionShrinkFailedRowWidthRef.current = row.clientWidth;
      setDiscussionPinnedCount(discussionPinnedCount - 1);
      return;
    }
    const failedAt = discussionShrinkFailedRowWidthRef.current;
    if (failedAt === null || row === null) return;
    if (row.clientWidth <= failedAt + 24) return;
    if (discussionPinnedCount >= discussionPinnedCap) return;
    discussionShrinkFailedRowWidthRef.current = null;
    setDiscussionPinnedCount(discussionPinnedCap);
  }, [discussionBarHost, discussionPinnedCount, discussionPinnedCap, discussionRowWidthTick, discussionAnalysisKey, discussionLabelsKey, pendingAnalyses.length]);
  const beginHomeExit = (text: string) => {
    if (messages.length !== 0 || run || prefersReducedMotion()) return;
    const rect = homeComposerRef.current?.getBoundingClientRect();
    if (!rect) return;
    setHomeExit({ composerRect: rect, text });
  };
  const homeTail = (
    <>
      <div aria-label={t("coach.home.chipsLabel")} className="task6-home-chips" role="list">
        {homeChips.map((chip) => (
          <button
            className="task6-suggestion"
            key={chip.id}
            onClick={() => {
              setDraft(chip.prompt);
              requestAnimationFrame(() => textareaRef.current?.focus());
            }}
            role="listitem"
            title={t("coach.home.chipTitle")}
            type="button"
          >
            {chip.label}
          </button>
        ))}
      </div>
    </>
  );

  const composerCore = (
    <>
      {queuedChips.length > 0 ? (
        <div aria-label={t("coach.queue.listLabel")} className="task6-queue-chips" role="list">
          {queuedChips.map((chip) => (
            <div className="task6-queue-chip" key={chip.id} role="listitem">
              <span className="task6-queue-chip-text" title={chip.text}>{truncateQueuePreview(chip.text)}</span>
              <IconButton disabled={runStopping} label={t("coach.queue.sendNowLabel")} onClick={() => void promoteChipToSendNow(chip)} size="compact" title={t("coach.queue.sendNowTitle")}>
                <IconChevronDown className="task6-icon-flip" />
                <span className="task6-queue-chip-now">{t("coach.queue.sendNow")}</span>
              </IconButton>
              <IconButton label={t("coach.queue.editLabel")} onClick={() => backfillChipToDraft(chip)} size="compact" title={t("coach.queue.editTitle")}>
                <IconHistory />
              </IconButton>
              <IconButton label={t("coach.queue.cancelLabel")} onClick={() => queueSessionId != null && removeQueuedChipIn(queueSessionId, chip.id)} size="compact" title={t("coach.queue.cancelTitle")}>
                <IconClose />
              </IconButton>
            </div>
          ))}
        </div>
      ) : null}
      {mentionRefs.length > 0 ? (
        <div aria-label={t("coach.mention.refsLabel")} className="task6-queue-chips" data-mention-refs="true" role="list">
          {mentionRefs.map((ref) => (
            <div
              className="task6-queue-chip"
              data-exiting={exitingMentionTokens.includes(ref.token) || undefined}
              key={ref.token}
              onAnimationEnd={(event) => {
                if (event.animationName === "task6-quote-out") finalizeMentionRefRemoval(ref.token);
              }}
              role="listitem"
            >
              <span className="task6-queue-chip-text" title={ref.label}>{ref.label}</span>
              <IconButton label={t("coach.mention.removeRefLabel")} onClick={() => removeMentionRef(ref.token)} size="compact" title={t("coach.mention.removeRefTitle")}>
                <IconClose />
              </IconButton>
            </div>
          ))}
        </div>
      ) : null}
      {quotes.length > 0 ? (
        <div aria-label={t("coach.quote.listLabel")} className="task6-quote-list" role="list">
          {quotes.map((quote) => (
            <blockquote
              className="task6-quote-block"
              data-exiting={exitingQuoteIds.includes(quote.id) || undefined}
              key={quote.id}
              onAnimationEnd={(event) => {
                if (event.animationName === "task6-quote-out") finalizeQuoteRemoval(quote.id);
              }}
              role="listitem"
            >
              <span className="task6-quote-head">{quoteHeader()}</span>
              <p className="task6-quote-body" title={quote.text}>{quote.text}</p>
              <IconButton label={t("coach.quote.removeLabel")} onClick={() => removeQuote(quote.id)} size="compact" title={t("coach.quote.removeTitle")}>
                <IconClose />
              </IconButton>
            </blockquote>
          ))}
        </div>
      ) : null}
      <div className="task6-composer-input" ref={composerInputRef}>
        <textarea
          aria-label={t("coach.composer.ariaLabel")}
          id="coach-draft"
          onChange={(event) => {
            mentionCaretRef.current = event.target.selectionStart;
            setDraft(event.target.value);
            syncMentionQuery();
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            if (mentionOpen) {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setMentionIndex((current) => (current + 1) % filteredMentionCandidates.length);
                return;
              }
              if (event.key === "ArrowUp") {
                event.preventDefault();
                setMentionIndex((current) => (current - 1 + filteredMentionCandidates.length) % filteredMentionCandidates.length);
                return;
              }
              if (event.key === "Enter") {
                event.preventDefault();
                selectMentionCandidate(filteredMentionCandidates[Math.min(mentionIndex, filteredMentionCandidates.length - 1)]!);
                return;
              }
              if (event.key === "Escape") {
                event.preventDefault();
                const el = textareaRef.current;
                const caret = mentionCaretRef.current ?? el?.selectionStart ?? draft.length;
                const queryLength = (mentionQuery ?? "").length;
                const fragmentStart = Math.max(0, caret - queryLength - 1);
                if (draft.slice(fragmentStart, caret).includes("@")) {
                  const next = draft.slice(0, fragmentStart) + draft.slice(caret);
                  setDraft(next);
                  requestAnimationFrame(() => {
                    el?.focus();
                    el?.setSelectionRange(fragmentStart, fragmentStart);
                  });
                }
                setMentionQuery(null);
                return;
              }
            }
            if (event.key === "Escape" && composerBusy && !runStopping && !draft.trim() && quotes.length === 0) {
              event.preventDefault();
              void stop();
              return;
            }
            // ↑ 翻发送历史（item 5）：空草稿或正在翻页时接管
            if (!event.shiftKey && event.key === "ArrowUp" && (draft.trim() === "" || historyIndexRef.current !== null)) {
              event.preventDefault();
              navigateSentHistory("up");
              return;
            }
            if (!event.shiftKey && event.key === "ArrowDown" && historyIndexRef.current !== null) {
              event.preventDefault();
              navigateSentHistory("down");
              return;
            }
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              submitComposer();
            }
          }}
          placeholder={composerBusy
            ? t("coach.composer.placeholderBusy")
            : sendBlockedByMember
              ? t("coach.composer.placeholderBlocked")
              : t("coach.composer.placeholder")}
          ref={textareaRef}
          rows={3}
          value={draft}
        />
        {mentionOpen ? (
          <div
            aria-label={t("coach.mention.menuLabel")}
            className="task6-mention-menu"
            role="listbox"
          >
            {filteredMentionCandidates.slice(0, 8).map((candidate, index) => (
              <button
                aria-selected={index === mentionIndex}
                className="task6-mention-item"
                key={`${candidate.token}-${index}`}
                onClick={() => selectMentionCandidate(candidate)}
                onMouseDown={(event) => event.preventDefault()}
                role="option"
                type="button"
              >
                <strong>{candidate.label}</strong>
                {candidate.hint ? <small>{candidate.hint}</small> : null}
              </button>
            ))}
          </div>
        ) : null}
        <button
          aria-label={t("coach.mention.addButton")}
          aria-expanded={mentionOpen || undefined}
          className="task6-composer-mention"
          onClick={() => {
            if (mentionCandidates.length === 0) {
              notify(t("coach.mention.empty"));
              return;
            }
            setMentionQuery(mentionOpen ? null : "");
            requestAnimationFrame(() => textareaRef.current?.focus());
          }}
          title={t("coach.mention.addButtonTitle")}
          type="button"
        ><IconPlus /></button>
        <div className="task6-composer-corner">
          <CoachModelMenu
            onError={(message) => notify(message)}
          />
          <div className="task6-send-actions">
            {runStopping ? (
              <button
                aria-label={t("coach.composer.stoppingLabel")}
                aria-busy="true"
                className="task6-composer-send task6-composer-send--stop"
                disabled
                title={t("coach.composer.stoppingTitle")}
                type="button"
              ><IconStop /></button>
            ) : composerBusy && !draft.trim() && quotes.length === 0 ? (
              <button
                aria-label={t("coach.composer.stopLabel")}
                className="task6-composer-send task6-composer-send--stop"
                onClick={() => void stop()}
                title={t("coach.composer.stopTitle")}
                type="button"
              ><IconStop /></button>
            ) : (
              <button
                aria-label={t("coach.composer.sendLabel")}
                className="task6-composer-send"
                disabled={!draft.trim() || sendBlockedByMember}
                onClick={submitComposer}
                title={draft.trim() || quotes.length === 0 ? undefined : t("coach.send.quoteOnly")}
                type="button"
              ><IconSend /></button>
            )}
          </div>
        </div>
      </div>
    </>
  );

  const header = trainingChip ? (
    <div className="task6-coach-floating">{trainingChip}</div>
  ) : null;

  if (trialPaywall) {
    return (
      <div className="task6-coach-panel">
        {header}
        <div className="task6-coach-state" data-trial-paywall="true">
          <Status>{t("trial.center.title")}</Status>
          <h2>{t("trial.paywall.title")}</h2>
          <p>{t("trial.paywall.body")}</p>
          <div className="task6-coach-state-actions">
            <Button onClick={() => void openExternalUrl(TRIAL_SUBSCRIBE_URL)} variant="primary">
              {t("trial.paywall.subscribe")}
            </Button>
            <Button href="/settings" variant="secondary">{t("trial.paywall.byok")}</Button>
          </div>
        </div>
      </div>
    );
  }

  if (capability === "loading") {
    return (
      <div className="task6-coach-panel">
        {header}
        <div className="task6-coach-state">
          <Status>{t("coach.state.loadingCoach")}</Status>
        </div>
      </div>
    );
  }

  if (capability !== "ready") {
    return (
      <div className="task6-coach-panel">
        {header}
        <div className="task6-coach-state">
          <Status tone={capability === "unavailable" ? "error" : "warning"}>
            {capabilityLabel(capability)}
          </Status>
          <h2>{capability === "unconfigured" ? t("coach.state.activate") : t("coach.state.restore")}</h2>
          <p>{t("coach.state.body")}</p>
          <Button href="/settings" variant="secondary">{t("coach.state.openSettings")}</Button>
        </div>
      </div>
    );
  }

  if (loadError && messages.length === 0) {
    return (
      <div className="task6-coach-panel">
        {header}
        <div className="task6-coach-state">
          <ErrorState title={t("coach.state.unavailable")}><Button onClick={() => void refresh()} variant="secondary">{t("common.retry")}</Button></ErrorState>
        </div>
      </div>
    );
  }

  return (
    <div className="task6-coach-shell">
      {homeShell ? null : header}
      <div className="task6-coach-panel" ref={messagesRef} onScroll={handleMessagesScroll}>
      {(!homeShell && (pendingAnalyses.length > 0 || discussionAnalysisIds.length > 0) && discussionBarHost != null) ? (
        createPortal(
          <div aria-label={t("coach.discussion.barLabel")} className="task6-discussion-bar task6-suggestions" ref={discussionBarRef} role="region">
            <div className="task6-discussion-chips" ref={discussionChipsRef}>
              {pendingAnalyses.map((item) => (
                <span
                  className="task6-discussion-chip"
                  data-pending="true"
                  key={`pending-${item.id}`}
                  title={t("coach.discussion.pendingTitle")}
                >
                  <span aria-hidden="true" className="task6-pulse-dot task6-chip-dot" />
                  <span className="task6-discussion-chip-label">
                    {item.scenario ?? t("coach.analysis.fallbackLabel", { id: item.id })}{item.runId != null ? t("coach.discussion.runSuffix", { runId: item.runId }) : ""}
                  </span>
                  <ElapsedTicker sinceMs={item.startedAtMs} />
                </span>
              ))}
              {pinnedDiscussionChips.map((chip) => (
                <button
                  className="task6-discussion-chip"
                  key={chip.id}
                  onClick={() => onOpenVideo?.(`analysis:${chip.id}`)}
                  title={chip.label}
                  type="button"
                >
                  <span className="task6-discussion-chip-label">{chip.label}</span>
                </button>
              ))}
            </div>
            {overflowDiscussionChips.length > 0 ? (
              <button
                aria-expanded={discussionOverflowOpen}
                aria-haspopup="menu"
                aria-label={t("coach.discussion.expandOthers", { n: overflowDiscussionChips.length })}
                className="task6-discussion-chip task6-discussion-toggle"
                onClick={() => setDiscussionOverflowOpen((open) => !open)}
                title={t("coach.discussion.expandOthersTitle")}
                type="button"
              >
                <IconChevronDown className="task6-discussion-caret" />
              </button>
            ) : null}
            {discussionOverflowOpen && overflowDiscussionChips.length > 0 ? (
              <div aria-label={t("coach.discussion.moreLabel")} className="task6-discussion-menu" role="menu">
                {overflowDiscussionChips.map((chip) => (
                  <button
                    className="task6-discussion-item"
                    key={chip.id}
                    onClick={() => {
                      setDiscussionOverflowOpen(false);
                      onOpenVideo?.(`analysis:${chip.id}`);
                    }}
                    role="menuitem"
                    title={t("coach.discussion.openVideo")}
                    type="button"
                  >
                    {chip.label}
                  </button>
                ))}
              </div>
            ) : null}
          </div>,
          discussionBarHost,
        )
      ) : null}

      <div className="task6-messages-wrap" data-home-fly={homeExit ? "true" : undefined}>
      {switchingSession ? <div aria-hidden="true" className="task6-switch-bar" /> : null}
      <section
        aria-label={t("coach.messages.label")}
        aria-busy={switchingSession || undefined}
        className="task6-messages"
        onMouseUp={handleMessagesMouseUp}
      >
        {homeMode ? (
          <div className="task6-empty-hero">
            <div className="task6-home-greet">{homeGreeting}</div>
            <div className="task6-home-composer" ref={homeComposerRef}>{composerCore}</div>
            {homeTail}
            {kovaakInstallGuideMissing ? <KovaakInstallGuideCard /> : null}
          </div>
        ) : homeExit ? (
          <div aria-hidden="true" className="task6-empty-hero task6-home-leaving">
            <div className="task6-home-greet">{homeGreeting}</div>
            {homeTail}
          </div>
        ) : null}
        {homeExit ? <div className="task6-home-fly" ref={homeFlyRef}>{homeExit.text}</div> : null}
        {messages.map((message, index) => (
          <Fragment key={message.id}>
            {!run && archivedTurn != null && index === messages.length - 1 && message.role === "assistant" ? (
              <CoachWorkStream segments={archivedTurn.segments} />
            ) : null}
            <div className="task6-message-entry" data-role={message.role}>
              <article className="task6-message" data-role={message.role}>
                {message.role === "assistant" ? (
                  <>
                    <CoachPresentationText
                      text={message.content}
                      presentation={asCoachPresentation(message.presentation) ?? undefined}
                      messageId={message.id}
                      conversationId={sessionId ?? handoverSessionId}
                      generationStatus={generationStatusFromMessage(message)}
                      analysisRef={deepReadRunRef ?? deepReadSessionRef}
                      analysisRefsByAnchor={messageAnalysisRefs.get(message.id)}
                      onOpenVideo={onOpenVideo}
                      onToAssistant={handleCoachUiAction}
                      actionsDisabled={composerBusy || pendingRunStart}
                    />
                    {message.interrupted ? (
                      <>
                        <span className="task6-message-stopped">{t("coach.message.interrupted")}</span>
                        {index === messages.length - 1 && interruptedRetryText(index) !== null ? (
                          <Button
                            disabled={composerBusy || pendingRunStart}
                            onClick={() => void sendText(interruptedRetryText(index) ?? "", { force: true })}
                            size="compact"
                            variant="secondary"
                          >
                            {t("coach.message.interruptedRetry")}
                          </Button>
                        ) : null}
                      </>
                    ) : messageGuardHits.has(message.id) ? (
                      <>
                        <span className="task6-message-stopped">{t("coach.message.corrupted")}</span>
                        {index === messages.length - 1 && interruptedRetryText(index) !== null ? (
                          <Button
                            disabled={composerBusy || pendingRunStart}
                            onClick={() => void sendText(interruptedRetryText(index) ?? "", { force: true })}
                            size="compact"
                            variant="secondary"
                          >
                            {t("coach.message.interruptedRetry")}
                          </Button>
                        ) : null}
                      </>
                    ) : message.stopped ? (
                      <span className="task6-message-stopped">{t("coach.message.stopped")}</span>
                    ) : null}
                  </>
                ) : (
                  <UserMessageBody content={message.content} />
                )}
              </article>
            </div>
          </Fragment>
        ))}
        {run ? (
          <CoachWorkStream segments={workSegments} stopped={run.status === "stopped"} />
        ) : pendingRunStart ? (
          <CoachWorkStream segments={[{
            kind: "tool",
            step: {
              key: "coach-pending-start",
              label: t("coach.step.waitStart"),
              meta: null,
              state: "active",
              command: null,
              startedAtMs: pendingRunStartAtRef.current,
            },
          }]} />
        ) : null}
        {run && (run.partial_text || runPresentation(run)?.segments.length) ? (
          <article
            className="task6-message"
            data-role="assistant"
            data-streaming={composerBusy ? "true" : undefined}
          >
            <CoachPresentationText
              presentation={runPresentation(run) ?? undefined}
              text={run.partial_text ?? undefined}
              messageId={run.run_ref}
              conversationId={run.session_id}
              runId={run.run_ref}
              generationStatus={generationStatusFromRunStatus(run.status)}
              analysisRef={defaultAnalysisRef}
              onOpenVideo={onOpenVideo}
              onToAssistant={handleCoachUiAction}
              actionsDisabled={composerBusy || pendingRunStart}
              tail={
                run && ["queued", "running"].includes(run.status) ? <span className="task6-streaming-cursor" /> : null
              }
            />
          </article>
        ) : null}
        {(() => {
          const cardSessionId = sessionId ?? handoverSessionId;
          let error: null | { runRef: string; title: string; message: string; code: string | null; retryable: boolean } = null;
          if (run && run.status === "failed" && run.error && run.session_id === cardSessionId) {
            error = { runRef: run.run_ref, title: runErrorTitle(run.error), message: run.error.message, code: run.error.code ?? null, retryable: run.error.retryable };
          } else if (failedCard && cardSessionId != null && cardSessionId === failedCard.sessionId) {
            error = failedCard;
          }
          if (!error) return null;
          const gatewayCode = classifyMemberGatewayError(error.message);
          const isTrialProvisioning = error.code === "trial_provisioning" || gatewayCode === "trial_provisioning";
          const gateway = gatewayCode ? gatewayErrorNotice(gatewayCode) : null;
          const presentedMessage = presentErrorV1Message({ code: error.code, message: error.message }) ?? error.message;
          if (isTrialProvisioning && trialWait.phase !== "timed_out") {
            const secs = Math.floor(trialWait.elapsedMs / 1000);
            return (
              <div className="task6-error-card" data-tone="info" role="status">
                <div className="task6-error-card-head">
                  <div className="task6-error-card-title">{t("trial.wait.title")}</div>
                  <div className="task6-error-card-desc">{t("trial.wait.body")}</div>
                </div>
                <div className="task6-error-card-actions">
                  <span className="task6-trial-wait-elapsed">{secs > 0 ? t("trial.wait.elapsed", { n: secs }) : t("trial.wait.elapsed0")}</span>
                </div>
              </div>
            );
          }
          if (isTrialProvisioning && trialWait.phase === "timed_out") {
            return (
              <div className="task6-error-card" role="alert">
                <div className="task6-error-card-head">
                  <div className="task6-error-card-title">{t("trial.wait.timeoutTitle")}</div>
                  <div className="task6-error-card-desc">{t("trial.wait.timeoutBody")}</div>
                </div>
                <div className="task6-error-card-actions">
                  <Button onClick={() => { trialWait.begin(error.runRef); }} size="compact" variant="secondary">{t("common.retry")}</Button>
                  <Button onClick={() => router.push("/account")} size="compact" variant="secondary">{t("trial.wait.openAccount")}</Button>
                  <Button onClick={() => { setFailedCard(null); setRun(null); trialWait.reset(); }} size="compact" variant="ghost">{t("update.prompt.later")}</Button>
                </div>
              </div>
            );
          }
          return (
            <div className="task6-error-card" role="alert">
              <div className="task6-error-card-head">
                <div className="task6-error-card-title">{error.title}</div>
                <div className="task6-error-card-desc">
                  {gateway ? gateway.text : t("coach.error.cardTail", { message: presentedMessage })}
                </div>
              </div>
              <div className="task6-error-card-actions">
                {gatewayCode === "jwt_expired" ? (
                  <Button onClick={() => router.push("/account")} size="compact" variant="secondary">{t("coach.error.relogin")}</Button>
                ) : null}
                {gatewayCode === "quota_exhausted" || gatewayCode === "quota_prehold_insufficient" || error.code === "quota_exhausted" ? (
                  <Button onClick={() => router.push("/account")} size="compact" variant="secondary">{t("coach.error.topUp")}</Button>
                ) : null}
                {error.retryable && !gateway ? (
                  <Button onClick={() => void retry(error.runRef)} size="compact" variant="secondary">{t("common.retry")}</Button>
                ) : null}
                <Button onClick={() => { setFailedCard(null); setRun(null); }} size="compact" variant="ghost">{t("update.prompt.later")}</Button>
              </div>
            </div>
          );
        })()}
        {selectionBar ? (
          <div
            aria-label={t("coach.selection.toolbarLabel")}
            className="task6-selection-toolbar"
            data-flip={selectionBar.flipBelow ? "below" : "above"}
            onMouseDown={(event) => event.preventDefault()}
            onMouseUp={(event) => event.stopPropagation()}
            ref={selectionToolbarRef}
            role="toolbar"
            style={{ left: `${selectionBar.left}px`, top: `${selectionBar.top}px` }}
          >
            <button onClick={addQuoteFromSelection} type="button">{t("coach.selection.quote")}</button>
          </div>
        ) : null}
      </section>
      </div>

      {homeMode || !memberBlockNotice || memberNoticeDismissed ? null : (
        <MemberNotice
          onDismiss={() => setMemberNoticeDismissed(true)}
          tone={memberConnectionLost ? "error" : "warn"}
        >
          {memberBlockNotice}
        </MemberNotice>
      )}
      {homeMode || !memberSoftNotice || memberSoftNoticeDismissed ? null : (
        <MemberNotice
          onDismiss={() => setMemberSoftNoticeDismissed(true)}
          tone="warn"
        >
          {memberSoftNotice}
        </MemberNotice>
      )}

      {homeMode ? null : (
        <footer className="task6-composer" ref={footerComposerRef} data-home-drop={homeExit ? "true" : undefined}>
          {unreadCount > 0 ? (
            <button className="task6-unread-prompt" onClick={scrollToLatest} type="button">
              {t("coach.unread.prompt", { n: unreadCount })}
            </button>
          ) : null}
          {composerCore}
        </footer>
      )}

      {feedback ? (
        <Toast key={feedback.seq} onClose={() => setFeedback((current) => (current && current.seq === feedback.seq ? null : current))}>
          {feedback.text}
        </Toast>
      ) : null}
      </div>
    </div>
  );
}
