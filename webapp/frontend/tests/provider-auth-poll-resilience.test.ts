import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";

const frontendRoot = path.resolve(import.meta.dirname, "..");

async function source(relativePath: string): Promise<string> {
  return readFile(path.join(frontendRoot, relativePath), "utf8");
}

test("OAuth authorization UI exposes a retry countdown and manual retry", async () => {
  const section = await source("components/task6/ProviderSettingsSection.tsx");
  assert.match(section, /authOperation\.retry_at[\s\S]{0,300}authRetryCountdown/);
  assert.match(section, /retryAuthorizationNow\(\)/);
});
