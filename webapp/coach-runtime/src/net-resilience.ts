import { appendFileSync } from "node:fs";
import { promises as dnsPromises } from "node:dns";
import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import { Readable } from "node:stream";
import { join } from "node:path";
import { getDataRoot } from "./app-data.ts";
import { resolveProxyForUrl } from "./proxy-fetch.ts";

export type FetchLike = typeof globalThis.fetch;

const STICKY_TTL_MS = 10 * 60 * 1000;
const PROBE_THROTTLE_MS = 30 * 1000;

export interface ResilientFetchDeps {
  usesProxy?: (url: URL) => boolean;
  primary?: FetchLike;
  forced4?: (input: string | URL, init?: RequestInit) => Promise<Response>;
  dns4?: (host: string) => Promise<string[]>;
  dns6?: (host: string) => Promise<string[]>;
  tcpProbe?: (host: string, port: number, timeoutMs: number) => Promise<"open" | "refused" | "timeout" | "error">;
  writeLog?: (line: string) => void;
  now?: () => number;
}


const CONN_ERROR_CODES = new Set([
  "ConnectionRefused", "ConnectionReset", "ConnectionClosed", "ConnectionTimedOut",
  "ECONNREFUSED", "ECONNRESET", "ECONNABORTED", "EHOSTUNREACH", "ENETUNREACH",
  "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT",
]);
const CONN_ERROR_MESSAGE =
  /unable to connect|connection error|connection refused|connection reset|socket hang up|econn(refused|reset|aborted)|ehostunreach|enetunreach|enotfound|eai_again|etimedout|connect timeout|fetch failed|network error/;

const NEVER_CONNECTED_CODES = new Set([
  "ConnectionRefused", "ConnectionTimedOut",
  "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH",
  "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT",
]);
const NEVER_CONNECTED_MESSAGE =
  /unable to connect|connection refused|ehostunreach|enetunreach|enotfound|eai_again|etimedout|connect timeout/;

export function isConnectionLevelError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as Error & { code?: unknown }).code;
  if (typeof code === "string" && CONN_ERROR_CODES.has(code)) return true;
  return CONN_ERROR_MESSAGE.test(error.message.toLowerCase());
}

export function isNeverConnectedError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as Error & { code?: unknown }).code;
  if (typeof code === "string" && NEVER_CONNECTED_CODES.has(code)) return true;
  const causeCode = (error as Error & { cause?: { code?: unknown } }).cause?.code;
  if (typeof causeCode === "string" && NEVER_CONNECTED_CODES.has(causeCode)) return true;
  return NEVER_CONNECTED_MESSAGE.test(error.message.toLowerCase());
}


async function dnsList(host: string, family: 4 | 6): Promise<string[]> {
  try {
    const all = await dnsPromises.lookup(host, { family, all: true });
    return all.slice(0, 2).map((r) => r.address);
  } catch {
    return [];
  }
}

function tcpProbeDefault(host: string, port: number, timeoutMs: number): Promise<"open" | "refused" | "timeout" | "error"> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (v: "open" | "refused" | "timeout" | "error") => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(v);
    };
    socket.setTimeout(timeoutMs, () => done("timeout"));
    socket.on("connect", () => done("open"));
    socket.on("error", (e: NodeJS.ErrnoException) =>
      done(e.code === "ECONNREFUSED" ? "refused" : e.code === "ETIMEDOUT" ? "timeout" : "error"));
  });
}

function runtimeTag(): string {
  const bun = (globalThis as { Bun?: { version?: string } }).Bun;
  return bun?.version ? `bun-${bun.version}` : "node";
}

function defaultWriteLog(line: string): void {
  try {
    appendFileSync(join(getDataRoot(), "coach-error.log"), line + "\n", "utf8");
  } catch {
  }
}


type PlainHeaders = Record<string, string | string[] | undefined>;

function toPlainHeaders(init?: RequestInit): PlainHeaders {
  const raw = init?.headers;
  if (!raw) return {};
  if (Array.isArray(raw)) {
    const out: PlainHeaders = {};
    for (const [k, v] of raw) out[k] = v;
    return out;
  }
  if (typeof (raw as Headers).forEach === "function") {
    const out: PlainHeaders = {};
    (raw as Headers).forEach((v, k) => { out[k] = v; });
    return out;
  }
  return raw as PlainHeaders;
}

export function forced4FetchDefault(input: string | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(input.toString());
  const isHttps = url.protocol === "https:";
  const transport = isHttps ? https : http;
  return dnsPromises.lookup(url.hostname, { family: 4 }).then(({ address }) =>
    new Promise<Response>((resolve, reject) => {
      const headers: PlainHeaders = toPlainHeaders(init);
      const hasHost = Object.keys(headers).some((k) => k.toLowerCase() === "host");
      if (!hasHost) {
        const defaultPort = isHttps ? "443" : "80";
        headers["Host"] = url.port && url.port !== defaultPort ? `${url.hostname}:${url.port}` : url.hostname;
      }
      const bodyStr = typeof init?.body === "string" ? init.body : undefined;
      if (bodyStr !== undefined && Object.keys(headers).every((k) => k.toLowerCase() !== "content-length")) {
        headers["Content-Length"] = String(Buffer.byteLength(bodyStr));
      }
      const req = transport.request(
        {
          host: address,
          port: url.port ? Number(url.port) : isHttps ? 443 : 80,
          path: url.pathname + url.search,
          method: init?.method ?? "GET",
          headers,
          ...(isHttps ? { servername: url.hostname } : {}),
        },
        (res) => {
          const web = Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>;
          resolve(new Response(web, {
            status: res.statusCode ?? 502,
            statusText: res.statusMessage,
            headers: res.headers as Record<string, string>,
          }));
        },
      );
      req.on("error", reject);
      if (init?.signal) {
        if (init.signal.aborted) {
          req.destroy();
          reject(new Error("The operation was aborted"));
          return;
        }
        init.signal.addEventListener("abort", () => req.destroy(), { once: true });
      }
      if (bodyStr !== undefined) req.write(bodyStr);
      req.end();
    }),
  );
}


async function collectNetprobe(
  host: string,
  port: number,
  phase: "rescue_ok" | "rescue_fail",
  primaryError: string,
  forced4Result: string,
  deps: ResilientFetchDeps,
  startedAt: number,
): Promise<Record<string, unknown>> {
  const [dns4, dns6] = await Promise.all([(deps.dns4 ?? ((h) => dnsList(h, 4)))(host), (deps.dns6 ?? ((h) => dnsList(h, 6)))(host)]);
  const probe = deps.tcpProbe ?? tcpProbeDefault;
  const tcp4 = dns4.length ? await probe(dns4[0], port, 2000) : "skipped";
  const tcp6 = dns6.length ? await probe(dns6[0], port, 2000) : "skipped";
  const env = process.env as Record<string, string | undefined>;
  return {
    v: 1,
    runtime: runtimeTag(),
    host,
    port,
    phase,
    primary_error: primaryError,
    dns4,
    dns6,
    tcp4,
    tcp6,
    forced4: forced4Result,
    proxy_env: {
      HTTP_PROXY: Boolean(env.HTTP_PROXY ?? env.http_proxy),
      HTTPS_PROXY: Boolean(env.HTTPS_PROXY ?? env.https_proxy),
      ALL_PROXY: Boolean(env.ALL_PROXY ?? env.all_proxy),
      NO_PROXY: Boolean(env.NO_PROXY ?? env.no_proxy),
    },
    elapsed_ms: Date.now() - startedAt,
  };
}


export function createResilientFetch(deps: ResilientFetchDeps = {}): FetchLike {
  const primary = deps.primary ?? globalThis.fetch.bind(globalThis);
  const forced4 = deps.forced4 ?? forced4FetchDefault;
  const now = deps.now ?? Date.now;
  const writeLog = deps.writeLog ?? defaultWriteLog;
  const state = { stickyUntil: 0 };
  const probedAt = new Map<string, number>();

  const shouldProbe = (host: string): boolean => {
    const last = probedAt.get(host) ?? Number.NEGATIVE_INFINITY;
    if (now() - last < PROBE_THROTTLE_MS) return false;
    probedAt.set(host, now());
    return true;
  };

  const emit = async (
    host: string,
    port: number,
    phase: "rescue_ok" | "rescue_fail" | "sticky",
    primaryError: string,
    forced4Result: string,
    startedAt: number,
  ): Promise<void> => {
    if (!shouldProbe(host)) return;
    const record =
      phase === "sticky"
        ? { v: 1, runtime: runtimeTag(), host, port, phase, primary_error: "", dns4: [], dns6: [], tcp4: "skipped", tcp6: "skipped", forced4: forced4Result, proxy_env: {}, elapsed_ms: Date.now() - startedAt }
        : await collectNetprobe(host, port, phase, primaryError, forced4Result, deps, startedAt);
    if (phase === "rescue_ok") record.via = "forced4";
    writeLog(`${new Date().toISOString()} [netprobe] ${JSON.stringify(record)}`);
  };

  const safeEmit = (
    host: string,
    port: number,
    phase: "rescue_ok" | "rescue_fail" | "sticky",
    primaryError: string,
    forced4Result: string,
    startedAt: number,
  ): void => {
    emit(host, port, phase, primaryError, forced4Result, startedAt).catch((error) => {
      try {
        writeLog(
          `${new Date().toISOString()} [netprobe] emit_failed`
          + ` ${error instanceof Error ? error.message : String(error)}`,
        );
      } catch {
      }
    });
  };

  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (deps.usesProxy?.(url)) return primary(input, init);
    const httpUrl = url.protocol === "http:" || url.protocol === "https:";
    const startedAt = now();

    if (httpUrl && now() < state.stickyUntil) {
      try {
        const res = await forced4(input, init);
        safeEmit(url.hostname, Number(url.port) || (url.protocol === "https:" ? 443 : 80), "sticky", "", String(res.status), startedAt);
        return res;
      } catch (e) {
        safeEmit(url.hostname, Number(url.port) || (url.protocol === "https:" ? 443 : 80), "rescue_fail", "", e instanceof Error ? (e as NodeJS.ErrnoException).code ?? e.message : String(e), startedAt);
        state.stickyUntil = 0;
        throw e;
      }
    }

    try {
      return await primary(input, init);
    } catch (primaryError) {
      if (!(primaryError instanceof Error)) throw primaryError;
      if (init?.signal?.aborted) throw primaryError;
      const body = init?.body;
      if (body != null && typeof body !== "string") throw primaryError;
      if (!httpUrl || !isNeverConnectedError(primaryError)) throw primaryError;

      const port = Number(url.port) || (url.protocol === "https:" ? 443 : 80);
      const attempt = forced4(input, init);
      void attempt.then(
        async (res) => {
          state.stickyUntil = now() + STICKY_TTL_MS;
          await emit(url.hostname, port, "rescue_ok", primaryError.message, String(res.status), startedAt);
        },
        async (e) => {
          await emit(url.hostname, port, "rescue_fail", primaryError.message,
            e instanceof Error ? String((e as NodeJS.ErrnoException).code ?? e.message).slice(0, 80) : String(e), startedAt);
        },
      );
      try {
        return await attempt;
      } catch {
        throw primaryError;
      }
    }
  };
}


let singleton: FetchLike | null = null;

export function coachFetch(): FetchLike {
  if (!singleton) {
    const isBun = (globalThis as { Bun?: unknown }).Bun !== undefined;
    singleton = createResilientFetch({ usesProxy: isBun ? (url) => resolveProxyForUrl(url) !== null : undefined });
  }
  return singleton;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function wrapModelsWithResilientFetch(models: any, fetchOverride?: FetchLike): any {
  return Object.assign(Object.create(models), {
    streamSimple: (model: unknown, context: unknown, options?: { fetch?: FetchLike } & Record<string, unknown>) =>
      (models as { streamSimple: (m: unknown, c: unknown, o?: unknown) => unknown }).streamSimple(model, context, {
        ...(options ?? {}),
        fetch: options?.fetch ?? fetchOverride ?? coachFetch(),
      }),
  });
}
