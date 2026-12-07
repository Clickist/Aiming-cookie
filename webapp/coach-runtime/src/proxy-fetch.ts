import { readWindowsProxy, windowsBypassMatches, windowsProxyForUrl } from "./windows-proxy.ts";
type ProxyFetchEnv = Record<string, string | undefined>;

const LOOPBACK_HOSTNAMES = new Set(["localhost", "::1", "0.0.0.0"]);

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (LOOPBACK_HOSTNAMES.has(host)) return true;
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) return v4[1] === "127";
  return false;
}

function normalizeProxyUrl(value: string): string {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return value;
  return `http://${value}`;
}

function noProxyMatches(hostname: string, noProxy: string): boolean {
  for (const rawEntry of noProxy.split(",")) {
    const entry = rawEntry.trim().toLowerCase().replace(/^\./, "").replace(/^\*\./, "");
    if (entry === "") continue;
    if (entry === "*") return true;
    const host = hostname.toLowerCase();
    if (host === entry || host.endsWith(`.${entry}`)) return true;
  }
  return false;
}

export function resolveProxyForUrl(
  url: string | URL,
  env: ProxyFetchEnv = process.env,
  systemProxy = readWindowsProxy,
): string | null {
  let parsed: URL;
  try {
    parsed = url instanceof URL ? url : new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  if (isLoopbackHost(parsed.hostname)) return null;

  const noProxy = env.NO_PROXY ?? env.no_proxy;
  if (noProxy && noProxyMatches(parsed.hostname, noProxy)) return null;

  const candidates =
    parsed.protocol === "https:"
      ? [env.HTTPS_PROXY, env.https_proxy, env.ALL_PROXY, env.all_proxy]
      : [env.HTTP_PROXY, env.http_proxy, env.ALL_PROXY, env.all_proxy];
  const value = candidates.find((candidate) => typeof candidate === "string" && candidate.trim().length > 0);
  const system = systemProxy();
  if (system && windowsBypassMatches(parsed, system.bypass)) return null;
  const proxy = value?.trim() ?? (system && windowsProxyForUrl(parsed, system.server));
  return proxy ? normalizeProxyUrl(proxy) : null;
}

type InstallOptions = {
  fetchImpl?: typeof fetch;
  env?: ProxyFetchEnv;
  systemProxy?: typeof readWindowsProxy;
  warn?: (message: string) => void;
};

export function installProxyFetch(options: InstallOptions = {}): void {
  const original = options.fetchImpl ?? globalThis.fetch;
  const env = options.env ?? process.env;
  const isBun = (globalThis as { Bun?: unknown }).Bun !== undefined;
  const warn = options.warn ?? ((message: string) => process.stderr.write(`${message}\n`));

  if (!isBun) {
    const hasProxyEnv = [env.HTTPS_PROXY, env.https_proxy, env.HTTP_PROXY, env.http_proxy, env.ALL_PROXY, env.all_proxy]
      .some((value) => typeof value === "string" && value.trim().length > 0);
    if (hasProxyEnv) {
      warn(
        "[proxy-fetch] node development runtime does not support proxy injection; outbound fetch will connect directly",
      );
    }
  }

  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    if (!isBun) return original(input, init);
    const url = input instanceof Request ? input.url : input;
    const proxy = resolveProxyForUrl(url, env, options.systemProxy);
    if (proxy) return original(input, { ...init, proxy } as RequestInit);
    // Bun 1.3.14 still consults the process environment on a direct dispatch.
    // Limit the bypass to this synchronous fetch call, before its promise is awaited.
    const previous = process.env.no_proxy;
    process.env.no_proxy = "*";
    try {
      return original(input, { ...init, proxy: false } as RequestInit);
    } finally {
      if (previous === undefined) delete process.env.no_proxy;
      else process.env.no_proxy = previous;
    }
  }) as typeof fetch;
}
