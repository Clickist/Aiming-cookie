import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

const frontendRoot = resolve(import.meta.dirname, "..");

function read(relativePath: string): string {
  return readFileSync(join(frontendRoot, relativePath), "utf8");
}


test("gate shows the product mark and an indeterminate bar, no fake percentage", () => {
  const tsx = read("components/task3/RuntimeGate.tsx");
  assert.match(tsx, /src="\/logo-mark\.png"/);
  assert.match(tsx, /task3-runtime-gate__track/);
  assert.match(tsx, /task3-runtime-gate__thumb/);
  assert.doesNotMatch(tsx, /width:\s*[%"']?\d+%.*progress|aria-valuenow/i);
});

test("gate surfaces slow-start hint and the diagnostics export exit", () => {
  const tsx = read("components/task3/RuntimeGate.tsx");
  assert.match(tsx, /desktop\.runtime\.slowHint/);
  assert.match(tsx, /exportDesktopCaptureDiagnostics/);
  assert.match(tsx, /RUNTIME_FAILED_CODE/);
  assert.match(tsx, /awaitDesktopRuntimeConnection/);
});

test("gate keeps the app mounted only after the runtime reports ready", () => {
  const tsx = read("components/task3/RuntimeGate.tsx");
  assert.match(tsx, /state === "ready"\) return <>\{children\}<\/>/);
  const layout = read("app/layout.tsx");
  assert.match(layout, /<RuntimeGate>[\s\S]*?<AppShell>/);});

test("gate styles carry the slide animation and a reduced-motion static fallback", () => {
  const css = read("components/task3/task3.css");
  const track = css.match(/\.task3-runtime-gate__track\s*\{[^}]*\}/)?.[0] ?? "";
  assert.match(track, /overflow:\s*hidden/);
  const thumb = css.match(/\.task3-runtime-gate__thumb\s*\{[^}]*\}/)?.[0] ?? "";
  assert.match(thumb, /task3-runtime-gate-slide/);
  assert.match(css, /@keyframes task3-runtime-gate-slide/);
  const mark = css.match(/\.task3-runtime-gate__mark\s*\{[^}]*\}/)?.[0] ?? "";
  assert.match(mark, /filter:\s*invert\(1\)/);
  assert.match(css, /:root\[data-theme="dark"\] \.task3-runtime-gate__mark\s*\{[^}]*filter:\s*none/);
  const reduce = css.match(
    /@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*?task3-runtime-gate__thumb[\s\S]*?\}/,
  )?.[0];
  assert.ok(reduce, "reduced-motion override for the gate thumb must exist");
  assert.match(reduce, /width:\s*100%/);
});

test("gate i18n keys exist in both locales", () => {
  for (const shard of ["lib/i18n/dict/task6.zh.ts", "lib/i18n/dict/task6.en.ts"]) {
    const dict = read(shard);
    for (const key of [
      "desktop.runtime.starting",
      "desktop.runtime.slowHint",
      "desktop.runtime.failedTitle",
      "desktop.runtime.failedBody",
      "desktop.runtime.exportDiagnostics",
      "desktop.runtime.exportDone",
      "desktop.runtime.exportFailed",
    ]) {
      assert.ok(dict.includes(`"${key}"`), `${shard} missing ${key}`);
    }
  }
});

test("window starts hidden and is revealed by the gate on mount with a Rust watchdog fallback", () => {
  const config = JSON.parse(read("src-tauri/tauri.conf.json"));
  assert.equal(config.app.windows[0].visible, false);
  const tsx = read("components/task3/RuntimeGate.tsx");
  assert.match(tsx, /useEffect\(\(\) => \{\s*void \(async \(\) => \{[\s\S]*?await restoreDesktopCloseToTrayPreference\(\);[\s\S]*?await showDesktopWindow\(\);\s*\}\)\(\);\s*\}, \[\]\);/);
  assert.match(tsx, /getCurrentWindow\(\)/);
  assert.match(tsx, /\.show\(\)/);
  assert.match(tsx, /\.setFocus\(\)/);
  const rust = read("src-tauri/src/lib.rs");
  assert.match(rust, /\[window-reveal\]/);
  assert.match(rust, /is_shutdown_requested\(\)/);
});
