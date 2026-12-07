import path from "node:path";
import type { StorageLocationStatusV1 } from "../lib/storage-location";
import { chromium, expect, test, type Browser } from "@playwright/test";

const cdpUrl = process.env.AIMING_COOKIE_TAURI_CDP_URL;

test("packaged release WebView renders the product surface", async () => {
  test.skip(!cdpUrl, "requires an installed release instance with WebView2 CDP enabled");

  test.setTimeout(120_000);

  let browser: Browser | undefined;
  const deadline = Date.now() + 30_000;
  while (!browser && Date.now() < deadline) {
    try {
      browser = await chromium.connectOverCDP(cdpUrl!);
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  expect(browser, "packaged WebView CDP connection").toBeDefined();
  const page = browser!.contexts().flatMap((context) => context.pages())[0];
  expect(page, "packaged Tauri WebView page").toBeDefined();

  await expect(page!.locator(".task3-onboarding")).toBeVisible({ timeout: 60_000 });
  const expectedRoot = process.env.AIMING_COOKIE_EXPECTED_APP_DATA;
  if (!expectedRoot) throw new Error("The packaged smoke needs its isolated app-data directory");
  const location = await page!.evaluate(async () => {
    const internals = (window as unknown as {
      __TAURI_INTERNALS__: { invoke<T>(command: string): Promise<T> };
    }).__TAURI_INTERNALS__;
    return internals.invoke<StorageLocationStatusV1>("desktop_storage_location_status");
  });
  const normalize = (value: string) => path.win32.resolve(value).toLowerCase();
  expect(normalize(location.defaultRoot)).toBe(normalize(expectedRoot));
  expect(normalize(location.effectiveRoot)).toBe(normalize(expectedRoot));
  expect(location.customRoot).toBeNull();

  const content = await page!.locator("body").innerText();
  expect(content.trim().length).toBeGreaterThan(20);
  expect(content).not.toMatch(/asset not found|failed to load|application error/i);

  const screenshotPath = process.env.AIMING_COOKIE_TAURI_SMOKE_SCREENSHOT;
  if (screenshotPath) await page!.screenshot({ path: screenshotPath });
});
