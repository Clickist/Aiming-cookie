import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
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

const INTERNET_SETTINGS = "Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
const STRING_VALUES = ["ProxyServer", "ProxyOverride", "AutoConfigURL"] as const;

function openRegistryLibrary() {
  const { dlopen } = require("bun:ffi") as typeof import("bun:ffi");
  return dlopen("advapi32.dll", {
    RegGetValueW: {
      args: ["i64", "ptr", "ptr", "u32", "ptr", "ptr", "ptr"], returns: "i32",
    },
  });
}

let registryLibrary: ReturnType<typeof openRegistryLibrary>;

function readNativeSettings(subKey: string): InternetSettings {
  registryLibrary ??= openRegistryLibrary();
  const { RegGetValueW } = registryLibrary.symbols;
  const key = Buffer.from(subKey + "\0", "utf16le");
  // HKEY_CURRENT_USER is a sign-extended LONG on Win64.
  const hkeyCurrentUser = -2147483647n;
  function readValue(name: string, flags: number) {
    const valueName = Buffer.from(name + "\0", "utf16le");
    let buffer = Buffer.alloc(256);
    const size = new Uint32Array([buffer.length]);
    for (;;) {
      const status = RegGetValueW(hkeyCurrentUser, key, valueName, flags, null, buffer, size);
      if (status === 2) return undefined;
      if (status === 0) return buffer.subarray(0, size[0]);
      if (status !== 234) throw Object.assign(new Error("RegGetValueW failed"), { code: status });
      buffer = Buffer.alloc(size[0]!);
    }
  }

  const settings: InternetSettings = {};
  const enabled = readValue("ProxyEnable", 0x10); // RRF_RT_REG_DWORD
  if (enabled) settings.ProxyEnable = enabled.readUInt32LE();
  for (const name of STRING_VALUES) {
    const data = readValue(name, 0x02); // RRF_RT_REG_SZ includes the result of expanding REG_EXPAND_SZ.
    if (data) settings[name] = data.toString("utf16le").split("\0", 1)[0]!;
  }
  return settings;
}

export function queryInternetSettings(subKey = INTERNET_SETTINGS): InternetSettings {
  if (process.versions.bun) return readNativeSettings(subKey);

  const executable = join(process.env.SystemRoot!, "System32", "reg.exe");
  const run = (args: string[]) => execFileSync(executable, args, {
    windowsHide: true, timeout: 3000, stdio: ["ignore", "pipe", "pipe"],
  });
  // "reg query" uses the console code page and can replace Unicode with question marks.
  const directory = mkdtempSync(join(tmpdir(), "ac-windows-proxy-"));
  const file = join(directory, "settings.reg");
  try {
    try {
      run(["export", "HKCU\\" + subKey, file]);
    } catch (error) {
      if (!(error instanceof Error && "status" in error && error.status === 1)) throw error;
      // reg.exe uses exit 1 for both a missing key and access errors.
      const parent = subKey.slice(0, subKey.lastIndexOf("\\"));
      const children = run(["query", "HKCU\\" + parent]).toString().toLowerCase().split(/\r?\n/);
      if (!children.includes(("HKEY_CURRENT_USER\\" + subKey).toLowerCase())) return {};
      throw error;
    }
    const rootSection = readFileSync(file, "utf16le").split(/\r?\n\[/, 2)[1]!;
    const settings: InternetSettings = {};
    for (const line of rootSection.replace(/\\\r?\n\s*/g, "").split(/\r?\n/)) {
      const match = /^"(\w+)"=(.*)$/.exec(line);
      if (!match) continue;
      const name = match[1]!.toLowerCase();
      const data = match[2]!;
      if (name === "proxyenable" && data.startsWith("dword:")) settings.ProxyEnable = parseInt(data.slice(6), 16);
      const field = STRING_VALUES.find((item) => item.toLowerCase() === name);
      if (!field) continue;
      if (data.startsWith('"')) settings[field] = data.slice(1, -1).replace(/\\(["\\])/g, "$1");
      if (data.startsWith("hex(2):")) {
        const raw = Buffer.from(data.slice(7).replaceAll(",", ""), "hex").toString("utf16le").split("\0", 1)[0]!;
        settings[field] = raw.replace(/%([^%]+)%/g, (literal, variable) => process.env[variable] ?? literal);
      }
    }
    return settings;
  } finally {
    rmSync(file, { force: true });
    rmdirSync(directory);
  }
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
