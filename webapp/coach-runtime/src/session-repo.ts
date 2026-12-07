
import { appendFileSync, existsSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { ensureAppDataDirs, getConversationsDir, getDataRoot } from "./app-data.ts";
import { isRecord } from "./contracts.ts";
import { isIntroKickoffMessage } from "./intro-kickoff.ts";
import { loadPiAgent, loadPiNodeEnv } from "./pi-source.ts";

export const SESSION_CWD = "coach";

export type ConversationMeta = {
  id: number;
  pending_reply?: { run_ref: string; user_entry_id: string };
  title: string | null;
  title_source?: "user" | "auto" | null;
  status: "active" | "archived";
  created_at: string;
  updated_at: string;
  analysis_session_ids?: number[];
  analysis_refs?: Array<{ id: number; attached_at: string }>;
  deep_read_analysis_session_ids?: number[];
};

export type SessionMessage = {
  role: string;
  content: string;
  timestamp: string;
  stopped?: boolean;
  interrupted?: boolean;
};


type SessionEntryLike = {
  type: string;
  id: string;
  timestamp?: string;
  message?: unknown;
};

type SessionMetadataLike = {
  id: string;
  createdAt: string;
  path: string;
  cwd: string;
  metadata?: Record<string, unknown>;
};

export type SessionLike = {
  getMetadata(): Promise<SessionMetadataLike>;
  getBranch(): Promise<SessionEntryLike[]>;
  getEntries(): Promise<SessionEntryLike[]>;
  appendMessage(message: unknown): Promise<string>;
  buildContext(options?: unknown): Promise<{ messages: unknown[] }>;
  getStorage(): unknown;
  getSessionStats?(): Promise<unknown>;
};

type JsonlRepoLike = {
  create(options: { cwd: string; id?: string; metadata?: Record<string, unknown> }): Promise<SessionLike>;
  open(metadata: SessionMetadataLike): Promise<SessionLike>;
  list(options: { cwd?: string }): Promise<SessionMetadataLike[]>;
  delete(metadata: SessionMetadataLike): Promise<void>;
};

let repoPromise: Promise<JsonlRepoLike> | null = null;


export function isStorageBusyFileError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const message = (error as { message?: unknown }).message;
  if (typeof message === "string" && /EBUSY|resource busy or locked/i.test(message)) return true;
  const cause = (error as { cause?: unknown }).cause;
  return Boolean(cause && (cause as { code?: unknown }).code === "EBUSY");
}

export type StorageResult = { ok: true; value?: unknown } | { ok: false; error: unknown };

export async function retryOnBusyFile(
  op: () => Promise<StorageResult>,
  options: { delays?: number[] } = {},
): Promise<StorageResult> {
  const delays = options.delays ?? [150, 300, 600];
  let result = await op();
  let retries = 0;
  while (!result.ok && isStorageBusyFileError(result.error) && retries < delays.length) {
    await new Promise((resolve) => setTimeout(resolve, delays[retries]!));
    retries += 1;
    result = await op();
  }
  if (retries > 0 && result.ok) {
    try {
      appendFileSync(
        join(getDataRoot(), "coach-error.log"),
        `${new Date().toISOString()} [session-repo] storage-busy recovered retries=${retries}\n`,
        "utf8",
      );
    } catch {
    }
  }
  return result;
}

export const BUSY_RETRY_FS_METHODS = [
  "appendFile",
  "writeFile",
  "readTextFile",
  "readTextLines",
] as const;

function wrapWithBusyRetry(
  env: Record<string, unknown>,
  method: (typeof BUSY_RETRY_FS_METHODS)[number],
): void {
  const orig = (env[method] as (...args: unknown[]) => Promise<StorageResult>).bind(env);
  env[method] = (...args: unknown[]) => retryOnBusyFile(() => orig(...args));
}

export async function getSessionRepo(): Promise<JsonlRepoLike> {
  if (!repoPromise) {
    repoPromise = (async () => {
      const { JsonlSessionRepo } = (await loadPiAgent()) as Record<string, unknown>;
      const { NodeExecutionEnv } = (await loadPiNodeEnv()) as Record<string, unknown>;
      ensureAppDataDirs();
      const env = new (NodeExecutionEnv as new (opts: { cwd: string }) => unknown)({ cwd: getDataRoot() });
      const envRecord = env as Record<string, unknown>;
      for (const method of BUSY_RETRY_FS_METHODS) {
        wrapWithBusyRetry(envRecord, method);
      }
      return new (JsonlSessionRepo as new (opts: { fs: unknown; sessionsRoot: string }) => JsonlRepoLike)({
        fs: env,
        sessionsRoot: getConversationsDir(),
      });
    })();
  }
  return repoPromise;
}


const metadataByThread = new Map<number, SessionMetadataLike>();

type UiMessagesCacheEntry = { mtimeMs: number; size: number; messages: SessionMessage[] };
const uiMessagesCache = new Map<number, UiMessagesCacheEntry>();

async function findSessionMetadata(threadId: number): Promise<SessionMetadataLike | null> {
  const cached = metadataByThread.get(threadId);
  if (cached) return cached;
  const repo = await getSessionRepo();
  const sessions = await repo.list({ cwd: SESSION_CWD });
  for (const session of sessions) {
    const parsed = Number(session.id);
    if (Number.isInteger(parsed) && parsed > 0 && !metadataByThread.has(parsed)) {
      metadataByThread.set(parsed, session);
    }
  }
  return metadataByThread.get(threadId) ?? null;
}


function logCoachCause(line: string): void {
  try {
    appendFileSync(join(getDataRoot(), "coach-error.log"), `${line}\n`, "utf8");
  } catch {
  }
}

function sessionCorruptionCause(error: unknown): "invalid_entry" | "invalid_session" | null {
  if (!error || typeof error !== "object") return null;
  const code = (error as { code?: unknown }).code;
  if (code === "invalid_entry" || code === "invalid_session") return code;
  const name = (error as { name?: unknown }).name;
  const message = (error as { message?: unknown }).message;
  if (name === "SessionError" && typeof message === "string" && /Invalid JSONL session file/.test(message)) {
    return /invalid_entry/.test(message) ? "invalid_entry" : "invalid_session";
  }
  return null;
}

function parsesAsSessionHeader(line: string): boolean {
  try {
    const parsed = JSON.parse(line) as unknown;
    if (!isRecord(parsed) || Array.isArray(parsed)) return false;
    return parsed.type === "session"
      && parsed.version === 3
      && typeof parsed.id === "string" && parsed.id.length > 0
      && typeof parsed.timestamp === "string" && parsed.timestamp.length > 0
      && typeof parsed.cwd === "string" && parsed.cwd.length > 0;
  } catch {
    return false;
  }
}

function parsesAsSessionEntry(line: string): boolean {
  try {
    const parsed = JSON.parse(line) as unknown;
    if (!isRecord(parsed) || Array.isArray(parsed)) return false;
    if (typeof parsed.type !== "string" || typeof parsed.id !== "string" || parsed.id.length === 0) return false;
    if (parsed.parentId !== null && typeof parsed.parentId !== "string") return false;
    if (typeof parsed.timestamp !== "string" || parsed.timestamp.length === 0) return false;
    if (parsed.type === "leaf" && parsed.targetId !== null && typeof parsed.targetId !== "string") return false;
    return true;
  } catch {
    return false;
  }
}

type CorruptionRepairOutcome =
  | { status: "rebuilt"; keptLines: number; droppedLines: number; firstBadLine: number }
  | { status: "quarantined" }
  | { status: "failed" };

function quarantinePathFor(filePath: string): string {
  return `${filePath}.corrupt-${new Date().toISOString().replace(/[:.]/g, "-")}`;
}

function repairCorruptSessionFile(filePath: string): CorruptionRepairOutcome {
  let content: string;
  try {
    content = readFileSync(filePath, "utf8");
  } catch {
    return { status: "failed" };
  }
  const lines = content.split("\n");
  let keepCount = 0;
  let firstBadLine = 0;
  if (lines[0] !== undefined && lines[0].trim() && parsesAsSessionHeader(lines[0])) {
    keepCount = 1;
    for (let index = 1; index < lines.length; index++) {
      const line = lines[index]!;
      if (!line.trim()) continue;
      if (parsesAsSessionEntry(line)) {
        keepCount = index + 1;
        continue;
      }
      firstBadLine = index + 1;
      break;
    }
  }
  const droppedLines = lines.slice(keepCount).filter((line) => line.trim().length > 0);

  if (keepCount === 0) {
    try {
      renameSync(filePath, quarantinePathFor(filePath));
      return { status: "quarantined" };
    } catch {
      return { status: "failed" };
    }
  }

  if (droppedLines.length === 0) {
    return { status: "failed" };
  }

  const quarantinePath = quarantinePathFor(filePath);
  try {
    writeFileSync(quarantinePath, droppedLines.join("\n") + "\n", "utf8");
    const tmpPath = `${filePath}.repair-tmp`;
    writeFileSync(tmpPath, lines.slice(0, keepCount).map((line) => line + "\n").join(""), "utf8");
    renameSync(tmpPath, filePath);
  } catch {
    return { status: "failed" };
  }
  return { status: "rebuilt", keptLines: keepCount, droppedLines: droppedLines.length, firstBadLine };
}

function quarantineUnlistedCorruptSession(threadId: number): void {
  const dir = join(getConversationsDir(), `--${SESSION_CWD}--`);
  if (!existsSync(dir)) return;
  const suffix = `_${threadId}.jsonl`;
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(suffix)) continue;
    const path = join(dir, file);
    let header: string;
    try {
      header = readFileSync(path, "utf8").split("\n", 1)[0] ?? "";
    } catch {
      continue;
    }
    if (parsesAsSessionHeader(header)) continue;
    const outcome = repairCorruptSessionFile(path);
    if (outcome.status === "quarantined") {
      metadataByThread.delete(threadId);
      uiMessagesCache.delete(threadId);
      logCoachCause(`${new Date().toISOString()} [session-repo] corrupt_session_quarantined cause=invalid_session path=${path}`);
      return;
    }
    if (outcome.status === "failed") {
      throw new Error(`Could not quarantine unreadable Coach session ${threadId}`);
    }
  }
}

export async function openSession(threadId: number): Promise<SessionLike | null> {
  const metadata = await findSessionMetadata(threadId);
  if (!metadata) {
    quarantineUnlistedCorruptSession(threadId);
    return null;
  }
  const repo = await getSessionRepo();
  try {
    return await repo.open(metadata);
  } catch (error) {
    const cause = sessionCorruptionCause(error);
    if (!cause) throw error;
    const path = metadata.path;
    try {
      const outcome = repairCorruptSessionFile(path);
      if (outcome.status === "quarantined") {
        metadataByThread.delete(threadId);
        uiMessagesCache.delete(threadId);
        logCoachCause(`${new Date().toISOString()} [session-repo] corrupt_session_quarantined cause=${cause} path=${path}`);
        return null;
      }
      if (outcome.status === "rebuilt") {
        logCoachCause(
          `${new Date().toISOString()} [session-repo] corrupt_session_repaired cause=${cause} path=${path}`
          + ` kept_lines=${outcome.keptLines} dropped_lines=${outcome.droppedLines} first_bad_line=${outcome.firstBadLine}`,
        );
        return await repo.open(metadata);
      }
    } catch (repairError) {
      logCoachCause(
        `${new Date().toISOString()} [session-repo] corrupt_session_repair_failed cause=${cause} path=${path}`
        + ` error=${repairError instanceof Error ? repairError.message : String(repairError)}`,
      );
    }
    throw error;
  }
}

export async function readSessionStats(threadId: number): Promise<unknown | null> {
  const session = await openSession(threadId);
  if (!session?.getSessionStats) return null;
  try {
    return await session.getSessionStats();
  } catch {
    return null;
  }
}

export async function ensureSession(threadId: number): Promise<SessionLike> {
  const existing = await openSession(threadId);
  if (existing) return existing;
  const migrated = await migrateLegacyConversation(threadId);
  if (migrated) {
    try {
      metadataByThread.set(threadId, await migrated.getMetadata());
    } catch {
    }
    return migrated;
  }
  const repo = await getSessionRepo();
  const session = await repo.create({ cwd: SESSION_CWD, id: String(threadId) });
  try {
    metadataByThread.set(threadId, await session.getMetadata());
  } catch {
  }
  return session;
}

export async function sessionExists(threadId: number): Promise<boolean> {
  if (await openSession(threadId)) return true;
  return existsSync(join(getConversationsDir(), `${threadId}.jsonl`));
}

export async function deleteSessionFile(threadId: number): Promise<void> {
  const metadata = await findSessionMetadata(threadId);
  if (!metadata) return;
  await (await getSessionRepo()).delete(metadata);
  metadataByThread.delete(threadId);
  uiMessagesCache.delete(threadId);
}

export async function listSessionIds(): Promise<number[]> {
  const repo = await getSessionRepo();
  const sessions = await repo.list({ cwd: SESSION_CWD });
  const ids = new Set<number>();
  for (const session of sessions) {
    const parsed = Number(session.id);
    if (Number.isInteger(parsed) && parsed > 0) ids.add(parsed);
  }
  const dir = getConversationsDir();
  if (existsSync(dir)) {
    for (const file of readdirSync(dir)) {
      const match = file.match(/^(\d+)\.jsonl$/);
      if (match) ids.add(parseInt(match[1], 10));
    }
  }
  return [...ids].sort((a, b) => b - a);
}

export function nextSessionIdSync(): number {
  ensureAppDataDirs();
  const dir = getConversationsDir();
  let maxId = 0;
  const coachDir = join(dir, `--${SESSION_CWD}--`);
  if (existsSync(coachDir)) {
    for (const file of readdirSync(coachDir)) {
      const match = file.match(/_(\d+)\.jsonl$/);
      if (match) maxId = Math.max(maxId, parseInt(match[1], 10));
    }
  }
  if (existsSync(dir)) {
    for (const file of readdirSync(dir)) {
      const jsonl = file.match(/^(\d+)\.jsonl$/);
      if (jsonl) {
        maxId = Math.max(maxId, parseInt(jsonl[1], 10));
        continue;
      }
      const meta = file.match(/^(\d+)\.meta\.json$/);
      if (meta) maxId = Math.max(maxId, parseInt(meta[1], 10));
    }
  }
  return maxId + 1;
}


export async function readSessionMessages(threadId: number): Promise<SessionMessage[]> {
  const session = await openSession(threadId);
  if (session) return messagesFromSession(session);
  return readLegacyMessages(threadId);
}

export async function readSessionMessagesForUi(
  threadId: number,
  opts: {
    suppressTrailingInterruptMarker?: boolean;
    trailingTurnInProcess?: boolean;
  } = {},
): Promise<SessionMessage[]> {
  const pendingUserId = readConversationMeta(threadId).pending_reply?.user_entry_id;
  if (pendingUserId) return readSessionMessagesForUiUncached(threadId, opts, pendingUserId);
  if (!opts.suppressTrailingInterruptMarker && !opts.trailingTurnInProcess) {
    const filePath = metadataByThread.get(threadId)?.path
      ?? (() => {
        const legacy = join(getConversationsDir(), `${threadId}.jsonl`);
        return existsSync(legacy) ? legacy : null;
      })();
    if (filePath) {
      let stat: { mtimeMs: number; size: number } | null = null;
      try {
        const info = statSync(filePath);
        stat = { mtimeMs: info.mtimeMs, size: info.size };
      } catch {
        stat = null;
      }
      const hit = stat ? uiMessagesCache.get(threadId) : undefined;
      if (hit && stat && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.messages;
      const messages = await readSessionMessagesForUiUncached(threadId, opts);
      if (stat) uiMessagesCache.set(threadId, { ...stat, messages });
      return messages;
    }
  }
  return readSessionMessagesForUiUncached(threadId, opts);
}

async function readSessionMessagesForUiUncached(
  threadId: number,
  opts: {
    suppressTrailingInterruptMarker?: boolean;
    trailingTurnInProcess?: boolean;
  } = {},
  pendingUserId?: string,
): Promise<SessionMessage[]> {
  const session = await openSession(threadId);
  if (session) {
    return messagesFromSession(session, {
      withInterruptMarkers: true,
      pendingUserId,
      ...(opts.suppressTrailingInterruptMarker ? { suppressTrailingInterruptMarker: true } : {}),
      ...(opts.trailingTurnInProcess ? { trailingTurnInProcess: true } : {}),
    });
  }
  return readLegacyMessages(threadId);
}

type VisibleMessage = { message: SessionMessage; keepThroughIndex: number };

function collectVisibleMessages(
  entries: SessionEntryLike[],
  opts: {
    withInterruptMarkers?: boolean;
    pendingUserId?: string;
    suppressTrailingInterruptMarker?: boolean;
    trailingTurnInProcess?: boolean;
  } = {},
): VisibleMessage[] {
  const visible: VisibleMessage[] = [];
  let pendingInterruptStart: number | null = null;
  let openToolActivity = false;
  let awaitingFirstAssistantEvent = false;
  let lastTimestamp = "";
  const closeGroupBefore = (nextStart: number) => {
    const previous = visible[visible.length - 1];
    if (previous && previous.keepThroughIndex < 0) previous.keepThroughIndex = nextStart - 1;
  };
  const flushInterruptMarker = (nextStart: number | null) => {
    const suppressTrailing = nextStart === null && opts.suppressTrailingInterruptMarker === true;
    const needsMarker = opts.withInterruptMarkers && !suppressTrailing
      && (pendingInterruptStart !== null || openToolActivity
        || (nextStart === null && awaitingFirstAssistantEvent && !opts.trailingTurnInProcess));
    if (needsMarker) {
      if (pendingInterruptStart !== null) {
        closeGroupBefore(pendingInterruptStart);
      } else {
        closeGroupBefore(nextStart ?? entries.length);
      }
      visible.push({
        message: {
          role: "assistant",
          content: "",
          timestamp: lastTimestamp || new Date().toISOString(),
          stopped: true,
          interrupted: nextStart === null && opts.trailingTurnInProcess !== true,
        },
        keepThroughIndex: -1,
      });
    }
    pendingInterruptStart = null;
    openToolActivity = false;
  };
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!;
    if (entry.type !== "message" || !isRecord(entry.message)) continue;
    const message = entry.message;
    if (message.role !== "user" && message.role !== "assistant") continue;
    lastTimestamp = typeof entry.timestamp === "string" ? entry.timestamp : lastTimestamp;
    const content = extractUserFacingText(message.content);
    if (message.role === "user" && isIntroKickoffMessage(content)) continue;
    awaitingFirstAssistantEvent = message.role === "user" && entry.id === opts.pendingUserId;
    if (message.role === "assistant" && !content.trim()) {
      const hasUnshownActivity = Array.isArray(message.content)
        && message.content.some(
          (c) => isRecord(c) && (c.type === "toolCall" || c.type === "thinking"),
        );
      if (hasUnshownActivity && pendingInterruptStart === null) pendingInterruptStart = index;
      continue;
    }
    if (message.role === "user") flushInterruptMarker(index);
    if (message.role === "assistant") {
      const hasToolCall = Array.isArray(message.content)
        && message.content.some((c) => isRecord(c) && c.type === "toolCall");
      const terminalStop = message.stopReason === "aborted" || message.stopReason === "error";
      if (hasToolCall && !terminalStop) {
        openToolActivity = true;
      } else if ((content.trim() && !hasToolCall) || message.stopReason === "aborted" || message.stopReason === "error") {
        openToolActivity = false;
      }
    }
    pendingInterruptStart = null;
    closeGroupBefore(index);
    visible.push({
      message: {
        role: message.role,
        content,
        timestamp: typeof entry.timestamp === "string" ? entry.timestamp : new Date().toISOString(),
        ...(message.role === "assistant" && message.stopReason === "aborted" ? { stopped: true } : {}),
      },
      keepThroughIndex: -1,
    });
  }
  flushInterruptMarker(null);
  const last = visible[visible.length - 1];
  if (last && last.keepThroughIndex < 0) last.keepThroughIndex = entries.length - 1;
  return visible;
}

async function messagesFromSession(
  session: SessionLike,
  opts: {
    withInterruptMarkers?: boolean;
    pendingUserId?: string;
    suppressTrailingInterruptMarker?: boolean;
    trailingTurnInProcess?: boolean;
  } = {},
): Promise<SessionMessage[]> {
  const entries = await session.getBranch();
  return collectVisibleMessages(entries, opts).map((item) => item.message);
}

function readLegacyMessages(threadId: number): SessionMessage[] {
  const path = join(getConversationsDir(), `${threadId}.jsonl`);
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, "utf8").split("\n").filter((line) => line.trim());
  const messages: SessionMessage[] = [];
  for (const line of lines) {
    try {
      const entry = JSON.parse(line) as unknown;
      if (!isRecord(entry) || typeof entry.role !== "string" || typeof entry.content !== "string") continue;
      if (entry.role !== "user" && entry.role !== "assistant") continue;
      messages.push({
        role: entry.role,
        content: entry.content,
        timestamp:
          typeof entry.timestamp === "number"
            ? new Date(entry.timestamp).toISOString()
            : new Date().toISOString(),
      });
    } catch {
    }
  }
  return messages;
}

async function migrateLegacyConversation(threadId: number): Promise<SessionLike | null> {
  const legacyPath = join(getConversationsDir(), `${threadId}.jsonl`);
  if (!existsSync(legacyPath)) return null;
  const repo = await getSessionRepo();
  const session = await repo.create({ cwd: SESSION_CWD, id: String(threadId) });
  const lines = readFileSync(legacyPath, "utf8").split("\n").filter((line) => line.trim());
  for (const line of lines) {
    try {
      const entry = JSON.parse(line) as unknown;
      if (!isRecord(entry) || typeof entry.role !== "string" || typeof entry.content !== "string") continue;
      if (entry.role !== "user" && entry.role !== "assistant") continue;
      await session.appendMessage({
        role: entry.role,
        content: [{ type: "text", text: entry.content }],
        timestamp: typeof entry.timestamp === "number" ? entry.timestamp : Date.now(),
      });
    } catch {
    }
  }
  return session;
}


export function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((block): block is { type: string; text?: unknown } => isRecord(block) && block.type === "text")
      .map((block) => (typeof block.text === "string" ? block.text : ""))
      .join("");
  }
  return "";
}

export function extractUserFacingText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((block): block is { type: string; text?: unknown } => isRecord(block) && block.type === "text")
      .map((block) => (typeof block.text === "string" ? block.text.trim() : ""))
      .filter((text) => text.length > 0)
      .join("\n");
  }
  return "";
}


export async function truncateSessionFromMessage(threadId: number, keepMessages: number): Promise<void> {
  if (!Number.isInteger(keepMessages) || keepMessages < 0) {
    throw new Error(`invalid keep_messages: ${keepMessages}`);
  }
  const session = (await openSession(threadId)) ?? (await migrateLegacyConversation(threadId));
  if (!session) return;

  const branch = await session.getBranch();
  const pendingReply = readConversationMeta(threadId).pending_reply;
  const visible = collectVisibleMessages(branch, {
    withInterruptMarkers: true,
    pendingUserId: pendingReply?.user_entry_id,
  });
  if (keepMessages >= visible.length) return;

  const targetId = keepMessages === 0
    ? null
    : branch[visible[keepMessages - 1]!.keepThroughIndex]!.id;
  const storage = session.getStorage() as { setLeafId?: (id: string | null) => Promise<void> };
  if (typeof storage?.setLeafId !== "function") {
    throw new Error("session storage does not support setLeafId");
  }
  await storage.setLeafId(targetId);
  if (pendingReply) clearPendingReply(threadId, pendingReply.run_ref);
}

export function deriveConversationTitle(messages: SessionMessage[], meta: ConversationMeta): string {
  if (meta.title_source && meta.title?.trim()) return meta.title.trim();
  const firstUser = messages.find((message) => message.role === "user");
  if (firstUser && firstUser.content.trim()) return firstUser.content.trim().slice(0, 120);
  return meta.title ?? "新对话";
}


function metaFilePath(threadId: number): string {
  return join(getConversationsDir(), `${threadId}.meta.json`);
}

export function readConversationMeta(threadId: number): ConversationMeta {
  const path = metaFilePath(threadId);
  if (existsSync(path)) {
    try {
      const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
      if (isRecord(raw) && typeof raw.id === "number") {
        return {
          id: raw.id,
          ...(isRecord(raw.pending_reply) && typeof raw.pending_reply.run_ref === "string"
            && typeof raw.pending_reply.user_entry_id === "string"
            ? { pending_reply: { run_ref: raw.pending_reply.run_ref, user_entry_id: raw.pending_reply.user_entry_id } }
            : {}),
          title: typeof raw.title === "string" ? raw.title : null,
          title_source: raw.title_source === "user" || raw.title_source === "auto" ? raw.title_source : null,
          status: raw.status === "archived" ? "archived" : "active",
          created_at: typeof raw.created_at === "string" ? raw.created_at : new Date().toISOString(),
          updated_at: typeof raw.updated_at === "string" ? raw.updated_at : new Date().toISOString(),
          analysis_session_ids: Array.isArray(raw.analysis_session_ids)
            ? raw.analysis_session_ids.filter((value): value is number => Number.isInteger(value) && value > 0)
            : undefined,
          analysis_refs: Array.isArray(raw.analysis_refs)
            ? raw.analysis_refs
                .map((item) =>
                  isRecord(item)
                    && typeof item.id === "number" && Number.isInteger(item.id) && item.id > 0
                    && typeof item.attached_at === "string"
                    ? { id: item.id, attached_at: item.attached_at }
                    : null,
                )
                .filter((item): item is { id: number; attached_at: string } => item !== null)
            : undefined,
          deep_read_analysis_session_ids: Array.isArray(raw.deep_read_analysis_session_ids)
            ? raw.deep_read_analysis_session_ids.filter((value): value is number => Number.isInteger(value) && value > 0)
            : undefined,
        };
      }
    } catch {
    }
  }
  return {
    id: threadId,
    title: "新对话",
    title_source: null,
    status: "active",
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
}

export function writeConversationMeta(threadId: number, meta: ConversationMeta): void {
  ensureAppDataDirs();
  const path = metaFilePath(threadId);
  const tmpPath = `${path}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(meta, null, 2), "utf8");
  renameSync(tmpPath, path);
}

export function clearPendingReply(threadId: number, runRef: string): void {
  const meta = readConversationMeta(threadId);
  if (meta.pending_reply?.run_ref !== runRef) return;
  delete meta.pending_reply;
  writeConversationMeta(threadId, meta);
}

export function updateConversationAnalysisIds(
  threadId: number,
  ids: number[],
  attachedAt: string = new Date().toISOString(),
): void {
  const meta = readConversationMeta(threadId);
  const merged = new Set(meta.analysis_session_ids ?? []);
  const ledger = new Map<number, string>();
  for (const ref of meta.analysis_refs ?? []) ledger.set(ref.id, ref.attached_at);
  for (const id of merged) {
    if (!ledger.has(id)) ledger.set(id, "");
  }
  for (const id of ids) {
    if (!Number.isInteger(id) || id <= 0) continue;
    merged.add(id);
    ledger.delete(id);
    ledger.set(id, attachedAt);
  }
  meta.analysis_session_ids = [...merged].sort((a, b) => a - b);
  meta.analysis_refs = [...ledger]
    .map(([id, at]) => ({ id, attached_at: at }))
    .sort((a, b) => (a.attached_at < b.attached_at ? -1 : a.attached_at > b.attached_at ? 1 : 0));
  meta.updated_at = new Date().toISOString();
  writeConversationMeta(threadId, meta);
}

export function updateConversationDeepReadAnalysisIds(threadId: number, ids: number[]): void {
  const meta = readConversationMeta(threadId);
  const merged = new Set(meta.deep_read_analysis_session_ids ?? []);
  for (const id of ids) {
    if (Number.isInteger(id) && id > 0) merged.add(id);
  }
  meta.deep_read_analysis_session_ids = [...merged].sort((a, b) => a - b);
  meta.updated_at = new Date().toISOString();
  writeConversationMeta(threadId, meta);
}
