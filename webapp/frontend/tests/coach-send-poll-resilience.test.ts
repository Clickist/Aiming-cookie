import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";

const root = path.resolve(import.meta.dirname, "..");

async function source(relativePath: string): Promise<string> {
  return readFile(path.join(root, relativePath), "utf8");
}

test("Coach composer ignores Enter while an IME composition is active", async () => {
  const panel = await source("components/task6/CoachPanel.tsx");
  const keydownAt = panel.indexOf("onKeyDown={(event) => {");
  const composingAt = panel.indexOf(
    "if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;",
  );
  assert.ok(keydownAt !== -1 && composingAt !== -1, "composer keydown handler must exist");
  assert.ok(composingAt > keydownAt, "isComposing guard must live in the composer keydown handler");
});

test("Coach send holds a synchronous re-entry lock across its awaits", async () => {
  const panel = await source("components/task6/CoachPanel.tsx");
  assert.match(panel, /const sendingRef = useRef\(false\);/);
  assert.match(panel, /if \(!content \|\| sendingRef\.current\) return false;/);
  assert.match(panel, /sendingRef\.current = true;/);
  assert.match(panel, /\} finally \{\s*sendingRef\.current = false;\s*\}/);
});

test("Coach send failure only restores the draft when the user typed nothing new", async () => {
  const panel = await source("components/task6/CoachPanel.tsx");
  const sendChunk = panel.slice(
    panel.indexOf("const sendText = async"),
    panel.indexOf("const submitComposer"),
  );
  assert.doesNotMatch(sendChunk, /setDraft\(content\)/);
  assert.match(panel, /setDraft\(\(current\) => restoreCoachDraftAfterFailure\(current, content\)\)/);
});

test("AppShell dedupes concurrent coach session creation through an in-flight promise", async () => {
  const shell = await source("components/task3/AppShell.tsx");
  assert.match(shell, /ensureSessionInFlightRef = useRef<Promise<number \| null> \| null>\(null\)/);
  assert.match(shell, /if \(ensureSessionInFlightRef\.current\) return ensureSessionInFlightRef\.current;/);
  assert.match(shell, /\} finally \{\s*ensureSessionInFlightRef\.current = null;\s*\}/);
  assert.match(shell, /ensureSessionInFlightRef\.current = promise;\s*return promise;/);
});

test("AppShell reuses the pinned handover session instead of creating a second one", async () => {
  const shell = await source("components/task3/AppShell.tsx");
  const fnAt = shell.indexOf("const ensureCoachSession = useCallback(");
  assert.notEqual(fnAt, -1, "ensureCoachSession must exist");
  const pinAt = shell.indexOf(
    "if (pendingBindSessionIdRef.current !== null) return Promise.resolve(pendingBindSessionIdRef.current);",
    fnAt,
  );
  const flightAt = shell.indexOf(
    "if (ensureSessionInFlightRef.current) return ensureSessionInFlightRef.current;",
    fnAt,
  );
  const createAt = shell.indexOf("await createCoachSession()", fnAt);
  assert.notEqual(pinAt, -1, "pinned handover reuse guard must exist in ensureCoachSession");
  assert.ok(flightAt !== -1 && flightAt < pinAt, "pinned reuse must sit after the in-flight check");
  assert.ok(createAt !== -1 && pinAt < createAt, "pinned reuse must sit before the create call");
});

test("Coach polling fallback retries with backoff instead of dying after one failure", async () => {
  const panel = await source("components/task6/CoachPanel.tsx");
  assert.match(panel, /POLL_MAX_FAILURES = 8;/);
  assert.match(panel, /POLL_BASE_INTERVAL_MS = 1000;/);
  assert.match(panel, /POLL_MAX_INTERVAL_MS = 10_000;/);
  assert.match(panel, /Math\.min\(POLL_BASE_INTERVAL_MS \* 2 \*\* pollFailures, POLL_MAX_INTERVAL_MS\)/);
  assert.match(panel, /let pollFailures = 0;/);
  assert.match(panel, /pollFailures \+= 1;\s*if \(pollFailures >= POLL_MAX_FAILURES\) \{\s*markInterrupted\(\);\s*return;\s*\}\s*schedulePoll\(\);/);
  assert.match(panel, /pollFailures = 0;/);
});

test("Coach marks interrupted runs terminal on 404 or exhausted polls", async () => {
  const panel = await source("components/task6/CoachPanel.tsx");
  assert.match(panel, /error instanceof Error && error\.name === "ApiError_404"/);
  assert.match(panel, /const markInterrupted = \(\) => \{/);
  assert.match(panel, /status: "failed",/);
  assert.match(panel, /code: "run_interrupted"/);
  assert.match(panel, /retryable: true,/);
  assert.match(panel, /notify\(t\("coach\.run\.interruptedToast"\)\)/);
  assert.match(panel, /finalizeRun = async \(\) => \{[\s\S]*?catch \(error\) \{[\s\S]*?isMissingRunError\(error\)[\s\S]*?schedulePoll\(\);/);
});

test("Coach contracts declare the reserved deep-read fields", async () => {
  const types = await source("lib/types.ts");
  assert.match(types, /deep_read_analysis_refs\?: string\[\];/);
  assert.match(types, /deep_read_analysis_session_ids\?: number\[\];/);
});

test("Coach @time links fall back through topic refs then deep-read refs", async () => {
  const panel = await source("components/task6/CoachPanel.tsx");
  assert.match(panel, /defaultAnalysisRef = topicRunRef \?\? topicSessionRef \?\? deepReadRunRef \?\? deepReadSessionRef;/);
  assert.match(panel, /const topicRunRef = run\?\.analysis_refs\?\.length \? run\.analysis_refs\[0\] : null;/);
  assert.match(panel, /const topicSessionRef = analysisSessionIds\.length \? `analysis:\$\{analysisSessionIds\[0\]\}` : null;/);
  assert.match(
    panel,
    /const deepReadRunRef = run\?\.deep_read_analysis_refs\?\.length\s*\?\s*run\.deep_read_analysis_refs\[run\.deep_read_analysis_refs\.length - 1\]/,
  );
  assert.match(
    panel,
    /const deepReadSessionRef = deepReadAnalysisSessionIds\.length\s*\?\s*`analysis:\$\{deepReadAnalysisSessionIds\[deepReadAnalysisSessionIds\.length - 1\]\}`/,
  );
  assert.match(panel, /const \[deepReadAnalysisSessionIds, setDeepReadAnalysisSessionIds\] = useState<number\[\]>\(\[\]\);/);
  assert.match(panel, /setDeepReadAnalysisSessionIds\(detail\.deep_read_analysis_session_ids \?\? \[\]\);/);
  assert.match(panel, /setDeepReadAnalysisSessionIds\(\[\]\);\s*setLoadError\(false\);/);
});

test("Coach historical @time links attribute per message by nearest mount time, not to the session-level default", async () => {
  const panel = await source("components/task6/CoachPanel.tsx");
  assert.match(
    panel,
    /messageAnalysisRefs = useMemo\(\s*\(\) => resolveCoachMessageAnalysisRefs\(messages, analysisRefs\),\s*\[messages, analysisRefs\],\s*\);/,
  );
  assert.match(
    panel,
    /analysisRef=\{deepReadRunRef \?\? deepReadSessionRef\}\s+analysisRefsByAnchor=\{messageAnalysisRefs\.get\(message\.id\)\}/,
  );
  assert.match(panel, /const \[analysisRefs, setAnalysisRefs\] = useState<CoachAnalysisMount\[\]>\(\[\]\);/);
  assert.match(panel, /setAnalysisRefs\(detail\.analysis_refs \?\? \[\]\);/);
  assert.match(panel, /setAnalysisRefs\(\[\]\);\s*setDeepReadAnalysisSessionIds\(\[\]\);/);
  assert.match(panel, /analysisRef=\{defaultAnalysisRef\}/);
});

test("Coach discussion bar mounts only topic refs, never deep-read refs", async () => {
  const panel = await source("components/task6/CoachPanel.tsx");
  const memo = panel.match(/const discussionAnalysisIds = useMemo\(\(\) => \{[\s\S]*?\}, \[[^\]]+\]\);/);
  assert.ok(memo, "discussionAnalysisIds memo must exist");
  assert.doesNotMatch(memo[0], /deep_read/i);
  const barAt = panel.indexOf('className="task6-discussion-bar task6-suggestions"');
  const linkAt = panel.indexOf("analysisRef={defaultAnalysisRef}");
  assert.ok(barAt !== -1 && linkAt !== -1 && linkAt > barAt, "bar precedes @time-link rendering");
  const barChunk = panel.slice(barAt, linkAt);
  assert.doesNotMatch(barChunk, /deep_read/i);
  assert.doesNotMatch(barChunk, /defaultAnalysisRef/);
  assert.match(barChunk, /onOpenVideo\?\.\(`analysis:\$\{chip\.id\}`\)/);
  assert.doesNotMatch(barChunk, /onOpenVideo\?\.\(`analysis:\$\{chip\.id\}`, 0\)/);
});

test("Coach terminal settle guards on the session key, not effect-cleanup cancelled", async () => {
  const panel = await source("components/task6/CoachPanel.tsx");
  const guards =
    panel.match(
      /await Promise\.all\(\[refresh\(\), refreshCurrentTraining\(\)\]\);[\s\S]*?if \(activeSessionKeyRef\.current !== settleKey\) return;[\s\S]*?if \(next\.status === "succeeded"\) settleSucceeded\(next\);/g,
    ) ?? [];
  assert.equal(guards.length, 2, "finalize 与轮询两条终态路径都以会话键守卫 settle");
  assert.doesNotMatch(
    panel,
    /if \(cancelled\) return;\s*\n\s*if \(next\.status === "succeeded"\) settleSucceeded\(next\);/,
  );
  const captures = panel.match(/const settleKey = activeSessionKeyRef\.current;/g) ?? [];
  assert.ok(captures.length >= 2, "两条终态路径各在 await 前捕获一次 settleKey");
});

test("stop and interrupt-and-send guard both setRun and refresh behind the same session key", async () => {
  const panel = await source("components/task6/CoachPanel.tsx");
  const guarded =
    panel.match(
      /if \(activeSessionKeyRef\.current === settleKey\) \{\s*setRun\(stopped\);\s*void refresh\(\)\.catch\(\(\) => \{\}\);\s*\}/g,
    ) ?? [];
  assert.equal(guarded.length, 2, "stop 与立即打断两条路径的 setRun+refresh 同守卫");
  const stopBody = panel.slice(panel.indexOf("const stop = async"), panel.indexOf("const headerState"));
  assert.match(stopBody, /const settleKey = activeSessionKeyRef\.current;/);
  const promoteBody = panel.slice(
    panel.indexOf("const promoteChipToSendNow"),
    panel.indexOf("const backfillChipToDraft"),
  );
  assert.match(promoteBody, /const settleKey = activeSessionKeyRef\.current;/);
  assert.doesNotMatch(stopBody, /\}\s*void refresh\(\)/);
  assert.doesNotMatch(promoteBody, /\}\s*void refresh\(\)/);
});
