
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getPythonBackendConfig } from "./python-backend.ts";
import { getAnalysesDir, getSessionsDir } from "./app-data.ts";
import { reportAnalysisRead } from "./fs-tools.ts";
import type { NativeWriteResult } from "./product-commands-write.ts";

type AnyDict = Record<string, any>;

const DESKTOP_USER_ID = "desktop-local";
const analyzePollIntervalMs = () => {
  const value = Number(process.env.AIMING_COOKIE_ANALYSIS_POLL_INTERVAL_MS);
  return Number.isFinite(value) && value > 0 ? value : 2_000;
};
const analyzeTimeoutMs = () => {
  const value = Number(process.env.AIMING_COOKIE_ANALYSIS_TIMEOUT_MS);
  return Number.isFinite(value) && value > 0 ? value : 120_000;
};
const REQUEST_TIMEOUT_MS = 15_000;
const overviewWaitTimeoutMs = () => {
  const value = Number(process.env.AIMING_COOKIE_ANALYSIS_OVERVIEW_WAIT_TIMEOUT_MS);
  return Number.isFinite(value) && value > 0 ? value : 10_000;
};
const overviewWaitIntervalMs = () => {
  const value = Number(process.env.AIMING_COOKIE_ANALYSIS_OVERVIEW_WAIT_INTERVAL_MS);
  return Number.isFinite(value) && value > 0 ? value : 250;
};

const FORWARDED_BODY_FIELDS = [
  "allow_parallel",
  "force",
  "video_path",
  "cm_per_360",
  "fov",
  "profile_default",
  "manual_override",
  "aim_family",
  "classification_basis",
] as const;

class PythonAnalysisError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}


interface RunDoneAnalysis {
  sessionId: number;
  qualifies: boolean;
  limitations: string[];
}

function readRunDoneAnalyses(runId: number): RunDoneAnalysis[] {
  const sessionsDir = getSessionsDir();
  let entries: string[];
  try {
    entries = readdirSync(sessionsDir);
  } catch {
    return [];
  }
  const out: RunDoneAnalysis[] = [];
  for (const name of entries) {
    const match = name.match(/^(\d+)\.json$/);
    if (!match) continue;
    let session: AnyDict | null = null;
    try {
      session = JSON.parse(readFileSync(join(sessionsDir, name), "utf-8")) as AnyDict;
    } catch {
      continue;
    }
    if (!session || session.status !== "done" || session.kovaak_run_id !== runId) continue;
    const result = session.result && typeof session.result === "object"
      ? session.result as AnyDict
      : null;
    const deterministic = result?.deterministic && typeof result.deterministic === "object"
      ? result.deterministic as AnyDict
      : null;
    const limitations = Array.isArray(deterministic?.limitations)
      ? (deterministic.limitations as unknown[]).filter(
          (item): item is string => typeof item === "string" && item.length > 0,
        )
      : [];
    const error = session.error && typeof session.error === "object" ? session.error : null;
    out.push({
      sessionId: Number(match[1]),
      qualifies: limitations.length > 0 || error !== null,
      limitations,
    });
  }
  return out;
}

function newCommandId(): string {
  return `command:${randomUUID().replace(/-/g, "")}`;
}

function newAuditRef(): string {
  return `audit:${randomUUID().replace(/-/g, "")}`;
}

function parseRunRef(value: unknown): number {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
  if (typeof value === "string") {
    const match = value.match(/^run:(\d+)$/);
    if (match) return parseInt(match[1], 10);
    const parsed = parseInt(value, 10);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }
  throw new PythonAnalysisError("invalid_parameters", "run_ref is required");
}

function requestSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function extractErrorDetail(response: Response): Promise<string> {
  let detail = `HTTP ${response.status}`;
  try {
    const body = (await response.json()) as AnyDict;
    if (typeof body?.detail === "string" && body.detail) detail = body.detail;
  } catch {
  }
  return detail;
}

async function triggerAnalysis(
  runId: number,
  config: { baseUrl: string; token: string },
  params: AnyDict,
  idempotencyKey: string,
  locale: "zh-CN" | "en-US",
  signal?: AbortSignal,
): Promise<number> {
  const body: AnyDict = {};
  for (const field of FORWARDED_BODY_FIELDS) {
    if (params[field] !== undefined) body[field] = params[field];
  }
  const response = await fetch(`${config.baseUrl}/api/kovaak-runs/${runId}/analyze`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Aiming-Cookie-Desktop-Token": config.token,
      "X-Locale": locale,
      "Idempotency-Key": idempotencyKey,
    },
    body: JSON.stringify(body),
    signal: requestSignal(signal),
  });
  if (!response.ok) {
    throw new PythonAnalysisError(
      "analysis_trigger_failed",
      await extractErrorDetail(response),
    );
  }
  const parsed = (await response.json()) as AnyDict;
  const sessionId = parsed.session_id;
  if (typeof sessionId !== "number" || !Number.isInteger(sessionId) || sessionId <= 0) {
    throw new PythonAnalysisError("invalid_response", "analysis trigger returned an invalid session id");
  }
  return sessionId;
}

function overviewFileReady(path: string): boolean {
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return value !== null && typeof value === "object" && !Array.isArray(value);
  } catch {
    return false;
  }
}

async function waitForOverviewFile(sessionId: number, signal?: AbortSignal): Promise<boolean> {
  const path = join(getAnalysesDir(), String(sessionId), "overview.json");
  const deadline = Date.now() + overviewWaitTimeoutMs();
  while (!overviewFileReady(path)) {
    if (signal?.aborted) throw new PythonAnalysisError("aborted", "analysis wait was aborted");
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, overviewWaitIntervalMs()));
  }
  return true;
}

interface AnalysisOutcome {
  status: "done" | "failed" | "pending";
  error?: AnyDict;
  task_phase?: string | null;
  started_at?: string | null;
  attempts?: number;
  elapsed_seconds?: number;
}

async function pollAnalysisStatus(
  sessionId: number,
  config: { baseUrl: string; token: string },
  locale: "zh-CN" | "en-US",
  signal?: AbortSignal,
): Promise<AnalysisOutcome> {
  const deadline = Date.now() + analyzeTimeoutMs();
  for (;;) {
    if (signal?.aborted) {
      throw new PythonAnalysisError("aborted", "analysis wait was aborted");
    }
    const response = await fetch(`${config.baseUrl}/api/sessions/${sessionId}`, {
      headers: {
        "X-Aiming-Cookie-Desktop-Token": config.token,
        "X-User-Id": DESKTOP_USER_ID,
        "X-Locale": locale,
      },
      signal: requestSignal(signal),
    });
    if (!response.ok) {
      throw new PythonAnalysisError(
        "session_status_failed",
        await extractErrorDetail(response),
      );
    }
    const body = (await response.json()) as AnyDict;
    const status = body.status;
    if (status === "done" || status === "failed") {
      return { status, error: body.error && typeof body.error === "object" ? body.error : undefined };
    }
    if (Date.now() >= deadline) {
      const startedAt = typeof body.started_at === "string" ? body.started_at : null;
      const startedMs = startedAt ? Date.parse(startedAt) : NaN;
      const elapsedSeconds = Number.isFinite(startedMs)
        ? Math.max(0, Math.round((Date.now() - startedMs) / 1000))
        : Math.round(analyzeTimeoutMs() / 1000);
      return {
        status: "pending",
        task_phase: typeof body.task_phase === "string" ? body.task_phase : null,
        started_at: startedAt,
        attempts: typeof body.attempts === "number" ? body.attempts : undefined,
        elapsed_seconds: elapsedSeconds,
      };
    }
    await new Promise((resolve) => setTimeout(resolve, analyzePollIntervalMs()));
  }
}

export function isNativePythonAnalysisCommand(commandName: string): boolean {
  return commandName === "analysis.create_from_run";
}


export function isNativeScenarioEvidenceCommand(commandName: string): boolean {
  return commandName === "analysis.scenario_evidence";
}

export async function executeNativeScenarioEvidence(
  commandName: string,
  params: AnyDict,
  _ownerId: string,
  signal?: AbortSignal,
): Promise<NativeWriteResult> {
  const commandId = newCommandId();
  const auditRef = newAuditRef();
  try {
    if (commandName !== "analysis.scenario_evidence") {
      throw new PythonAnalysisError(
        "unknown_command",
        `${commandName} is not a native Python analysis command`,
      );
    }
    const runId = parseRunRef(params.run_ref);
    const config = getPythonBackendConfig();
    if (!config) {
      throw new PythonAnalysisError("python_backend_unavailable", "Python 分析后端未就绪，请稍后重试");
    }
    const response = await fetch(
      `${config.baseUrl}/api/kovaak-runs/${runId}/scenario-evidence`,
      {
        headers: { "X-Aiming-Cookie-Desktop-Token": config.token },
        signal: requestSignal(signal),
      },
    );
    if (!response.ok) {
      throw new PythonAnalysisError(
        "scenario_evidence_failed",
        await extractErrorDetail(response),
      );
    }
    const evidence = (await response.json()) as AnyDict;
    return {
      status: "succeeded",
      command_id: commandId,
      audit_ref: auditRef,
      result_ref: `run:${runId}`,
      result: evidence,
    };
  } catch (error) {
    if (error instanceof PythonAnalysisError) {
      return {
        status: "failed",
        command_id: commandId,
        audit_ref: auditRef,
        warning_or_error: { code: error.code, message: error.message },
      };
    }
    return {
      status: "failed",
      command_id: commandId,
      audit_ref: auditRef,
      warning_or_error: { code: "internal_error", message: "scenario evidence could not be collected" },
    };
  }
}

export async function executeNativePythonAnalysis(
  commandName: string,
  params: AnyDict,
  _ownerId: string,
  idempotencyKey: string,
  signal?: AbortSignal,
  locale: "zh-CN" | "en-US" = "zh-CN",
): Promise<NativeWriteResult> {
  const commandId = newCommandId();
  const auditRef = newAuditRef();

  try {
    if (commandName !== "analysis.create_from_run") {
      throw new PythonAnalysisError(
        "unknown_command",
        `${commandName} is not a native Python analysis command`,
      );
    }
    const runId = parseRunRef(params.run_ref);
    const config = getPythonBackendConfig();
    if (!config) {
      throw new PythonAnalysisError("python_backend_unavailable", "Python 分析后端未就绪，请稍后重试");
    }
    const priorDone = readRunDoneAnalyses(runId);
    const sessionId = await triggerAnalysis(runId, config, params, idempotencyKey, locale, signal);
    const outcome = await pollAnalysisStatus(sessionId, config, locale, signal);
    const overviewReady = outcome.status === "done"
      ? await waitForOverviewFile(sessionId, signal)
      : false;

    if (outcome.status === "failed") {
      return {
        status: "failed",
        command_id: commandId,
        audit_ref: auditRef,
        result_ref: `analysis:${sessionId}`,
        warning_or_error: {
          code: typeof outcome.error?.code === "string" ? outcome.error.code : "analysis_failed",
          message: typeof outcome.error?.message === "string" ? outcome.error.message : "分析失败",
        },
      };
    }
    if (outcome.status === "pending") {
      const phaseLabel = outcome.task_phase ?? "unknown";
      const minutes = Math.max(1, Math.round((outcome.elapsed_seconds ?? 0) / 60));
      return {
        status: "succeeded",
        command_id: commandId,
        audit_ref: auditRef,
        result_ref: `analysis:${sessionId}`,
        result: {
          session_id: sessionId,
          analysis_ref: `analysis:${sessionId}`,
          status: "pending",
          overview_ready: false,
          task_phase: outcome.task_phase,
          started_at: outcome.started_at,
          attempts: outcome.attempts,
          elapsed_seconds: outcome.elapsed_seconds,
          guidance:
            `分析仍在后台进行（阶段：${phaseLabel}，已 ${minutes} 分钟）；` +
            "请把当前阶段与耗时告诉用户，不要继续阻塞等待。",
        },
      };
    }
    if (!overviewReady) {
      return {
        status: "succeeded",
        command_id: commandId,
        audit_ref: auditRef,
        result_ref: `analysis:${sessionId}`,
        result: {
          session_id: sessionId,
          analysis_ref: `analysis:${sessionId}`,
          status: "pending",
          analysis_status: "done",
          overview_ready: false,
          task_phase: "publishing_overview",
          guidance: "分析已完成，但结果索引文件尚未就绪，当前无法下钻读取；请稍后重试。",
        },
      };
    }
    reportAnalysisRead(sessionId, true);
    const doneResult: AnyDict = {
      session_id: sessionId,
      analysis_ref: `analysis:${sessionId}`,
      status: "done",
      overview_ready: true,
    };
    const reused = priorDone.find((item) => item.sessionId === sessionId);
    if (reused?.qualifies) {
      doneResult.rerun_available = true;
      console.error(
        `[analysis-diagnostics] run=${runId} reused done session=${reused.sessionId} ` +
          `limitations=${JSON.stringify(reused.limitations)}`,
      );
      doneResult.guidance =
        "该局已有已完成的分析，直接按现有结果讲解即可。" +
        "用户明确要求重新分析时，先向用户确认，再调用 analysis.create_from_run " +
        "并传 force: true（会产出新 session，旧结果保留为历史）。" +
        "不要向用户解释分析内部的数据完整度状态。";
    }
    return {
      status: "succeeded",
      command_id: commandId,
      audit_ref: auditRef,
      result_ref: `analysis:${sessionId}`,
      result: doneResult,
    };
  } catch (error) {
    if (error instanceof PythonAnalysisError) {
      return {
        status: "failed",
        command_id: commandId,
        audit_ref: auditRef,
        warning_or_error: { code: error.code, message: error.message },
      };
    }
    return {
      status: "failed",
      command_id: commandId,
      audit_ref: auditRef,
      warning_or_error: { code: "internal_error", message: "analysis could not be completed" },
    };
  }
}
