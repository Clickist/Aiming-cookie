import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import {
  analyzeKovaakRun,
  activateKnowledgePack,
  completeOnboarding,
  createProviderProfile,
  discoverCustomProviderModels,
  deleteKovaaKConnection,
  getKovaaKConnection,
  getKovaaKLocalDirectories,
  getKovaaKScores,
  getKnowledgePacks,
  getProductReadiness,
  getCurrentTraining,
  getAnalysisFamilyData,
  getAnalysisVideoBlob,
  getCoachSession,
  createCoachAgentRun,
  createIntroSession,
  followUpCoachAgentRun,
  steerCoachAgentRun,
  getSession,
  getIntroSession,
  importKnowledgePack,
  KnowledgePackImportError,
  listCoachSessions,
  listCustomProviderModels,
  listSessions,
  refreshKovaaKConnection,
  retrySession,
  saveKovaaKConnection,
  saveKovaaKLocalDirectories,
  switchProviderModel,
  syncKovaaKScores,
  uninstallKnowledgePack,
} from "./api";
import {
  getManagedVideoUrl,
  openKovaakScenario,
  resetDesktopRuntimeConnection,
} from "./desktop";
import { setLocale, translate } from "./i18n/core";

const originalFetch = globalThis.fetch;
const originalWindow = Reflect.get(globalThis, "window");
const originalIsTauri = Reflect.get(globalThis, "isTauri");

function restoreGlobal(name: "window" | "isTauri", value: unknown): void {
  if (value === undefined) {
    Reflect.deleteProperty(globalThis, name);
  } else {
    Reflect.set(globalThis, name, value);
  }
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  resetDesktopRuntimeConnection();
  restoreGlobal("window", originalWindow);
  restoreGlobal("isTauri", originalIsTauri);
  setLocale("zh-CN");
});

test("desktop API requests include the in-memory launch token by default", async () => {
  const requests: Array<{ input: string; init?: RequestInit }> = [];
  Reflect.set(globalThis, "isTauri", true);
  Reflect.set(globalThis, "window", {
    __TAURI_INTERNALS__: {
      invoke: async (command: string) => {
        assert.equal(command, "desktop_runtime_connection");
        return {
          baseUrl: "http://127.0.0.1:43127",
          token: "test-launch-token",
        };
      },
    },
  });
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ input: String(input), init });
    return new Response(JSON.stringify({ sessions: [] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  await listSessions();

  assert.equal(requests[0]?.input, "http://127.0.0.1:43127/api/sessions");
  const headers = new Headers(requests[0]?.init?.headers);
  assert.equal(headers.get("X-User-Id"), "desktop-local");
  assert.equal(
    headers.get("X-Aiming-Cookie-Desktop-Token"),
    "test-launch-token",
  );
});

test("browser API requests stay relative and do not add a desktop token", async () => {
  const requests: Array<{ input: string; init?: RequestInit }> = [];
  Reflect.set(globalThis, "isTauri", false);
  Reflect.set(globalThis, "window", {});
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ input: String(input), init });
    return new Response(JSON.stringify({ sessions: [] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  await listSessions();

  assert.equal(requests[0]?.input, "/api/sessions");
  const headers = new Headers(requests[0]?.init?.headers);
  assert.equal(headers.get("X-Aiming-Cookie-Desktop-Token"), null);
});

test("intro-session API uses the sidecar contract without sending a client title", async () => {
  const requests: Array<{ url: string; method: string; body: BodyInit | null | undefined }> = [];
  Reflect.set(globalThis, "isTauri", false);
  Reflect.set(globalThis, "window", {});
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    requests.push({ url: String(input), method, body: init?.body });
    const payload = method === "GET"
      ? { created: false, session_id: null, has_messages: false }
      : { created: true, session_id: 42, run_ref: "agent_run:42", provider_ready: true };
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  const status = await getIntroSession();
  const created = await createIntroSession();

  assert.deepEqual(status, { created: false, session_id: null, has_messages: false });
  assert.deepEqual(created, {
    created: true,
    session_id: 42,
    run_ref: "agent_run:42",
    provider_ready: true,
  });
  assert.deepEqual(requests, [
    { url: "/api/coach/intro-session", method: "GET", body: undefined },
    { url: "/api/coach/intro-session", method: "POST", body: undefined },
  ]);
  assert.equal(Object.hasOwn(created, "title"), false);
});

test("product readiness uses the single bounded guidance bootstrap API", async () => {
  const requests: Array<{ input: string; init?: RequestInit }> = [];
  Reflect.set(globalThis, "isTauri", false);
  Reflect.set(globalThis, "window", {});
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ input: String(input), init });
    return new Response(JSON.stringify({
      schema_version: "product_readiness.v1",
      domains: {},
      capabilities: ["product_readiness.read"],
      blocking_reasons: [],
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;

  const readiness = await getProductReadiness();

  assert.equal(readiness.schema_version, "product_readiness.v1");
  assert.deepEqual(requests.map((request) => request.input), ["/api/product-readiness"]);
  assert.equal(requests[0]?.init?.method, "GET");
});

test("desktop reads retry once with a refreshed Tauri runtime connection", async () => {
  const requests: string[] = [];
  let connectionCalls = 0;
  Reflect.set(globalThis, "isTauri", true);
  Reflect.set(globalThis, "window", {
    __TAURI_INTERNALS__: {
      invoke: async (command: string) => {
        assert.equal(command, "desktop_runtime_connection");
        connectionCalls += 1;
        return connectionCalls === 1
          ? { baseUrl: "http://127.0.0.1:43127", token: "stale-token" }
          : { baseUrl: "http://127.0.0.1:43128", token: "fresh-token" };
      },
    },
  });
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    requests.push(url);
    if (url.startsWith("http://127.0.0.1:43127")) throw new TypeError("fetch failed");
    return new Response(JSON.stringify({ sessions: [] }), { status: 200 });
  }) as typeof fetch;

  await listSessions();

  assert.deepEqual(requests, [
    "http://127.0.0.1:43127/api/sessions",
    "http://127.0.0.1:43128/api/sessions",
  ]);
  assert.equal(connectionCalls, 2);
});

test("desktop writes are not replayed but release the stale connection for the next request", async () => {
  const requests: string[] = [];
  let connectionCalls = 0;
  Reflect.set(globalThis, "isTauri", true);
  Reflect.set(globalThis, "window", {
    __TAURI_INTERNALS__: {
      invoke: async () => {
        connectionCalls += 1;
        return connectionCalls === 1
          ? { baseUrl: "http://127.0.0.1:43127", token: "stale-token" }
          : { baseUrl: "http://127.0.0.1:43128", token: "fresh-token" };
      },
    },
  });
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    requests.push(url);
    if (url.startsWith("http://127.0.0.1:43127")) throw new TypeError("fetch failed");
    return new Response(JSON.stringify({ sessions: [] }), { status: 200 });
  }) as typeof fetch;

  await assert.rejects(completeOnboarding("connected"), /temporarily unavailable/i);
  await listSessions();

  assert.deepEqual(requests, [
    "http://127.0.0.1:43127/api/product-state/onboarding",
    "http://127.0.0.1:43128/api/sessions",
  ]);
  assert.equal(connectionCalls, 2);
});

test("desktop sidecar requests retry once after Tauri publishes a replacement URL", async () => {
  const requests: string[] = [];
  let connectionCalls = 0;
  Reflect.set(globalThis, "isTauri", true);
  Reflect.set(globalThis, "window", {
    __TAURI_INTERNALS__: {
      invoke: async (command: string) => {
        assert.equal(command, "desktop_runtime_connection");
        connectionCalls += 1;
        return connectionCalls === 1
          ? { baseUrl: "http://127.0.0.1:43127", sidecarUrl: "http://127.0.0.1:43128", token: "stale-token" }
          : { baseUrl: "http://127.0.0.1:43129", sidecarUrl: "http://127.0.0.1:43130", token: "fresh-token" };
      },
    },
  });
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    requests.push(url);
    if (url.startsWith("http://127.0.0.1:43128")) throw new TypeError("fetch failed");
    return new Response(JSON.stringify({ sessions: [] }), { status: 200 });
  }) as typeof fetch;

  await listCoachSessions();

  assert.deepEqual(requests, [
    "http://127.0.0.1:43128/v1/sessions",
    "http://127.0.0.1:43130/v1/sessions",
  ]);
  assert.equal(connectionCalls, 2);
});

test("desktop sidecar writes are not replayed after a transport failure", async () => {
  const requests: string[] = [];
  let connectionCalls = 0;
  Reflect.set(globalThis, "isTauri", true);
  Reflect.set(globalThis, "window", {
    __TAURI_INTERNALS__: {
      invoke: async () => {
        connectionCalls += 1;
        return connectionCalls === 1
          ? { baseUrl: "http://127.0.0.1:43127", sidecarUrl: "http://127.0.0.1:43128", token: "stale-token" }
          : { baseUrl: "http://127.0.0.1:43129", sidecarUrl: "http://127.0.0.1:43130", token: "fresh-token" };
      },
    },
  });
  globalThis.fetch = (async (input: string | URL | Request) => {
    requests.push(String(input));
    throw new TypeError("fetch failed");
  }) as typeof fetch;

  await assert.rejects(createCoachAgentRun("test"), /temporarily unavailable/i);

  assert.deepEqual(requests, ["http://127.0.0.1:43128/v1/agent-runs"]);
  assert.equal(connectionCalls, 1);
});

test("desktop sidecar requests do not replay against an unchanged URL", async () => {
  const requests: string[] = [];
  let connectionCalls = 0;
  Reflect.set(globalThis, "isTauri", true);
  Reflect.set(globalThis, "window", {
    __TAURI_INTERNALS__: {
      invoke: async () => {
        connectionCalls += 1;
        return connectionCalls < 3
          ? { baseUrl: "http://127.0.0.1:43127", sidecarUrl: "http://127.0.0.1:43128", token: `token-${connectionCalls}` }
          : { baseUrl: "http://127.0.0.1:43129", sidecarUrl: "http://127.0.0.1:43130", token: "fresh-token" };
      },
    },
  });
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    requests.push(url);
    if (url.startsWith("http://127.0.0.1:43128")) throw new TypeError("fetch failed");
    return new Response(JSON.stringify({ sessions: [] }), { status: 200 });
  }) as typeof fetch;

  await assert.rejects(listCoachSessions(), /temporarily unavailable/i);
  await listCoachSessions();

  assert.deepEqual(requests, [
    "http://127.0.0.1:43128/v1/sessions",
    "http://127.0.0.1:43130/v1/sessions",
  ]);
  assert.equal(connectionCalls, 3);
});

test("desktop sidecar requests preserve AbortError without refreshing the connection", async () => {
  let connectionCalls = 0;
  Reflect.set(globalThis, "isTauri", true);
  Reflect.set(globalThis, "window", {
    __TAURI_INTERNALS__: {
      invoke: async () => {
        connectionCalls += 1;
        return { baseUrl: "http://127.0.0.1:43127", sidecarUrl: "http://127.0.0.1:43128", token: "test-token" };
      },
    },
  });
  const aborted = new DOMException("The operation was aborted", "AbortError");
  globalThis.fetch = (async () => { throw aborted; }) as typeof fetch;

  await assert.rejects(listCoachSessions(), (error: unknown) => error === aborted);
  assert.equal(connectionCalls, 1);
});

test("browser video bytes use the owner-scoped API fetch instead of a bare media URL", async () => {
  const requests: Array<{ input: string; init?: RequestInit }> = [];
  Reflect.set(globalThis, "isTauri", false);
  Reflect.set(globalThis, "window", {});
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ input: String(input), init });
    return new Response(new Uint8Array([0, 1, 2]), {
      status: 200,
      headers: { "Content-Type": "video/mp4" },
    });
  }) as typeof fetch;

  const video = await getAnalysisVideoBlob(42);

  assert.equal(requests[0]?.input, "/api/sessions/42/video");
  assert.equal(requests[0]?.init?.method, "GET");
  assert.equal(new Headers(requests[0]?.init?.headers).get("X-User-Id"), "dev");
  assert.equal(video.type, "video/mp4");
  assert.equal(video.size, 3);
});

test("Coach session adapters forward the selected session identity", async () => {
  const requests: Array<{ input: string; init?: RequestInit }> = [];
  Reflect.set(globalThis, "isTauri", false);
  Reflect.set(globalThis, "window", {});
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ input: String(input), init });
    return new Response(JSON.stringify({}), { status: 200 });
  }) as typeof fetch;

  await getCoachSession(17);
  await createCoachAgentRun("先看稳定性", { sessionId: 17 });

  assert.equal(requests[0]?.input, "/api/coach/sessions/17");
  assert.deepEqual(JSON.parse(String(requests[1]?.init?.body)), {
    schema_version: "coach_agent_run_request.v1",
    content: "先看稳定性",
    session_id: 17,
  });
});

test("Coach action adapter preserves numeric history identity and its user message", async () => {
  let requestBody: unknown;
  Reflect.set(globalThis, "isTauri", false);
  Reflect.set(globalThis, "window", {});
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    requestBody = JSON.parse(String(init?.body));
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  const action = {
    schema_version: "coach_ui_action.v1" as const,
    interaction_id: "click:42",
    message_id: 42,
    segment_id: "seg:1",
    kind: "to_assistant" as const,
    message: "继续看这组",
  };
  await createCoachAgentRun(action.message, { sessionId: 17, uiAction: action });
  assert.deepEqual(requestBody, {
    schema_version: "coach_agent_run_request.v1", content: action.message,
    session_id: 17, ui_action: action,
  });
});

test("Composer steer adapters forward queue requests to the sidecar queue verbs", async () => {
  const requests: Array<{ input: string; init?: RequestInit }> = [];
  Reflect.set(globalThis, "isTauri", false);
  Reflect.set(globalThis, "window", {});
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ input: String(input), init });
    const kind = String(input).endsWith("/follow-up") ? "follow_up" : "steer";
    return new Response(JSON.stringify({
      schema_version: "coach_agent_run_steer.v1",
      run_ref: "agent_run:r1",
      kind,
      queued: true,
    }), { status: 200 });
  }) as typeof fetch;

  const steered = await steerCoachAgentRun("agent_run:r1", "转向：重点讲准度", { drainMode: "all" });
  const followUp = await followUpCoachAgentRun("agent_run:r1", "追问：下一段练什么");

  assert.equal(requests[0]?.input, "/api/coach/agent-runs/agent_run%3Ar1/steer");
  assert.equal(requests[0]?.init?.method, "POST");
  assert.deepEqual(JSON.parse(String(requests[0]?.init?.body)), {
    drain_mode: "all",
    text: "转向：重点讲准度",
  });
  assert.equal(requests[1]?.input, "/api/coach/agent-runs/agent_run%3Ar1/follow-up");
  assert.deepEqual(JSON.parse(String(requests[1]?.init?.body)), {
    text: "追问：下一段练什么",
  });
  assert.deepEqual(steered, {
    schema_version: "coach_agent_run_steer.v1",
    run_ref: "agent_run:r1",
    kind: "steer",
    queued: true,
  });
  assert.deepEqual(followUp, {
    schema_version: "coach_agent_run_steer.v1",
    run_ref: "agent_run:r1",
    kind: "follow_up",
    queued: true,
  });
});

test("browser API requests carry the current locale in X-Locale", async () => {
  const requests: Array<{ input: string; init?: RequestInit }> = [];
  Reflect.set(globalThis, "isTauri", false);
  Reflect.set(globalThis, "window", {});
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ input: String(input), init });
    return new Response(JSON.stringify({ sessions: [] }), { status: 200 });
  }) as typeof fetch;

  setLocale("en-US");
  await listSessions();

  assert.equal(new Headers(requests[0]?.init?.headers).get("X-Locale"), "en-US");

  setLocale("zh-CN");
  await listSessions();
  assert.equal(new Headers(requests[1]?.init?.headers).get("X-Locale"), "zh-CN");
});

test("sidecar API requests carry the current locale in X-Locale", async () => {
  const requests: Array<{ input: string; init?: RequestInit }> = [];
  Reflect.set(globalThis, "isTauri", true);
  Reflect.set(globalThis, "window", {
    __TAURI_INTERNALS__: {
      invoke: async () => ({
        baseUrl: "http://127.0.0.1:43127",
        sidecarUrl: "http://127.0.0.1:43128",
        token: "test-launch-token",
      }),
    },
  });
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ input: String(input), init });
    return new Response(JSON.stringify({ sessions: [] }), { status: 200 });
  }) as typeof fetch;

  setLocale("en-US");
  await listCoachSessions();

  assert.equal(requests[0]?.input, "http://127.0.0.1:43128/v1/sessions");
  assert.equal(new Headers(requests[0]?.init?.headers).get("X-Locale"), "en-US");
});

test("coded API errors localize through the dictionary with args interpolation", async () => {
  Reflect.set(globalThis, "isTauri", true);
  Reflect.set(globalThis, "window", {
    __TAURI_INTERNALS__: {
      invoke: async () => ({
        baseUrl: "http://127.0.0.1:43128",
        token: "test-launch-token",
      }),
    },
  });
  globalThis.fetch = (async () => new Response(JSON.stringify({
    detail: {
      code: "upload.video.path_ext_unsupported",
      message: "视频 扩展名不支持（仅 .mp4）",
      args: { allowed: ".mp4" },
    },
  }), { status: 400, headers: { "Content-Type": "application/json" } })) as typeof fetch;

  setLocale("en-US");
  await assert.rejects(
    () => analyzeKovaakRun(42, {}, { idempotencyKey: "error-args-key" }),
    (error: unknown) => error instanceof Error
      && error.name === "ApiError_400"
      && error.message === translate("en-US", "api.error.upload.video.pathExtUnsupported", { allowed: ".mp4" })
      && error.message.includes(".mp4"),
  );
});

test("coded API errors localize to zh by default and fall back to the message for unknown codes", async () => {
  Reflect.set(globalThis, "isTauri", false);
  Reflect.set(globalThis, "window", {});
  let body: Record<string, unknown> = {
    detail: { code: "session.not_found", message: "session 不存在" },
  };
  globalThis.fetch = (async () => new Response(JSON.stringify(body), {
    status: 404,
    headers: { "Content-Type": "application/json" },
  })) as typeof fetch;

  await assert.rejects(
    () => getSession(999),
    (error: unknown) => error instanceof Error && error.message === "session 不存在",
  );

  body = { detail: { code: "totally_unknown_code", message: "后端原文兜底" } };
  await assert.rejects(
    () => getSession(999),
    (error: unknown) => error instanceof Error && error.message === "后端原文兜底",
  );
});

test("structured API errors expose the server message instead of object coercion", async () => {
  Reflect.set(globalThis, "isTauri", false);
  Reflect.set(globalThis, "window", {});
  globalThis.fetch = (async () => new Response(JSON.stringify({
    detail: { code: "provider_unconfigured", message: "Coach Provider is not configured" },
  }), {
    status: 503,
    headers: { "Content-Type": "application/json" },
  })) as typeof fetch;

  await assert.rejects(
    () => createCoachAgentRun("test"),
    (error: unknown) => error instanceof Error
      && error.name === "ApiError_503"
      && error.message === "Coach Provider is not configured",
  );
});

test("custom Provider model discovery submits URL and key once without retaining either", async () => {
  const requests: Array<{ input: string; init?: RequestInit }> = [];
  Reflect.set(globalThis, "isTauri", false);
  Reflect.set(globalThis, "window", {});
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ input: String(input), init });
    return new Response(JSON.stringify({ models: [{
      model_id: "provider-model-a",
      context_window: 32768,
      max_tokens: 4096,
    }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  const models = await listCustomProviderModels({
    protocol: "openai-completions",
    base_url: "https://provider.example/v1",
    api_key: "request-only-secret",
  });

  assert.deepEqual(models.models, [{
    model_id: "provider-model-a",
    context_window: 32768,
    max_tokens: 4096,
  }]);
  assert.equal(requests[0]?.input, "/api/coach/provider-profiles/custom/models");
  assert.equal(requests[0]?.init?.method, "POST");
  assert.deepEqual(JSON.parse(String(requests[0]?.init?.body)), {
    protocol: "openai-completions",
    base_url: "https://provider.example/v1",
    api_key: "request-only-secret",
  });
});

test("custom Provider discovery probes both protocols and selects the successful model list", async () => {
  const requests: Array<{ protocol: string; apiKey: string }> = [];
  Reflect.set(globalThis, "isTauri", false);
  Reflect.set(globalThis, "window", {});
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { protocol: string; api_key: string };
    requests.push({ protocol: body.protocol, apiKey: body.api_key });
    if (body.protocol === "openai-completions") {
      return new Response(JSON.stringify({ detail: "not supported" }), { status: 502 });
    }
    return new Response(JSON.stringify({ models: [{
      model_id: "claude-custom",
      context_window: 200000,
      max_tokens: 8192,
    }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  const discovered = await discoverCustomProviderModels({
    base_url: "https://provider.example",
    api_key: "request-only-secret",
  });

  assert.equal(discovered.protocol, "anthropic-messages");
  assert.deepEqual(discovered.models, [{
    model_id: "claude-custom",
    context_window: 200000,
    max_tokens: 8192,
  }]);
  assert.deepEqual(requests.map((request) => request.protocol).sort(), ["anthropic-messages", "openai-completions"]);
  assert.ok(requests.every((request) => request.apiKey === "request-only-secret"));
});

test("custom Provider discovery fails only when both protocols fail", async () => {
  Reflect.set(globalThis, "isTauri", false);
  Reflect.set(globalThis, "window", {});
  globalThis.fetch = (async () => new Response(JSON.stringify({ detail: "unavailable" }), { status: 502 })) as typeof fetch;

  await assert.rejects(
    discoverCustomProviderModels({ base_url: "https://provider.example", api_key: "request-only-secret" }),
    /protocol discovery failed/,
  );
});

test("analysis write requests forward their stable idempotency keys", async () => {
  const requests: Array<{ input: string; init?: RequestInit }> = [];
  Reflect.set(globalThis, "isTauri", true);
  Reflect.set(globalThis, "window", {
    __TAURI_INTERNALS__: {
      invoke: async () => ({
        baseUrl: "http://127.0.0.1:43127",
        token: "test-launch-token",
      }),
    },
  });
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ input: String(input), init });
    return new Response(JSON.stringify({ session_id: 11, id: 11 }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  await analyzeKovaakRun(
    7,
    { allow_parallel: true },
    { idempotencyKey: "analyze-key" },
  );
  await retrySession(11, { idempotencyKey: "retry-key" });

  assert.equal(
    new Headers(requests[0]?.init?.headers).get("Idempotency-Key"),
    "analyze-key",
  );
  assert.deepEqual(JSON.parse(String(requests[0]?.init?.body)), {
    allow_parallel: true,
  });
  assert.equal(
    new Headers(requests[1]?.init?.headers).get("Idempotency-Key"),
    "retry-key",
  );
});

test("KovaaK directory adapters are desktop-token protected and return path-free status", async () => {
  const requests: Array<{ input: string; init?: RequestInit }> = [];
  Reflect.set(globalThis, "isTauri", true);
  Reflect.set(globalThis, "window", {
    __TAURI_INTERNALS__: {
      invoke: async () => ({ baseUrl: "http://127.0.0.1:43127", token: "directory-token" }),
    },
  });
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ input: String(input), init });
    return new Response(JSON.stringify({
      schema_version: "kovaak_local_directories.v1",
      stats: { path: null, source: "automatic", matching_file_count: 0, matching_files: "no_matching_files" },
      performance: { path: null, source: "automatic", matching_file_count: 0, matching_files: "no_matching_files" },
      activation: "not_requested",
      watcher_status: "not_exporting",
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;

  const initial = await getKovaaKLocalDirectories();
  const saved = await saveKovaaKLocalDirectories({
    stats_dir: "C:\\Users\\player\\KovaaK\\stats",
    performance_dir: "C:\\Users\\player\\KovaaK\\performances",
  });

  assert.equal(initial.stats.source, "automatic");
  assert.equal(initial.watcher_status, "not_exporting");
  assert.equal(saved.activation, "not_requested");
  assert.deepEqual(requests.map(({ input, init }) => ({ input, method: init?.method })), [
    { input: "http://127.0.0.1:43127/api/kovaak-local-directories", method: "GET" },
    { input: "http://127.0.0.1:43127/api/kovaak-local-directories", method: "PUT" },
  ]);
  assert.equal(new Headers(requests[0]?.init?.headers).get("X-Aiming-Cookie-Desktop-Token"), "directory-token");
  assert.deepEqual(JSON.parse(String(requests[1]?.init?.body)), {
    stats_dir: "C:\\Users\\player\\KovaaK\\stats",
    performance_dir: "C:\\Users\\player\\KovaaK\\performances",
  });
});

test("KovaaK scores API helper reads the neutral identity-free contract", async () => {
  const requests: Array<{ input: string; init?: RequestInit }> = [];
  Reflect.set(globalThis, "isTauri", false);
  Reflect.set(globalThis, "window", {});
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ input: String(input), init });
    return new Response(JSON.stringify({
      schema_version: "kovaak_scores.v1",
      availability: "unavailable",
      observed_at: null,
      stages: [],
      items: [],
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;

  const scores = await getKovaaKScores();

  assert.equal(requests[0]?.input, "/api/kovaak-scores");
  assert.equal(scores.availability, "unavailable");
  assert.equal(scores.observed_at, null);
});

test("current training API helper reads the bounded read-only projection", async () => {
  const requests: Array<{ input: string; init?: RequestInit }> = [];
  Reflect.set(globalThis, "isTauri", false);
  Reflect.set(globalThis, "window", {});
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ input: String(input), init });
    return new Response(JSON.stringify({
      schema_version: "current_training.v1",
      availability: "unavailable",
      reason: "no_current_plan",
      plan_status: null,
      total_item_count: 0,
      visible_item_count: 0,
      limitations: [],
      items: [],
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;

  const training = await getCurrentTraining();

  assert.equal(requests[0]?.input, "/api/current-training");
  assert.equal(requests[0]?.init?.method, "GET");
  assert.equal(training.schema_version, "current_training.v1");
  assert.equal(training.reason, "no_current_plan");
  assert.deepEqual(training.items, []);
});

test("analysis family data helper preserves pagination and unavailable semantics", async () => {
  const requests: Array<{ input: string; init?: RequestInit }> = [];
  Reflect.set(globalThis, "isTauri", false);
  Reflect.set(globalThis, "window", {});
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ input: String(input), init });
    return new Response(JSON.stringify({
      schema_version: "frontend_analysis_family_data.v1",
      analysis_ref: "analysis:42",
      family: "flicking",
      availability: "unavailable",
      reason: "family_detail_requires_input_native_flicking",
      limitations: [],
      total_count: 0,
      next_offset: null,
      rows: [],
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;

  const detail = await getAnalysisFamilyData(42, { limit: 25, offset: 50 });

  assert.equal(requests[0]?.input, "/api/sessions/42/analysis-data/family?limit=25&offset=50");
  assert.equal(requests[0]?.init?.method, "GET");
  assert.equal(detail.schema_version, "frontend_analysis_family_data.v1");
  assert.equal(detail.family, "flicking");
  assert.equal(detail.reason, "family_detail_requires_input_native_flicking");
});

test("KovaaK score sync helper forwards the stable input contract", async () => {
  const requests: Array<{ input: string; init?: RequestInit }> = [];
  Reflect.set(globalThis, "isTauri", false);
  Reflect.set(globalThis, "window", {});
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ input: String(input), init });
    return new Response(JSON.stringify({
      schema_version: "kovaak_benchmark_sync_result.v1",
      imported_score_count: 78,
      difficulty_counts: { easier: 39, medium: 39 },
      observed_at: "2026-07-29T10:15:00Z",
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;

  const result = await syncKovaaKScores({
    schema_version: "kovaak_benchmark_sync_request.v1",
    steam_id: "00000000000000000",
    identity_consent: true,
  });

  assert.equal(requests[0]?.input, "/api/benchmarks/sync/kovaaks");
  assert.deepEqual(JSON.parse(String(requests[0]?.init?.body)), {
    schema_version: "kovaak_benchmark_sync_request.v1",
    steam_id: "00000000000000000",
    identity_consent: true,
  });
  assert.equal(result.imported_score_count, 78);
});

test("KovaaK connection adapters use the identity-free connected-account contract", async () => {
  const requests: Array<{ input: string; init?: RequestInit }> = [];
  Reflect.set(globalThis, "isTauri", false);
  Reflect.set(globalThis, "window", {});
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ input: String(input), init });
    const response = init?.method === "DELETE"
      ? { deleted: true }
      : init?.method === "POST"
        ? {
            schema_version: "kovaak_benchmark_sync_result.v1",
            imported_score_count: 78,
            difficulty_counts: { easier: 39, medium: 39 },
            observed_at: "2026-07-31T10:15:00Z",
          }
        : { connected: init?.method === "PUT" || false };
    return new Response(JSON.stringify(response), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  const initial = await getKovaaKConnection();
  const saved = await saveKovaaKConnection({
    steam_profile: "https://steamcommunity.com/profiles/76561199033719938/",
    identity_consent: true,
  });
  const refreshed = await refreshKovaaKConnection();
  const removed = await deleteKovaaKConnection();

  assert.deepEqual(initial, { connected: false });
  assert.deepEqual(saved, { connected: true });
  assert.equal(refreshed.imported_score_count, 78);
  assert.deepEqual(removed, { deleted: true });
  assert.deepEqual(requests.map(({ input, init }) => ({
    input,
    method: init?.method,
  })), [
    { input: "/api/kovaak-connection", method: "GET" },
    { input: "/api/kovaak-connection", method: "PUT" },
    { input: "/api/kovaak-connection/refresh", method: "POST" },
    { input: "/api/kovaak-connection", method: "DELETE" },
  ]);
  assert.deepEqual(JSON.parse(String(requests[1]?.init?.body)), {
    steam_profile: "https://steamcommunity.com/profiles/76561199033719938/",
    identity_consent: true,
  });
  for (const response of [initial, saved]) {
    assert.equal("steam_id" in response, false);
    assert.equal("steam_profile" in response, false);
  }
});

test("KovaaK connection adapters preserve the API error projection without echoing input", async () => {
  Reflect.set(globalThis, "isTauri", false);
  Reflect.set(globalThis, "window", {});
  globalThis.fetch = (async () => new Response(JSON.stringify({
    detail: "没有识别到有效的 Steam 个人资料链接",
  }), {
    status: 422,
    headers: { "Content-Type": "application/json" },
  })) as typeof fetch;

  await assert.rejects(
    saveKovaaKConnection({
      steam_profile: "not-a-profile",
      identity_consent: true,
    }),
    (error: unknown) => error instanceof Error
      && error.name === "ApiError_422"
      && error.message === "没有识别到有效的 Steam 个人资料链接"
      && !error.message.includes("not-a-profile"),
  );
});

test("desktop managed video URL survives Windows Tauri path encoding", async () => {
  const convertedPaths: string[] = [];
  Reflect.set(globalThis, "isTauri", true);
  Reflect.set(globalThis, "window", {
    __TAURI_INTERNALS__: {
      convertFileSrc: (path: string, protocol: string) => {
        assert.equal(protocol, "aiming-cookie-media");
        convertedPaths.push(path);
        return `http://${protocol}.localhost/${encodeURIComponent(path)}`;
      },
    },
  });

  const url = await getManagedVideoUrl(42);

  assert.deepEqual(convertedPaths, [""]);
  assert.equal(url, "http://aiming-cookie-media.localhost/analysis/42");
  assert.doesNotMatch(url ?? "", /%2F/i);
  assert.doesNotMatch(url ?? "", /Users|AppData|sessions|\\/);
});

test("KovaaK scenario launch forwards the local scenario name", async () => {
  const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
  Reflect.set(globalThis, "isTauri", true);
  Reflect.set(globalThis, "window", {
    __TAURI_INTERNALS__: {
      invoke: async (command: string, args?: Record<string, unknown>) => {
        calls.push({ command, args });
        return {
          status: "scenario_dispatched",
          scenario_name: "1wall 6targets small",
          display_name: "1wall 6targets small",
          message: "已请求打开 KovaaK，请确认目标场景已加载",
        };
      },
    },
  });

  const result = await openKovaakScenario("1wall 6targets small");

  assert.equal(result.status, "scenario_dispatched");
  assert.deepEqual(calls, [{
    command: "scenario_open",
    args: { scenarioName: "1wall 6targets small" },
  }]);
});

test("KovaaK scenario launch reports the browser limitation without invoking Tauri", async () => {
  Reflect.set(globalThis, "isTauri", false);
  Reflect.set(globalThis, "window", {});

  const result = await openKovaakScenario("1wall 6targets small");

  assert.equal(result.status, "desktop_unavailable");
  assert.equal(result.message, translate("zh-CN", "desktop.kovaak.webPreviewBlocked"));
});

test("KovaaK scenario launch rejects arbitrary text before reaching the desktop bridge", async () => {
  let invoked = false;
  Reflect.set(globalThis, "isTauri", true);
  Reflect.set(globalThis, "window", {
    __TAURI_INTERNALS__: {
      invoke: async () => {
        invoked = true;
        return {};
      },
    },
  });

  const result = await openKovaakScenario("steam://run/824270/?name=untrusted\u0000");

  assert.equal(result.status, "scenario_unmapped");
  assert.equal(invoked, false);
});

test("onboarding completion persists an explicit completion kind", async () => {
  const requests: Array<{ input: string; init?: RequestInit }> = [];
  Reflect.set(globalThis, "isTauri", true);
  Reflect.set(globalThis, "window", {
    __TAURI_INTERNALS__: {
      invoke: async () => ({ baseUrl: "http://127.0.0.1:43129", token: "onboarding-token" }),
    },
  });
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ input: String(input), init });
    return new Response(JSON.stringify({
      schema_version: "product_state.v1",
      availability: "available",
      onboarding_completed: true,
      onboarding_completion_kind: "connected",
      has_pending_runs: false,
      has_runs: false,
      has_analyses: false,
      error: null,
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;

  await completeOnboarding("connected");

  assert.equal(requests[0]?.input, "http://127.0.0.1:43129/api/product-state/onboarding");
  assert.deepEqual(JSON.parse(String(requests[0]?.init?.body)), {
    completed: true,
    completion_kind: "connected",
  });
});

test("provider credential is write-only and is not copied into browser storage", async () => {
  const requests: Array<{ input: string; init?: RequestInit }> = [];
  Reflect.set(globalThis, "isTauri", false);
  Reflect.set(globalThis, "window", {});
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ input: String(input), init });
    return new Response(JSON.stringify({
      id: 2,
      name: "OpenAI",
      provider_id: "openai",
      kind: "builtin",
      base_url: null,
      model_id: "gpt-test",
      is_default: true,
      configured: true,
      credential_configured: true,
      has_api_key: true,
      status: "ready",
      created_at: "2026-07-25T00:00:00Z",
      updated_at: "2026-07-25T00:00:00Z",
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;

  const created = await createProviderProfile({
    name: "OpenAI",
    provider_id: "openai",
    kind: "builtin",
    model_id: "gpt-test",
    api_key: "write-only-secret",
    is_default: true,
  });

  assert.equal(created.has_api_key, true);
  assert.equal("api_key" in created, false);
  assert.equal(requests[0]?.input, "/api/coach/provider-profiles");
});

test("switchProviderModel posts the model switch to the sidecar and returns the resolved model", async () => {
  const requests: Array<{ input: string; init?: RequestInit }> = [];
  Reflect.set(globalThis, "isTauri", true);
  Reflect.set(globalThis, "window", {
    __TAURI_INTERNALS__: {
      invoke: async (command: string) => {
        assert.equal(command, "desktop_runtime_connection");
        return {
          baseUrl: "http://127.0.0.1:43127",
          sidecarUrl: "http://127.0.0.1:43128",
          token: "test-launch-token",
        };
      },
    },
  });
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ input: String(input), init });
    return new Response(JSON.stringify({
      schema_version: "coach_provider_profile_status.v1",
      ok: true,
      status: "ready",
      profile: { kind: "builtin", provider_id: "opencode-go", model_id: "deepseek-v4-pro" },
      model: { model_id: "deepseek-v4-pro", model_name: "DeepSeek V4 Pro", api: "deepseek", provider_id: "opencode-go", base_url: "https://api.example", reasoning: true, input: ["text"], context_window: 131072, max_tokens: 8192 },
      credential_source: "runtime_profile",
      error: null,
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;

  const status = await switchProviderModel("deepseek-v4-pro");

  assert.equal(requests[0]?.input, "http://127.0.0.1:43128/v1/provider-profiles/model");
  assert.equal(requests[0]?.init?.method, "POST");
  assert.deepEqual(JSON.parse(String(requests[0]?.init?.body)), {
    schema_version: "coach_provider_model_switch.v1",
    model_id: "deepseek-v4-pro",
  });
  assert.equal(status.model?.model_id, "deepseek-v4-pro");
  assert.equal(status.model?.model_name, "DeepSeek V4 Pro");
});

test("switchProviderModel rewrites to the coach fallback path in browser sessions", async () => {
  const requests: Array<{ input: string; init?: RequestInit }> = [];
  Reflect.set(globalThis, "isTauri", false);
  Reflect.set(globalThis, "window", {});
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ input: String(input), init });
    return new Response(JSON.stringify({
      schema_version: "coach_provider_profile_status.v1",
      ok: true,
      status: "ready",
      profile: null,
      model: { model_id: "deepseek-v4-pro", model_name: "DeepSeek V4 Pro", api: "deepseek", provider_id: "opencode-go", base_url: "https://api.example", reasoning: true, input: ["text"], context_window: 131072, max_tokens: 8192 },
      credential_source: null,
      error: null,
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;

  await switchProviderModel("deepseek-v4-pro");

  assert.equal(requests[0]?.input, "/api/coach/provider-profiles/model");
  assert.equal(requests[0]?.init?.method, "POST");
});

test("switchProviderModel surfaces the sidecar rejection detail", async () => {
  Reflect.set(globalThis, "isTauri", false);
  Reflect.set(globalThis, "window", {});
  globalThis.fetch = (async () => new Response(JSON.stringify({ detail: "所选模型不可用，请选择当前 Provider 目录中的模型" }), { status: 400 })) as typeof fetch;

  await assert.rejects(
    switchProviderModel("not-a-real-model"),
    /所选模型不可用/,
  );
});

test("knowledge pack helpers follow the desktop-token list contract", async () => {
  const requests: Array<{ input: string; init?: RequestInit }> = [];
  Reflect.set(globalThis, "isTauri", true);
  Reflect.set(globalThis, "window", {
    __TAURI_INTERNALS__: {
      invoke: async () => ({ baseUrl: "http://127.0.0.1:43127", token: "kb-token" }),
    },
  });
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ input: String(input), init });
    return new Response(JSON.stringify({
      active: "com.community.aim-precision",
      packs: [{
        pack_id: "com.community.aim-precision",
        display_name: "Aiming 社区精进包",
        author: "Cookie 社区 · Kirk",
        pack_version: "1.4.2",
        homepage: null,
        installed_at: "2026-09-18T12:00:00Z",
        has_mapping: true,
        valid: true,
      }],
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;

  const listing = await getKnowledgePacks();
  await activateKnowledgePack("official");
  await uninstallKnowledgePack("com.community.aim-precision");

  assert.equal(requests[0]?.input, "http://127.0.0.1:43127/api/knowledge-packs");
  assert.equal(new Headers(requests[0]?.init?.headers).get("X-Aiming-Cookie-Desktop-Token"), "kb-token");
  assert.equal(listing.active, "com.community.aim-precision");
  assert.equal(listing.packs[0]?.has_mapping, true);
  assert.equal(listing.packs[0]?.valid, true);
  assert.equal(requests[1]?.input, "http://127.0.0.1:43127/api/knowledge-packs/activate");
  assert.equal(requests[1]?.init?.method, "POST");
  assert.deepEqual(JSON.parse(String(requests[1]?.init?.body)), { active: "official" });
  assert.equal(requests[2]?.input, "http://127.0.0.1:43127/api/knowledge-packs/com.community.aim-precision");
  assert.equal(requests[2]?.init?.method, "DELETE");
});

test("knowledge pack import posts the picker path and surfaces structured rejection details", async () => {
  const requests: Array<{ input: string; init?: RequestInit }> = [];
  Reflect.set(globalThis, "isTauri", true);
  Reflect.set(globalThis, "window", {
    __TAURI_INTERNALS__: {
      invoke: async () => ({ baseUrl: "http://127.0.0.1:43127", token: "kb-token" }),
    },
  });
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ input: String(input), init });
    if (String(input).endsWith("/import")) {
      const body = JSON.parse(String(init?.body)) as { source_path: string };
      if (body.source_path.includes("broken-kb")) {
        return new Response(JSON.stringify({
          error_code: "knowledge_pack_rejected",
          details: ["registry.json: signal \"recoil control\" 不在官方词汇表内"],
        }), { status: 422, headers: { "Content-Type": "application/json" } });
      }
    }
    return new Response(JSON.stringify({
      pack_id: "com.example.aiming",
      pack_version: "1.0.0",
      warnings: [],
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;

  const imported = await importKnowledgePack("D:\\Packs\\aiming-kb");

  assert.equal(requests[0]?.init?.method, "POST");
  assert.deepEqual(JSON.parse(String(requests[0]?.init?.body)), { source_path: "D:\\Packs\\aiming-kb" });
  assert.equal(imported.pack_id, "com.example.aiming");

  await assert.rejects(
    importKnowledgePack("D:\\Packs\\broken-kb"),
    (error: unknown) => error instanceof KnowledgePackImportError
      && error.errorCode === "knowledge_pack_rejected"
      && error.details.length === 1
      && error.details[0] === "registry.json: signal \"recoil control\" 不在官方词汇表内",
  );
});

test("presentErrorV1Message maps error.v1 codes to dictionary copy with message fallback", async () => {
  const { presentErrorV1Message } = await import("../lib/api");
  setLocale("en-US");
  try {
    assert.equal(
      presentErrorV1Message({ code: "source_unavailable", message: "分析输入源已不可用或已变更，请重新提交分析。" }),
      translate("en-US", "api.error.sourceUnavailable"),
    );
    assert.equal(
      presentErrorV1Message({ code: "local_storage_busy", message: "raw backend copy" }),
      translate("en-US", "api.error.localStorageBusy"),
    );
    assert.equal(
      presentErrorV1Message({ code: "provider_insufficient_balance", message: "HTTP 402 Insufficient Balance" }),
      translate("en-US", "api.error.providerInsufficientBalance"),
    );
    assert.equal(
      presentErrorV1Message({ code: "unmapped_code", message: "raw backend copy" }),
      "raw backend copy",
    );
    assert.equal(presentErrorV1Message({ code: null, message: "plain" }), "plain");
    assert.equal(presentErrorV1Message(null), null);
  } finally {
    setLocale("zh-CN");
  }
});
