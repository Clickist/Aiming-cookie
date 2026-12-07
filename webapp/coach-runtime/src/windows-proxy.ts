import { execFileSync } from "node:child_process";
import { join } from "node:path";

export interface WindowsProxy {
  server: string;
  bypass: string;
}

function queryInternetSettings(): string {
  return execFileSync(join(process.env.SystemRoot!, "System32", "reg.exe"), [
    "query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
  ], { encoding: "utf8", windowsHide: true, timeout: 1500, stdio: ["ignore", "pipe", "ignore"] });
}

export function createWindowsProxyReader(
  query = queryInternetSettings,
  now = Date.now,
  warn: (message: string) => void = (message) => process.stderr.write(message + "\n"),
): () => WindowsProxy | null {
  let expires = 0;
  let settings: WindowsProxy | null = null;
  let pacDetected = false;
  return () => {
    if (now() < expires) return settings;
    expires = now() + 30_000;
    try {
      const values = new Map<string, string>();
      for (const line of query().split(/\r?\n/)) {
        const match = /^\s*(ProxyEnable|ProxyServer|ProxyOverride|AutoConfigURL)\s+REG_\w+\s+(.+?)\s*$/i.exec(line);
        if (match) values.set(match[1]!.toLowerCase(), match[2]!);
      }
      const pac = values.has("autoconfigurl");
      if (pac && !pacDetected) warn("[proxy-fetch] Windows PAC detected; automatic proxy scripts are unsupported");
      pacDetected = pac;
      const server = values.get("proxyserver");
      settings = Number(values.get("proxyenable")) === 1 && server
        ? { server, bypass: values.get("proxyoverride") ?? "" }
        : null;
    } catch {
      warn("[proxy-fetch] Windows proxy settings could not be read; using last known settings");
    }
    return settings;
  };
}

export const readWindowsProxy = process.platform === "win32" ? createWindowsProxyReader() : () => null;

export function windowsProxyForUrl(url: URL, server: string): string | undefined {
  if (!/^\s*\w+\s*=/.test(server)) return server.trim();
  for (const entry of server.split(";")) {
    const split = entry.indexOf("=");
    if (split >= 0 && entry.slice(0, split).trim().toLowerCase() + ":" === url.protocol) {
      return entry.slice(split + 1).trim();
    }
  }
}

export function windowsBypassMatches(url: URL, bypass: string): boolean {
  const authority = url.hostname + ":" + (url.port || (url.protocol === "https:" ? "443" : "80"));
  return bypass.split(";").some((raw) => {
    const entry = raw.trim().toLowerCase();
    if (!entry) return false;
    if (entry === "<local>") return !/[.:]/.test(url.hostname);
    const pattern = entry.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*");
    const match = new RegExp("^" + pattern + "$", "i");
    return match.test(url.hostname) || match.test(authority);
  });
}
