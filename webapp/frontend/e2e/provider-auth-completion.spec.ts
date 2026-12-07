import { expect, test } from "@playwright/test";
import { apiScenario, installApiFixtures, PROVIDER_PROFILE } from "../fixtures/task7-fixtures";

test("settings applies an authorized profile in the open view when other settings cannot reload", async ({ page }) => {
  const profile = {
    ...PROVIDER_PROFILE, name: "xAI", provider_id: "xai", model_id: "grok-4.3",
    status: "unconfigured" as const, configured: false, credential_configured: false, has_api_key: false,
  };
  const scenario = apiScenario({
    profiles: { profiles: [profile] },
    catalog: { schema_version: "coach_provider_catalog.v1", providers: [{
      provider_id: "xai", provider_name: "xAI", auth_modes: ["oauth"],
      models: [{ model_id: profile.model_id, model_name: "Grok" }],
    }] },
  });
  await installApiFixtures(page, scenario);
  const operation = {
    id: "xai-test-operation", provider_id: "xai", action: "login", mode: "oauth",
    status: "running", prompt: null, prompts: [], events: [], retry_at: null, result_available: false,
  };
  let authorizeCount = 0;
  let takeCount = 0;
  await page.route("**/api/coach/provider-profiles/1/auth/authorize", (route) => {
    authorizeCount++;
    return route.fulfill({ status: 202, json: operation });
  });
  await page.route("**/api/coach/auth/operations/xai-test-operation", (route) =>
    route.fulfill({ json: { ...operation, status: "succeeded", result_available: true } }));
  await page.route("**/api/coach/provider-profiles/1/auth/take-result", (route) => {
    expect(route.request().postDataJSON()).toEqual({ operation_id: operation.id });
    takeCount++;
    return route.fulfill({ json: { ...profile, status: "ready", configured: true, credential_configured: true } });
  });
  await page.goto("/settings");
  await page.getByRole("button", { name: "LLM Provider" }).click();
  const account = page.getByRole("listitem").filter({ hasText: "xAI" });
  const status = account.locator(".task6-provider-dot");
  await expect(status).toHaveAttribute("data-ready", "false");
  await account.click();
  await page.route("**/api/calibration-profile", (route) => route.fulfill({ status: 503, json: {} }));
  await page.getByRole("button", { name: /OAuth/ }).click();
  await page.getByRole("button", { name: /^(Confirm|确认)$/ }).click();
  await expect(status).toHaveAttribute("data-ready", "true");
  expect(authorizeCount).toEqual(1);
  expect(takeCount).toEqual(1);
});
