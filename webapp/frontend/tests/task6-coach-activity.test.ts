import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";

import {
  mergeThinkingTextPartial,
  settleTerminalWorkSegments,
  startThinkingTurn,
  type CoachWorkSegment,
} from "../components/task6/CoachRunActivity";
import { mergeCoachPartialSnapshot } from "../lib/openui/presentation";

const root = path.resolve(import.meta.dirname, "..");

async function source(relativePath: string): Promise<string> {
  return readFile(path.join(root, relativePath), "utf8");
}

test("terminal settlement freezes a trailing streaming thinking segment in place", () => {
  const segments: CoachWorkSegment[] = [
    { kind: "thinking", key: "t1", text: "半截思考", streaming: true, startedAtMs: 1_200, frozenMs: null },
    { kind: "tool", step: { key: "s1", label: "读取文件", meta: null, state: "active", command: "read" } },
  ];
  const settled = settleTerminalWorkSegments(segments, 2_000);
  const thinking = settled[0];
  assert.ok(thinking?.kind === "thinking");
  assert.equal(thinking.streaming, false);
  assert.equal(thinking.frozenMs, 800);
  assert.equal(thinking.text, "半截思考");
  const tool = settled[1];
  assert.ok(tool?.kind === "tool");
  assert.equal(tool.step.state, "fail");
});

test("terminal settlement leaves already settled segments untouched", () => {
  const frozen: CoachWorkSegment = {
    kind: "thinking", key: "t1", text: "已冻结", streaming: false, startedAtMs: null, frozenMs: 400,
  };
  const done: CoachWorkSegment = {
    kind: "tool",
    step: { key: "s1", label: "查询训练记录", meta: null, state: "done", command: "run.list", durationMs: 1_200 },
  };
  const settled = settleTerminalWorkSegments([frozen, done], 9_000);
  assert.deepEqual(settled, [frozen, done]);
});

test("alternating thinking and body frames keep thinking open until the next turn boundary", () => {
  let segments: CoachWorkSegment[] = [];
  let run: { run_ref: string; partial_text: string | null; partial_presentation?: unknown } = {
    run_ref: "run:17",
    partial_text: null,
  };

  segments = mergeThinkingTextPartial(segments, "first thoughts", {
    segmented: true,
    createKey: () => "turn-1",
    nowMs: 1_000,
  });
  run = mergeCoachPartialSnapshot(run, { text: "first answer" });
  segments = mergeThinkingTextPartial(segments, "revised first thoughts", {
    segmented: true,
    createKey: () => "unexpected-new-segment",
    nowMs: 1_400,
  });
  run = mergeCoachPartialSnapshot(run, { text: "complete first answer" });

  const first = segments[0];
  assert.ok(first?.kind === "thinking");
  assert.equal(first.key, "turn-1");
  assert.equal(first.text, "revised first thoughts");
  assert.equal(first.streaming, true);
  assert.equal(run.partial_text, "complete first answer");

  segments = startThinkingTurn(segments, {
    key: "turn-2",
    previousText: "final first thoughts",
    frozenAtMs: 1_800,
    startedAtMs: 1_800,
  });
  const settledFirst = segments[0];
  const second = segments[1];
  assert.ok(settledFirst?.kind === "thinking");
  assert.equal(settledFirst.text, "final first thoughts");
  assert.equal(settledFirst.streaming, false);
  assert.equal(settledFirst.frozenMs, 800);
  assert.ok(second?.kind === "thinking");
  assert.equal(second.key, "turn-2");
  assert.equal(second.streaming, true);

  segments = mergeThinkingTextPartial(segments, "second thoughts", {
    segmented: true,
    createKey: () => "unexpected-third-segment",
    nowMs: 2_000,
  });
  run = mergeCoachPartialSnapshot(run, { text: "second answer" });
  assert.equal(segments.length, 2);
  assert.ok(segments[1]?.kind === "thinking");
  assert.equal(segments[1].text, "second thoughts");
  assert.equal(segments[1].streaming, true);
  assert.equal(run.partial_text, "second answer");
});

test("CoachPanel wires partial and activity frames through the tested work-stream transitions", async () => {
  const panel = await source("components/task6/CoachPanel.tsx");
  assert.match(panel, /mergeThinkingTextPartial\(current, thinking,/);
  assert.match(panel, /mergeCoachPartialSnapshot\(prev, data\)/);
  assert.match(panel, /startThinkingTurn\(current, \{/);
  assert.match(panel, /applyLiveActivity\(streamedEvent\)/);
  assert.match(panel, /const settledSegments = source/);
  assert.match(panel, /nextTurns\.set\(activeSessionKeyRef\.current, \{ segments: settledSegments \}\)/);
  assert.match(panel, /persistArchivedTurns\(nextTurns\)/);
  assert.match(panel, /useState<Map<string, ArchivedTurn>>\(readArchivedTurns\)/);
  const settleCount = panel.match(/settleSucceeded\(next\)/g)?.length ?? 0;
  assert.ok(settleCount >= 2, "finalize 与轮询两条终态路径都要走 settleSucceeded");
});

test("streaming answer renders through the same text pipeline as final answers", async () => {
  const panel = await source("components/task6/CoachPanel.tsx");
  const activity = await source("components/task6/CoachRunActivity.tsx");
  const at = panel.indexOf("presentation={runPresentation(run)");
  assert.ok(at > -1, "streaming partial must render through CoachPresentationText");
  const start = panel.lastIndexOf("<CoachPresentationText", at);
  const end = panel.indexOf("</article>", at);
  const streamingBlock = panel.slice(start, end);
  assert.match(streamingBlock, /text=\{run\.partial_text \?\? undefined\}/);
  assert.match(await source("components/task7/CoachPresentationText.tsx"), /renderCoachMessageBody\(segment\.text, timeLinks,/);
  assert.match(streamingBlock, /task6-streaming-cursor/);
  assert.match(panel, /<CoachWorkStream segments=\{archivedTurn\.segments\} \/>/);
  assert.match(panel, /<CoachWorkStream segments=\{workSegments\}/);
  assert.match(activity, /export type CoachWorkSegment/);
  assert.match(activity, /export function CoachWorkStream/);
  assert.match(activity, /coach\.activity\.thinking/);
  assert.match(activity, /coach\.activity\.thinkingDuration", \{ n: Math\.max\(1, Math\.round\(frozenSeconds \/ 1000\)\)/);
});

test("tool steps surface duration and detail previews from existing contract fields", async () => {
  const panel = await source("components/task6/CoachPanel.tsx");
  const activity = await source("components/task6/CoachRunActivity.tsx");
  for (const field of ["args_preview", "result_preview", "duration_ms"]) {
    assert.match(panel, new RegExp(`payload\\.${field}`));
  }
  assert.match(activity, /formatDuration\(step\.durationMs\)/);
  assert.match(activity, /task6-tool-detail-toggle/);
  assert.match(activity, /aria-expanded/);
  assert.match(activity, /function CaretToggle/);
  assert.equal((activity.match(/<CaretToggle /g) ?? []).length, 2, "single-step and group rows both render CaretToggle");
  const task6Css = await source("components/task6/task6.css");
  assert.match(task6Css, /\.task6-tool-step > \.task6-caret-toggle/);
  assert.doesNotMatch(task6Css, /\.task6-tool-step > \.task6-caret \{/);
});

test("long analysis steps tick elapsed time next to the local ETA", async () => {
  const panel = await source("components/task6/CoachPanel.tsx");
  assert.match(panel, /etaSeconds: analysisEtaSeconds/);
  assert.match(panel, /Date\.parse\(item\.started_at \?\? item\.created_at\)/);
  const activity = await source("components/task6/CoachRunActivity.tsx");
  assert.match(activity, /coach\.activity\.eta", \{ n: etaSeconds \}/);
});

test("working-state motion loops are disabled under reduced motion", async () => {
  const styles = await source("components/task6/task6.css");
  for (const keyframe of ["task6-shimmer", "task6-pulse", "task6-blink", "task6-enter"]) {
    assert.match(styles, new RegExp(`@keyframes ${keyframe}`));
  }
  const reduced = styles.slice(styles.indexOf("prefers-reduced-motion"));
  assert.match(reduced, /\.task6-shimmer-text,\s*\n\s*\.task6-pulse-dot/);
  assert.match(reduced, /background:\s*none;\s*\n\s*color: var\(--on-surface-variant\)/);
  assert.doesNotMatch(reduced, /task6-tool-dot::after/);
});

test("failed and stopped runs settle the live work stream instead of leaving it thinking", async () => {
  const panel = await source("components/task6/CoachPanel.tsx");
  const memoAt = panel.indexOf("const workSegments = useMemo");
  assert.ok(memoAt > -1, "workSegments memo must exist");
  const memoChunk = panel.slice(memoAt, panel.indexOf("}, [liveSegments, run, analysisEtaSeconds]", memoAt));
  assert.match(memoChunk, /settleTerminalWorkSegments\(source, Date\.now\(\)\)/);
  assert.match(memoChunk, /!\["queued", "running"\]\.includes\(run\.status\)/);
  const activity = await source("components/task6/CoachRunActivity.tsx");
  assert.match(activity, /export function settleTerminalWorkSegments/);
});
