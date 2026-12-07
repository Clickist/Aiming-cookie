import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";

const root = path.resolve(import.meta.dirname, "..");
async function source(relativePath: string): Promise<string> {
  return readFile(path.join(root, relativePath), "utf8");
}

test("history page is a light list and does not render full result payloads or benchmark UI", async () => {
  const value = await source("components/task4/HistoryClient.tsx");
  assert.match(value, /getHistorySessions/);
  assert.match(value, /runIssueText/);
  assert.doesNotMatch(value, /getHistoryAnalysisDetail|detail\.history|visual_replay/);
  assert.doesNotMatch(value, /Benchmark|Plotly|result\.deterministic|video_url/);
});

test("history preserves stale rows when refresh fails", async () => {
  const value = await source("components/task4/HistoryClient.tsx");
  assert.match(value, /refreshing|unavailable|旧内容|保留/);
});

test("history renders unavailable Run sources as semantic notices", async () => {
  const value = await source("components/task4/HistoryClient.tsx");
  assert.match(value, /function RunSectionState/);
  assert.match(value, /<Notice tone="warning" title={title}>/);
  assert.match(value, /runDiscovery === "browser_unavailable" \|\| runDiscovery === "service_unavailable"/);
});

test("history loading and empty states use the local panel treatment", async () => {
  const client = await source("components/task4/HistoryClient.tsx");
  const styles = await source("components/task4/task4.css");
  assert.equal(client.match(/className="task4-panel task4-state-panel"/g)?.length, 7);
  assert.match(styles, /\.task4-state-panel\s*{[\s\S]*min-height:\s*88px;[\s\S]*padding:\s*var\(--space-4\) var\(--space-5\);/);
});

test("history keeps refresh and Coach return without batch attach", async () => {
  const client = await source("components/task4/HistoryClient.tsx");
  const styles = await source("components/task4/task4.css");
  assert.match(client, /className="task4-refresh-status"/);
  assert.match(client, /t\("history\.refresh\.updatedAt", \{ ago: relativeUpdatedAt/);
  assert.match(client, /onClick=\{\(\) => void loadHistory\(\)\}/);
  assert.doesNotMatch(client, /variant="ghost">刷新</);
  assert.doesNotMatch(client, /新建分析/);
  assert.doesNotMatch(client, /attachCoachContext|publishCoachIntent|batch-analysis/);
  assert.doesNotMatch(styles, /@media \(min-width: 840px\) and \(max-width: 1159px\)[\s\S]*\.task3-workspace\[data-coach-open="true"\] \.task4-page-head[\s\S]*width:\s*calc\(100% - var\(--task3-coach-width, 360px\)\);[\s\S]*flex-wrap:\s*wrap;/);
});

test("history hands multi-selected runs and analyses to the Coach via the pending-intent draft", async () => {
  const value = await source("components/task4/HistoryClient.tsx");
  assert.match(value, /const MAX_SELECTED_RUNS = 5;/);
  assert.match(value, /selectedCount >= MAX_SELECTED_RUNS/);
  assert.match(value, /const selectedCount = selectedRunIds\.length \+ selectedAnalysisIds\.length;/);
  assert.match(value, /disabled=\{run\.supported_input_modes\.length === 0\}/);
  assert.match(value, /disabled=\{session\.status !== "done"\}/);
  assert.match(value, /buildCoachAnalysisDraft\(\{/);
  assert.match(value, /sessionStorage\.setItem\(COACH_PENDING_INTENT_KEY/);
  assert.match(value, /t\("history\.coachPill\./);
  assert.doesNotMatch(value, /查看 Run/);
  assert.doesNotMatch(value, /查看摘要/);
  assert.doesNotMatch(value, /RunInspector/);
  assert.doesNotMatch(value, /getHistoryAnalysisDetail/);
});

test("history sections order pending first, analyses second, run records last", async () => {
  const value = await source("components/task4/HistoryClient.tsx");
  const pendingAt = value.indexOf('id="pending-title"');
  const analysisAt = value.indexOf('id="analysis-title"');
  const runsAt = value.indexOf('id="runs-title"');
  assert.ok(pendingAt !== -1 && analysisAt !== -1 && runsAt !== -1, "all three sections must exist");
  assert.ok(pendingAt < analysisAt && analysisAt < runsAt, "section order must be pending → analysis → runs");
});

test("history never promotes an analysis summary into the scenario title", async () => {
  const value = await source("components/task4/HistoryClient.tsx");
  assert.match(value, /presentRecordLabel\(\{[\s\S]*scenario: session\.scenario/);
  assert.doesNotMatch(value, /scenario:\s*session\.summary_label/);
});

test("History keeps Analysis consumption local", async () => {
  const value = await source("components/task4/HistoryClient.tsx");
  assert.doesNotMatch(value, /analysisHref\(/);
  assert.doesNotMatch(value, /href=\{[^}]*\/analysis/);
  assert.doesNotMatch(value, /onLoadDetail/);
});

test("History polls incomplete runs and desktop empty states, but not browser empty states", async () => {
  const value = await source("components/task4/HistoryClient.tsx");
  assert.match(value, /new Set\(\["finalized", "source_unavailable", "unavailable"\]\)/);
  assert.match(value, /isDesktopRuntime\(\) && \(runs\.length === 0 \|\| runs\.some\(\(run\) => !RUN_FINALIZED_STATES\.has\(run\.finalization_state\)\)\)/);
  assert.match(value, /if \(!shouldPollHistory\) return undefined;/);
  assert.match(value, /setInterval\(\(\) => \{ setNowTick\(Date\.now\(\)\); void loadHistory\(\); \}, interval\)/);
  assert.match(value, /clearInterval\(timer\)/);
});

test("history polling slows down in the empty-list state (1010 性能审计 FE-3)", async () => {
  const value = await source("components/task4/HistoryClient.tsx");
  assert.match(value, /const HISTORY_POLL_INTERVAL_MS = 5_000;/);
  assert.match(value, /const HISTORY_EMPTY_POLL_INTERVAL_MS = 20_000;/);
  assert.match(value, /const interval = runs\.length === 0 \? HISTORY_EMPTY_POLL_INTERVAL_MS : HISTORY_POLL_INTERVAL_MS;/);
});

test("analysis rows surface the diagnosis type and one-line conclusion persistently (1010 审计 P0-3)", async () => {
  const value = await source("components/task4/HistoryClient.tsx");
  const styles = await source("components/task4/task4.css");
  const shared = await source("lib/i18n/dict/shared.zh.ts");
  assert.match(value, /<span className="task4-badge task4-badge-neu">\{analysisTypeLabel\(session\.analysis_type\)\}<\/span>/);
  assert.match(value, /session\.summary_label \? \(\s*<span className="task4-analysis-summary">\{session\.summary_label\}<\/span>\s*\) : \(\s*<span className="task4-analysis-gap" \/>\s*\)/);
  assert.match(styles, /\.task4-analysis-summary\s*\{[^}]*flex:\s*1;/);
  assert.match(styles, /\.task4-analysis-row \.task4-name\s*\{[^}]*flex:\s*0 1 auto;/);
  assert.match(value, /flicking: "analysis\.type\.flicking"/);
  assert.match(shared, /"analysis\.type\.flicking": "静态点击"/);
});

test("history distinguishes desktop empty states with watcher guidance instead of new timers", async () => {
  const value = await source("components/task4/HistoryClient.tsx");
  assert.match(value, /getKovaaKLocalDirectories/);
  assert.doesNotMatch(value, /setInterval\((?!.*loadHistory)/);
  assert.match(
    value,
    /runDiscovery === "available" && allListsEmpty && \(watcherStatus === "no_candidates" \|\| watcherStatus === "not_exporting"\)/,
  );
  assert.match(value, /t\("history\.watcher\.noCandidatesTitle"\)/);
  assert.match(value, /settings#kovaak-directories/);
  assert.match(value, /t\("history\.watcher\.notExportingTitle"\)/);
  assert.match(value, /t\("history\.watcher\.notExportingBody"\)/);
  assert.doesNotMatch(value, /Always/);
});

test("run rows show match time from training_at and keep titles to scenario names (0911 审计 §12.6 + 0911 点点第一档)", async () => {
  const value = await source("components/task4/HistoryClient.tsx");
  const contracts = await source("lib/contracts.ts");
  assert.match(value, /const trainingAt = run\.training_at \?\? run\.created_at;/);
  assert.match(value, /presentRecordLabel\(\{ scenario: run\.scenario, titleOnly: true \}\)/);
  assert.match(value, /presentRecordLabel\(\{ scenario: session\.scenario, titleOnly: true \}\)/);
  assert.match(contracts, /if \(input\.titleOnly\) return scenario;/);
  assert.match(value, /session\.summary_label \? t\("history\.hover\.summary", \{ label: session\.summary_label \}\) : null/);
  assert.match(value, /telemetry_multimodal: "analysis\.input\.multimodal"/);
});

test("history merges the drag band and page head into one 56px solid topbar (0911 点点第三批 A + 第四轮)", async () => {
  const client = await source("components/task4/HistoryClient.tsx");
  const styles = await source("components/task4/task4.css");
  assert.doesNotMatch(client, /task4-topbar-band/);
  assert.doesNotMatch(styles, /task4-topbar-band/);
  assert.ok(client.includes('className="task4-page-head" onMouseDown={startWindowDraggingOnBackground}'));
  assert.match(styles, /\.task4-page-head\s*\{[^}]*height:\s*56px/);
  assert.match(styles, /\.task4-page-head\s*\{[^}]*position:\s*sticky/);
  assert.match(styles, /\.task4-page-head\s*\{[^}]*background:\s*var\(--surface-container\)/);
  assert.doesNotMatch(styles, /\.task4-page-head\s*\{[^}]*padding-inline-end:\s*150px/);
  assert.match(client, /className="task4-topbar-left"/);
  const leftAt = client.indexOf('className="task4-topbar-left"');
  const backAt = client.indexOf('label={t("history.page.backToCoach")}');
  const titleAt = client.indexOf('task4-page-title">{t("history.page.title")}');
  const filterAt = client.indexOf('className="task4-filter-input"');
  const refreshAt = client.indexOf('className="task4-refresh-status"');
  const pillAt = client.indexOf('className="task4-coach-pill"');
  assert.ok(leftAt !== -1 && backAt !== -1 && titleAt !== -1 && filterAt !== -1 && refreshAt !== -1 && pillAt !== -1, "topbar left group must exist");
  assert.ok(leftAt < backAt && backAt < titleAt && titleAt < filterAt && filterAt < refreshAt && refreshAt < pillAt, "left group order must be back → title → filter → refresh → coach pill");
  assert.match(styles, /\.task4-page-title\s*\{[^}]*font:\s*600 var\(--text-title\)\/1\.2 var\(--font-ui\)/);
  assert.match(client, /disabled=\{selectedCount === 0\}/);
  assert.match(client, /data-active=\{selectedCount > 0 \|\| undefined\}/);
  assert.match(client, /\{selectedCount > 0 \? t\("history\.coachPill\.withCount", \{ n: selectedCount \}\) : t\("history\.coachPill\.idle"\)\}/);
  assert.doesNotMatch(client, /task4-page-actions/);
  assert.doesNotMatch(styles, /task4-page-actions/);
  assert.match(styles, /\.task4-coach-pill\s*\{[^}]*height:\s*30px/);
  assert.match(styles, /\.task4-coach-pill\s*\{[^}]*border-radius:\s*999px/);
  assert.match(styles, /\.task4-coach-pill:disabled\s*\{[^}]*cursor:\s*not-allowed/);
  assert.match(styles, /\.task4-coach-pill\[data-active="true"\]\s*\{[^}]*background:\s*var\(--primary\)/);
});

test("history content column narrows to 520px while the topbar stays full width (0911 点点第四轮)", async () => {
  const client = await source("components/task4/HistoryClient.tsx");
  const styles = await source("components/task4/task4.css");
  assert.match(styles, /\.task4-col\s*\{[^}]*max-width:\s*580px/);
  assert.match(styles, /\.task4-col\s*\{[^}]*margin-inline:\s*auto/);
  assert.doesNotMatch(styles, /\.task4-page\s*\{[^}]*max-width/);
  const refreshAt = client.indexOf('className="task4-refresh-status"');
  const headAt = client.lastIndexOf('className="task4-page-head" onMouseDown={startWindowDraggingOnBackground}');
  const pageAt = client.indexOf('className="task4-page"', refreshAt);
  assert.ok(refreshAt !== -1 && headAt !== -1 && pageAt !== -1, "topbar and scroll column must exist");
  assert.ok(headAt < refreshAt && refreshAt < pageAt, "topbar must close before the scroll column opens (head outside .task4-page)");
});

test("run and analysis rows return to the wireframe 9px vertical rhythm (0911 点点第四轮)", async () => {
  const styles = await source("components/task4/task4.css");
  assert.match(styles, /\.task4-rowline\s*\{[^}]*padding:\s*9px var\(--space-4\)/);
  assert.doesNotMatch(styles, /\.task4-run-row\s*\{[^}]*padding/);
});

test("analysis records section folds like run records, expanded by default with persisted state (0911 点点第四轮)", async () => {
  const value = await source("components/task4/HistoryClient.tsx");
  assert.match(value, /"aiming-cookie\.ui\.history-analysis-collapsed"/);
  assert.match(value, /const \[analysisRecordsOpen, setAnalysisRecordsOpen\] = useState\(true\)/);
  assert.match(value, /window\.localStorage\.getItem\(ANALYSIS_COLLAPSED_KEY\) !== "1"/);
  assert.match(value, /window\.localStorage\.setItem\(ANALYSIS_COLLAPSED_KEY/);
  assert.match(value, /className="task4-sec-head task4-sec-collapsible" onClick=\{toggleAnalysisRecords\}/);
  assert.match(value, /aria-expanded=\{analysisRecordsOpen\}/);
  assert.match(value, /aria-label=\{analysisRecordsOpen \? t\("history\.section\.collapseAnalysis"\) : t\("history\.section\.expandAnalysis"\)\}/);
});

test("run rows collapse to a single line with score, time and issue columns (0911 点点第三批 B)", async () => {
  const client = await source("components/task4/HistoryClient.tsx");
  const styles = await source("components/task4/task4.css");
  assert.match(client, /className="task4-rowline task4-run-row"/);
  assert.match(client, /className="task4-rowline task4-analysis-row"/);
  assert.match(client, /function trainingTimeLabel/);
  assert.doesNotMatch(client, /训练时间：/);
  assert.match(client, /\{run\.score != null \? <span className="task4-run-score">\{formatScore\(run\.score\)\}<\/span> : null\}/);
  assert.match(client, /className="task4-run-time"/);
  assert.match(styles, /\.task4-analysis-row \+ \.task4-analysis-row\s*\{[^}]*border-top:\s*1px solid var\(--outline-variant\)/);
  assert.doesNotMatch(styles, /\.task4-rowline \+ \.task4-rowline/);
  assert.match(client, /\{t\("history\.day\.group", \{ label: group\.label, n: group\.items\.length \}\)\}/);
  assert.match(styles, /\.task4-day-label\s*\{[^}]*font:\s*600 var\(--text-caption\)/);
  assert.match(styles, /\.task4-day-label\s*\{[^}]*color:\s*var\(--on-surface\)/);
  assert.match(styles, /\.task4-day-label\s*\{[^}]*margin-top:\s*var\(--space-3\)/);
  assert.doesNotMatch(client, /证据齐全/);
});

test("run lists show the first 5 entries with an expand toggle persisted to localStorage (0911 点点第三批 D)", async () => {
  const value = await source("components/task4/HistoryClient.tsx");
  assert.match(value, /const MAX_VISIBLE_RUNS = 5;/);
  assert.match(value, /"aiming-cookie\.ui\.history-run-expand"/);
  assert.match(value, /slice\(0, MAX_VISIBLE_RUNS\)/);
  assert.match(value, /t\("history\.expand\.showAll", \{ n: filteredSections\.pendingRuns\.length \}\)/);
  assert.match(value, /t\("history\.expand\.showAll", \{ n: filteredSections\.runRecords\.length \}\)/);
  assert.match(value, /toggleRunExpand\("pending"\)/);
  assert.match(value, /toggleRunExpand\("records"\)/);
  assert.match(value, /toggleRunExpand\("analysis"\)/);
  assert.match(value, /t\("history\.expand\.showAll", \{ n: filteredSections\.analysisRecords\.length \}\)/);
  assert.match(value, /runs\.filter\(\(run\) => selectedRunIds\.includes\(run\.id\)\)/);
});

test("run rows surface the backend score with thousand separators (0911 点点第三批 E)", async () => {
  const value = await source("components/task4/HistoryClient.tsx");
  const types = await source("lib/types.ts");
  const backend = await source("../backend/kovaak_run_projection.py");
  assert.match(types, /score\?: number \| null;/);
  assert.match(value, /function formatScore/);
  assert.match(value, /toLocaleString\("en-US", \{ maximumFractionDigits: 1 \}\)/);
  assert.match(backend, /def _run_score/);
  assert.match(backend, /"score": _run_score\(run\),/);
});

test("abnormal runs show a red exclamation mark with a human-readable hover title (0911 点点第三批 F)", async () => {
  const client = await source("components/task4/HistoryClient.tsx");
  const icons = await source("ui/icons.tsx");
  const styles = await source("components/task4/task4.css");
  assert.match(icons, /export function IconAlertCircle/);
  assert.match(client, /<IconAlertCircle height=\{14\} width=\{14\} \/>/);
  assert.match(styles, /\.task4-run-issue\s*\{[^}]*color:\s*var\(--error\)/);
  assert.match(client, /function runIssueText/);
  assert.match(client, /run\.finalization_state === "source_unavailable" \|\| run\.finalization_state === "unavailable"/);
  assert.match(client, /t\("history\.issue\.sourceUnavailable"\)/);
  assert.match(client, /run\.limitations\.map\(limitationLabel\)/);
  assert.match(client, /finalizationPendingText\(run\.finalization_error\)/);
  assert.match(client, /title=\{issue\}/);
  assert.match(client, /aria-label=\{t\("history\.aria\.runIssue", \{ issue \}\)\}/);
  assert.doesNotMatch(client, /task4-ev|EvidenceChip|evidenceChipState|证据不完整/);
  assert.doesNotMatch(styles, /task4-ev/);
  assert.match(client, /t\("history\.run\.analyzed"\)/);
  assert.doesNotMatch(client, /task4-badge-warn">来源不可用|task4-badge-err">证据不完整/);
});

test("history selection notice renders inside the sticky page head (0911 点点第二批 5A)", async () => {
  const value = await source("components/task4/HistoryClient.tsx");
  const styles = await source("components/task4/task4.css");
  const headAt = value.indexOf('className="task4-page-head" onMouseDown={startWindowDraggingOnBackground}');
  const noticeAt = value.indexOf('<Notice className="task4-head-notice" tone="info">{selectionNotice}</Notice>');
  const pendingAt = value.indexOf('id="pending-title"');
  assert.ok(headAt !== -1 && noticeAt !== -1 && pendingAt !== -1, "page head, notice and pending section must exist");
  assert.ok(headAt < noticeAt && noticeAt < pendingAt, "notice must live inside the page head, before the sections");
  assert.doesNotMatch(value, /<Notice tone="info">\{selectionNotice\}<\/Notice>/);
  assert.match(styles, /\.task4-head-notice\s*\{[^}]*position:\s*absolute/);
  assert.match(styles, /\.task4-head-notice\s*\{[^}]*top:\s*calc\(100% \+ 14px\)/);
});

test("history rows toggle from the whole row with a custom drawn checkbox (0911 点点第二批 6+10)", async () => {
  const value = await source("components/task4/HistoryClient.tsx");
  const styles = await source("components/task4/task4.css");
  assert.match(value, /data-interactive=\{interactive \|\| undefined\}/);
  assert.match(styles, /\.task4-rowline\[data-interactive="true"\]:hover\s*\{[^}]*background:\s*var\(--surface-container-low\)/);
  assert.match(styles, /\.task4-panel\s*\{[^}]*overflow:\s*hidden/);
  assert.match(value, /className="task4-check"/);
  assert.match(styles, /\.task4-check\s*\{[^}]*appearance:\s*none/);
  assert.match(styles, /\.task4-check\s*\{[^}]*width:\s*14px/);
  assert.match(styles, /\.task4-check\s*\{[^}]*border-radius:\s*50%/);
  assert.match(styles, /\.task4-check\s*\{[^}]*border:\s*1\.5px solid var\(--outline\)/);
  assert.match(styles, /\.task4-check:checked\s*\{[^}]*background-color:\s*var\(--primary\)/);
  assert.doesNotMatch(styles, /\.task4-check:checked\s*\{[^}]*background-image/);
  assert.match(styles, /\.task4-check:focus-visible\s*\{[^}]*outline:\s*none/);
  assert.match(styles, /\.task4-check:disabled\s*\{[^}]*cursor:\s*default/);
  assert.doesNotMatch(styles, /task4-sel-dot|task4-row-select/);
});

test("history filters runs and sessions by scenario name (0911 点点第二批 7a)", async () => {
  const value = await source("components/task4/HistoryClient.tsx");
  assert.match(value, /placeholder=\{t\("history\.filter\.placeholder"\)\}/);
  assert.match(value, /const normalizedFilter = scenarioFilter\.trim\(\)\.toLocaleLowerCase\(\)/);
  assert.match(value, /toLocaleLowerCase\(\)\.includes\(normalizedFilter\)/);
  assert.match(value, /runs\.filter\(\(run\) => selectedRunIds\.includes\(run\.id\)\)/);
  assert.match(value, /title=\{t\("history\.filter\.emptyTitle"\)\}/);
});

test("history groups run and analysis lists by day (0911 点点第二批 7b + 五轮对齐)", async () => {
  const value = await source("components/task4/HistoryClient.tsx");
  assert.match(value, /function trainingDayLabel/);
  assert.match(value, /function groupByDay/);
  assert.match(value, /className="task4-day-label"/);
  assert.equal(value.match(/groupByDay\(/g)?.length, 3);
  assert.match(value, /t\("history\.day\.today"\)/);
  assert.match(value, /t\("history\.day\.yesterday"\)/);
});

test("history run records section collapses by default with persisted state (0911 点点第二批 8)", async () => {
  const value = await source("components/task4/HistoryClient.tsx");
  assert.match(value, /"aiming-cookie\.ui\.history-runs-collapsed"/);
  assert.match(value, /const \[runRecordsOpen, setRunRecordsOpen\] = useState\(false\)/);
  assert.match(value, /window\.localStorage\.getItem\(RUNS_COLLAPSED_KEY\) === "1"/);
  assert.match(value, /window\.localStorage\.setItem\(RUNS_COLLAPSED_KEY/);
  assert.match(value, /aria-expanded=\{runRecordsOpen\}/);
  assert.match(value, /className="task4-sec-head task4-sec-collapsible" onClick=\{toggleRunRecords\}/);
});

test("history sticky page head fades rows out at its lower edge (0911 点点第二批 11)", async () => {
  const styles = await source("components/task4/task4.css");
  assert.match(styles, /\.task4-page-head::after\s*\{[^}]*linear-gradient\(to bottom, var\(--surface-container\), transparent\)/);
  assert.match(styles, /\.task4-page-head::after\s*\{[^}]*pointer-events:\s*none/);
});

test("history updated-at status row avoids layout jitter (0911 点点第二批 12)", async () => {
  const value = await source("components/task4/HistoryClient.tsx");
  const styles = await source("components/task4/task4.css");
  assert.match(value, /function relativeUpdatedAt/);
  assert.match(value, /setLastLoadedAt\(loadedAt\)/);
  assert.match(value, /t\("history\.relative\.hoursAgo", \{ n: Math\.floor\(minutes \/ 60\) \}\)/);
  assert.match(styles, /\.task4-refresh-text\s*\{[^}]*min-width:\s*96px/);
  assert.match(styles, /\.task4-refresh-text\s*\{[^}]*white-space:\s*nowrap/);
  assert.match(styles, /\.task4-refresh-icon\[data-loading="true"\]\s*\{[^}]*animation:\s*task4-refresh-spin/);
  assert.match(styles, /\.task4-refresh-status\[data-stale="true"\] \.task4-refresh-text\s*\{[^}]*color:\s*var\(--event-peak\)/);
  assert.match(styles, /@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*?\.task4-refresh-icon\[data-loading="true"\]\s*\{[^}]*animation:\s*none/);
  assert.match(value, /data-stale=\{updatedStale \|\| undefined\}/);
  assert.match(value, /aria-label=\{lastLoadedAt === null \? t\("history\.refresh\.ariaLoading"\) : t\("history\.refresh\.ariaUpdatedAt", \{ ago: relativeUpdatedAt\(nowTick, lastLoadedAt\) \}\)\}/);
});
