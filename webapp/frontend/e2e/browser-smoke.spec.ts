import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import path from "node:path";

import {
  PRODUCT_STATE,
  READY_PROVIDER_STATUS,
  RUN_NATIVE,
  RUN_PENDING_MULTIMODAL,
  KOVAAK_SCORES_AVAILABLE,
  EVIDENCE_SEGMENTS,
  analysisSession,
  apiScenario,
  installApiFixtures,
  installDesktopBridge,
} from "../fixtures/task7-fixtures";

const CUSTOM_PROVIDER_OPTION = "自定义 Provider 填写 URL 和 API key 后自动识别接口";

test("startup keeps its drag band and defers the release notice until product state resolves", async ({ page }) => {
  const bridge = await readFile(path.resolve("fixtures/task7-desktop-bridge.js"), "utf8");
  await page.addInitScript({
    content: bridge.replace("__TASK7_ORIGIN__", "window.location.origin")
      .replace('return "0.0.0-fixture"', '{ localStorage.removeItem("releaseNotice.lastSeenVersion"); return "1.4.22"; }')
      .replace('if (command === "desktop_runtime_connection")', `
        if (command === "plugin:window|start_dragging") {
          document.documentElement.dataset.dragStarted = "true";
          return;
        }
        if (command === "desktop_runtime_connection")`),
  });
  await installApiFixtures(page, apiScenario());
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/api/product-state", async (route) => {
    await pending;
    await route.fulfill({ json: PRODUCT_STATE });
  });
  try {
    await page.goto("/s", { waitUntil: "domcontentloaded" });
    const band = page.locator(".task3-home-drag-band");
    await expect(page.locator("main [role=status]")).toBeVisible();
    await expect(page.locator(".task3-release-notice")).toHaveCount(0);
    await test.info().attach("startup", { body: await page.screenshot(), contentType: "image/png" });
    await band.click({ button: "right" });
    await expect(page.locator("html")).not.toHaveAttribute("data-drag-started", "true");
    await band.click();
    await expect(page.locator("html")).toHaveAttribute("data-drag-started", "true");
  } finally {
    release();
  }
  await expect(page.locator(".task3-workspace-loading")).toHaveCount(0);
  await expect(page.locator(".task3-release-notice")).toBeVisible();
});

test("English landing keeps the account signed in on sign-out errors and supports retry", async ({ page }) => {
  const html = await readFile(path.resolve(process.cwd(), "../../design/opendesign-landing/en/index.html"), "utf8");
  let signoutMode: "success" | "http" | "network" = "http";
  await page.route("https://accounts.example.invalid/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const corsHeaders = {
      "access-control-allow-origin": "null",
      "access-control-allow-credentials": "true",
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers": "accept, content-type",
    };
    if (request.method() === "OPTIONS") {
      await route.fulfill({ status: 204, headers: corsHeaders });
      return;
    }
    if (url.pathname === "/api/me/web") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: corsHeaders,
        body: JSON.stringify({
          logged_in: true,
          user: { email: "testuser@example.test" },
          plan: "standard",
          links: {},
        }),
      });
      return;
    }
    if (url.pathname === "/api/auth/sign-out") {
      if (signoutMode === "network") {
        await route.abort("failed");
        return;
      }
      await route.fulfill({
        status: signoutMode === "http" ? 503 : 200,
        contentType: "application/json",
        headers: corsHeaders,
        body: JSON.stringify(signoutMode === "http" ? { detail: "temporarily unavailable" } : { success: true }),
      });
      return;
    }
    await route.fulfill({ status: 404, headers: corsHeaders, body: "{}" });
  });

  await page.setContent(html);
  const account = page.locator(".acct");
  const accountToggle = page.locator('[data-od-id="account-toggle"]');
  const signout = page.locator('[data-od-id="sign-out"]');
  const error = page.locator(".acct-signout-error");
  await expect(account).toHaveAttribute("data-state", "in");
  await expect(page.locator(".nav-account")).toHaveText("testuser");
  await accountToggle.click();

  await signout.click();
  await expect(error).toContainText("HTTP 503");
  await expect(account).toHaveAttribute("data-state", "in");
  await expect(page.locator(".nav-account")).toHaveText("testuser");
  await expect(signout).toBeEnabled();

  signoutMode = "network";
  await signout.click();
  await expect(error).toContainText("could not be reached");
  await expect(account).toHaveAttribute("data-state", "in");
  await expect(signout).toBeEnabled();

  signoutMode = "success";
  await signout.click();
  await expect(account).toHaveAttribute("data-state", "");
  await expect(page.locator(".nav-account")).toHaveText("Sign in");
});

function seekableAnalysis() {
  const base = analysisSession();
  if (!base.result || base.result.schema_version !== "analysis_result.v2" || !base.history) {
    throw new Error("seekable fixture requires v2 history");
  }
  return analysisSession({
    input_mode: "multimodal",
    result: { ...base.result, input_mode: "multimodal" },
    history: {
      ...base.history,
      input_mode: "multimodal",
      source_availability: { ...base.history.source_availability, mp4: "available" },
      visual_replay: {
        kind: "seekable_mp4",
        available: true,
        seekable: true,
        endpoint: "/api/sessions/42/video",
        artifact_ref: "analysis:42:video",
        reason: null,
      },
    },
  });
}

async function installPrimaryDetailWithRefs(
  page: Parameters<typeof installApiFixtures>[0],
  scenario: ReturnType<typeof apiScenario>,
  analysisRefs: Array<{ id: number; attached_at: string }>,
): Promise<void> {
  await page.route(/\/(?:api\/coach\/sessions|v1\/sessions)\/1$/, async (route) => {
    const session = scenario.coachSessions.find((candidate) => candidate.id === 1)!;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ...session,
        messages: scenario.coachPrimary?.messages ?? [],
        analysis_session_ids: analysisRefs.map((ref) => ref.id),
        analysis_refs: analysisRefs,
      }),
    });
  });
}

async function installVideoFixture(page: Parameters<typeof installApiFixtures>[0]): Promise<void> {
  const video = await readFile(path.resolve(process.cwd(), "../../design/opendesign-landing/hero-demo.mp4"));
  await page.route(/\/api\/sessions\/\d+\/video$/, async (route) => {
    const range = route.request().headers().range;
    if (!range) {
      await route.fulfill({
        status: 200,
        contentType: "video/mp4",
        headers: { "Accept-Ranges": "bytes", "Content-Length": String(video.length) },
        body: video,
      });
      return;
    }
    const match = /^bytes=(\d+)-(\d*)$/.exec(range);
    const start = match ? Number(match[1]) : video.length;
    const end = match?.[2] ? Math.min(Number(match[2]), video.length - 1) : video.length - 1;
    if (!match || start >= video.length || end < start) {
      await route.fulfill({ status: 416, headers: { "Content-Range": `bytes */${video.length}` } });
      return;
    }
    const chunk = video.subarray(start, end + 1);
    await route.fulfill({
      status: 206,
      contentType: "video/mp4",
      headers: {
        "Accept-Ranges": "bytes",
        "Content-Length": String(chunk.length),
        "Content-Range": `bytes ${start}-${end}/${video.length}`,
      },
      body: chunk,
    });
  });
}

test.describe("Task 7 browser smoke", () => {
  test("desktop bridge initializes metadata, invoke, and event callbacks without a page __name helper", async ({ page }) => {
    await installDesktopBridge(page);
    await installApiFixtures(page);
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.goto("/");
    const bridge = await page.evaluate(async () => {
      const fixtureWindow = window as Window & {
        isTauri?: boolean;
        __TAURI_INTERNALS__?: {
          metadata: { currentWindow: { label: string } };
          transformCallback: (callback: (event: { payload: string }) => void) => number;
          invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
        };
      };
      let eventPayload = "";
      const internals = fixtureWindow.__TAURI_INTERNALS__!;
      const callbackId = internals.transformCallback((event) => { eventPayload = event.payload; });
      const listenerId = await internals.invoke("plugin:event|listen", { event: "fixture:event", handler: callbackId });
      (Reflect.get(fixtureWindow, `_${callbackId}`) as ((event: { payload: string }) => void) | undefined)?.({ payload: "event received" });
      const runtime = await internals.invoke("desktop_runtime_connection") as { baseUrl?: string };
      return {
        isTauri: fixtureWindow.isTauri,
        label: internals.metadata.currentWindow.label,
        baseUrl: runtime.baseUrl,
        listenerId,
        eventPayload,
        hasNameHelper: Object.prototype.hasOwnProperty.call(globalThis, "__name"),
      };
    });
    expect(bridge).toMatchObject({
      isTauri: true,
      label: "fixture-window",
      baseUrl: "http://127.0.0.1:3106",
      listenerId: 0,
      eventPayload: "event received",
      hasNameHelper: false,
    });
    expect(pageErrors.filter((message) => message.includes("__name"))).toEqual([]);
  });

  test("startup redirects to mandatory onboarding before the Coach workspace", async ({ page }) => {
    await installApiFixtures(page, apiScenario({
      productState: { ...PRODUCT_STATE, onboarding_completed: false, onboarding_completion_kind: null },
    }));
    await page.goto("/");
    await expect(page).toHaveURL(/\/onboarding$/);
    await expect(page.getByRole("heading", { name: "连接模型服务", exact: true })).toBeVisible();
  });

  test("first entry to the workspace after onboarding uses the saved completion state", async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("aiming-cookie.ui.locale", "zh-CN"));
    await installDesktopBridge(page);
    await installApiFixtures(page, apiScenario({
      productState: { ...PRODUCT_STATE, onboarding_completed: false, onboarding_completion_kind: null },
    }));
    await page.goto("/");
    await expect(page).toHaveURL(/\/onboarding$/);
    await page.getByRole("button", { name: "继续" }).click();
    await page.getByRole("checkbox", { name: /启用自动采集/ }).check();
    await page.getByRole("button", { name: "进入工作台" }).click();
    await expect(page.getByRole("textbox", { name: "向 Coach 提问" })).toBeVisible();
  });

  test("onboarding exposes accessible dropdowns and custom Provider fields without a skip path", async ({ page }) => {
    await installApiFixtures(page, apiScenario({
      providerStatus: { ...READY_PROVIDER_STATUS, configured: false, profile_id: null, status: "unconfigured" },
    }));
    await page.goto("/onboarding");
    const provider = page.getByRole("button", { name: "选择 Provider" });
    await expect(provider).toHaveAttribute("aria-haspopup", "listbox");
    await expect(provider).toHaveAttribute("aria-expanded", "false");
    await provider.click();
    await expect(provider).toHaveAttribute("aria-expanded", "true");
    await page.getByRole("option", { name: CUSTOM_PROVIDER_OPTION }).click();
    await expect(page.getByText("Base URL", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "读取可用模型" })).toHaveCount(0);

    const skip = page.getByRole("button", { name: "暂时不连接" });
    await expect(skip).toHaveCount(0);
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "测试连接" })).toBeDisabled();
  });

  test("custom Provider remains available when the built-in catalog is unavailable", async ({ page }) => {
    await installApiFixtures(page, apiScenario({
      providerStatus: { ...READY_PROVIDER_STATUS, configured: false, profile_id: null, status: "unconfigured" },
      failures: { "GET /api/providers/catalog": 503 },
    }));
    await page.goto("/onboarding");
    let createdProfile: Record<string, unknown> | null = null;
    page.on("request", (request) => {
      const pathname = new URL(request.url()).pathname;
      if (request.method() !== "POST" || !["/api/provider-profiles", "/api/coach/provider-profiles"].includes(pathname)) return;
      createdProfile = request.postDataJSON() as Record<string, unknown>;
    });

    const provider = page.getByRole("button", { name: "选择 Provider" });
    await expect(provider).toBeEnabled();
    await provider.click();
    await page.getByRole("option", { name: CUSTOM_PROVIDER_OPTION }).click();
    await expect(page.getByText("Provider 目录暂时不可用，请稍后重试。", { exact: true })).toBeHidden();

    await page.getByPlaceholder("https://provider.example/v1").fill("https://provider.example/v1");
    await page.locator('input[type="password"]').fill("custom-secret");
    const model = page.getByRole("button", { name: "选择 Model" });
    await expect(model).toBeVisible();
    await expect(page.getByText("接口协议", { exact: true })).toHaveCount(0);
    await model.click();
    await page.getByRole("option", { name: "custom-model-a" }).click();
    await expect(page.getByRole("button", { name: "测试连接" })).toBeEnabled();
    await page.getByRole("button", { name: "测试连接" }).click();
    await expect.poll(() => createdProfile).not.toBeNull();
    expect(createdProfile).toMatchObject({
      model_id: "custom-model-a",
      context_window: 32768,
      max_tokens: 4096,
    });
  });

  test("custom Provider exposes Model ID only when its model list is unavailable", async ({ page }) => {
    await installApiFixtures(page, apiScenario({
      providerStatus: { ...READY_PROVIDER_STATUS, configured: false, profile_id: null, status: "unconfigured" },
      failures: { "POST /api/provider-profiles/custom/models": 503 },
    }));
    await page.goto("/onboarding");
    await page.getByRole("button", { name: "选择 Provider" }).click();
    await page.getByRole("option", { name: CUSTOM_PROVIDER_OPTION }).click();

    await page.getByPlaceholder("https://provider.example/v1").fill("https://provider.example/v1");
    await page.locator('input[type="password"]').fill("custom-secret");

    await expect(page.getByText("无法自动识别接口协议或读取模型列表，请选择协议后手动填写 Model ID。", { exact: true })).toBeVisible();
    await expect(page.getByText("接口协议", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "测试连接" })).toBeDisabled();
    await expect(page.getByText("Model ID", { exact: true })).toBeVisible();
  });

  test("built-in Provider preserves its API key and reuses one profile when a test is retried", async ({ page }) => {
    await installApiFixtures(page, apiScenario({
      providerStatus: { ...READY_PROVIDER_STATUS, configured: false, profile_id: null, status: "unconfigured" },
      providerTestStatuses: [
        { profile_id: 1, configured: true, status: "connection_failed", message: "Provider unavailable" },
        { ...READY_PROVIDER_STATUS, profile_id: 1 },
      ],
      profiles: { profiles: [] },
    }));
    const profileWrites: string[] = [];
    const testedProfileIds: string[] = [];
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (path === "/api/coach/provider-profiles" && request.method() === "POST") profileWrites.push(`POST ${path}`);
      if (/^\/api\/coach\/provider-profiles\/\d+$/.test(path) && request.method() === "PUT") profileWrites.push(`PUT ${path}`);
      const testPath = /^\/api\/coach\/provider-profiles\/(\d+)\/test$/.exec(path);
      if (testPath) testedProfileIds.push(testPath[1]);
    });
    await page.goto("/onboarding");
    await page.getByRole("button", { name: "选择 Provider" }).click();
    await page.getByRole("option", { name: "OpenAI API Key / OAuth / 设备码" }).click();

    const apiKey = page.locator('input[type="password"]');
    const model = page.getByRole("button", { name: "选择 Model" });
    await expect(page.getByText("Model", { exact: true })).toHaveCount(0);
    await apiKey.fill("builtin-secret");
    await expect(model).toBeVisible();

    await model.click();
    await page.getByRole("option", { name: "GPT-5.4" }).click();
    await expect(apiKey).toHaveValue("builtin-secret");

    const testConnection = page.getByRole("button", { name: "测试连接" });
    await expect(testConnection).toBeEnabled();
    await testConnection.click();
    await expect(page.getByText("Provider unavailable", { exact: true })).toBeVisible();
    await expect(apiKey).toHaveValue("builtin-secret");
    await expect(testConnection).toBeEnabled();

    await testConnection.click();
    await expect(page.getByRole("button", { name: "继续" })).toBeVisible();
    await expect(apiKey).toHaveValue("builtin-secret");
    await expect(page.getByRole("button", { name: "GPT-5.4" })).toBeVisible();
    expect(profileWrites).toEqual(["POST /api/coach/provider-profiles", "PUT /api/coach/provider-profiles/1"]);
    expect(testedProfileIds).toEqual(["1", "1"]);
  });

  test("Settings keeps custom Provider available when the built-in catalog is unavailable", async ({ page }) => {
    await installApiFixtures(page, apiScenario({ failures: { "GET /api/providers/catalog": 503 } }));
    await page.goto("/settings");

    await expect(page.getByRole("heading", { name: "添加 Provider" })).toBeVisible();
    const providerSelects = page.locator(".task6-provider-form select");
    await expect(providerSelects).toHaveCount(1);
    await providerSelects.nth(0).selectOption("custom");
    await expect(page.getByText("Base URL", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "读取可用模型" })).toHaveCount(0);
  });

  test("KovaaK scores stay optional in Settings after onboarding converges to two steps", async ({ page }) => {
    await installApiFixtures(page);
    await page.goto("/onboarding");
    await page.getByRole("button", { name: "继续" }).click();
    await expect(page.getByRole("heading", { name: "训练后自动整理证据" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "连接 KovaaK 成绩", exact: true })).toHaveCount(0);

    await page.unrouteAll({ behavior: "wait" });
    await installApiFixtures(page, apiScenario({ kovaakScores: KOVAAK_SCORES_AVAILABLE }));
    await page.goto("/settings");
    await expect(page.getByText("KovaaK 成绩", { exact: true }).first()).toBeVisible();
    await expect(page.getByRole("heading", { name: /^Control Tracking/ })).toBeVisible();
    await expect(page.getByRole("tab")).toHaveCount(0);
  });

  test("settings KovaaK local directories pick both folders, save once, and activate", async ({ page }) => {
    await installApiFixtures(page);
    await installDesktopBridge(page);
    await page.goto("/settings");

    const section = page.locator("#kovaak-directories");
    const selectButtons = section.getByRole("button", { name: "选择文件夹" });
    await expect(selectButtons).toHaveCount(2);

    let putPayload: Record<string, unknown> | null = null;
    page.on("request", (request) => {
      if (new URL(request.url()).pathname !== "/api/kovaak-local-directories") return;
      if (request.method() !== "PUT") return;
      putPayload = request.postDataJSON() as Record<string, unknown>;
    });

    const rowButton = (index: number) =>
      section.locator(".kovaak-directory-entry").nth(index).getByRole("button");
    await rowButton(0).click();
    await expect(section.getByRole("button", { name: "保存并启用" })).toBeDisabled();
    await rowButton(1).click();
    await expect(section.getByRole("button", { name: "保存并启用" })).toBeEnabled();
    await section.getByRole("button", { name: "保存并启用" }).click();

    await expect.poll(() => putPayload).not.toBeNull();
    expect(putPayload).toEqual({
      stats_dir: "C:\\Task7Fixture\\KovaaK\\stats",
      performance_dir: "C:\\Task7Fixture\\KovaaK\\performances",
    });
    await expect(section.getByText("已发现 1 个文件")).toHaveCount(2);
    await expect(section.getByRole("button", { name: "更换文件夹" })).toHaveCount(2);
  });

  test("KovaaK connection remains manageable when only the score read fails", async ({ page }) => {
    await installApiFixtures(page, apiScenario({ failures: { "GET /api/kovaak-scores": 503 } }));
    await page.goto("/settings");
    await expect(page.getByRole("heading", { name: "KovaaK 成绩连接" })).toBeVisible();
    await expect(page.getByText("KovaaK 成绩暂时无法读取，请稍后重试。")).toBeVisible();
    await expect(page.getByRole("button", { name: "刷新成绩" })).toBeEnabled();
  });

  test("legacy Tasks and Analysis URLs redirect to History", async ({ page }) => {
    await installDesktopBridge(page);
    await installApiFixtures(page);
    for (const path of ["/tasks", "/analysis", "/analysis/42", "/analysis?id=42"]) {
      await page.goto(path);
      await expect(page).toHaveURL(/\/history$/);
      await expect(page.getByRole("heading", { name: "分析记录" })).toBeVisible();
    }
  });

  test("History keeps pending Runs, Run records, and Analysis records separate", async ({ page }) => {
    await installDesktopBridge(page);
    await installApiFixtures(page, apiScenario({
      runs: [RUN_PENDING_MULTIMODAL, RUN_NATIVE],
    }));
    await page.goto("/history");
    await expect(page.getByRole("heading", { name: "待分析训练" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "训练记录" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "分析记录" })).toBeVisible();
    await expect(page.locator(".task4-sec-count")).toHaveText(["1", "1", "1"]);
    await expect(page.getByRole("button", { name: "查看摘要" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "查看 Run" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: /Analysis/ })).toHaveCount(0);
  });

  test("History empty states remain framed and responsive", async ({ page }) => {
    await page.setViewportSize({ width: 899, height: 920 });
    await installDesktopBridge(page);
    await installApiFixtures(page, apiScenario({ runs: [], sessions: [] }));
    await page.goto("/history");

    const statePanels = page.locator(".task4-sec > .ac-state.task4-panel.task4-state-panel");
    await expect(statePanels).toHaveCount(3);
    await expect(statePanels.nth(1).getByText("还没有分析记录", { exact: true })).toBeVisible();

    const layout = await statePanels.evaluateAll((panels) => panels.map((panel) => {
      const element = panel as HTMLElement;
      const section = element.parentElement as HTMLElement;
      const style = getComputedStyle(element);
      return {
        borderTopWidth: style.borderTopWidth,
        panelWidth: element.getBoundingClientRect().width,
        sectionWidth: section.getBoundingClientRect().width,
      };
    }));
    expect(layout.every(({ borderTopWidth }) => borderTopWidth === "1px")).toBe(true);
    expect(layout.every(({ panelWidth, sectionWidth }) => panelWidth <= sectionWidth)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  });

  test("Coach opens the video pane beside the conversation from a time-point link", async ({ page }) => {
    const attachedAt = "2026-08-10T00:00:00Z";
    const scenario = apiScenario({
      analysis: seekableAnalysis(),
      coachPrimary: {
        thread: { id: 1, user_id: "dev", kind: "primary", created_at: attachedAt, updated_at: attachedAt },
        messages: [{
          id: 1,
          role: "assistant",
          content: "我把这次减速问题放在 @1.2s 的证据里。",
          created_at: attachedAt,
          legacy_session_id: null,
          context_refs: [],
        }],
        refs: [{ id: 1, analysis_session_id: 42, status: "active", attached_at: attachedAt, deleted_at: null }],
      },
    });
    await installApiFixtures(page, scenario);
    await installPrimaryDetailWithRefs(page, scenario, [{ id: 42, attached_at: attachedAt }]);
    await installVideoFixture(page);
    await page.goto("/");
    await page.getByRole("button", { name: "00:01.2" }).click();
    await expect(page.getByRole("region", { name: "Coach video walkthrough" })).toBeVisible();
    await expect(page.getByRole("region", { name: "Video evidence player" })).toBeVisible();
    await page.getByRole("button", { name: "Close video walkthrough" }).click();
    await expect(page.getByRole("region", { name: "Coach video walkthrough" })).toBeHidden();
  });

  test("same-turn timestamp links request the analysis mounted at each anchor", async ({ page }) => {
    const attachedAt = "2026-08-10T00:00:00Z";
    const refs = [
      { id: 101, analysis_session_id: 101, status: "active", attached_at: attachedAt, deleted_at: null },
      { id: 202, analysis_session_id: 202, status: "active", attached_at: attachedAt, deleted_at: null },
    ];
    const scenario = apiScenario({
      analysis: seekableAnalysis(),
      coachPrimary: {
        thread: { id: 1, user_id: "dev", kind: "primary", created_at: attachedAt, updated_at: attachedAt },
        messages: [{
          id: 1,
          role: "assistant",
          content: "Replay the first correction @10s, then compare @24s.",
          created_at: attachedAt,
          legacy_session_id: null,
          context_refs: [],
        }],
        refs,
      },
    });
    await installApiFixtures(page, scenario);
    await installVideoFixture(page);
    const analysis = seekableAnalysis();
    const result = analysis.result;
    if (!result || result.schema_version !== "analysis_result.v2") throw new Error("seekable fixture requires v2 history");
    const requestedAnalysisIds: number[] = [];
    await installPrimaryDetailWithRefs(page, scenario, refs.map(({ id, attached_at: mountTime }) => ({ id, attached_at: mountTime })));
    await page.route(/\/api\/sessions\/(101|202)$/, async (route) => {
      const url = new URL(route.request().url());
      const match = /\/api\/sessions\/(101|202)/.exec(url.pathname);
      if (!match) throw new Error(`unexpected analysis fixture path: ${url.pathname}`);
      const id = Number(match[1]);
      requestedAnalysisIds.push(id);
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(analysisSession({
          ...analysis,
          id,
          result: { ...result, analysis_id: `analysis:${id}` },
        })),
      });
    });

    await page.goto("/");
    await page.getByRole("button", { name: "00:10" }).click();
    await expect(page.getByRole("region", { name: "Video evidence player" })).toBeVisible();
    await expect.poll(() => requestedAnalysisIds).toContain(101);
    const video = page.locator("video:visible").first();
    await expect.poll(() => video.evaluate((el: HTMLVideoElement) => !el.paused && el.currentTime >= 8 && el.currentTime < 10)).toBe(true);
    await video.evaluate((el: HTMLVideoElement) => { el.playbackRate = 0.25; });
    const currentTime = () => video.evaluate((el: HTMLVideoElement) => el.currentTime);
    const beforeForward = await currentTime();
    await page.keyboard.press("l");
    await expect.poll(currentTime).toBeGreaterThanOrEqual(beforeForward + 1.9);
    const beforeRewind = await currentTime();
    await page.keyboard.press("j");
    await expect.poll(currentTime).toBeLessThan(beforeRewind - 1.6);
    await page.getByRole("button", { name: "00:24", exact: true }).click();
    await expect(page.getByRole("region", { name: "Video evidence player" })).toBeVisible();
    await expect.poll(() => requestedAnalysisIds).toContain(202);
  });

  test("successful evidence windows render authoritative loops and an empty response stays quiet", async ({ page }) => {
    const attachedAt = "2026-08-10T00:00:00Z";
    const base = seekableAnalysis();
    const result = base.result;
    if (!result || result.schema_version !== "analysis_result.v2") throw new Error("seekable fixture requires v2 history");
    const analysis = analysisSession({
      ...base,
      result: {
        ...result,
        deterministic: {
          ...result.deterministic,
          timeline: (result.deterministic.timeline ?? []).filter((event) => {
            return typeof event !== "object" || event === null || (event as { type?: string }).type !== "peak";
          }),
        },
      },
    });
    const scenario = apiScenario({
      analysis,
      coachPrimary: {
        thread: { id: 1, user_id: "dev", kind: "primary", created_at: attachedAt, updated_at: attachedAt },
        messages: [{
          id: 1,
          role: "assistant",
          content: "Review this analysis.",
          created_at: attachedAt,
          legacy_session_id: null,
          context_refs: [],
        }],
        refs: [{ id: 1, analysis_session_id: 42, status: "active", attached_at: attachedAt, deleted_at: null }],
      },
    });
    const sourceSegment = EVIDENCE_SEGMENTS.segments[0]!;
    const availablePayload = {
      ...EVIDENCE_SEGMENTS,
      video_availability: "available" as const,
      video_route: "/api/sessions/42/video",
      segments: [{
        ...sourceSegment,
        playback: {
          ...sourceSegment.playback,
          availability: "available" as const,
          video_route: "/api/sessions/42/video",
          relative_start_ms: 10_000,
          relative_end_ms: 10_600,
          limitations: [],
        },
      }],
    };
    let evidencePayload: typeof EVIDENCE_SEGMENTS = availablePayload;
    await installApiFixtures(page, scenario);
    await installPrimaryDetailWithRefs(page, scenario, [{ id: 42, attached_at: attachedAt }]);
    await installVideoFixture(page);
    await page.route("**/api/sessions/42/evidence-segments", async (route) => {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(evidencePayload) });
    });

    await page.goto("/");
    const discussion = page.getByRole("region", { name: "Analyses in this discussion" });
    await discussion.getByRole("button").first().click();
    const authoritativeLoops = page.getByRole("region", { name: "Signal segment loop" });
    await expect(authoritativeLoops.getByRole("button")).toHaveCount(1);
    await expect(page.locator('[data-evidence-source="peak-fallback"]')).toHaveCount(0);

    await page.getByRole("button", { name: "Close video walkthrough" }).click();
    await expect(page.getByRole("region", { name: "Coach video walkthrough" })).toBeHidden();
    evidencePayload = { ...EVIDENCE_SEGMENTS, segments: [] };
    await discussion.getByRole("button").first().click();
    await expect(page.getByRole("region", { name: "Coach video walkthrough" })).toBeVisible();
    await expect(page.getByRole("region", { name: "Signal segment loop" })).toHaveCount(0);
    await expect(page.locator('[data-evidence-source="peak-fallback"]')).toHaveCount(0);
  });

  test("evidence-window failures remain visible and keep peak-derived loops available", async ({ page }) => {
    const base = seekableAnalysis();
    if (!base.result || base.result.schema_version !== "analysis_result.v2") throw new Error("seekable fixture requires v2 history");
    const analysis = analysisSession({
      ...base,
      result: {
        ...base.result,
        deterministic: {
          ...base.result.deterministic,
          timeline: [...(base.result.deterministic.timeline ?? []), {
            frame: null,
            time_s: 5,
            relative_ms: 5_000,
            type: "peak",
            label: "Peak",
            source: "raw_input",
          }],
        },
      },
    });
    const attachedAt = "2026-08-10T00:00:00Z";
    const scenario = apiScenario({
      analysis,
      failures: { "GET /api/sessions/42/evidence-segments": 503 },
      coachPrimary: {
        thread: { id: 1, user_id: "dev", kind: "primary", created_at: attachedAt, updated_at: attachedAt },
        messages: [{
          id: 1,
          role: "assistant",
          content: "Review the lead-in @1.2s.",
          created_at: attachedAt,
          legacy_session_id: null,
          context_refs: [],
        }],
        refs: [{ id: 1, analysis_session_id: 42, status: "active", attached_at: attachedAt, deleted_at: null }],
      },
    });
    await installApiFixtures(page, scenario);
    await installPrimaryDetailWithRefs(page, scenario, [{ id: 42, attached_at: attachedAt }]);
    await installVideoFixture(page);
    await page.goto("/");
    await page.getByRole("button", { name: "00:01.2" }).click();
    const evidenceWarning = page.getByRole("status").filter({ hasText: "Evidence windows could not be read" });
    await expect(evidenceWarning).toContainText("Fixture service unavailable");
    const fallbackLoops = page.getByRole("region", { name: "Peak-based replay loops" });
    await expect(fallbackLoops).toBeVisible();
    await expect(fallbackLoops.getByRole("button").first()).toBeVisible();
  });

test("Coach supports the primary conversation as the main workspace", async ({ page }) => {
    await installApiFixtures(page);
    await page.goto("/");
    await expect(page.getByLabel("Coach 消息").getByText("先稳定接近目标时的减速节奏，再复测同一场景。", { exact: true })).toBeVisible();
    await expect(page.locator("#coach-draft")).toBeVisible();
    await expect(page.getByRole("button", { name: "发送" })).toBeVisible();
  });

  test("Settings exposes Provider, calibration, capture, theme, and storage without secrets", async ({ page }) => {
    await installDesktopBridge(page);
    await installApiFixtures(page);
    await page.goto("/settings");
    for (const label of ["LLM Provider", "Profile", "自动采集与 Raw Input", "主题", "存储"]) {
      await expect(page.getByRole("link", { name: label, exact: true })).toBeVisible();
    }
    await expect(page.getByText("Stats 自动读取优先", { exact: false })).toBeVisible();
    await page.getByRole("link", { name: "存储", exact: true }).click();
    await expect(page.getByText("Run 录像", { exact: true }).first()).toBeVisible();
    await expect(page.getByText(/task7-fixture-token|C:\\Task7Fixture/)).toHaveCount(0);
  });

});
