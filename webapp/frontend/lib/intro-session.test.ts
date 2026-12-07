import assert from "node:assert/strict";
import { test } from "node:test";

import { triggerIntroSession } from "./intro-session";
import type { IntroSessionCreated, IntroSessionStatus } from "./intro-session";


const created = (sessionId: number): IntroSessionCreated => ({
  created: true,
  session_id: sessionId,
  run_ref: `agent_run:${sessionId}`,
  provider_ready: true,
});

const status = (
  value: Partial<IntroSessionStatus> & Pick<IntroSessionStatus, "created" | "session_id">,
): IntroSessionStatus => ({ has_messages: false, ...value });

test("already created with messages: skips POST and reports the existing session id", async () => {
  let createCalls = 0;
  const result = await triggerIntroSession({
    getStatus: async () => status({ created: true, session_id: 12, has_messages: true }),
    create: async () => {
      createCalls += 1;
      return created(99);
    },
  });
  assert.deepEqual(result, { created: false, sessionId: 12 });
  assert.equal(createCalls, 0);
});

test("not created: posts once and reports the created session id", async () => {
  let createCalls = 0;
  const result = await triggerIntroSession({
    getStatus: async () => status({ created: false, session_id: null }),
    create: async () => {
      createCalls += 1;
      return created(7);
    },
  });
  assert.deepEqual(result, { created: true, sessionId: 7 });
  assert.equal(createCalls, 1);
});

test("created flag set but session still empty: re-posts for self-heal without re-announcing creation", async () => {
  let createCalls = 0;
  const result = await triggerIntroSession({
    getStatus: async () => status({ created: true, session_id: 12, has_messages: false }),
    create: async () => {
      createCalls += 1;
      return created(12);
    },
  });
  assert.deepEqual(result, { created: false, sessionId: 12 });
  assert.equal(createCalls, 1);
});

test("created flag set but id missing never guesses a session", async () => {
  const result = await triggerIntroSession({
    getStatus: async () => status({ created: true, session_id: null, has_messages: true }),
    create: async () => created(7),
  });
  assert.deepEqual(result, { created: false, sessionId: null });
});

test("GET failure degrades silently: no POST, error reported through the channel", async () => {
  const errors: unknown[] = [];
  let createCalls = 0;
  const result = await triggerIntroSession({
    getStatus: async () => {
      throw new Error("sidecar down");
    },
    create: async () => {
      createCalls += 1;
      return created(7);
    },
    onError: (error) => errors.push(error),
  });
  assert.equal(result, null);
  assert.equal(createCalls, 0);
  assert.equal(errors.length, 1);
});

test("POST failure or an invalid session id degrades silently", async () => {
  const errors: unknown[] = [];
  const failed = await triggerIntroSession({
    getStatus: async () => status({ created: false, session_id: null }),
    create: async () => {
      throw new Error("boom");
    },
    onError: (error) => errors.push(error),
  });
  assert.equal(failed, null);

  const malformed = await triggerIntroSession({
    getStatus: async () => status({ created: false, session_id: null }),
    create: async () => created(0),
    onError: (error) => errors.push(error),
  });
  assert.equal(malformed, null);
  assert.equal(errors.length, 2);
});
