import assert from "node:assert/strict";
import { test } from "node:test";

import { pollProviderAuthOperation } from "./provider-auth-completion";
import type { ProviderAuthOperation, ProviderProfile } from "./types";

const succeededOperation: ProviderAuthOperation = {
  id: "auth-op-17",
  action: "login",
  provider_id: "xai",
  mode: "oauth",
  status: "succeeded",
  prompt: null,
  prompts: [],
  events: [],
  result_available: true,
  created_at: 1,
  updated_at: 2,
  expires_at: 3,
  retry_at: null,
  retry_attempt: 0,
  terminal_at: 2,
  error: null,
};

const authorizedProfile: ProviderProfile = {
  id: 17, name: "xAI", kind: "builtin", provider_id: "xai", model_id: "grok",
  base_url: null, is_default: true, credential_configured: true, has_api_key: false,
  configured: true, status: "ready",
};

test("completed OAuth applies the profile returned by credential storage to the current view", async () => {
  const calls: string[] = [];
  const completed = await pollProviderAuthOperation({
    getOperation: async () => succeededOperation,
    setOperation: (op) => calls.push(op.status),
    clearCountdown: () => {},
    profileId: 17,
    takeResult: async (profileId, operationId) => {
      assert.equal(profileId, 17);
      assert.equal(operationId, succeededOperation.id);
      calls.push("persist");
      return authorizedProfile;
    },
    onSaved: (saved) => {
      assert.equal(saved, authorizedProfile);
      calls.push("show-profile");
    },
    onSuccess: () => calls.push("success"),
    onFailure: () => assert.fail("unexpected failure"),
  });
  assert.equal(completed, true);
  assert.deepEqual(calls, ["succeeded", "persist", "show-profile", "success"]);
});

test("failed persistence leaves the existing profile in place and reports completion failure", async () => {
  const completed = await pollProviderAuthOperation({
    getOperation: async () => succeededOperation,
    setOperation: () => {},
    clearCountdown: () => {},
    profileId: 17,
    takeResult: async () => { throw new Error("save failed"); },
    onSaved: () => assert.fail("credential was not saved"),
    onSuccess: () => assert.fail("credential was not saved"),
    onFailure: (operation) => assert.equal(operation, succeededOperation),
  });
  assert.equal(completed, false);
});

test("transient auth-status read failure re-arms polling without reporting success", async () => {
  const calls: string[] = [];

  const completed = await pollProviderAuthOperation({
    getOperation: async () => { throw new Error("temporary network error"); },
    setOperation: () => calls.push("status"),
    profileId: 17,
    takeResult: async () => { calls.push("persist"); return authorizedProfile; },
    onSaved: () => calls.push("show-profile"),
    clearCountdown: () => calls.push("clear-countdown"),
    onSuccess: () => calls.push("success"),
    onFailure: (operation) => calls.push(operation === null ? "retry" : "completion-failed"),
  });

  assert.equal(completed, false);
  assert.deepEqual(calls, ["retry"]);
});

test("a failed auth operation updates its status without persisting credentials or reporting success", async () => {
  const calls: string[] = [];
  const failedOperation = { ...succeededOperation, status: "failed" as const, result_available: false };

  const completed = await pollProviderAuthOperation({
    getOperation: async () => failedOperation,
    setOperation: (operation) => calls.push(`status:${operation.status}`),
    profileId: 17,
    takeResult: async () => { calls.push("persist"); return authorizedProfile; },
    onSaved: () => calls.push("show-profile"),
    clearCountdown: () => calls.push("clear-countdown"),
    onSuccess: () => calls.push("success"),
    onFailure: () => calls.push("failure"),
  });

  assert.equal(completed, true);
  assert.deepEqual(calls, ["status:failed"]);
});
