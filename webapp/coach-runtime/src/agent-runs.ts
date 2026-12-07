
import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

import type {
  CoachRuntimeProviderProfile,
  CoachRuntimeToolEvent,
  CoachRuntimeUsage,
} from "./contracts.ts";
import { extractRuntimeSecrets, redactRuntimeSecrets } from "./provider-profile.ts";
import { loadProfile } from "./provider-store.ts";
import type { StreamFn } from "./stream-openai-compatible.ts";
import {
  appendUserMessageOnce,
  classifyCoachFailureCode,
  isRetryableFailureCode,
  queueCoachTurnMessage,
  runCoachTurn,
  stopCoachTurn,
  type CoachQueueRequest,
} from "./turn.ts";
import { startTask, stopTask, waitForTask, isTaskActive } from "./task-manager.ts";
import {
  ensureSession,
  clearPendingReply,
  nextSessionIdSync,
  readConversationMeta,
  readSessionMessages,
  writeConversationMeta,
  updateConversationAnalysisIds,
  updateConversationDeepReadAnalysisIds,
} from "./session-repo.ts";
import { maybeAutoTitleSession, type SessionTitleProviders } from "./session-title.ts";
import { getDataRoot } from "./app-data.ts";
import {
  applyPresentationTransportBudget,
  projectGenerationStatus,
  type CoachPresentation,
  type CoachUiActionV1,
} from "./presentation/index.ts";


type AnyDict = Record<string, any>;

export type AgentRunState = {
  schema_version: "coach_agent_run.v1";
  run_ref: string;
  session_id: number;
  parent_run_ref: string | null;
  attempt: number;
  status: "queued" | "running" | "succeeded" | "failed" | "stopped";
  phase: "queued" | "text_generation" | "tool_execution" | "completed";
  partial_text: string | null;
  partial_presentation: CoachPresentation | null;
  partial_thinking: string | null;
  error: AnyDict | null;
  events: AgentRunEvent[];
  analysis_refs: string[];
  deep_read_analysis_refs: string[];
  usage: CoachRuntimeUsage | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
};

export type AgentRunEvent = {
  schema_version: "coach_agent_run_event.v1";
  event_ref: string;
  sequence: number;
  type: string;
  phase: string;
  code: string;
  message: string;
  payload: AnyDict | null;
  created_at: string;
};

export type AgentRunListener = {
  onPartial?: (text: string, thinking: string | null, presentation?: CoachPresentation | null) => void;
  onActivity?: (event: AgentRunEvent) => void;
  onDone?: (state: AgentRunState) => void;
};

export class AgentRunError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "AgentRunError";
    this.code = code;
  }
}

const INVALID_ENCODING_USER_MESSAGE = "输入内容包含异常字符（疑似输入法故障），请重新输入";

function countReplacementChars(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 0xfffd) count += 1;
  }
  return count;
}

function isInvalidEncoding(text: string): boolean {
  return countReplacementChars(text) >= 2;
}


interface RunRecord {
  state: AgentRunState;
  ownerId: string;
  threadId: number;
  content: string;
  contextRefs: string[] | null;
  locale: "zh-CN" | "en-US";
  uiAction: CoachUiActionV1 | null;
  stopRequested: boolean;
  streamFn?: StreamFn;
  events: AgentRunEvent[];
  listeners: Set<AgentRunListener>;
}

const runs = new Map<string, RunRecord>();

const TERMINAL_RUN_TTL_MS = 30 * 60 * 1000;
const TERMINAL_RUN_MAX = 200;

export function sweepTerminalRuns(now: number = Date.now()): number {
  const survivors: Array<{ runRef: string; finishedAt: number }> = [];
  let evicted = 0;
  for (const [runRef, record] of runs) {
    if (!isTerminalStatus(record.state.status)) continue;
    const finishedAt = record.state.finished_at ? Date.parse(record.state.finished_at) : Number.NaN;
    if (!Number.isNaN(finishedAt) && now - finishedAt >= TERMINAL_RUN_TTL_MS) {
      runs.delete(runRef);
      evicted += 1;
      continue;
    }
    survivors.push({ runRef, finishedAt: Number.isNaN(finishedAt) ? 0 : finishedAt });
  }
  if (survivors.length > TERMINAL_RUN_MAX) {
    survivors.sort((a, b) => a.finishedAt - b.finishedAt);
    for (const item of survivors.slice(0, survivors.length - TERMINAL_RUN_MAX)) {
      runs.delete(item.runRef);
      evicted += 1;
    }
  }
  return evicted;
}


export function loadDefaultProviderProfile(_ownerId: string): {
  profile: CoachRuntimeProviderProfile;
  needsReauth: boolean;
} | null {
  const profile = loadProfile();
  if (!profile) return null;
  return {
    profile,
    needsReauth: false,
  };
}

export async function resolveSessionTitleProviders(
  profile: CoachRuntimeProviderProfile,
): Promise<SessionTitleProviders> {
  const resolved = await (await import("./provider-models.ts")).resolveProviderModel(profile);
  return { models: resolved.models, fallbackModel: resolved.model };
}


function resolveThreadId(ownerId: string, sessionId?: number): number {
  if (sessionId !== undefined && Number.isInteger(sessionId) && sessionId > 0) {
    return sessionId;
  }
  return nextSessionIdSync();
}


function appendEvent(record: RunRecord, type: string, phase: string, code: string, message: string, payload?: AnyDict | null): AgentRunEvent {
  const sequence = record.events.length + 1;
  const event: AgentRunEvent = {
    schema_version: "coach_agent_run_event.v1",
    event_ref: `agent_event:${randomUUID().replace(/-/g, "")}`,
    sequence,
    type,
    phase,
    code,
    message,
    payload: payload ?? null,
    created_at: new Date().toISOString(),
  };
  record.events.push(event);
  return event;
}

function setRunStatus(record: RunRecord, status: AgentRunState["status"], phase: AgentRunState["phase"], options: { partialText?: string | null; partialPresentation?: CoachPresentation | null; error?: AnyDict | null; started?: boolean; finished?: boolean } = {}): void {
  const state = record.state;
  state.status = status;
  state.phase = phase;
  if (options.partialText !== undefined) state.partial_text = options.partialText;
  if (options.partialPresentation !== undefined) state.partial_presentation = options.partialPresentation;
  if (options.error !== undefined) state.error = options.error;
  if (options.started) state.started_at = state.started_at ?? new Date().toISOString();
  if (options.finished) state.finished_at = new Date().toISOString();
  if (isTerminalStatus(status)) broadcastDone(record);
}


function isTerminalStatus(status: AgentRunState["status"]): boolean {
  return status === "succeeded" || status === "failed" || status === "stopped";
}

function snapshotRun(record: RunRecord): AgentRunState {
  return {
    ...record.state,
    events: [...record.events],
  };
}

function broadcastPartial(
  record: RunRecord,
  text: string,
  thinking: string | null = null,
  presentation: CoachPresentation | null = null,
): void {
  for (const listener of record.listeners) {
    try {
      listener.onPartial?.(text, thinking, presentation);
    } catch {
    }
  }
}

function broadcastActivity(record: RunRecord, event: AgentRunEvent): void {
  for (const listener of record.listeners) {
    try {
      listener.onActivity?.(event);
    } catch {
    }
  }
}

function broadcastDone(record: RunRecord): void {
  const state = snapshotRun(record);
  for (const listener of record.listeners) {
    try {
      listener.onDone?.(state);
    } catch {
    }
  }
  record.listeners.clear();
}


async function runAgentTurn(
  runRef: string,
  ownerId: string,
  threadId: number,
  content: string,
  signal: AbortSignal,
): Promise<void> {
  const record = runs.get(runRef);
  if (!record) return;
  const persistenceStart = performance.now();
  let pendingReplySaved = false;

  try {
    setRunStatus(record, "running", "text_generation", { started: true });
    appendEvent(record, "phase", "text_generation", "text_generation_started", "Coach is generating a response");

    if (record.stopRequested) {
      setRunStatus(record, "stopped", "completed", { finished: true });
      appendEvent(record, "status", "completed", "run_stopped", "Coach run stopped by the user");
      return;
    }

    const providerResult = loadDefaultProviderProfile(ownerId);
    if (!providerResult) {
      const failure = {
        domain: "permission",
        code: "provider_unconfigured",
        message: "Coach Provider is not configured",
        retryable: true,
      };
      setRunStatus(record, "queued", "queued", { error: failure });
      appendEvent(record, "status", "queued", "provider_waiting", "Coach run is waiting for Provider");
      return;
    }

    const session = await ensureSession(threadId);
    const priorMessages = await readSessionMessages(threadId);

    const userEntryId = await appendUserMessageOnce(session, content);
    writeConversationMeta(threadId, {
      ...readConversationMeta(threadId),
      pending_reply: { run_ref: runRef, user_entry_id: userEntryId },
    });
    pendingReplySaved = true;

    const turnRequest: AnyDict = {
      schema_version: "coach_runtime_turn.v1",
      run_id: runRef,
      session_id: `coach-thread:${threadId}`,
      user_id: ownerId,
      messages: [...priorMessages, { role: "user" as const, content }],
      context_refs: record.contextRefs ?? undefined,
      locale: record.locale,
      model: providerResult.profile,
    };

    const secrets = extractRuntimeSecrets(turnRequest);

    const response = await runCoachTurn(turnRequest, {
      session,
      streamFn: record.streamFn,
      signal,
      onPartial: async (partial) => {
        if (signal.aborted) return;
        if (partial.text !== null) {
          record.state.partial_text = partial.text.slice(0, 12_000);
          appendEvent(record, "text", "text_generation", "text_revision", "Coach response text was revised", {
            mode: "replace",
            revision: partial.revision,
            elapsed_ms: partial.elapsed_ms,
            provider_rounds: partial.provider_rounds,
          });
        }
        if (partial.presentation) {
          record.state.partial_presentation = applyPresentationTransportBudget(partial.presentation);
        }
        record.state.partial_thinking = partial.thinking_text ? partial.thinking_text.slice(0, 12_000) : null;
        broadcastPartial(record, record.state.partial_text ?? "", record.state.partial_thinking, record.state.partial_presentation);
      },
      onActivity: async (activity) => {
        if (signal.aborted) return;
        if (activity.kind === "tool" && activity.state === "started") {
          record.state.phase = "tool_execution";
        } else if (activity.kind === "tool" && activity.state !== "started") {
          record.state.phase = "text_generation";
        }
        const payload: AnyDict = {};
        for (const key of [
          "sequence",
          "kind",
          "state",
          "message",
          "thinking_text",
          "tool_call_id",
          "tool_name",
          "command_name",
          "ui_event",
          "args_preview",
          "result_preview",
          "duration_ms",
          "steer_count",
          "follow_up_count",
          "next_turn_count",
        ] as const) {
          if (activity[key] !== undefined) (payload as AnyDict)[key] = activity[key];
        }
        const event = appendEvent(
          record,
          activity.kind === "tool" ? "tool" : "phase",
          activity.kind === "queue"
            ? record.state.phase
            : activity.kind === "tool" && activity.state === "started"
              ? "tool_execution"
              : "text_generation",
          `${activity.kind}_${activity.state}`,
          "Coach activity update",
          payload,
        );
        broadcastActivity(record, event);
      },
    });

    const analysisRefs = response.analysis_refs ?? [];
    record.state.analysis_refs = analysisRefs;
    if (analysisRefs.length > 0) {
      const analysisIds: number[] = [];
      for (const ref of analysisRefs) {
        const match = /^analysis:([1-9][0-9]*)$/.exec(ref);
        if (match) analysisIds.push(Number(match[1]));
      }
      if (analysisIds.length > 0) {
        updateConversationAnalysisIds(threadId, analysisIds, record.state.started_at ?? record.state.created_at);
      }
    }

    const deepReadAnalysisRefs = response.deep_read_analysis_refs ?? [];
    record.state.deep_read_analysis_refs = deepReadAnalysisRefs;
    if (deepReadAnalysisRefs.length > 0) {
      const deepReadIds: number[] = [];
      for (const ref of deepReadAnalysisRefs) {
        const match = /^analysis:([1-9][0-9]*)$/.exec(ref);
        if (match) deepReadIds.push(Number(match[1]));
      }
      if (deepReadIds.length > 0) updateConversationDeepReadAnalysisIds(threadId, deepReadIds);
    }

    record.state.usage = response.usage ?? null;

    if (signal.aborted || record.stopRequested) {
      setRunStatus(record, "stopped", "completed", {
        partialPresentation: projectGenerationStatus(record.state.partial_presentation, "stopped"),
        finished: true,
      });
      appendEvent(record, "status", "completed", "run_stopped", "Coach run stopped by the user");
      return;
    }

    if (response.ok) {
      const reply = response.reply ?? "(本次未能生成回复)";
      const redactedReply = redactRuntimeSecrets(reply, secrets);


      const completedPresentation = response.presentation
        ?? projectGenerationStatus(record.state.partial_presentation, "completed", {
          messageId: runRef,
          runId: runRef,
        });

      setRunStatus(record, "succeeded", "completed", {
        partialText: redactedReply,
        partialPresentation: completedPresentation,
        finished: true,
      });
      appendEvent(record, "text", "text_generation", "text_available", "Coach response text is available");
      const timing: AnyDict = { persistence_ms: Math.max(0, Math.round(performance.now() - persistenceStart)) };
      appendEvent(record, "phase", "completed", "latency_trace", "Coach latency trace", timing);
      appendEvent(record, "status", "completed", "run_succeeded", "Coach run completed");
      try {
        const titleProviders = await resolveSessionTitleProviders(providerResult.profile);
        void maybeAutoTitleSession(threadId, content, redactedReply, titleProviders);
      } catch {
      }
    } else {
      const error = response.error;
      const failure: AnyDict = error
        ? {
            domain: error.code === "provider_stream_interrupted"
              || error.code === "network_transient"
              || error.code === "service_overloaded"
              ? "network"
              : error.code === "local_storage_busy"
                || error.code === "local_storage_corrupt"
                ? "coach_runtime"
                : "model",
            code: error.code,
            message: error.message,
            retryable: error.retryable,
          }
        : {
            domain: "model",
            code: "generation_failed",
            message: "Coach generation failed",
            retryable: true,
          };

      if (failure.code === "provider_unconfigured" || failure.code === "provider_reauthentication_required") {
        setRunStatus(record, "queued", "queued", { partialText: null, error: failure });
        appendEvent(record, "status", "queued", "provider_waiting", "Coach run is waiting for Provider");
        return;
      }

      setRunStatus(record, "failed", "completed", {
        partialText: response.partial_reply,
        partialPresentation: projectGenerationStatus(
          record.state.partial_presentation,
          failure.code === "stopped" ? "stopped" : "failed",
          { messageId: runRef, runId: runRef },
        ),
        error: failure,
        finished: true,
      });
      appendEvent(record, "error", "completed", failure.code, failure.message);
    }
  } catch (error) {
    try {
      appendFileSync(
        join(getDataRoot(), "coach-error.log"),
        `${new Date().toISOString()} [agent-run] ${error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error)}\n`,
        "utf8",
      );
    } catch {
    }
    const failure = error instanceof AgentRunError
      ? { domain: "tool", code: error.code, message: error.message, retryable: false }
      : (() => {
          const code = classifyCoachFailureCode(error);
          return {
            domain: "coach_runtime",
            code,
            message: "Coach internal error",
            retryable: isRetryableFailureCode(code),
          };
        })();
    setRunStatus(record, "failed", "completed", {
      partialPresentation: projectGenerationStatus(
        record.state.partial_presentation,
        failure.code === "stopped" ? "stopped" : "failed",
        { messageId: runRef, runId: runRef },
      ),
      error: failure,
      finished: true,
    });
    appendEvent(record, "error", "completed", failure.code, failure.message);
  } finally {
    if (pendingReplySaved) clearPendingReply(threadId, runRef);
  }
}


export function createAgentRun(
  ownerId: string,
  content: string,
  options: {
    contextRefs?: string[] | null;
    sessionId?: number;
    streamFn?: StreamFn;
    locale?: "zh-CN" | "en-US";
    uiAction?: CoachUiActionV1 | null;
  } = {},
): AgentRunState {
  if (!content || !content.trim()) {
    throw new AgentRunError("invalid_text", "Coach text is invalid");
  }
  if (isInvalidEncoding(content)) {
    throw new AgentRunError("invalid_encoding", INVALID_ENCODING_USER_MESSAGE);
  }
  const safeContent = content.trim().slice(0, 12_000);
  const threadId = options.sessionId ?? resolveThreadId(ownerId, options.sessionId);
  if (hasActiveAgentRunForSession(threadId)) {
    throw new AgentRunError("session_busy", "A Coach run is already active for this session");
  }
  sweepTerminalRuns();

  const runRef = `agent_run:${randomUUID().replace(/-/g, "")}`;
  const now = new Date().toISOString();

  const record: RunRecord = {
    state: {
      schema_version: "coach_agent_run.v1",
      run_ref: runRef,
      session_id: threadId,
      parent_run_ref: null,
      attempt: 1,
      status: "queued",
      phase: "queued",
      partial_text: null,
      partial_presentation: null,
      partial_thinking: null,
      error: null,
      events: [],
      analysis_refs: [],
      deep_read_analysis_refs: [],
      usage: null,
      created_at: now,
      started_at: null,
      finished_at: null,
    },
    ownerId,
    threadId,
    locale: options.locale ?? "zh-CN",
    content: safeContent,
    contextRefs: (options.contextRefs ?? [])
      .filter((ref) => /^analysis:[1-9][0-9]*$/.test(ref))
      .slice(0, 10),
    stopRequested: false,
    streamFn: options.streamFn,
    uiAction: options.uiAction ?? null,
    events: [],
    listeners: new Set(),
  };

  runs.set(runRef, record);
  appendEvent(record, "status", "queued", "run_queued", "Coach run queued");
  if (options.uiAction) {
    appendEvent(record, "interaction", "queued", "coach_ui_action", "Coach reply initiated from rendered UI action", {
      kind: options.uiAction.kind,
      interaction_id: options.uiAction.interaction_id,
      message_id: options.uiAction.message_id,
      segment_id: options.uiAction.segment_id,
    });
  }

  startTask(runRef, (signal) => runAgentTurn(runRef, ownerId, threadId, safeContent, signal));

  return getAgentRun(ownerId, runRef)!;
}

export function resumeWaitingRuns(ownerId: string): string[] {
  const providerResult = loadDefaultProviderProfile(ownerId);
  if (!providerResult) return [];

  const resumed: string[] = [];
  for (const [runRef, record] of runs) {
    if (record.ownerId !== ownerId) continue;
    if (record.state.status !== "queued") continue;
    if (!record.state.error) continue;
    const code = record.state.error.code;
    if (code !== "provider_unconfigured" && code !== "provider_reauthentication_required") continue;
    if (isTaskActive(runRef)) continue;

      record.state.error = null;
      record.state.partial_text = null;
      record.state.partial_presentation = null;
      record.state.partial_thinking = null;
      record.state.phase = "queued";
    appendEvent(record, "status", "queued", "provider_requeued", "Coach run requeued after Provider recovery");

    startTask(runRef, (signal) => runAgentTurn(runRef, ownerId, record.threadId, record.content, signal));
    resumed.push(runRef);
  }
  return resumed;
}

export function getAgentRun(ownerId: string, runRef: string): AgentRunState | null {
  const record = runs.get(runRef);
  if (!record || record.ownerId !== ownerId) return null;
  return {
    ...record.state,
    events: [...record.events],
  };
}

export function getAgentRunEventsSince(
  ownerId: string,
  runRef: string,
  sinceSequence: number,
): AgentRunState & { latest_sequence: number } | null {
  const record = runs.get(runRef);
  if (!record || record.ownerId !== ownerId) return null;
  const latestSequence = record.events.length > 0
    ? record.events[record.events.length - 1]!.sequence
    : 0;
  const events = sinceSequence > 0
    ? record.events.filter((event) => event.sequence > sinceSequence)
    : [...record.events];
  return {
    ...record.state,
    events,
    latest_sequence: latestSequence,
  };
}

export function subscribeAgentRun(
  ownerId: string,
  runRef: string,
  listener: AgentRunListener,
): (() => void) | null {
  const record = runs.get(runRef);
  if (!record || record.ownerId !== ownerId) return null;
  if (isTerminalStatus(record.state.status)) {
    const snapshot = snapshotRun(record);
    queueMicrotask(() => {
      listener.onDone?.(snapshot);
    });
    return () => {};
  }
  record.listeners.add(listener);
  return () => {
    record.listeners.delete(listener);
  };
}

export async function stopAgentRun(ownerId: string, runRef: string): Promise<AgentRunState | null> {
  const record = runs.get(runRef);
  if (!record || record.ownerId !== ownerId) return null;
  if (isTerminalStatus(record.state.status)) return getAgentRun(ownerId, runRef);
  if (record.stopRequested) return getAgentRun(ownerId, runRef);

  record.stopRequested = true;
  const stopRequestedEvent = appendEvent(
    record,
    "status",
    record.state.phase,
    "run_stop_requested",
    "Coach run stop requested",
  );
  broadcastActivity(record, stopRequestedEvent);
  stopCoachTurn(runRef);
  stopTask(runRef);

  if (isTaskActive(runRef)) {
    await waitForTask(runRef, 3000);
    if (isTaskActive(runRef)) {
      return getAgentRun(ownerId, runRef);
    }
  }
  if (!isTerminalStatus(record.state.status)) {
    setRunStatus(record, "stopped", "completed", { finished: true });
    appendEvent(record, "status", "completed", "run_stopped", "Coach run stopped by the user");
  }
  return getAgentRun(ownerId, runRef);
}

export function retryAgentRun(ownerId: string, runRef: string): AgentRunState | null {
  const detail = getAgentRun(ownerId, runRef);
  if (!detail) return null;
  if (detail.status !== "failed" || !detail.error?.retryable) {
    throw new AgentRunError("retry_not_allowed", "Coach run is not retryable");
  }

  const record = runs.get(runRef);
  if (!record) return null;
  if (hasActiveAgentRunForSession(record.threadId)) {
    throw new AgentRunError("session_busy", "A Coach run is already active for this session");
  }
  sweepTerminalRuns();

  const newRunRef = `agent_run:${randomUUID().replace(/-/g, "")}`;
  const attempt = (detail.attempt ?? 1) + 1;
  const now = new Date().toISOString();

  const newRecord: RunRecord = {
    state: {
      ...detail,
      run_ref: newRunRef,
      parent_run_ref: runRef,
      attempt,
      status: "queued",
      phase: "queued",
      partial_text: null,
      partial_presentation: null,
      partial_thinking: null,
      error: null,
      events: [],
      created_at: now,
      started_at: null,
      finished_at: null,
    },
    ownerId,
    threadId: record.threadId,
    content: record.content,
    contextRefs: record.contextRefs,
    stopRequested: false,
    streamFn: record.streamFn,
    events: [],
    listeners: new Set(),
  };

  runs.set(newRunRef, newRecord);
  appendEvent(newRecord, "status", "queued", "run_queued", "Coach run queued");

  startTask(newRunRef, (signal) => runAgentTurn(newRunRef, ownerId, record.threadId, record.content, signal));

  return getAgentRun(ownerId, newRunRef);
}

export async function steerAgentRun(
  ownerId: string,
  runRef: string,
  request: CoachQueueRequest,
): Promise<{ queued: true } | null> {
  const record = runs.get(runRef);
  if (!record || record.ownerId !== ownerId) return null;
  if (record.state.status !== "running") {
    throw new AgentRunError("run_not_steerable", "Coach agent run is not actively running");
  }
  if (isInvalidEncoding(request.text)) {
    throw new AgentRunError("invalid_encoding", INVALID_ENCODING_USER_MESSAGE);
  }
  const result = await queueCoachTurnMessage(runRef, request);
  if (!result.ok) {
    throw new AgentRunError("run_not_steerable", `Coach agent run is not steerable (${result.code})`);
  }
  return { queued: true };
}

export function hasActiveAgentRunForSession(threadId: number): boolean {
  for (const [runRef, record] of runs) {
    if (record.threadId !== threadId) continue;
    if (record.state.status === "queued" || record.state.status === "running") return true;
    if (isTaskActive(runRef)) return true;
  }
  return false;
}

export function hasRunRecordForSession(threadId: number): boolean {
  for (const record of runs.values()) {
    if (record.threadId === threadId) return true;
  }
  return false;
}

export function decideConfirmation(
  _ownerId: string,
  _confirmationRef: string,
  _decision: "confirm" | "reject",
): AnyDict | null {
  return null;
}
