import assert from "node:assert/strict";
import { test } from "node:test";

import {
  loadCoachSessionIfCurrent,
  mergeCoachSessionMessages,
  removeOptimisticCoachMessage,
  restoreCoachDraftAfterFailure,
  restoreCoachSelectionAfterFailure,
} from "./coach-session-state";
import type { CoachThreadMessageOut } from "./types";

function message(id: number, role: string, content: string): CoachThreadMessageOut {
  return {
    id,
    role,
    content,
    created_at: "2026-11-26T00:00:00.000Z",
    legacy_session_id: null,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
}

test("a late response from the previous session cannot replace the current session state", async () => {
  let revision = 1;
  let visibleSessionId = 1;
  let visibleMessages = [message(1, "user", "old session")];
  const oldResponse = deferred<{ messages: CoachThreadMessageOut[] }>();

  const staleLoad = loadCoachSessionIfCurrent({
    sessionId: 1,
    revision: 1,
    currentRevision: () => revision,
    signal: new AbortController().signal,
    load: () => oldResponse.promise,
    commit: (detail) => {
      visibleSessionId = 1;
      visibleMessages = detail.messages;
    },
  });

  revision = 2;
  const currentLoad = await loadCoachSessionIfCurrent({
    sessionId: 2,
    revision: 2,
    currentRevision: () => revision,
    signal: new AbortController().signal,
    load: async () => ({ messages: [message(2, "user", "current session")] }),
    commit: (detail) => {
      visibleSessionId = 2;
      visibleMessages = detail.messages;
    },
  });
  assert.equal(currentLoad, true);

  oldResponse.resolve({ messages: [message(3, "user", "late old response")] });
  const staleApplied = await staleLoad;

  assert.equal(staleApplied, false);
  assert.equal(visibleSessionId, 2);
  assert.deepEqual(visibleMessages.map(({ content }) => content), ["current session"]);
});

test("backend messages stay in order and only this session's unpersisted messages follow them", () => {
  const current = [
    message(-1, "user", "another session draft"),
    message(-2, "user", "first send"),
    message(-3, "user", "second send"),
  ];
  const backend = [
    message(10, "user", "first send"),
    message(11, "assistant", "first answer"),
  ];

  const merged = mergeCoachSessionMessages(current, backend, [-2, -3]);

  assert.deepEqual(
    merged.map(({ id, content }) => [id, content]),
    [[10, "first send"], [11, "first answer"], [-3, "second send"]],
  );
});

test("failed optimistic send removes its bubble and restores the sent draft and attachments", () => {
  const optimistic = message(-1, "user", "review this run");
  const quoteSnapshot = [{ id: 7, text: "quoted text" }];
  const refsSnapshot = [{ token: "analysis:7", label: "analysis" }];
  const state = {
    messages: [optimistic],
    draft: "",
    quotes: [] as typeof quoteSnapshot,
    refs: [] as typeof refsSnapshot,
  };

  const rolledBack = {
    messages: removeOptimisticCoachMessage(state.messages, optimistic.id),
    draft: restoreCoachDraftAfterFailure(state.draft, optimistic.content),
    quotes: restoreCoachSelectionAfterFailure(state.quotes, quoteSnapshot),
    refs: restoreCoachSelectionAfterFailure(state.refs, refsSnapshot),
  };

  assert.deepEqual(rolledBack, {
    messages: [],
    draft: "review this run",
    quotes: quoteSnapshot,
    refs: refsSnapshot,
  });
});

test("failed optimistic send preserves newer composer edits and attachments", () => {
  assert.equal(restoreCoachDraftAfterFailure("newer draft", "failed draft"), "newer draft");
  assert.deepEqual(
    restoreCoachSelectionAfterFailure([{ id: 8, text: "new quote" }], [{ id: 7, text: "old quote" }]),
    [{ id: 8, text: "new quote" }],
  );
});
