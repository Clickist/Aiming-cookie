import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";

const root = path.resolve(import.meta.dirname, "..");

async function source(relativePath: string): Promise<string> {
  return readFile(path.join(root, relativePath), "utf8");
}

test("AppShell does not bounce a rail click back to the stale route", async () => {
  const shell = await source("components/task3/AppShell.tsx");
  assert.match(
    shell,
    /const userSelectedSessionRef = useRef<\{ id: number; prevRoute: number \| null \} \| null>\(null\);/,
  );
  assert.match(
    shell,
    /userSelectedSessionRef\.current = \{ id: Number\(session\.id\), prevRoute: routeSessionId \};/,
  );
  const guard = shell.match(
    /const userSelect = userSelectedSessionRef\.current;[\s\S]*?if \(routeSessionId === selectedCoachSessionId\) \{[\s\S]*?userSelectedSessionRef\.current = null;[\s\S]*?\} else if \(\s*userSelect !== null\s*&& selectedCoachSessionId === userSelect\.id\s*&& routeSessionId === userSelect\.prevRoute\s*\) \{[\s\S]*?return;/,
  );
  assert.ok(guard, "rail 点击在途守卫必须存在于路由绑定分支顶部");
  assert.match(guard[0], /userSelectedSessionRef\.current = null;/);
});

test("Session switch progress bar ships with a reduced-motion fallback", async () => {
  const css = await source("components/task6/task6.css");
  assert.match(css, /\.task6-switch-bar \{/);
  assert.match(css, /@keyframes task6-switch-bar-slide \{/);
  const reduced = css.match(/@media \(prefers-reduced-motion: reduce\) \{\s*\.task6-switch-bar::before \{[\s\S]*?\}/);
  assert.ok(reduced, "reduced-motion 下过渡条必须退化为静态细条");
  assert.match(reduced[0], /animation: none;/);
});
