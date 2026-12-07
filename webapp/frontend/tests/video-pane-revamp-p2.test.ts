import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";


const root = path.resolve(import.meta.dirname, "..");

async function source(relativePath: string): Promise<string> {
  return readFile(path.join(root, relativePath), "utf8");
}

test("P2 data contract: segment buttons come from evidence-segments projection with peak fallback", async () => {
  const formats = await source("lib/metric-format.ts");
  assert.match(formats, /export interface SegmentButton \{/);
  assert.match(formats, /id: string;/);
  assert.match(formats, /startMs: number;/);
  assert.match(formats, /endMs: number;/);
  assert.match(formats, /kindLabel: string;/);
  assert.match(formats, /worst: "metric\.segment\.worst",/);
  assert.match(formats, /typical: "metric\.segment\.typical",/);
  assert.match(formats, /improved: "metric\.segment\.improved",/);
  assert.match(formats, /if \(playback\?\.availability !== "available"\) continue;/);
  assert.match(formats, /startMs < 0 \|\| endMs <= startMs/);
  assert.match(formats, /const SIGNAL_SEGMENT_FALLBACK_WINDOW_MS = 750;/);
  assert.match(formats, /\.filter\(\(marker\) => marker\.type === "peak"\)/);
});

test("P2 row renders at the video bottom from mapped buttons only and hides while unresolved or empty", async () => {
  const video = await source("components/task5/VideoView.tsx");
  assert.match(video, /getAnalysisEvidenceSegments\(analysisId\)/);
  assert.match(video, /projectEvidenceSegmentButtons\(evidenceSegments\.payload, \{/);
  assert.match(video, /maxMs: durationMs > 0 \? timelineMax : undefined/);
  assert.match(video, /projectPeakFallbackButtons\(timelineMarkers, \{/);
  assert.match(video, /status: "failed",\s*reason: error instanceof Error \? error\.message : String\(error\)/);
  assert.match(video, /const evidenceReadError = evidenceSegments\.status === "failed" \? evidenceSegments\.reason : null/);
  assert.match(video, /data-evidence-source="peak-fallback"/);
  assert.match(video, /signalSegmentButtons\.length > 0 && \(coachTimepoints\.length === 0 \|\| evidenceReadError !== null\)/);
  assert.match(video, /const coachTimepoints = useMemo\(/);
  assert.match(video, /\{coachTimepoints\.length > 0 \? \(/);
  assert.match(video, /signalSegmentButtons\.length > 0 && \(coachTimepoints\.length === 0 \|\| evidenceReadError !== null\)/);
  assert.match(video, /formatTimecodeRange\(segment\.startMs \/ 1000, segment\.endMs \/ 1000\)/);
  assert.match(video, /aria-label=\{t\("analysis\.video\.loopAria", \{ range: formatTimecodeRange/);
  assert.match(video, /aria-pressed=\{active\}/);
  const css = await source("components/task5/task5.module.css");
  assert.match(css, /\.signalRow\s*\{[^}]*overflow-x:\s*auto;/s);
  assert.doesNotMatch(video, /aggregate|分组|归类按/);
});

test("P2 loop state machine: press loops from start, re-press exits, drag and pause bail out", async () => {
  const video = await source("components/task5/VideoView.tsx");
  assert.match(video, /if \(loopRef\.current\?\.id === segment\.id\) \{\s*exitSignalLoop\(\);\s*return;/);
  assert.match(video, /setLoopTarget\(segment\);\s*seek\(segment\.startMs\);\s*if \(video\.paused\) void video\(\)\.play\(\)|if \(video\.paused\) void video\.play\(\);/);
  assert.match(video, /onTimeUpdate=\{\(event\) => \{[\s\S]*?const active = loopRef\.current;[\s\S]*?if \(active && ms >= active\.endMs\) \{[\s\S]*?event\.currentTarget\.currentTime = active\.startMs \/ 1000;/);
  assert.match(video, /exitSignalLoop\(\);\s*seek\(Number\(event\.currentTarget\.value\)\)/);
  assert.match(video, /const onPause = \(\) => \{\s*setIsPlaying\(false\);[\s\S]*?loopRef\.current = null;\s*setLoopTarget\(null\);\s*\};/);
  const speedExits = [...video.matchAll(/setSpeed\(([^)]*)\)/g)].filter((match) =>
    /exitSignalLoop/.test(match.input?.slice(match.index, match.index + 200) ?? ""),
  );
  assert.equal(speedExits.length, 0);
});

test("P2 loop visuals: band sits between progress and markers with handles, always-on center timecode", async () => {
  const video = await source("components/task5/VideoView.tsx");
  const position = (needle: string) => video.indexOf(needle);
  const order = [
    position("styles.timelineTrack"),
    position("styles.timelineProgress"),
    position("styles.timelineBandLayer"),
    position("styles.timelineMarkers"),
    position("styles.timelineCursor"),
    position("styles.timelineInput"),
    position("styles.timelineMarkerLayer"),
  ];
  for (const [index, value] of order.entries()) assert.ok(value >= 0, `order[${index}]`);
  assert.ok(order[0]! < order[1]! && order[1]! < order[2]! && order[2]! < order[3]!);
  assert.ok(order[3]! < order[4]! && order[4]! < order[5]! && order[5]! < order[6]!);

  const css = await source("components/task5/task5.module.css");
  const bandStart = css.indexOf(".timelineBandLayer");
  const bandEnd = css.indexOf("/* ── P1 事件上轴");
  const band = css.slice(bandStart, bandEnd);
  assert.match(band, /\.timelineBand\s*\{[^}]*background:\s*color-mix\(in srgb, var\(--event-peak\) 22%, transparent\);/s);
  assert.match(band, /\.timelineBandLayer\s*\{[^}]*pointer-events:\s*none;/s);
  assert.match(band, /\.timelineBand::before,\s*\n\.timelineBand::after\s*\{[^}]*width:\s*2px;\s*background:\s*var\(--event-peak\);/s);
  assert.match(band, /\.timelineBandLabel\s*\{[^}]*font-size:\s*var\(--text-micro\);[\s\S]*transform:\s*translate\(-50%, -50%\);/s);
  assert.doesNotMatch(band, /\.timelineBandLabel[^{]*\{[^}]*opacity:\s*0/);
  assert.doesNotMatch(band, /animation|infinite/);
  const reduced = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"));
  assert.doesNotMatch(reduced, /timelineBand/);
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}|rgb\(|hsl\(/);
  assert.doesNotMatch(css, /grid-template-rows/);
});

test("P2 speed dock floats beside the row only while looping and shares the global rate state", async () => {
  const video = await source("components/task5/VideoView.tsx");
  assert.match(video, /\{loopTarget \? \(\s*<div aria-label=\{t\("analysis\.video\.speedDockAria"\)\}/);
  assert.match(video, /onClick=\{\(\) => setSpeed\(step\)\}/);
  assert.match(video, /SPEED_STEPS\.map\(\(step\) => \(/);
  assert.match(video, /video\.playbackRate = speed;/);
  assert.equal([...video.matchAll(/video\.playbackRate\s*=/g)].length, 1);
});

test("P2 Esc is an optional quick exit that never hijacks text entry or plain states", async () => {
  const video = await source("components/task5/VideoView.tsx");
  assert.match(video, /if \(event\.key !== "Escape"\) return;\s*if \(!loopRef\.current\) return;/);
  assert.match(video, /event\.isComposing \|\| event\.keyCode === 229/);
  assert.match(video, /\(tag === "INPUT" && \(target as HTMLInputElement\)\.type !== "range"\)/);
  const escBlock = video.slice(video.indexOf('event.key !== "Escape"'));
  const block = escBlock.slice(0, escBlock.indexOf("removeEventListener"));
  assert.doesNotMatch(block, /preventDefault/);
});
