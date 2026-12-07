"use client";

import { useEffect, useRef, useState, type ComponentType } from "react";

import { CoachMessageText } from "@/components/task7/CoachMessageText";
import { t } from "@/lib/i18n";
import {
  IconChart,
  IconChevronDown,
  IconDatabase,
  IconFileText,
  IconFolder,
  IconSearch,
  IconSettings,
  IconSpark,
} from "@/ui/icons";


export interface CoachToolStep {
  key: string;
  label: string;
  meta: string | null;
  state: "done" | "active" | "fail";
  command: string | null;
  durationMs?: number | null;
  startedAtMs?: number | null;
  etaSeconds?: number | null;
  argsPreview?: string | null;
  resultPreview?: string | null;
}

export type CoachWorkSegment =
  | {
    kind: "thinking";
    key: string;
    text: string;
    streaming: boolean;
    startedAtMs: number | null;
    frozenMs: number | null;
  }
  | { kind: "tool"; step: CoachToolStep }
  | { kind: "compaction"; key: string; startedAtMs: number | null };

export function freezeThinkingSegment(
  segment: Extract<CoachWorkSegment, { kind: "thinking" }>,
  text: string | null,
  frozenAtMs: number | null,
): Extract<CoachWorkSegment, { kind: "thinking" }> {
  return {
    ...segment,
    text: text ?? segment.text,
    streaming: false,
    frozenMs:
      segment.frozenMs
      ?? (segment.startedAtMs != null && frozenAtMs != null && frozenAtMs > segment.startedAtMs
        ? frozenAtMs - segment.startedAtMs
        : null),
  };
}

export function mergeThinkingTextPartial(
  segments: CoachWorkSegment[],
  text: string,
  options: { segmented: boolean; createKey: () => string; nowMs: number },
): CoachWorkSegment[] {
  if (!text.trim()) return segments;
  const next = [...segments];
  if (options.segmented) {
    for (let i = next.length - 1; i >= 0; i -= 1) {
      const segment = next[i];
      if (segment.kind !== "thinking") continue;
      next[i] = { ...segment, text };
      return next;
    }
    next.push({
      kind: "thinking",
      key: options.createKey(),
      text,
      streaming: true,
      startedAtMs: options.nowMs,
      frozenMs: null,
    });
    return next;
  }

  const index = next.findIndex((segment) => segment.kind === "thinking");
  if (index >= 0) {
    const segment = next[index];
    if (segment?.kind === "thinking") next[index] = { ...segment, text };
  } else {
    next.push({
      kind: "thinking",
      key: options.createKey(),
      text,
      streaming: true,
      startedAtMs: options.nowMs,
      frozenMs: null,
    });
  }
  return next;
}

export function startThinkingTurn(
  segments: CoachWorkSegment[],
  options: { key: string; previousText: string | null; frozenAtMs: number; startedAtMs: number },
): CoachWorkSegment[] {
  const next = [...segments];
  for (let i = next.length - 1; i >= 0; i -= 1) {
    const segment = next[i];
    if (segment.kind !== "thinking") continue;
    if (segment.streaming) next[i] = freezeThinkingSegment(segment, options.previousText, options.frozenAtMs);
    break;
  }
  next.push({
    kind: "thinking",
    key: options.key,
    text: "",
    streaming: true,
    startedAtMs: options.startedAtMs,
    frozenMs: null,
  });
  return next;
}

export function settleTerminalWorkSegments(
  segments: CoachWorkSegment[],
  settledAtMs: number | null,
): CoachWorkSegment[] {
  let changed = false;
  const next = segments.flatMap((segment) => {
    if (segment.kind === "compaction") {
      changed = true;
      return [];
    }
    if (segment.kind === "thinking" && segment.streaming) {
      changed = true;
      return [freezeThinkingSegment(segment, null, settledAtMs)];
    }
    if (segment.kind === "tool" && segment.step.state === "active") {
      changed = true;
      return [{ kind: "tool" as const, step: { ...segment.step, state: "fail" as const } }];
    }
    return [segment];
  });
  return changed ? next : segments;
}

function formatClock(totalSeconds: number): string {
  const safe = Math.max(0, Math.round(totalSeconds));
  const minutes = Math.floor(safe / 60);
  const seconds = String(safe % 60).padStart(2, "0");
  return `${minutes}:${seconds}`;
}

function formatDuration(ms: number): string {
  return ms >= 10_000 ? formatClock(ms / 1000) : t("coach.activity.durationSeconds", { n: (ms / 1000).toFixed(1) });
}

export function ElapsedTicker({
  sinceMs,
  etaSeconds = null,
}: {
  sinceMs: number | null;
  etaSeconds?: number | null;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (sinceMs === null) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [sinceMs]);

  if (sinceMs === null) {
    return etaSeconds != null ? <span className="task6-tool-eta">{t("coach.activity.eta", { n: etaSeconds })}</span> : null;
  }
  const elapsedSeconds = (now - sinceMs) / 1000;
  const etaVisible = etaSeconds != null && elapsedSeconds <= etaSeconds;
  return (
    <span className="task6-tool-eta" aria-live="off">
      {formatClock(elapsedSeconds)}
      {etaVisible ? <> {t("coach.activity.etaSuffix", { n: etaSeconds })}</> : null}
    </span>
  );
}

type GlyphComponent = ComponentType<{ className?: string; "data-live"?: boolean | undefined }>;

const COMMAND_GLYPHS: Record<string, GlyphComponent> = {
  read: IconFileText,
  write: IconFileText,
  ls: IconFolder,
  get_analysis_summary: IconFileText,
  get_coach_knowledge: IconFileText,
  run_product_command: IconDatabase,
  "run.list": IconDatabase,
  "history.list": IconDatabase,
  "kovaak_scores.lookup": IconSearch,
  "kovaak_scores.refresh_connected": IconSearch,
  "eloshapes.query": IconSearch,
  "purchase_links.lookup": IconSearch,
  "profile.aiming.snapshot": IconSearch,
  "peripheral_profile.get": IconSearch,
  "history.trend": IconChart,
  "analysis.compare": IconChart,
  "analysis.create_from_run": IconChart,
  "analysis.retry": IconChart,
  "analysis.outcomes.timeline": IconChart,
};

function CommandGlyph({ command }: { command: string | null }) {
  const Glyph = (command != null ? COMMAND_GLYPHS[command] : undefined) ?? IconSettings;
  return <Glyph className="task6-tool-glyph" />;
}


export function CoachThinkingBlock({
  text,
  streaming,
  frozenSeconds = null,
  startedAtMs = null,
}: {
  text: string | null;
  streaming: boolean;
  frozenSeconds?: number | null;
  startedAtMs?: number | null;
}) {
  const [open, setOpen] = useState(false);
  const bodyRef = useRef<HTMLDivElement | null>(null);

  const hasContent = typeof text === "string" && text.trim().length > 0;

  useEffect(() => {
    if (!open) return;
    bodyRef.current?.scrollTo({ top: bodyRef.current.scrollHeight });
  }, [text, open]);

  if (!hasContent && !streaming && frozenSeconds == null) return null;

  return (
    <div className="task6-think-block" data-open={open}>
      <button
        aria-expanded={open}
        className="task6-think-head"
        onClick={() => setOpen(!(open))}
        type="button"
      >
        <IconSpark className="task6-think-glyph" data-live={streaming || undefined} />
        {streaming ? (
          <>
            <span className="task6-shimmer-text">{t("coach.activity.thinking")}</span>
            <ElapsedTicker sinceMs={startedAtMs} />
          </>
        ) : (
          <span className="task6-tool-meta">
            {frozenSeconds != null ? t("coach.activity.thinkingDuration", { n: Math.max(1, Math.round(frozenSeconds / 1000)) }) : t("coach.activity.thinkingDone")}
          </span>
        )}
        <IconChevronDown aria-hidden="true" className="task6-caret" data-open={open} />
      </button>
      <div className="task6-collapse" data-state={open ? "open" : "closed"} inert={!open || undefined}>
        <div className="task6-collapse-inner">
          <div className="task6-think-body" ref={bodyRef}>
            {hasContent ? <CoachMessageText text={text} /> : null}
          </div>
        </div>
      </div>
    </div>
  );
}

function CoachCompactionRow() {
  return (
    <div className="task6-tool-step" data-state="active" role="listitem">
      <IconSpark className="task6-think-glyph" data-live />
      <span className="task6-tool-body">
        <span className="task6-tool-label task6-shimmer-text">{t("coach.activity.compacting")}</span>
      </span>
    </div>
  );
}


function StepBody({ step }: { step: CoachToolStep }) {
  return (
    <>
      {step.meta ? <span className="task6-tool-meta">{step.meta}</span> : null}
      {step.state === "active" ? (
        <ElapsedTicker sinceMs={step.startedAtMs ?? null} etaSeconds={step.etaSeconds ?? null} />
      ) : null}
      {step.state === "done" && step.durationMs != null && Number.isFinite(step.durationMs) ? (
        <span className="task6-tool-eta">{formatDuration(step.durationMs)}</span>
      ) : null}
    </>
  );
}

function StepDetail({ step, open }: { step: CoachToolStep; open: boolean }) {
  const nonEmpty = (value: string | null | undefined): value is string =>
    typeof value === "string" && value.trim().length > 0;
  const first = [step.argsPreview, step.resultPreview].find(nonEmpty);
  const details = step.state === "fail"
    ? [step.argsPreview, step.resultPreview].filter(nonEmpty)
    : first
      ? [first]
      : [];
  return (
    <div className="task6-collapse" data-state={open ? "open" : "closed"} inert={!open || undefined}>
      <div className="task6-collapse-inner">
        {details.map((detail, index) => (
          <pre className="task6-tool-detail" key={index}>{detail}</pre>
        ))}
      </div>
    </div>
  );
}

function hasStepDetail(step: CoachToolStep): boolean {
  return (step.argsPreview ?? "").trim().length > 0 || (step.resultPreview ?? "").trim().length > 0;
}

function CaretToggle({ open, onToggle, label }: { open: boolean; onToggle: () => void; label: string }) {
  return (
    <button
      aria-expanded={open}
      aria-label={open ? t("coach.activity.collapseDetail", { label }) : t("coach.activity.expandDetail", { label })}
      className="task6-caret-toggle"
      onClick={onToggle}
      type="button"
    >
      <IconChevronDown aria-hidden="true" className="task6-caret" data-open={open} />
    </button>
  );
}

function WorkStepLine({ step }: { step: CoachToolStep }) {
  const [open, setOpen] = useState(false);
  const expandable = (step.state === "done" || step.state === "fail") && hasStepDetail(step);
  const toggle = () => setOpen(!open);
  return (
    <li className="task6-tool-step" data-state={step.state}>
      <CommandGlyph command={step.command} />
      <span className="task6-tool-body">
        {expandable ? (
          <button aria-expanded={open} className="task6-tool-detail-toggle" onClick={toggle} type="button">
            {step.label}
          </button>
        ) : (
          <span className={`task6-tool-label${step.state === "active" ? " task6-shimmer-text" : ""}`}>
            {step.label}
          </span>
        )}
        <StepBody step={step} />
        <StepDetail step={step} open={open} />
      </span>
      {expandable ? <CaretToggle open={open} onToggle={toggle} label={step.label} /> : null}
    </li>
  );
}

function stepBrief(step: CoachToolStep): string | null {
  const raw = step.argsPreview ?? "";
  for (const field of ["path", "query", "item_name", "file", "analysis_ref"]) {
    const match = new RegExp(`"${field}"\\s*:\\s*"([^"]{1,96})"`).exec(raw);
    if (match) return match[1];
  }
  return null;
}

function GroupStepLine({ step }: { step: CoachToolStep }) {
  const brief = stepBrief(step) ?? step.meta;
  const hasText = brief != null && brief.trim().length > 0;
  const duration =
    step.durationMs != null && Number.isFinite(step.durationMs) && step.durationMs >= 1000
      ? formatDuration(step.durationMs)
      : null;
  return (
    <li className="task6-tool-step task6-tool-step--brief" data-state="done">
      <span className="task6-tool-body">
        {hasText ? <span className="task6-tool-meta">{brief}</span> : null}
        {duration ? <span className="task6-tool-eta">{duration}</span> : null}
      </span>
    </li>
  );
}

function WorkGroupLine({ label, steps }: { label: string; steps: CoachToolStep[] }) {
  const [open, setOpen] = useState(false);
  const count = steps.length;
  const totalMs = steps.reduce((sum, s) => sum + (typeof s.durationMs === "number" ? s.durationMs : 0), 0);
  const expandable = steps.some((step) => (stepBrief(step) ?? step.meta)?.trim().length ? true : false);
  const summary = count > 1
    ? (totalMs >= 1000
        ? t("coach.activity.groupSummaryTotal", { label, count, duration: formatDuration(totalMs) })
        : t("coach.activity.groupSummary", { label, count }))
    : label;
  const toggle = () => setOpen(!open);
  return (
    <li className="task6-tool-step" data-state="done">
      <CommandGlyph command={steps[0]?.command ?? null} />
      <span className="task6-tool-body">
        {expandable ? (
          <button aria-expanded={open} className="task6-tool-detail-toggle" onClick={toggle} type="button">
            {summary}
          </button>
        ) : (
          <span className="task6-tool-label">{summary}</span>
        )}
        {expandable ? (
          <div className="task6-collapse" data-state={open ? "open" : "closed"} inert={!open || undefined}>
            <div className="task6-collapse-inner">
              <ul className="task6-done-list">
                {steps.map((step) => (
                  <GroupStepLine key={step.key} step={step} />
                ))}
              </ul>
            </div>
          </div>
        ) : null}
      </span>
      {expandable ? <CaretToggle open={open} onToggle={toggle} label={summary} /> : null}
    </li>
  );
}

export function CoachWorkStream({
  segments,
  stopped = false,
}: {
  segments: CoachWorkSegment[];
  stopped?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  type Row =
    | { kind: "thinking"; segment: Extract<CoachWorkSegment, { kind: "thinking" }> }
    | { kind: "compaction"; segment: Extract<CoachWorkSegment, { kind: "compaction" }> }
    | { kind: "group"; label: string; steps: CoachToolStep[] }
    | { kind: "tool"; step: CoachToolStep };

  const rows: Row[] = [];
  for (const segment of segments) {
    if (segment.kind === "thinking") {
      rows.push({ kind: "thinking", segment });
      continue;
    }
    if (segment.kind === "compaction") {
      rows.push({ kind: "compaction", segment });
      continue;
    }
    const { step } = segment;
    if (step.state !== "done") {
      rows.push({ kind: "tool", step });
      continue;
    }
    const last = rows[rows.length - 1];
    if (last && last.kind === "group" && last.label === step.label) {
      last.steps.push(step);
    } else {
      rows.push({ kind: "group", label: step.label, steps: [step] });
    }
  }

  const visible = rows.filter((row) => row.kind !== "thinking" || row.segment.text.trim().length > 0 || row.segment.streaming);
  if (visible.length === 0 && !stopped) return null;

  let hasLive = false;
  let startMs: number | null = null;
  let endMs: number | null = null;
  let activityLabel: string | null = null;
  const noteStep = (step: CoachToolStep) => {
    if (step.state === "active") {
      hasLive = true;
      activityLabel = activityLabel ?? step.label;
    }
    if (step.startedAtMs != null) {
      startMs = startMs === null ? step.startedAtMs : Math.min(startMs, step.startedAtMs);
      const stepEnd = step.state === "done" && step.durationMs != null
        ? step.startedAtMs + step.durationMs
        : step.startedAtMs;
      endMs = endMs === null ? stepEnd : Math.max(endMs, stepEnd);
    }
  };
  for (const row of visible) {
    if (row.kind === "thinking") {
      if (row.segment.streaming) {
        hasLive = true;
        activityLabel = activityLabel ?? t("coach.activity.thinking");
      }
      if (row.segment.startedAtMs != null) {
        startMs = startMs === null ? row.segment.startedAtMs : Math.min(startMs, row.segment.startedAtMs);
        const segEnd = row.segment.frozenMs != null ? row.segment.startedAtMs + row.segment.frozenMs : null;
        if (segEnd != null) endMs = endMs === null ? segEnd : Math.max(endMs, segEnd);
      }
    } else if (row.kind === "compaction") {
      hasLive = true;
      activityLabel = activityLabel ?? t("coach.activity.compacting");
      if (row.segment.startedAtMs != null) {
        startMs = startMs === null ? row.segment.startedAtMs : Math.min(startMs, row.segment.startedAtMs);
      }
    } else if (row.kind === "group") {
      row.steps.forEach(noteStep);
    } else {
      noteStep(row.step);
    }
  }

  return (
    <div aria-label={t("coach.activity.process")} className="task6-work-stream" role="list" data-summarized="true">
      <button
        aria-expanded={expanded}
        className="task6-work-summary"
        onClick={() => setExpanded(!(expanded))}
        type="button"
      >
        <IconChevronDown aria-hidden="true" className="task6-caret" data-open={expanded} />
        {startMs != null ? (
          hasLive ? (
            <span className="task6-work-summary-label">
              {t("coach.activity.worked")}&nbsp;<ElapsedTicker sinceMs={startMs} />
            </span>
          ) : endMs != null && endMs > startMs ? (
            <span className="task6-work-summary-label">{t("coach.activity.workedFor", { duration: formatDuration(endMs - startMs) })}</span>
          ) : (
            <span className="task6-work-summary-label">{t("coach.activity.process")}</span>
          )
        ) : (
          <span className="task6-work-summary-label">{t("coach.activity.process")}</span>
        )}
        {activityLabel ? <span className="task6-work-summary-activity">{activityLabel}</span> : null}
      </button>
      <div className="task6-collapse" data-state={expanded ? "open" : "closed"} inert={!expanded || undefined}>
        <div className="task6-collapse-inner">
          {visible.map((row, index) => {
            if (row.kind === "thinking") {
              const segment = row.segment;
              return (
                <CoachThinkingBlock
                  key={segment.key}
                  frozenSeconds={segment.frozenMs}
                  startedAtMs={segment.startedAtMs}
                  streaming={segment.streaming}
                  text={segment.text}
                />
              );
            }
            if (row.kind === "compaction") {
              return <CoachCompactionRow key={row.segment.key} />;
            }
            if (row.kind === "group") {
              return <WorkGroupLine key={`g${index}`} label={row.label} steps={row.steps} />;
            }
            return <WorkStepLine key={row.step.key} step={row.step} />;
          })}
          {stopped ? (
            <div className="task6-tool-step" data-state="stopped" role="listitem">
              <CommandGlyph command={null} />
              <span className="task6-tool-body">
                <span className="task6-tool-label">{t("coach.activity.stoppedRow")}</span>
              </span>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
