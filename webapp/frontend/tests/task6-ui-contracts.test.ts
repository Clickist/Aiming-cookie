import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";


const root = path.resolve(import.meta.dirname, "..");

async function source(relativePath: string): Promise<string> {
  return readFile(path.join(root, relativePath), "utf8");
}

test("Coach 与 Settings 表面不出现裸色值或内联 color", async () => {
  const styles = await source("components/task6/task6.css");
  assert.doesNotMatch(styles, /#[0-9a-fA-F]{3,8}\b|\brgb\s*\(|\bhsl\s*\(/);
  const combined = `${await source("components/task6/CoachPanel.tsx")}\n${await source("components/task6/SettingsWorkspace.tsx")}`;
  assert.doesNotMatch(combined, /style=\{\{[^}]*color|#[0-9a-fA-F]{3,8}\b/);
});

test("Coach composer 的可访问名来自字典键", async () => {
  const panel = await source("components/task6/CoachPanel.tsx");
  assert.match(panel, /aria-label=\{t\("coach\.composer\.ariaLabel"\)\}/);
});

test("状态点与语义色跟随状态，而不是固定色", async () => {
  const shellStyles = await source("components/task3/task3.css");
  const panel = await source("components/kovaak/KovaaKConnectionPanel.tsx");
  const coach = await source("components/task6/CoachPanel.tsx");
  assert.match(shellStyles, /\.task3-coach-status-dot\[data-state="ready"\]/);
  assert.match(panel, /task6-ok/);
  assert.match(coach, /"completed"[\s\S]{0,40}"success"/);
});

test("KovaaK 连接面保持只读、不上屏第三方成绩单、同意门只在向导上下文", async () => {
  const panel = await source("components/kovaak/KovaaKConnectionPanel.tsx");
  const settings = await source("components/task6/SettingsWorkspace.tsx");
  assert.doesNotMatch(panel, /S2|Benchmark|成绩单|score-row|让 Coach 看看/);
  assert.doesNotMatch(settings, /S2|Benchmark/);
  assert.doesNotMatch(panel, /createCoachAgentRun|training-plan|execution|retest/);
  assert.match(panel, /context === "onboarding"[\s\S]{0,40}!identityConsent/);
});

test("Coach 运行控制走共享 API 适配器，不携带原始字段也不写训练记录", async () => {
  const coach = await source("components/task6/CoachPanel.tsx");
  assert.match(coach, /createCoachAgentRun/);
  assert.match(coach, /getCoachAgentRun/);
  assert.match(coach, /stopCoachAgentRun/);
  assert.match(coach, /retryCoachAgentRun/);
  assert.doesNotMatch(coach, /video_path|raw_trace|protobuf|api_key|access_token|refresh_token/);
  assert.doesNotMatch(coach, /createTrainingPlan|recordTrainingExecution|recordRetest|completeTraining/);
  assert.match(coach, /CoachPresentationText/);
  assert.match(coach, /defaultAnalysisRef/);
  const presentation = await source("components/task7/CoachPresentationText.tsx");
  assert.match(presentation, /CoachMessageText/);
  const text = await source("components/task7/CoachMessageText.tsx");
  assert.match(text, /parseTimeSegments/);
  assert.match(text, /from "@\/lib\/rich-text"/);
  assert.match(text, /task6-time-link/);
});

test("空对话首页只在没有消息与运行时出现，会话中不再有建议条", async () => {
  const panel = await source("components/task6/CoachPanel.tsx");
  assert.match(panel, /const homeMode = messages\.length === 0 && !run/);
  assert.doesNotMatch(panel, /suggestionItems/);
});

test("训练浮层收起时留在文档流内（0912 逐帧实锤：absolute 收起会重排成竖窄条）", async () => {
  const coach = await source("components/task6/CoachPanel.tsx");
  const styles = await source("components/task6/task6.css");
  assert.match(styles, /\.task6-training-reveal\s*\{[^}]*grid-template-rows:\s*0fr/);
  assert.match(styles, /\.task6-training-reveal\[data-state="open"\]\s*\{[^}]*grid-template-rows:\s*1fr/);
  assert.doesNotMatch(styles, /\.task6-training-reveal\[data-state="closed"\]/);
  assert.match(coach, /aria-hidden=\{!trainingExpanded/);
  assert.match(coach, /inert=\{!trainingExpanded/);
  assert.match(styles, /prefers-reduced-motion[\s\S]*\.task6-training-reveal/);
});

test("训练胶囊折叠态超限渐隐截断，展开态无阴影且 focus 橙圈退役", async () => {
  const coach = await source("components/task6/CoachPanel.tsx");
  const styles = await source("components/task6/task6.css");
  assert.match(coach, /setProperty\("--pop-folded-w"/);
  assert.match(coach, /pop\.dataset\.truncated/);
  assert.match(styles, /\[data-truncated="true"\][^{]*\{[^}]*text-overflow:\s*clip/);
  assert.match(styles, /\[data-truncated="true"\][^{]*\{[^}]*mask-image:\s*linear-gradient\(to right/);
  assert.match(styles, /--pop-open-w:\s*min\(300px,\s*100%\)/);
  assert.doesNotMatch(styles, /\.task6-training-pop\[data-open\]\s*\{[^}]*box-shadow/);
  assert.doesNotMatch(styles, /\.task6-training-pop:focus-within/);
  assert.match(styles, /\.task6-coach-floating\s*\{[^}]*opacity:\s*1;/);
  const shellStyles = await source("components/task3/task3.css");
  assert.match(shellStyles, /\.task3-coach-view\[data-video-open="true"\]\s+\.task6-coach-floating\s*\{[^}]*opacity:\s*0;[^}]*visibility:\s*hidden;[^}]*pointer-events:\s*none/);
});

test("讨论条常驻在滚动区之前，溢出菜单自带层级与无障碍状态（0918「点了没反应」守卫）", async () => {
  const coach = await source("components/task6/CoachPanel.tsx");
  const styles = await source("components/task6/task6.css");
  const barAt = coach.indexOf('className="task6-discussion-bar');
  const messagesAt = coach.indexOf('aria-label={t("coach.messages.label")}');
  assert.ok(barAt !== -1 && messagesAt !== -1, "讨论条与消息区都必须存在");
  assert.ok(barAt < messagesAt, "讨论条必须先于滚动消息区渲染");
  assert.match(coach, /groupDiscussionChips\(/);
  assert.match(coach, /aria-expanded=\{discussionOverflowOpen\}/);
  assert.match(styles, /\.task6-discussion-menu\s*\{[^}]*z-index:\s*3/);
  assert.match(coach, /document\.addEventListener\("mousedown", onPointerDown\)/);
  assert.match(coach, /isComposing \|\| event\.keyCode === 229[\s\S]{0,60}Escape[\s\S]{0,40}setDiscussionOverflowOpen\(false\)/);
});

test("工具步无点线时间线、停止态渲染收尾行、ETA 只对分析类命令显示", async () => {
  const coach = await source("components/task6/CoachPanel.tsx");
  const activity = await source("components/task6/CoachRunActivity.tsx");
  const styles = await source("components/task6/task6.css");
  assert.match(coach, /stopped=\{run\.status === "stopped"\}/);
  assert.match(activity, /coach\.activity\.stoppedRow/);
  assert.match(coach, /ANALYSIS_ETA_COMMANDS/);
  assert.match(coach, /computeAnalysisEtaSeconds\(/);
  assert.match(activity, /task6-tool-glyph/);
  assert.doesNotMatch(styles, /\.task6-tool-dot/);
  assert.doesNotMatch(activity, /task6-tool-dot/);
  assert.doesNotMatch(styles, /task6-composer-status/);
});

test("思考块默认折叠且展开权全归用户，折叠容器走 grid 行高过渡", async () => {
  const activity = await source("components/task6/CoachRunActivity.tsx");
  const styles = await source("components/task6/task6.css");
  assert.match(activity, /const \[open, setOpen\] = useState\(false\)/);
  assert.doesNotMatch(activity, /setAutoOpen|everStreamedRef|manualOpen/);
  assert.doesNotMatch(activity, /· 收起/);
  assert.match(styles, /\.task6-collapse\s*\{[^}]*grid-template-rows:\s*0fr/);
  assert.match(styles, /\.task6-collapse\[data-state="open"\]\s*\{[^}]*grid-template-rows:\s*1fr/);
  assert.match(styles, /\.task6-collapse-inner\s*\{[^}]*overflow:\s*hidden/);
  assert.match(styles, /prefers-reduced-motion[\s\S]*\.task6-collapse/);
});

test("面板头部/训练块/讨论条不靠 ::after 发丝线切开（0827/0912 拍板）", async () => {
  const styles = await source("components/task6/task6.css");
  assert.doesNotMatch(styles, /\.task6-coach-header::after/);
  assert.doesNotMatch(styles, /\.task6-current-training::after/);
  assert.doesNotMatch(styles, /\.task6-discussion-bar::after/);
});

test("capture 状态：首载 3 秒竞速放弃、连续 3 次失败才置不可用（阈值合同）", async () => {
  const settings = await source("components/task6/SettingsWorkspace.tsx");
  assert.match(settings, /CAPTURE_STATUS_FIRST_LOAD_TIMEOUT_MS\s*=\s*3_000/);
  assert.match(settings, /CAPTURE_UNAVAILABLE_POLL_LIMIT\s*=\s*3/);
  for (const constant of ["CAPTURE_STATUS_FIRST_LOAD_TIMEOUT_MS", "CAPTURE_UNAVAILABLE_POLL_LIMIT"]) {
    assert.ok(settings.split(constant).length - 1 >= 2, `${constant} 必须既有定义也有消费`);
  }
  assert.match(settings, /Promise\.race\(/);
  assert.match(settings, /unavailableStreak < CAPTURE_UNAVAILABLE_POLL_LIMIT/);
});

test("设置页 hash 深链继续认历史锚点（旧链接可达）", async () => {
  const settings = await source("components/task6/SettingsWorkspace.tsx");
  assert.match(settings, /window\.location\.hash/);
  assert.match(settings, /hashchange/);
  for (const legacyAnchor of ["kovaak-directories", "external-telemetry", "app-update"]) {
    assert.match(settings, new RegExp(`"${legacyAnchor}":`), legacyAnchor);
  }
});

test("设置页窄断点隐藏左导航", async () => {
  const styles = await source("components/task6/task6-settings.css");
  const narrow = styles.slice(styles.indexOf("@media (max-width: 839px)"));
  assert.match(narrow, /\.task6-settings-nav\s*\{\s*display:\s*none;/);
  assert.doesNotMatch(narrow, /\.task6-settings-nav-title/);
});

test("已退役的 Coach/Settings 结构、类名与措辞不得复活", async () => {
  const coach = await source("components/task6/CoachPanel.tsx");
  const settings = await source("components/task6/SettingsWorkspace.tsx");
  const shell = await source("components/task3/AppShell.tsx");
  const styles = `${await source("components/task6/task6.css")}\n${await source("components/task6/task6-settings.css")}`;
  const shellStyles = await source("components/task3/task3.css");
  assert.doesNotMatch(shell, /CoachSidebar|layoutMode/);
  assert.doesNotMatch(coach, /task6-coach-availability|<span className="task6-coach-state" data-state=|suggestionItems|task6-training-actions/);
  assert.doesNotMatch(coach, /当前训练项目|尚未绑定可启动的 KovaaK 场景|项目暂不可用|· 收起|steam:\/\//);
  assert.doesNotMatch(settings, /profile_default|偏好只保存在本机|Stats 自动读取优先|一键清空/);
  assert.doesNotMatch(settings, /<Account|from "@clerk\//);
  for (const name of [
    "task6-coach-top",
    "task6-coach-body",
    "task6-coach-context",
    "task6-resizer",
    "task6-coach-sidebar",
    "task6-coach-scrim",
    "task6-info-tooltip",
    "task6-settings-open",
    "task6-tool-dot",
    "task6-composer-status",
    "task6-training-actions",
  ]) {
    assert.doesNotMatch(styles, new RegExp(`${name}\\b`), name);
  }
  for (const name of ["task3-coach-rail", "task3-coach-content"]) {
    assert.doesNotMatch(shellStyles, new RegExp(`${name}\\b`), name);
  }
});

test("被打断（应用重启）的回复给重新回答入口，且只挂在最后一条消息上", async () => {
  const coach = await source("components/task6/CoachPanel.tsx");
  assert.match(coach, /message\.interrupted \?[\s\S]{0,400}coach\.message\.interrupted/);
  assert.match(coach, /coach\.message\.interruptedRetry/);
  assert.match(coach, /index === messages\.length - 1 && interruptedRetryText\(index\) !== null/);
  assert.match(coach, /sendText\(interruptedRetryText\(index\) \?\? "", \{ force: true \}\)/);
  assert.match(coach, /disabled=\{composerBusy \|\| pendingRunStart\}/);
});

test("Coach 回合活跃时存储位置入口被劝返，更新面板禁装并说明", async () => {
  const settings = await source("components/task6/SettingsWorkspace.tsx");
  assert.match(settings, /const changeLocation = async \(\) => \{\s*\n\s*if \(getCoachRunActive\(\)\) \{\s*\n\s*notify\(t\("settings\.storage\.location\.coachBusy"\)\);\s*\n\s*return;/);
  assert.match(settings, /const restoreLocation = async \(\) => \{\s*\n\s*if \(getCoachRunActive\(\)\) \{\s*\n\s*notify\(t\("settings\.storage\.location\.coachBusy"\)\);\s*\n\s*return;/);
  assert.match(settings, /useCoachRunActive\(\)/);
  assert.match(settings, /disabled=\{coachRunActive\} onClick=\{\(\) => void installNow\(\)\}/);
  assert.match(settings, /\{coachRunActive \? t\("update\.prompt\.noteCoachBusy"\) : null\}/);
});
