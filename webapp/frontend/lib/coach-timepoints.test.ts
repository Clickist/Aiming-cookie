import assert from "node:assert/strict";
import { test } from "node:test";

import {
  COACH_TIMEPOINT_DEDUPE_MS,
  COACH_TIMEPOINT_LIMIT,
  normalizeCoachTimestamp,
  projectCoachTimepoints,
  resolveCoachMessageAnalysisRefs,
} from "./coach-timepoints";


test("coach chips reuse the shared @time parser: point/range forms and ms conversion", () => {
  const points = projectCoachTimepoints([
    "回看 @4.8s，看那一甩。",
    "再看 @51.5s。",
    "区间 @38.2-43.7s 这一下。",
  ]);
  assert.deepEqual(
    points.map((point) => point.timeMs),
    [4800, 38200, 51500],
  );
});

test("label takes the nearest Chinese phrase before the @time, truncated to 12 chars", () => {
  const points = projectCoachTimepoints([
    "收尾放慢动作 @4.8s，看那一甩从冲到最后停住。",
    "一二三四五六七八九十甲乙丙丁戊 @8.4s",
  ]);
  assert.equal(points[0]?.label, "收尾放慢动作");
  assert.equal(points[1]?.label, "四五六七八九十甲乙丙丁戊");
  assert.equal(points[1]?.label.length, 12);
});

test("label falls back to the phrase after the @time, then to 「回看点」", () => {
  const after = projectCoachTimepoints(["回看 @2.1s 对比一下"]);
  assert.equal(after[0]?.label, "对比一下");
  const bare = projectCoachTimepoints(["@3.4s。"]);
  assert.equal(bare[0]?.label, "回看点");
});

test("merges all assistant messages, sorts ascending and dedupes within ±300ms keeping the first", () => {
  const points = projectCoachTimepoints([
    "先说 @9.1s 这次。",
    "再看 @4.8s 和 @4.7s、@14.3s。",
  ]);
  assert.deepEqual(
    points.map((point) => point.timeMs),
    [4800, 9100, 14300],
  );
  assert.equal(COACH_TIMEPOINT_DEDUPE_MS, 300);
  assert.equal(points[0]?.id, "coach-1-0");
});

test("caps the merged multi-turn list at eight points", () => {
  const text = Array.from({ length: 10 }, (_, index) => `第${index}处 @${index + 1}.0s 看这里`).join("；");
  const points = projectCoachTimepoints([text]);
  assert.equal(COACH_TIMEPOINT_LIMIT, 8);
  assert.equal(points.length, 8);
  assert.deepEqual(
    points.map((point) => point.timeMs),
    [1000, 2000, 3000, 4000, 5000, 6000, 7000, 8000],
  );
});

test("empty or anchor-free input yields no chips (renderer falls back to evidence segments)", () => {
  assert.deepEqual(projectCoachTimepoints([]), []);
  assert.deepEqual(projectCoachTimepoints(["这局没有时间锚点，纯口头讲解。"]), []);
});

test("maxMs drops anchors beyond the video duration once metadata is known", () => {
  const points = projectCoachTimepoints(["@4.8s 开头 @14.3s 中段 @51.5s 末尾"], { maxMs: 20000 });
  assert.deepEqual(
    points.map((point) => point.timeMs),
    [4800, 14300],
  );
  assert.equal(projectCoachTimepoints(["@51.5s 末尾"]).length, 1);
});


test("english replies label chips with the nearest English phrase before the @time", () => {
  const points = projectCoachTimepoints([
    "Watch @2.3s, the crosshair drifts past the target before the click.",
    "the crosshair settles late @8.4s",
    "watch the flick land @12.6s cleanly",
  ]);
  assert.equal(points[0]?.label, "Watch");
  assert.equal(points[1]?.label, "settles late");
  assert.equal(points[1]?.label.length, 12);
  assert.equal(points[2]?.label, "flick land");
});

test("english labels fall back to the phrase after the @time, then to the english fallback", () => {
  const after = projectCoachTimepoints(["@2.1s crosshair overcorrection"]);
  assert.equal(after[0]?.label, "crosshair");
  const punctuated = projectCoachTimepoints(["@4.0s — micro-correction burst"]);
  assert.equal(punctuated[0]?.label, "micro-correction");
  const bare = projectCoachTimepoints(["go @3.4s"]);
  assert.equal(bare[0]?.label, "replay");
  const symbolOnly = projectCoachTimepoints(["@3.4s。"]);
  assert.equal(symbolOnly[0]?.label, "回看点");
});

test("mixed-language sessions pick the branch per message, not per session", () => {
  const points = projectCoachTimepoints([
    "回看 @4.8s，看那一甩。",
    "watch the flick land @12.6s cleanly",
  ]);
  assert.deepEqual(
    points.map((point) => point.label),
    ["看那一甩", "flick land"],
  );
});


test("per-message analysis refs: two sequential mounts land every reply on its own analysis", () => {
  const table = resolveCoachMessageAnalysisRefs(
    [
      { id: 1, role: "user", created_at: "2026-10-01T10:00:00.000Z" },
      { id: 2, role: "assistant", created_at: "2026-10-01T10:00:05.000Z" },
      { id: 3, role: "assistant", created_at: "2026-10-01T10:00:09.000Z" },
      { id: 4, role: "user", created_at: "2026-10-01T10:04:00.000Z" },
      { id: 5, role: "assistant", created_at: "2026-10-01T10:05:06.000Z" },
    ],
    [
      { id: 101, attached_at: "2026-10-01T09:59:59.000Z" },
      { id: 102, attached_at: "2026-10-01T10:04:59.000Z" },
    ],
  );
  assert.deepEqual(table.get(2), ["analysis:101"]);
  assert.deepEqual(table.get(3), ["analysis:101"]);
  assert.deepEqual(table.get(5), ["analysis:102"]);
  assert.equal(table.has(1), false);
  assert.equal(table.has(4), false);
});

test("per-message analysis refs: re-mounting an old analysis re-attributes later replies to it", () => {
  const table = resolveCoachMessageAnalysisRefs(
    [
      { id: 1, role: "assistant", created_at: "2026-10-01T10:05:30.000Z" },
      { id: 2, role: "assistant", created_at: "2026-10-01T11:00:10.000Z" },
    ],
    [
      { id: 102, attached_at: "2026-10-01T10:04:59.000Z" },
      { id: 101, attached_at: "2026-10-01T11:00:00.000Z" },
    ],
  );
  assert.deepEqual(table.get(1), ["analysis:102"]);
  assert.deepEqual(table.get(2), ["analysis:101"]);
});

test("per-message analysis refs: replies older than every mount fall to the first mount", () => {
  const table = resolveCoachMessageAnalysisRefs(
    [{ id: 1, role: "assistant", created_at: "2026-10-01T09:00:00.000Z" }],
    [
      { id: 11, attached_at: "2026-10-01T10:00:00.000Z" },
      { id: 22, attached_at: "2026-10-01T11:00:00.000Z" },
    ],
  );
  assert.deepEqual(table.get(1), ["analysis:11"]);
});

test("per-message analysis refs: a single mount keeps every reply on it, empty refs degrade to null", () => {
  const single = resolveCoachMessageAnalysisRefs(
    [
      { id: 1, role: "assistant", created_at: "2026-10-01T10:00:05.000Z" },
      { id: 2, role: "assistant", created_at: "2026-10-01T10:01:00.000Z" },
    ],
    [{ id: 7, attached_at: "2026-10-01T09:59:59.000Z" }],
  );
  assert.deepEqual(single.get(1), ["analysis:7"]);
  assert.deepEqual(single.get(2), ["analysis:7"]);
  const none = resolveCoachMessageAnalysisRefs(
    [{ id: 1, role: "assistant", created_at: "2026-10-01T10:00:00.000Z" }],
    [],
  );
  assert.deepEqual(none.get(1), []);
});

test("per-message analysis refs: legacy sessions without mount times keep the ordinal approximation", () => {
  const table = resolveCoachMessageAnalysisRefs(
    [
      { id: 1, role: "assistant", created_at: "2026-10-01T10:00:00.000Z" },
      { id: 2, role: "assistant", created_at: "2026-10-01T10:01:00.000Z" },
      { id: 3, role: "assistant", created_at: "2026-10-01T10:02:00.000Z" },
    ],
    [{ id: 11, attached_at: "" }, { id: 22, attached_at: "" }],
  );
  assert.deepEqual(table.get(1), ["analysis:11"]);
  assert.deepEqual(table.get(2), ["analysis:22"]);
  assert.deepEqual(table.get(3), ["analysis:22"]);
});

test("same-turn analysis mounts map multiple Coach timestamps to their own videos", () => {
  const table = resolveCoachMessageAnalysisRefs(
    [{
      id: 9,
      role: "assistant",
      content: "First replay @10s, then compare it with @24s.",
      created_at: "2026-10-01T10:00:05.000Z",
    }],
    [
      { id: 101, attached_at: "2026-10-01T10:00:00.000Z" },
      { id: 202, attached_at: "2026-10-01T10:00:00.000Z" },
    ],
  );
  assert.deepEqual(table.get(9), ["analysis:101", "analysis:202"]);
});

test("legacy sessions without per-anchor mount data retain one analysis for every timestamp in a reply", () => {
  const table = resolveCoachMessageAnalysisRefs(
    [{
      id: 9,
      role: "assistant",
      content: "First replay @10s, then compare it with @24s.",
      created_at: "2026-10-01T10:00:05.000Z",
    }],
    [{ id: 101, attached_at: "" }, { id: 202, attached_at: "" }],
  );
  assert.deepEqual(table.get(9), ["analysis:101", "analysis:101"]);
});

test("normalizeCoachTimestamp unifies ISO and sqlite UTC stamps onto one epoch timeline", () => {
  assert.equal(normalizeCoachTimestamp("2026-10-01T10:00:00.000Z"), Date.parse("2026-10-01T10:00:00.000Z"));
  assert.equal(normalizeCoachTimestamp("2026-10-01T18:00:00+08:00"), Date.parse("2026-10-01T10:00:00.000Z"));
  assert.equal(normalizeCoachTimestamp("2026-10-01 10:00:00"), Date.parse("2026-10-01T10:00:00.000Z"));
  assert.equal(normalizeCoachTimestamp("2026-10-01 10:00:00.500"), Date.parse("2026-10-01T10:00:00.500Z"));
  assert.equal(normalizeCoachTimestamp(""), null);
  assert.equal(normalizeCoachTimestamp("  "), null);
  assert.equal(normalizeCoachTimestamp(undefined), null);
  assert.equal(normalizeCoachTimestamp("not-a-time"), null);
});
test("messages predating simultaneous mounts keep the first video for every anchor", () => {
  const table = resolveCoachMessageAnalysisRefs(
    [{ id: 1, role: "assistant", content: "@10s @24s", created_at: "2026-10-01T09:00:00Z" }],
    [11, 22].map(id => ({ id, attached_at: "2026-10-01T10:00:00Z" })),
  );
  assert.deepEqual(table.get(1), ["analysis:11", "analysis:11"]);
});
