
import {
  getDesktopRuntimeConnection,
  isDesktopRuntime,
  resetDesktopRuntimeConnection,
} from "./desktop";
import { DICTIONARIES, getLocale, interpolate, t, type MessageKey, type TranslateParams } from "./i18n/core";
import type { IntroSessionCreated, IntroSessionStatus } from "./intro-session";
import { activeConnectionProfile, observeProviderRun, setActiveConnectionProfile, setProviderConnectionFailed } from "./provider-connection";
import type { CoachUiActionV1 } from "./openui/presentation";
import type {
  AnalyzeResponse,
  BenchmarkRecord,
  BenchmarkRecordCreate,
  BenchmarkRecordListResponse,
  CalibrationValues,
  CalibrationProfileV1,
  CaptureStatusV1,
  CoachSessionListResponse,
  CoachSessionOut,
  CoachRuntimeStatusResponse,
  CoachAgentRunQueueV1,
  CoachAgentRunV1,
  CustomProviderModelDiscoveryResponse,
  CustomProviderModelListRequest,
  CustomProviderModelListResponse,
  CustomProviderProtocol,
  CurrentTrainingV1,
  DeleteSessionResponse,
  ExternalRunListResponseV1,
  OfficialRelayBalance,
  ExternalTelemetryConfigV1,
  ExternalTelemetryWatchRootUpdateV1,
  FrontendAnalysisDataV1,
  FrontendAnalysisFamilyDataV1,
  HistoryTrend,
  IncompleteCaptureListV1,
  IncompleteCaptureRemovalV1,
  KovaaKAnalysisRequest,
  KovaaKConnectionDeleteResponseV1,
  KovaaKConnectionSaveRequestV1,
  KovaaKConnectionStatusV1,
  KovaaKLocalDirectoriesUpdateV1,
  KovaaKLocalDirectoriesV1,
  KovaaKScoreSyncRequestV1,
  KovaaKScoreSyncResultV1,
  KovaaKScoresV1,
  MemberExchangeResponse,
  MemberLoginStartResponse,
  MemberPollResponse,
  MemberStatusResponse,
  KovaaKRunItem,
  KovaaKRunListResponse,
  ProductStateV1,
  ProductReadinessV1,
  ProviderAuthCapabilitiesV1,
  ProviderAuthOperation,
  ProviderCatalogV1,
  ProviderProfile,
  ProviderProfileCreate,
  ProviderProfileListResponse,
  ProviderProfileStatus,
  ProviderProfileStatusDetail,
  ProviderReasoningEffort,
  RunEvidenceRemovalResponse,
  SessionStatus,
  SessionListResponse,
  StorageResponse,
  AnalysisCleanupSettingsV1,
  FrontendEvidenceSegmentsV1,
  StoredCustomProviderModelListRequest,
  TaskDetailV1,
  TaskListV1,
} from "./types";

export const API_BASE = "";

const DEFAULT_USER_ID = process.env.NEXT_PUBLIC_USER_ID ?? "dev";
const DESKTOP_USER_ID = "desktop-local";
const MOCK_API_MODE = process.env.NEXT_PUBLIC_AIMING_COOKIE_API_MODE === "mock";

type RequestOptions = {
  desktopToken?: boolean;
  signal?: AbortSignal;
  userId?: string;
};

export class DesktopRuntimeUnavailableError extends Error {
  constructor() {
    super("Desktop runtime is temporarily unavailable");
    this.name = "DesktopRuntimeUnavailableError";
  }
}

function isReadRequest(init: RequestInit): boolean {
  const method = (init.method ?? "GET").toUpperCase();
  return method === "GET" || method === "HEAD";
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

function sameDesktopConnection(
  left: { baseUrl: string; token: string },
  right: { baseUrl: string; token: string },
): boolean {
  return left.baseUrl === right.baseUrl && left.token === right.token;
}

async function apiFetch(
  path: string,
  init: RequestInit = {},
  opts: RequestOptions = {},
): Promise<Response> {
  const desktop = isDesktopRuntime();
  if (!desktop) {
    if (opts.desktopToken && !MOCK_API_MODE) {
      throw new Error("Desktop-only API is unavailable in this browser session");
    }
    const headers = new Headers(init.headers);
    headers.set("X-User-Id", opts.userId ?? DEFAULT_USER_ID);
    headers.set("X-Locale", getLocale());
    return fetch(`${API_BASE}${path}`, { ...init, headers, signal: opts.signal });
  }

  const request = async (connection: Awaited<ReturnType<typeof getDesktopRuntimeConnection>>) => {
    const headers = new Headers(init.headers);
    headers.set("X-User-Id", DESKTOP_USER_ID);
    headers.set("X-Aiming-Cookie-Desktop-Token", connection.token);
    headers.set("X-Locale", getLocale());
    return fetch(`${connection.baseUrl}${path}`, { ...init, headers, signal: opts.signal });
  };
  const connection = await getDesktopRuntimeConnection();
  let response: Response;
  try {
    response = await request(connection);
  } catch (error) {
    if (isAbortError(error)) throw error;
    resetDesktopRuntimeConnection();
    if (!isReadRequest(init)) throw new DesktopRuntimeUnavailableError();
    const replacement = await getDesktopRuntimeConnection();
    if (sameDesktopConnection(connection, replacement)) {
      resetDesktopRuntimeConnection();
      throw new DesktopRuntimeUnavailableError();
    }
    try {
      return await request(replacement);
    } catch (retryError) {
      resetDesktopRuntimeConnection();
      if (isAbortError(retryError)) throw retryError;
      throw new DesktopRuntimeUnavailableError();
    }
  }
  if (response.status !== 401 || !isReadRequest(init)) return response;

  resetDesktopRuntimeConnection();
  const replacement = await getDesktopRuntimeConnection();
  if (sameDesktopConnection(connection, replacement)) {
    resetDesktopRuntimeConnection();
    throw new DesktopRuntimeUnavailableError();
  }
  try {
    return await request(replacement);
  } catch (error) {
    resetDesktopRuntimeConnection();
    if (isAbortError(error)) throw error;
    throw new DesktopRuntimeUnavailableError();
  }
}

async function apiFetchSidecar(
  path: string,
  init: RequestInit = {},
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<Response> {
  if (!isDesktopRuntime()) {
    return apiFetch(path.replace(/^\/(?:v1|coach)\//, "/api/coach/"), init, opts);
  }
  const request = async (connection: Awaited<ReturnType<typeof getDesktopRuntimeConnection>>) => {
    const headers = new Headers(init.headers);
    headers.set("X-User-Id", DESKTOP_USER_ID);
    headers.set("X-Aiming-Cookie-Desktop-Token", connection.token);
    headers.set("X-Locale", getLocale());
    return fetch(`${connection.sidecarUrl}${path}`, {
      ...init,
      headers,
      signal: opts.signal,
    });
  };
  const connection = await getDesktopRuntimeConnection();
  try {
    return await request(connection);
  } catch (error) {
    if (isAbortError(error)) throw error;
    resetDesktopRuntimeConnection();
    if (!isReadRequest(init)) throw new DesktopRuntimeUnavailableError();
    const replacement = await getDesktopRuntimeConnection();
    if (replacement.sidecarUrl === connection.sidecarUrl) {
      resetDesktopRuntimeConnection();
      throw new DesktopRuntimeUnavailableError();
    }
    try {
      return await request(replacement);
    } catch (retryError) {
      resetDesktopRuntimeConnection();
      if (isAbortError(retryError)) throw retryError;
      throw new DesktopRuntimeUnavailableError();
    }
  }
}

export async function getStorage(
  opts: { signal?: AbortSignal } = {},
): Promise<StorageResponse> {
  const res = await apiFetch(
    "/api/storage",
    { method: "GET" },
    { desktopToken: true, signal: opts.signal },
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as StorageResponse;
}

export async function getAnalysisCleanupSettings(
  opts: { signal?: AbortSignal } = {},
): Promise<AnalysisCleanupSettingsV1> {
  const res = await apiFetch(
    "/api/storage/analysis-cleanup",
    { method: "GET" },
    { ...opts, desktopToken: true },
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as AnalysisCleanupSettingsV1;
}

export async function saveAnalysisCleanupSettings(
  body: { enabled: boolean; limit_bytes: number },
  opts: { signal?: AbortSignal } = {},
): Promise<AnalysisCleanupSettingsV1> {
  const res = await apiFetch(
    "/api/storage/analysis-cleanup",
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
    { ...opts, desktopToken: true },
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as AnalysisCleanupSettingsV1;
}

export async function getSession(
  sessionId: number,
  opts: { signal?: AbortSignal } = {},
): Promise<SessionStatus> {
  const res = await apiFetch(`/api/sessions/${sessionId}`, { method: "GET" }, opts);
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as SessionStatus;
}

export async function listSessions(
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<SessionListResponse> {
  const res = await apiFetch("/api/sessions", { method: "GET" }, opts);
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as SessionListResponse;
}

export async function listKovaakRuns(
  opts: { signal?: AbortSignal } = {},
): Promise<KovaaKRunListResponse> {
  const res = await apiFetch(
    "/api/kovaak-runs",
    { method: "GET" },
    { ...opts, desktopToken: true },
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as KovaaKRunListResponse;
}

export async function getKovaakRun(
  runId: number,
  opts: { signal?: AbortSignal } = {},
): Promise<KovaaKRunItem> {
  const res = await apiFetch(
    `/api/kovaak-runs/${runId}`,
    { method: "GET" },
    { ...opts, desktopToken: true },
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as KovaaKRunItem;
}

export async function getKovaaKLocalDirectories(
  opts: { signal?: AbortSignal } = {},
): Promise<KovaaKLocalDirectoriesV1> {
  const res = await apiFetch(
    "/api/kovaak-local-directories",
    { method: "GET" },
    { ...opts, desktopToken: true },
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as KovaaKLocalDirectoriesV1;
}

export async function saveKovaaKLocalDirectories(
  body: KovaaKLocalDirectoriesUpdateV1,
  opts: { signal?: AbortSignal } = {},
): Promise<KovaaKLocalDirectoriesV1> {
  const res = await apiFetch(
    "/api/kovaak-local-directories",
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
    { ...opts, desktopToken: true },
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as KovaaKLocalDirectoriesV1;
}

export async function getExternalTelemetry(
  opts: { signal?: AbortSignal } = {},
): Promise<ExternalTelemetryConfigV1> {
  const res = await apiFetch(
    "/api/external-telemetry",
    { method: "GET" },
    { ...opts, desktopToken: true },
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as ExternalTelemetryConfigV1;
}

export async function saveExternalTelemetryWatchRoot(
  body: ExternalTelemetryWatchRootUpdateV1,
  opts: { signal?: AbortSignal } = {},
): Promise<ExternalTelemetryConfigV1> {
  const res = await apiFetch(
    "/api/external-telemetry",
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
    { ...opts, desktopToken: true },
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as ExternalTelemetryConfigV1;
}

export async function listExternalRuns(
  opts: { limit?: number; signal?: AbortSignal } = {},
): Promise<ExternalRunListResponseV1> {
  const query = opts.limit ? `?limit=${opts.limit}` : "";
  const res = await apiFetch(
    `/api/external-runs${query}`,
    { method: "GET" },
    { signal: opts.signal, desktopToken: true },
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as ExternalRunListResponseV1;
}

export async function analyzeKovaakRun(
  runId: number,
  request: KovaaKAnalysisRequest = {},
  opts: { idempotencyKey: string; signal?: AbortSignal },
): Promise<AnalyzeResponse> {
  const res = await apiFetch(
    `/api/kovaak-runs/${runId}/analyze`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": opts.idempotencyKey,
      },
      body: JSON.stringify(request),
    },
    { ...opts, desktopToken: true },
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as AnalyzeResponse;
}

export async function getHistoryTrend(
  metricKey: string,
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<HistoryTrend> {
  const res = await apiFetch(
    `/api/history/trends/${encodeURIComponent(metricKey)}`,
    { method: "GET" },
    opts,
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as HistoryTrend;
}

export async function listBenchmarks(
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<BenchmarkRecordListResponse> {
  const res = await apiFetch("/api/benchmarks", { method: "GET" }, opts);
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as BenchmarkRecordListResponse;
}

export async function createBenchmark(
  record: BenchmarkRecordCreate,
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<BenchmarkRecord> {
  const res = await apiFetch(
    "/api/benchmarks",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(record),
    },
    opts,
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as BenchmarkRecord;
}

export async function deleteSession(
  sessionId: number,
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<DeleteSessionResponse> {
  const res = await apiFetch(`/api/sessions/${sessionId}`, { method: "DELETE" }, opts);
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as DeleteSessionResponse;
}

export async function retrySession(
  sessionId: number,
  opts: { idempotencyKey: string; signal?: AbortSignal },
): Promise<SessionStatus> {
  const res = await apiFetch(
    `/api/sessions/${sessionId}/retry`,
    {
      method: "POST",
      headers: { "Idempotency-Key": opts.idempotencyKey },
    },
    opts,
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as SessionStatus;
}

const API_ERROR_KEY_PREFIX = "api.error.";

function errorCodeToKey(code: string): MessageKey {
  const camelCased = code
    .split(".")
    .map((segment) => segment.replace(/_([a-z0-9])/g, (_, char: string) => char.toUpperCase()))
    .join(".");
  return `${API_ERROR_KEY_PREFIX}${camelCased}` as MessageKey;
}

function localizeApiErrorCode(code: string, args: TranslateParams | undefined, fallback: string): string {
  const template = DICTIONARIES[getLocale()][errorCodeToKey(code)];
  if (typeof template !== "string") return fallback;
  return interpolate(template, args);
}

export function presentErrorV1Message(
  error: { code?: string | null; message?: string | null } | null | undefined,
): string | null {
  if (!error) return null;
  const fallback = typeof error.message === "string" && error.message.trim()
    ? error.message
    : null;
  const code = typeof error.code === "string" && error.code.trim() ? error.code : null;
  if (!code) return fallback;
  return localizeApiErrorCode(code, undefined, fallback ?? code);
}

async function apiError(res: Response): Promise<Error> {
  let detail = `${res.status} ${res.statusText}`;
  let code: string | undefined;
  let args: TranslateParams | undefined;
  try {
    const body = await res.json();
    if (typeof body?.detail === "string") {
      detail = body.detail;
    } else if (body?.detail && typeof body.detail === "object") {
      const structured = body.detail as {
        message?: unknown;
        code?: unknown;
        args?: unknown;
      };
      if (typeof structured.code === "string" && structured.code.trim()) {
        code = structured.code;
      }
      if (
        structured.args && typeof structured.args === "object"
        && !Array.isArray(structured.args)
      ) {
        args = structured.args as TranslateParams;
      }
      if (typeof structured.message === "string" && structured.message.trim()) {
        detail = structured.message;
      } else if (code) {
        detail = code;
      }
    }
  } catch {
  }
  const err = new Error(code ? localizeApiErrorCode(code, args, detail) : detail);
  err.name = `ApiError_${res.status}`;
  return err;
}

export function getVideoUrl(sessionId: number): string {
  return `/api/sessions/${sessionId}/video`;
}

export async function getAnalysisVideoBlob(sessionId: number): Promise<Blob> {
  const res = await apiFetch(getVideoUrl(sessionId), { method: "GET" });
  if (!res.ok) throw await apiError(res);
  return res.blob();
}

export async function getCoachRuntimeStatus(
  opts: { signal?: AbortSignal } = {},
): Promise<CoachRuntimeStatusResponse> {
  const res = await apiFetch("/api/coach/runtime-status", { method: "GET" }, opts);
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as CoachRuntimeStatusResponse;
}

export async function getAnalysisEvidenceSegments(
  sessionId: number,
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<FrontendEvidenceSegmentsV1> {
  const res = await apiFetch(
    `/api/sessions/${sessionId}/evidence-segments`,
    { method: "GET" },
    opts,
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as FrontendEvidenceSegmentsV1;
}

export async function getAnalysisData(
  sessionId: number,
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<FrontendAnalysisDataV1> {
  const res = await apiFetch(
    `/api/sessions/${sessionId}/analysis-data`,
    { method: "GET" },
    opts,
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as FrontendAnalysisDataV1;
}

export async function getAnalysisFamilyData(
  sessionId: number,
  pagination: { limit?: number; offset?: number } = {},
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<FrontendAnalysisFamilyDataV1> {
  const params = new URLSearchParams({
    limit: String(pagination.limit ?? 50),
    offset: String(pagination.offset ?? 0),
  });
  const res = await apiFetch(
    `/api/sessions/${sessionId}/analysis-data/family?${params.toString()}`,
    { method: "GET" },
    opts,
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as FrontendAnalysisFamilyDataV1;
}

export async function getCurrentTraining(
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<CurrentTrainingV1> {
  const res = await apiFetch("/api/current-training", { method: "GET" }, opts);
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as CurrentTrainingV1;
}

export async function deleteCurrentTraining(
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<void> {
  const res = await apiFetch("/api/current-training", { method: "DELETE" }, opts);
  if (!res.ok) throw await apiError(res);
}

export async function syncKovaaKScores(
  body: KovaaKScoreSyncRequestV1,
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<KovaaKScoreSyncResultV1> {
  const res = await apiFetch(
    "/api/benchmarks/sync/kovaaks",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
    opts,
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as KovaaKScoreSyncResultV1;
}

export async function getKovaaKScores(
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<KovaaKScoresV1> {
  const res = await apiFetch("/api/kovaak-scores", { method: "GET" }, opts);
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as KovaaKScoresV1;
}

export async function getKovaaKConnection(
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<KovaaKConnectionStatusV1> {
  const res = await apiFetch("/api/kovaak-connection", { method: "GET" }, opts);
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as KovaaKConnectionStatusV1;
}

export async function saveKovaaKConnection(
  body: KovaaKConnectionSaveRequestV1,
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<KovaaKConnectionStatusV1> {
  const res = await apiFetch(
    "/api/kovaak-connection",
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
    opts,
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as KovaaKConnectionStatusV1;
}

export async function deleteKovaaKConnection(
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<KovaaKConnectionDeleteResponseV1> {
  const res = await apiFetch("/api/kovaak-connection", { method: "DELETE" }, opts);
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as KovaaKConnectionDeleteResponseV1;
}

export async function refreshKovaaKConnection(
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<KovaaKScoreSyncResultV1> {
  const res = await apiFetch(
    "/api/kovaak-connection/refresh",
    { method: "POST" },
    opts,
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as KovaaKScoreSyncResultV1;
}

export async function getHistorySessions(
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<SessionListResponse> {
  return listSessions(opts);
}

export async function getHistoryRun(
  runId: number,
  opts: { signal?: AbortSignal } = {},
): Promise<KovaaKRunItem> {
  return getKovaakRun(runId, opts);
}

export async function getHistoryAnalysisDetail(
  sessionId: number,
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<SessionStatus> {
  return getSession(sessionId, opts);
}

export async function getProductState(
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<ProductStateV1> {
  const res = await apiFetch("/api/product-state", { method: "GET" }, opts);
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as ProductStateV1;
}

export async function getProductReadiness(
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<ProductReadinessV1> {
  const res = await apiFetch("/api/product-readiness", { method: "GET" }, opts);
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as ProductReadinessV1;
}

export async function completeOnboarding(
  completionKind: "connected",
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<ProductStateV1> {
  const res = await apiFetch(
    "/api/product-state/onboarding",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ completed: true, completion_kind: completionKind }),
    },
    { ...opts, desktopToken: true },
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as ProductStateV1;
}

export async function getCaptureStatus(
  opts: { signal?: AbortSignal } = {},
): Promise<CaptureStatusV1> {
  const res = await apiFetch(
    "/api/capture-status",
    { method: "GET" },
    { ...opts, desktopToken: true },
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as CaptureStatusV1;
}

export async function listTasks(
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<TaskListV1> {
  const res = await apiFetch("/api/tasks", { method: "GET" }, opts);
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as TaskListV1;
}

export async function getTask(
  taskRef: string,
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<TaskDetailV1> {
  const res = await apiFetch(
    `/api/tasks/${encodeURIComponent(taskRef)}`,
    { method: "GET" },
    opts,
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as TaskDetailV1;
}

export async function getProviderCatalog(
  opts: { signal?: AbortSignal } = {},
): Promise<ProviderCatalogV1> {
  const res = await apiFetchSidecar("/v1/providers/catalog", { method: "GET" }, { signal: opts.signal });
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as ProviderCatalogV1;
}

export async function refreshProviderCatalog(
  opts: { signal?: AbortSignal } = {},
): Promise<ProviderCatalogV1> {
  const res = await apiFetchSidecar(
    "/v1/providers/catalog/refresh",
    { method: "POST" },
    { signal: opts.signal },
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as ProviderCatalogV1;
}

export async function getProviderAuthCapabilities(
  opts: { signal?: AbortSignal } = {},
): Promise<ProviderAuthCapabilitiesV1> {
  const res = await apiFetchSidecar("/v1/provider-auth/capabilities", { method: "GET" }, { signal: opts.signal });
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as ProviderAuthCapabilitiesV1;
}

export async function listProviderProfiles(
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<ProviderProfileListResponse> {
  const res = await apiFetchSidecar("/v1/provider-profiles", { method: "GET" }, opts);
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as ProviderProfileListResponse;
}

export async function getDefaultProviderStatus(
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<ProviderProfileStatus> {
  const res = await apiFetchSidecar("/v1/provider-profiles/status", { method: "GET" }, opts);
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as ProviderProfileStatus;
}

/** 官方中转档余额（点点 0912 拍板）：sidecar 用存档 key 查 new-api 计费端点，
 * 前端只拿算好的数字。401=Key 无效；502=站点不可达。
 * @deprecated WP-C 退役：会员档额度以百分比由 `/api/me` 下发，改用 fetchMemberStatus。 */
export async function getOfficialRelayBalance(
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<OfficialRelayBalance> {
  const res = await apiFetchSidecar("/v1/provider-profiles/official/balance", { method: "GET" }, opts);
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as OfficialRelayBalance;
}


export async function startMemberLogin(
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<MemberLoginStartResponse> {
  const res = await apiFetchSidecar(
    "/v1/provider-profiles/member/login/start",
    { method: "POST" },
    opts,
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as MemberLoginStartResponse;
}

export async function exchangeMemberTicket(
  input: { ticket?: string | null; dc?: string | null },
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<MemberExchangeResponse> {
  const res = await apiFetchSidecar(
    "/v1/provider-profiles/member/exchange",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ticket: input.ticket ?? null, dc: input.dc ?? null }),
    },
    opts,
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as MemberExchangeResponse;
}

export async function pollMemberLogin(
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<MemberPollResponse> {
  const res = await apiFetchSidecar(
    "/v1/provider-profiles/member/poll",
    { method: "POST" },
    opts,
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as MemberPollResponse;
}

export async function fetchMemberStatus(
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<MemberStatusResponse> {
  const res = await apiFetchSidecar("/v1/provider-profiles/member/me", { method: "GET" }, opts);
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as MemberStatusResponse;
}

export async function postTrialEvent(
  type: "analysis_done" | "question_answered",
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<void> {
  const res = await apiFetchSidecar(
    "/v1/provider-profiles/member/trial-events",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type }),
    },
    opts,
  );
  if (!res.ok) throw await apiError(res);
}

export async function testMemberConnection(
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<{ ok: true } | { ok: false; code: "unauthorized" | "unreachable"; message: string }> {
  const res = await apiFetchSidecar("/v1/provider-profiles/member/test", { method: "POST" }, opts);
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as { ok: true } | { ok: false; code: "unauthorized" | "unreachable"; message: string };
}

export async function logoutMemberAccount(
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<{ ok: true; relay_profile_id: number | null; fallback_profile_id: number | null; active_profile_id: number | null }> {
  const res = await apiFetchSidecar("/v1/provider-profiles/member/logout", { method: "POST" }, opts);
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as { ok: true; relay_profile_id: number | null; fallback_profile_id: number | null; active_profile_id: number | null };
}

export async function getProviderCredential(
  profileId: number,
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<{ api_key: string }> {
  const res = await apiFetchSidecar(`/v1/provider-profiles/${profileId}/auth/credential`, { method: "GET" }, opts);
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as { api_key: string };
}

export async function listCustomProviderModels(
  input: CustomProviderModelListRequest,
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<CustomProviderModelListResponse> {
  const res = await apiFetchSidecar(
    "/v1/provider-profiles/custom/models",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    },
    opts,
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as CustomProviderModelListResponse;
}

export async function listStoredCustomProviderModels(
  profileId: number,
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<CustomProviderModelListResponse> {
  const res = await apiFetchSidecar(
    "/v1/provider-profiles/custom/models",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ profile_id: profileId } satisfies StoredCustomProviderModelListRequest),
    },
    opts,
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as CustomProviderModelListResponse;
}

export async function discoverCustomProviderModels(
  input: Omit<CustomProviderModelListRequest, "protocol">,
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<CustomProviderModelDiscoveryResponse> {
  const protocols: CustomProviderProtocol[] = ["openai-completions", "anthropic-messages"];
  const attempts = await Promise.allSettled(
    protocols.map((protocol) => listCustomProviderModels({ ...input, protocol }, opts)),
  );
  const successful = attempts.flatMap((attempt, index) => (
    attempt.status === "fulfilled"
      ? [{ ...attempt.value, protocol: protocols[index] }]
      : []
  ));
  if (!successful.length) throw new Error("Custom Provider protocol discovery failed");
  return successful.find((attempt) => attempt.models.length > 0) ?? successful[0];
}

export async function createProviderProfile(
  profile: ProviderProfileCreate,
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<ProviderProfile> {
  const res = await apiFetchSidecar(
    "/v1/provider-profiles",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(profile),
    },
    opts,
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as ProviderProfile;
}

export async function updateProviderProfile(
  profileId: number,
  profile: ProviderProfileCreate,
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<ProviderProfile> {
  const res = await apiFetchSidecar(
    `/v1/provider-profiles/${profileId}`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(profile),
    },
    opts,
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as ProviderProfile;
}

export async function switchProviderModel(
  modelId: string,
  opts: { signal?: AbortSignal; userId?: string; reasoningEffort?: ProviderReasoningEffort | null } = {},
): Promise<ProviderProfileStatusDetail> {
  const res = await apiFetchSidecar(
    "/v1/provider-profiles/model",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        schema_version: "coach_provider_model_switch.v1",
        model_id: modelId,
        ...(opts.reasoningEffort !== undefined ? { reasoning_effort: opts.reasoningEffort } : {}),
      }),
    },
    opts,
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as ProviderProfileStatusDetail;
}

export async function testProviderProfile(
  profileId: number,
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<ProviderProfileStatus> {
  const res = await apiFetchSidecar(
    `/v1/provider-profiles/${profileId}/test`,
    { method: "POST" },
    opts,
  );
  if (!res.ok) throw await apiError(res);
  const result = await res.json() as ProviderProfileStatus;
  if (result.status === "ready" || result.status === "connection_failed") {
    setProviderConnectionFailed(profileId, result.status === "connection_failed");
  }
  return result;
}

export async function testProviderProfileDraft(
  profile: ProviderProfileCreate,
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<ProviderProfileStatus> {
  const res = await apiFetchSidecar(
    "/v1/provider-profiles/test",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(profile),
    },
    opts,
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as ProviderProfileStatus;
}

export async function authorizeProviderProfile(
  profileId: number,
  mode: "api_key" | "oauth",
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<ProviderAuthOperation> {
  const res = await apiFetchSidecar(
    `/v1/provider-profiles/${profileId}/auth/authorize`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode }),
    },
    opts,
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as ProviderAuthOperation;
}

export async function takeProviderAuthResult(
  profileId: number,
  operationId: string,
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<ProviderProfile> {
  const res = await apiFetchSidecar(
    `/v1/provider-profiles/${profileId}/auth/take-result`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ operation_id: operationId }),
    },
    opts,
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as ProviderProfile;
}

export async function getProviderAuthOperation(
  operationId: string,
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<ProviderAuthOperation> {
  const res = await apiFetchSidecar(
    `/v1/auth/operations/${encodeURIComponent(operationId)}`,
    { method: "GET" },
    opts,
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as ProviderAuthOperation;
}

export async function retryProviderAuthOperation(
  operationId: string,
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<ProviderAuthOperation> {
  const res = await apiFetchSidecar(
    `/v1/auth/operations/${encodeURIComponent(operationId)}/retry`,
    { method: "POST" },
    opts,
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as ProviderAuthOperation;
}

export async function submitProviderAuthInput(
  operationId: string,
  promptId: string,
  value: string,
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<ProviderAuthOperation> {
  const res = await apiFetchSidecar(
    `/v1/auth/operations/${encodeURIComponent(operationId)}/input`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt_id: promptId, value }),
    },
    opts,
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as ProviderAuthOperation;
}

export async function cancelProviderAuthOperation(
  operationId: string,
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<ProviderAuthOperation> {
  const res = await apiFetchSidecar(
    `/v1/auth/operations/${encodeURIComponent(operationId)}`,
    { method: "DELETE" },
    opts,
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as ProviderAuthOperation;
}

export async function setProviderApiKey(
  profileId: number,
  apiKey: string,
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<ProviderProfile> {
  const res = await apiFetchSidecar(
    `/v1/provider-profiles/${profileId}/auth/api-key`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ api_key: apiKey }),
    },
    opts,
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as ProviderProfile;
}

export async function deleteProviderCredential(
  profileId: number,
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<ProviderProfile> {
  const res = await apiFetchSidecar(
    `/v1/provider-profiles/${profileId}/auth/credential`,
    { method: "DELETE" },
    opts,
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as ProviderProfile;
}

export async function setDefaultProviderProfile(
  profileId: number,
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<ProviderProfile> {
  const res = await apiFetchSidecar(
    `/v1/provider-profiles/${profileId}/default`,
    { method: "POST" },
    opts,
  );
  if (!res.ok) throw await apiError(res);
  const profile = await res.json() as ProviderProfile;
  setActiveConnectionProfile(profile.id);
  return profile;
}

export async function deleteProviderProfile(
  profileId: number,
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<{ deleted: boolean; id: number }> {
  const res = await apiFetchSidecar(`/v1/provider-profiles/${profileId}`, { method: "DELETE" }, opts);
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as { deleted: boolean; id: number };
}

export async function listCoachSessions(
  opts: { includeArchived?: boolean; signal?: AbortSignal; userId?: string } = {},
): Promise<CoachSessionListResponse> {
  const params = new URLSearchParams();
  if (opts.includeArchived) params.set("include_archived", "true");
  const query = params.toString();
  const res = await apiFetchSidecar(`/v1/sessions${query ? `?${query}` : ""}`, { method: "GET" }, { signal: opts.signal });
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as CoachSessionListResponse;
}

export async function createCoachSession(
  title?: string,
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<CoachSessionOut> {
  const res = await apiFetchSidecar(
    "/v1/sessions",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(title?.trim() ? { title: title.trim() } : {}),
    },
    { signal: opts.signal },
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as CoachSessionOut;
}

// ── 开场分析（Intro Session，PRD §6.1.1）────────────────────────────────
//
// sidecar 契约（coach-runtime 并行实现中，尚未进入后端 OpenAPI，故此处手写
// 局部类型）：GET /coach/intro-session → 首启创建状态 + has_messages（会话是否已
// 有可见消息，used 于 Provider 恢复后补跑开场分析的空白自愈）；POST 幂等创建/取回
// 会话，Provider 可用且会话空白时由 sidecar 发出首条开场消息（kickoff run），并回
// provider_ready/run_ref。前端只触发与呈现，标题由 sidecar 定，前端不传。
// 契约稳定后并入 types.ts。
// 类型定义在 lib/intro-session.ts（触发逻辑与 api 客户端共用同一来源）。

export async function getIntroSession(
  opts: { signal?: AbortSignal } = {},
): Promise<IntroSessionStatus> {
  const res = await apiFetchSidecar("/coach/intro-session", { method: "GET" }, { signal: opts.signal });
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as IntroSessionStatus;
}

export async function createIntroSession(
  opts: { signal?: AbortSignal } = {},
): Promise<IntroSessionCreated> {
  const res = await apiFetchSidecar("/coach/intro-session", { method: "POST" }, { signal: opts.signal });
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as IntroSessionCreated;
}

export async function updateCoachSession(
  sessionId: number,
  update: { title?: string; status?: "archived" },
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<CoachSessionOut> {
  const res = await apiFetchSidecar(
    `/v1/sessions/${sessionId}`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(update),
    },
    { signal: opts.signal },
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as CoachSessionOut;
}

export async function deleteCoachSession(
  sessionId: number,
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<CoachSessionOut> {
  const res = await apiFetchSidecar(`/v1/sessions/${sessionId}`, { method: "DELETE" }, { signal: opts.signal });
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as CoachSessionOut;
}

export interface CoachSessionDetail extends CoachSessionOut {
  messages: import("./types").CoachThreadMessageOut[];
}


export interface CoachUsageRecord {
  session_id: number;
  session_title: string | null;
  model: string | null;
  provider: string | null;
  timestamp: string;
  usage: {
    input: number | null;
    output: number | null;
    cache_read: number | null;
    cache_write: number | null;
    reasoning: number | null;
    total_tokens: number | null;
  };
}

export interface CoachUsageRecordsResponse {
  generated_at: string;
  month: {
    key: string;
    count: number;
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cache_hit_rate: number | null;
  };
  records: CoachUsageRecord[];
}

export async function getCoachUsageRecords(
  opts: { limit?: number; signal?: AbortSignal } = {},
): Promise<CoachUsageRecordsResponse> {
  const params = new URLSearchParams();
  if (opts.limit !== undefined) params.set("limit", String(opts.limit));
  const query = params.toString();
  const res = await apiFetchSidecar(
    `/v1/usage/records${query ? `?${query}` : ""}`,
    { method: "GET" },
    { signal: opts.signal },
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as CoachUsageRecordsResponse;
}

export async function getCoachSession(
  sessionId: number,
  opts: { signal?: AbortSignal } = {},
): Promise<CoachSessionDetail> {
  const res = await apiFetchSidecar(`/v1/sessions/${sessionId}`, { method: "GET" }, { signal: opts.signal });
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as CoachSessionDetail;
}

export async function createCoachAgentRun(
  content: string,
  opts: {
    signal?: AbortSignal;
    userId?: string;
    sessionId?: number;
    contextRefs?: string[];
    uiAction?: CoachUiActionV1;
  } = {},
): Promise<CoachAgentRunV1> {
  const profileId = activeConnectionProfile();
  const res = await apiFetchSidecar(
    "/v1/agent-runs",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        schema_version: "coach_agent_run_request.v1",
        content,
        ...(opts.sessionId ? { session_id: opts.sessionId } : {}),
        ...(opts.contextRefs?.length ? { context_refs: opts.contextRefs } : {}),
        ...(opts.uiAction ? { ui_action: opts.uiAction } : {}),
      }),
    },
    opts,
  );
  if (!res.ok) throw await apiError(res);
  return observeProviderRun(await res.json() as CoachAgentRunV1, profileId);
}

export async function getCoachAgentRun(
  runRef: string,
  opts: { signal?: AbortSignal; userId?: string; sessionId?: number; eventsSince?: number } = {},
): Promise<CoachAgentRunV1> {
  const query = opts.eventsSince !== undefined ? `?events_since=${opts.eventsSince}` : "";
  const res = await apiFetchSidecar(`/v1/agent-runs/${encodeURIComponent(runRef)}${query}`, { method: "GET" }, { signal: opts.signal });
  if (!res.ok) throw await apiError(res);
  return observeProviderRun(await res.json() as CoachAgentRunV1);
}

export async function getCoachAgentRunStreamUrl(runRef: string): Promise<string> {
  const connection = await getDesktopRuntimeConnection();
  const url = new URL(
    `/v1/agent-runs/${encodeURIComponent(runRef)}/stream`,
    connection.sidecarUrl,
  );
  url.searchParams.set("desktop_token", connection.token);
  return url.toString();
}

export async function stopCoachAgentRun(
  runRef: string,
  opts: { signal?: AbortSignal; userId?: string; sessionId?: number } = {},
): Promise<CoachAgentRunV1> {
  const res = await apiFetchSidecar(
    `/v1/agent-runs/${encodeURIComponent(runRef)}/stop`,
    { method: "POST" },
    opts,
  );
  if (!res.ok) throw await apiError(res);
  return observeProviderRun(await res.json() as CoachAgentRunV1);
}

export async function retryCoachAgentRun(
  runRef: string,
  opts: { signal?: AbortSignal; userId?: string; sessionId?: number } = {},
): Promise<CoachAgentRunV1> {
  const profileId = activeConnectionProfile();
  const res = await apiFetchSidecar(
    `/v1/agent-runs/${encodeURIComponent(runRef)}/retry`,
    { method: "POST" },
    opts,
  );
  if (!res.ok) throw await apiError(res);
  return observeProviderRun(await res.json() as CoachAgentRunV1, profileId);
}

export async function steerCoachAgentRun(
  runRef: string,
  text: string,
  opts: { signal?: AbortSignal; userId?: string; drainMode?: "all" | "one-at-a-time" } = {},
): Promise<CoachAgentRunQueueV1> {
  const res = await apiFetchSidecar(
    `/v1/agent-runs/${encodeURIComponent(runRef)}/steer`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...(opts.drainMode ? { drain_mode: opts.drainMode } : {}),
        text,
      }),
    },
    opts,
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as CoachAgentRunQueueV1;
}

export async function followUpCoachAgentRun(
  runRef: string,
  text: string,
  opts: { signal?: AbortSignal; userId?: string; drainMode?: "all" | "one-at-a-time" } = {},
): Promise<CoachAgentRunQueueV1> {
  const res = await apiFetchSidecar(
    `/v1/agent-runs/${encodeURIComponent(runRef)}/follow-up`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...(opts.drainMode ? { drain_mode: opts.drainMode } : {}),
        text,
      }),
    },
    opts,
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as CoachAgentRunQueueV1;
}

export async function nextTurnCoachAgentRun(
  runRef: string,
  text: string,
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<CoachAgentRunQueueV1> {
  const res = await apiFetchSidecar(
    `/v1/agent-runs/${encodeURIComponent(runRef)}/next-turn`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    },
    opts,
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as CoachAgentRunQueueV1;
}

export async function truncateCoachSession(
  sessionId: number,
  keepMessages: number,
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<CoachSessionDetail> {
  const res = await apiFetchSidecar(
    `/v1/sessions/${encodeURIComponent(String(sessionId))}/truncate`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ keep_messages: keepMessages }),
    },
    opts,
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as CoachSessionDetail;
}

export async function getCalibrationProfile(
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<CalibrationProfileV1> {
  const res = await apiFetch("/api/calibration-profile", { method: "GET" }, opts);
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as CalibrationProfileV1;
}

export async function saveCalibrationProfile(
  values: CalibrationValues,
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<CalibrationProfileV1> {
  const res = await apiFetch(
    "/api/calibration-profile",
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ schema_version: "calibration_profile_update.v1", ...values }),
    },
    opts,
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as CalibrationProfileV1;
}

export async function deleteCalibrationProfile(
  opts: { signal?: AbortSignal; userId?: string } = {},
): Promise<CalibrationProfileV1> {
  const res = await apiFetch("/api/calibration-profile", { method: "DELETE" }, opts);
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as CalibrationProfileV1;
}

export async function listIncompleteCaptures(
  opts: { signal?: AbortSignal } = {},
): Promise<IncompleteCaptureListV1> {
  const res = await apiFetch("/api/storage/incomplete", { method: "GET" }, { ...opts, desktopToken: true });
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as IncompleteCaptureListV1;
}

export async function removeIncompleteCapture(
  itemRef: string,
  opts: { signal?: AbortSignal } = {},
): Promise<IncompleteCaptureRemovalV1> {
  const res = await apiFetch(
    `/api/storage/incomplete/${encodeURIComponent(itemRef)}`,
    { method: "DELETE" },
    { ...opts, desktopToken: true },
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as IncompleteCaptureRemovalV1;
}

export async function removeRunEvidence(
  runId: number,
  kind: "video" | "raw",
  opts: { signal?: AbortSignal } = {},
): Promise<RunEvidenceRemovalResponse> {
  const res = await apiFetch(
    `/api/kovaak-runs/${runId}/evidence/${kind}`,
    { method: "DELETE" },
    { ...opts, desktopToken: true },
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as RunEvidenceRemovalResponse;
}

export async function deleteKovaakRun(
  runId: number,
  opts: { signal?: AbortSignal } = {},
): Promise<{ deleted_run_id: number; reclaimed_bytes: number }> {
  const res = await apiFetch(
    `/api/kovaak-runs/${runId}`,
    { method: "DELETE" },
    { ...opts, desktopToken: true },
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as { deleted_run_id: number; reclaimed_bytes: number };
}


export type KnowledgePackItemV1 = {
  pack_id: string;
  display_name: string;
  author: string;
  pack_version: string;
  homepage: string | null;
  installed_at: string;
  has_mapping: boolean;
  valid: boolean;
};

export type KnowledgePacksResponseV1 = {
  active: string;
  packs: KnowledgePackItemV1[];
};

export type KnowledgePackImportResponseV1 = {
  pack_id: string;
  pack_version: string;
  warnings: string[];
};

export type KnowledgePackActivateResponseV1 = KnowledgePacksResponseV1 & {
  warnings: string[];
};

export class KnowledgePackImportError extends Error {
  readonly errorCode: string;
  readonly details: string[];

  constructor(errorCode: string, details: string[]) {
    super(details[0] ?? t("knowledge.import.defaultError"));
    this.name = "KnowledgePackImportError";
    this.errorCode = errorCode;
    this.details = details;
  }
}

export async function getKnowledgePacks(
  opts: { signal?: AbortSignal } = {},
): Promise<KnowledgePacksResponseV1> {
  const res = await apiFetch(
    "/api/knowledge-packs",
    { method: "GET" },
    { ...opts, desktopToken: true },
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as KnowledgePacksResponseV1;
}

export async function importKnowledgePack(
  sourcePath: string,
  opts: { signal?: AbortSignal } = {},
): Promise<KnowledgePackImportResponseV1> {
  const res = await apiFetch(
    "/api/knowledge-packs/import",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source_path: sourcePath }),
    },
    { ...opts, desktopToken: true },
  );
  if (res.status === 422) {
    let errorCode = "knowledge_pack_rejected";
    let details: string[] = [];
    try {
      const body = (await res.json()) as { error_code?: unknown; details?: unknown };
      if (typeof body.error_code === "string") errorCode = body.error_code;
      if (Array.isArray(body.details)) {
        details = body.details.filter((item): item is string => typeof item === "string");
      }
    } catch {
    }
    throw new KnowledgePackImportError(errorCode, details);
  }
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as KnowledgePackImportResponseV1;
}

export async function activateKnowledgePack(
  active: string,
  opts: { signal?: AbortSignal } = {},
): Promise<KnowledgePackActivateResponseV1> {
  const res = await apiFetch(
    "/api/knowledge-packs/activate",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ active }),
    },
    { ...opts, desktopToken: true },
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as KnowledgePackActivateResponseV1;
}

export async function uninstallKnowledgePack(
  packId: string,
  opts: { signal?: AbortSignal } = {},
): Promise<KnowledgePacksResponseV1> {
  const res = await apiFetch(
    `/api/knowledge-packs/${encodeURIComponent(packId)}`,
    { method: "DELETE" },
    { ...opts, desktopToken: true },
  );
  if (!res.ok) throw await apiError(res);
  return (await res.json()) as KnowledgePacksResponseV1;
}

export async function revealStorageItem(
  request: {
    kind: "run_video" | "run_raw" | "incomplete_capture";
    run_id?: number;
    item_ref?: string;
  },
  opts: { signal?: AbortSignal } = {},
): Promise<void> {
  const res = await apiFetch(
    "/api/storage/reveal",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
    },
    { ...opts, desktopToken: true },
  );
  if (!res.ok) throw await apiError(res);
}
