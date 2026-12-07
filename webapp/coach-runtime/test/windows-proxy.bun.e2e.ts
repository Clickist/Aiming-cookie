import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { manualWindowsProxy, queryInternetSettings } from "../src/windows-proxy.ts";

if (process.platform !== "win32" || !process.versions.bun) process.exit(0);
const sidecar = process.argv[2];
assert.ok(sidecar, "pass the packaged coach-sidecar.exe path");

const oracle = String.raw`
  $ErrorActionPreference = 'Stop'
  [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\Microsoft\Windows\CurrentVersion\Internet Settings')
  $settings = @{}
  if ($key) {
    foreach ($name in 'ProxyEnable','ProxyServer','ProxyOverride','AutoConfigURL') {
      $value = $key.GetValue($name)
      if ($null -ne $value) { $settings[$name] = $value }
    }
    $key.Close()
  }
  ConvertTo-Json -InputObject $settings -Compress
`;
const expected = JSON.parse(execFileSync(
  join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
  ["-NoProfile", "-NonInteractive", "-Command", oracle], { encoding: "utf8", windowsHide: true },
));
const digest = createHash("sha256").update(JSON.stringify(manualWindowsProxy(expected))).digest("hex");
const timings = [];
for (let i = 0; i < 8; i++) {
  const start = performance.now();
  const settings = queryInternetSettings();
  const elapsed = performance.now() - start;
  assert.deepEqual(settings, expected);
  assert.ok(elapsed < 20, `registry lookup took ${elapsed} ms`);
  timings.push(Number(elapsed.toFixed(3)));
  const probe = spawnSync(sidecar, ["--check-windows-proxy"], { windowsHide: true, timeout: 10_000 });
  if (probe.error) throw probe.error;
  assert.equal(probe.status, 0);
  assert.equal(probe.stderr.length, 0);
  assert.equal(probe.stdout.toString().trim(), digest);
}
console.log(JSON.stringify({ registryReadMs: timings, sidecarChecks: timings.length, stderrBytes: 0 }));
