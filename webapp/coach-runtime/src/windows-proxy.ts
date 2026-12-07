import { execFileSync } from "node:child_process";
import { join } from "node:path";

export interface WindowsProxy {
  server: string;
  bypass: string;
}

interface InternetSettings {
  ProxyEnable?: number;
  ProxyServer?: string;
  ProxyOverride?: string;
  AutoConfigURL?: string;
}

export function queryInternetSettings(): InternetSettings {
  const executable = join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)",
    "$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings')",
    "if ($null -eq $key) { '{}' ; exit }",
    "$values = @{}",
    "foreach ($name in 'ProxyEnable','ProxyServer','ProxyOverride','AutoConfigURL') { $values[$name] = $key.GetValue($name) }",
    "$key.Close()",
    "$values | ConvertTo-Json -Compress",
  ].join("; ");
  return JSON.parse(execFileSync(executable, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8", windowsHide: true, timeout: 3000, stdio: ["ignore", "pipe", "pipe"],
  }));
}

export function manualWindowsProxy(values: InternetSettings): WindowsProxy | null {
  return values.ProxyEnable === 1 && values.ProxyServer
    ? { server: values.ProxyServer, bypass: values.ProxyOverride ?? "" }
    : null;
}

export function windowsProxyErrorCode(error: unknown): string {
  if (error instanceof Error && "code" in error) return String(error.code);
  if (error instanceof Error && "status" in error) return `exit_${error.status}`;
  return "query_failed";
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
      const values = query();
      const pac = Boolean(values.AutoConfigURL);
      if (pac && !pacDetected) warn("[proxy-fetch] Windows PAC detected; automatic proxy scripts are unsupported");
      pacDetected = pac;
      settings = manualWindowsProxy(values);
    } catch (error) {
      warn(`[proxy-fetch] Windows proxy settings could not be read (${windowsProxyErrorCode(error)}); using last known settings`);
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
