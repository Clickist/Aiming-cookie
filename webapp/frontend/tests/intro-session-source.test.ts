import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";


const frontendRoot = path.resolve(import.meta.dirname, "..");

async function source(relativePath: string): Promise<string> {
  return readFile(path.join(frontendRoot, relativePath), "utf8");
}

test("AppShell triggers the intro session once, gated on onboarding completion", async () => {
  const shell = await source("components/task3/AppShell.tsx");
  assert.match(shell, /setOnboardingResolved\(state\.onboarding_completed === true\)/);
  assert.match(shell, /onboardingResolved/);
  assert.match(
    shell,
    /if \(!coachWorkspaceRoute \|\| !onboardingResolved \|\| !startupRouteResolved\) return undefined;/,
  );
  assert.match(shell, /const introTriggerRef = useRef<ReturnType<typeof triggerIntroSession> \| null>\(null\)/);
  assert.match(shell, /if \(introTriggerRef\.current === null\) \{/);
  assert.match(shell, /introTriggerRef\.current = triggerIntroSession\(\{/);
  assert.match(shell, /logFrontendError\("intro-session"/);
  assert.match(shell, /void reloadCoachSessions\(sessionId\)\.catch\(\(\) => \{\}\)/);
  assert.match(shell, /router\.push\(`\/s\?sessionId=\$\{sessionId\}`\)/);
});

test("steam:// deep links are whitelisted as a protocol and routed through openExternalUrl", async () => {
  const rich = await source("lib/rich-text.ts");
  const message = await source("components/task7/CoachMessageText.tsx");
  assert.match(rich, /COACH_LINK_PROTOCOLS: ReadonlySet<string> = new Set\(\["steam:"\]\)/);
  assert.match(rich, /COACH_LINK_PROTOCOLS\.has\(url\.protocol\)/);
  assert.match(message, /openExternalUrl\(linkHref\)/);
});

test("tauri capability allows the steam:// opener scope additively", async () => {
  const capability = await source("src-tauri/capabilities/steam.json");
  assert.match(capability, /"identifier": "external-deep-links"/);
  assert.match(capability, /"identifier": "opener:allow-open-url"/);
  assert.match(capability, /"url": "steam:\*"/);
  const base = await source("src-tauri/capabilities/default.json");
  assert.match(base, /"opener:default"/);
  assert.doesNotMatch(base, /steam:/);
});
