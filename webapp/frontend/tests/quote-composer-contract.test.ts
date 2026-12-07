import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";


const root = path.resolve(import.meta.dirname, "..");

async function source(relativePath: string): Promise<string> {
  return readFile(path.join(root, relativePath), "utf8");
}

function chunkBetween(text: string, startMarker: string, endMarker: string): string {
  const start = text.indexOf(startMarker);
  const end = endMarker === "" ? text.length : text.indexOf(endMarker, start + startMarker.length);
  assert.ok(start !== -1, `marker missing: ${startMarker}`);
  return text.slice(start, end === -1 ? text.length : end);
}

test("selection evaluation is anchored to a single non-streaming assistant article", async () => {
  const panel = await source("components/task6/CoachPanel.tsx");
  assert.match(panel, /onMouseUp=\{handleMessagesMouseUp\}/);
  assert.match(panel, /evaluateAssistantSelection\(\{/);
  assert.match(panel, /messageArticleFromNode\(selection\?\.anchorNode/);
  assert.match(panel, /messageArticleFromNode\(selection\?\.focusNode/);
  const partialChunk = chunkBetween(panel, 'data-streaming={composerBusy ? "true" : undefined}', "</article>");
  assert.match(partialChunk, /data-streaming=\{composerBusy \? "true" : undefined\}/);
});

test("selection toolbar appears with one Quote action and every close path is wired", async () => {
  const panel = await source("components/task6/CoachPanel.tsx");
  const toolbarChunk = chunkBetween(panel, 'className="task6-selection-toolbar"', "</section>");
  assert.match(toolbarChunk, /<button onClick=\{addQuoteFromSelection\} type="button">\{t\("coach\.selection\.quote"\)\}<\/button>/);
  assert.match(toolbarChunk, /onMouseDown=\{\(event\) => event\.preventDefault\(\)\}/);
  assert.match(toolbarChunk, /onMouseUp=\{\(event\) => event\.stopPropagation\(\)\}/);
  const closeEffect = chunkBetween(panel, "if (!selectionBar) return undefined;", "addQuoteFromSelection");
  assert.match(closeEffect, /addEventListener\("scroll"/);
  assert.match(closeEffect, /addEventListener\("selectionchange"/);
  assert.match(closeEffect, /if \(event\.key === "Escape"\) setSelectionBar\(null\)/);
  assert.match(closeEffect, /addEventListener\("mousedown", onPointerDown\)/);
  assert.match(closeEffect, /selectionToolbarRef\.current\.contains\(event\.target as Node\)/);
  assert.match(closeEffect, /if \(event\.isComposing || event\.keyCode === 229\) return;/);
});

test("clicking Quote consumes the mouseup snapshot, rejects oversize, and refocuses the textarea", async () => {
  const panel = await source("components/task6/CoachPanel.tsx");
  const action = chunkBetween(panel, "const addQuoteFromSelection", "/** 删除单条引用块");
  assert.match(action, /snapshotQuote\(selectionBar\.text\)/);
  assert.match(action, /QUOTE_MAX_CHARS/);
  assert.match(action, /setQuotes\(\(current\) => \[\.\.\.current, \{ id: quoteSeqRef\.current, text: snapshot\.text \}\]\)/);
  assert.ok(action.indexOf("removeAllRanges") < action.indexOf("textareaRef.current?.focus"));
});

test("outbound composition funnels enqueue and submit through one gate", async () => {
  const panel = await source("components/task6/CoachPanel.tsx");
  const gate = chunkBetween(panel, "const composeOutgoing", "const submitComposer");
  assert.match(gate, /composeQuotedContent\(\{ quotes, text: draft \}\)/);
  assert.match(gate, /isWithinSendBudget\(composed\)/);
  assert.match(gate, /SEND_BUDGET_CHARS/);
  const submitAt = panel.indexOf("const submitComposer");
  const composeAt = panel.indexOf("const composeOutgoing");
  assert.ok(submitAt > composeAt, "compose gate must be declared before its consumers");
  const sendTextBody = panel.slice(
    panel.indexOf("const sendText = async ("),
    panel.indexOf("const composeOutgoing"),
  );
  assert.match(sendTextBody, /enqueueQueuedItem\(active\.session_id, content/);
  assert.match(sendTextBody, /setMentionRefs\(\[\]\)/);
});

test("quote-only sends are blocked with a visible hint at both gates (拍板①)", async () => {
  const panel = await source("components/task6/CoachPanel.tsx");
  const gate = chunkBetween(panel, "const composeOutgoing", "const submitComposer");
  assert.match(gate, /notify\(t\("coach\.send\.quoteOnly"\)\)/);
  const idleSend = chunkBetween(panel, 'aria-label={t("coach.composer.sendLabel")}', "<IconSend /></button>");
  assert.match(idleSend, /disabled=\{!draft\.trim\(\)(?: \|\| sendBlockedByMember)?\}/);
  assert.match(idleSend, /t\("coach\.send\.quoteOnly"\)/);
});

test("quotes are consumed optimistically on send and restored when the send fails", async () => {
  const panel = await source("components/task6/CoachPanel.tsx");
  const sendText = chunkBetween(panel, "const sendText = async", "const composeOutgoing");
  const acceptBlock = chunkBetween(sendText, "optimisticId = appendOptimisticUserMessage(content)", "pushSentHistory(content)");
  assert.match(acceptBlock, /setQuotes\(\[\]\)/);
  const failureBlock = chunkBetween(sendText, "} catch (error) {", "} finally {");
  assert.match(failureBlock, /rollbackOptimisticSend\(optimisticId, content, quotesSnapshot, refsSnapshot\)/);
  const rollback = chunkBetween(panel, "const rollbackOptimisticSend =", "const sendText = async");
  assert.match(rollback, /setDraft\(\(current\) => restoreCoachDraftAfterFailure\(current, content\)\)/);
  assert.match(rollback, /setQuotes\(\(current\) => restoreCoachSelectionAfterFailure\(current, quotesSnapshot\)\)/);
  assert.match(rollback, /setMentionRefs\(\(current\) => restoreCoachSelectionAfterFailure\(current, refsSnapshot\)\)/);
});

test("composer renders removable locked quote blocks in the slot above the textarea", async () => {
  const panel = await source("components/task6/CoachPanel.tsx");
  const listAt = panel.indexOf('className="task6-quote-list"');
  const inputAt = panel.indexOf('className="task6-composer-input"');
  assert.ok(listAt !== -1 && inputAt !== -1);
  assert.ok(listAt < inputAt, "quote blocks must render above the composer input");
  const listChunk = panel.slice(listAt, inputAt);
  assert.match(listChunk, /quotes\.map\(\(quote\) => \(/);
  assert.match(listChunk, /\{quoteHeader\(\)\}<\/span>/);
  assert.match(listChunk, /title=\{quote\.text\}\>\{quote\.text\}/);
  assert.match(listChunk, /label=\{t\("coach\.quote\.removeLabel"\)\} onClick=\{\(\) => removeQuote\(quote\.id\)\}/);
});

test("quote blocks and mention chips animate in on mount and out before removal", async () => {
  const panel = await source("components/task6/CoachPanel.tsx");
  const styles = await source("components/task6/task6.css");
  const reduced = await source("components/task3/task3.css");
  assert.match(panel, /function useExitAnimation/);
  assert.match(panel, /const \{ exitingKeys: exitingQuoteIds, requestExit: removeQuote, finalize: finalizeQuoteRemoval \}/);
  assert.match(panel, /const \{ exitingKeys: exitingMentionTokens, requestExit: removeMentionRef, finalize: finalizeMentionRefRemoval \}/);
  const listAt = panel.indexOf('className="task6-quote-list"');
  const inputAt = panel.indexOf('className="task6-composer-input"');
  const quoteChunk = panel.slice(listAt, inputAt);
  assert.match(quoteChunk, /data-exiting=\{exitingQuoteIds\.includes\(quote\.id\) \|\| undefined\}/);
  assert.match(quoteChunk, /event\.animationName === "task6-quote-out"\) finalizeQuoteRemoval\(quote\.id\)/);
  const mentionAt = panel.indexOf('data-mention-refs="true"');
  const mentionChunk = panel.slice(mentionAt, listAt);
  assert.match(mentionChunk, /data-mention-refs="true"/);
  assert.match(mentionChunk, /data-exiting=\{exitingMentionTokens\.includes\(ref\.token\) \|\| undefined\}/);
  assert.match(mentionChunk, /onClick=\{\(\) => removeMentionRef\(ref\.token\)\}/);
  assert.match(styles, /@keyframes task6-quote-in\s*\{[\s\S]*?translateY\(-4px\) scale\(0\.96\)/);
  assert.match(styles, /@keyframes task6-quote-out\s*\{[\s\S]*?opacity:\s*0;[\s\S]*?transform:\s*scale\(0\.96\)/);
  assert.match(styles, /\.task6-quote-list > \.task6-quote-block,[\s\S]*?\.task6-queue-chips > \.task6-queue-chip\s*\{[^}]*animation:\s*task6-quote-in 160ms/);
  assert.match(styles, /\.task6-quote-list > \.task6-quote-block\[data-exiting\],[\s\S]*?\.task6-queue-chips > \.task6-queue-chip\[data-exiting\]\s*\{[^}]*animation:\s*task6-quote-out 140ms/);
  assert.match(reduced, /\.task6-quote-list > \.task6-quote-block\[data-exiting\][\s\S]*?animation:\s*none/);
  assert.match(reduced, /\.task6-queue-chips > \.task6-queue-chip\[data-exiting\][\s\S]*?animation:\s*none/);
});

test("draft persistence upgrades to envelope v2 and restores quotes with the scoped key", async () => {
  const panel = await source("components/task6/CoachPanel.tsx");
  assert.match(
    panel,
    /const restored = readCoachDraftEnvelope\(window\.localStorage, draftStorageKey\);\s*setDraft\(restored\.text\);\s*setQuotes\(restored\.quotes\);/,
  );
  assert.match(
    panel,
    /setTimeout\(\s*\(\) => writeCoachDraftEnvelope\(window\.localStorage, draftStorageKey, \{ text: draft, quotes \}\),\s*COACH_DRAFT_DEBOUNCE_MS,/s,
  );
  assert.match(panel, /\[draft, quotes, draftStorageKey\]/);
});

test("sent user messages echo serialized quotes and legacy content passes through", async () => {
  const panel = await source("components/task6/CoachPanel.tsx");
  assert.match(panel, /<UserMessageBody content=\{message\.content\} \/>\s*\)/);
  const body = chunkBetween(panel, "function UserMessageBody", "export function CoachPanel");
  assert.match(body, /parseQuotedContent\(content\)/);
  assert.match(body, /parsed\.quotes\.map\(\(text, index\) => \(/);
  assert.match(body, /<p>\{parsed\.text\}<\/p>/);
});
