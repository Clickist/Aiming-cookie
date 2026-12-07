
import { parseTimeSegments } from "./rich-text";

export interface CoachTimepoint {
  id: string;
  timeMs: number;
  label: string;
}

export const COACH_TIMEPOINT_LIMIT = 8;
export const COACH_TIMEPOINT_DEDUPE_MS = 300;

const LABEL_MIN_CHARS = 4;
const LABEL_MAX_CHARS = 12;
const COACH_TIMEPOINT_FALLBACK_LABEL = "回看点";
const COACH_TIMEPOINT_FALLBACK_LABEL_EN = "replay";

const HAN_RE = /[\u3400-\u4dbf\u4e00-\u9fff]/;

function prefixPhrase(prefix: string): string {
  let end = prefix.length;
  while (end > 0 && !HAN_RE.test(prefix[end - 1])) end -= 1;
  let start = end;
  while (start > 0 && HAN_RE.test(prefix[start - 1])) start -= 1;
  const run = prefix.slice(start, end);
  return run.length >= LABEL_MIN_CHARS ? run.slice(-LABEL_MAX_CHARS) : "";
}

function suffixPhrase(suffix: string): string {
  let index = 0;
  while (index < suffix.length && !HAN_RE.test(suffix[index]) && !/[A-Za-z0-9]/.test(suffix[index])) {
    index += 1;
  }
  let phrase = "";
  while (
    index < suffix.length
    && phrase.length < LABEL_MAX_CHARS
    && (HAN_RE.test(suffix[index]) || /[A-Za-z0-9]/.test(suffix[index]))
  ) {
    phrase += suffix[index];
    index += 1;
  }
  return phrase;
}


const EN_PHRASE_PREFIX_RE = /[A-Za-z0-9][A-Za-z0-9'’ -]*$/;
const EN_PHRASE_RE = /[A-Za-z0-9][A-Za-z0-9'’ -]*/;

function capEnPhraseAtWordBoundary(phrase: string, fromEnd: boolean): string {
  if (phrase.length <= LABEL_MAX_CHARS) return phrase;
  const cutIndex = fromEnd ? phrase.length - LABEL_MAX_CHARS : LABEL_MAX_CHARS;
  const cut = fromEnd ? phrase.slice(cutIndex) : phrase.slice(0, cutIndex);
  const midWord = fromEnd ? phrase[cutIndex - 1] !== " " : phrase[cutIndex] !== " ";
  if (!midWord) return cut.trim();
  const boundary = fromEnd ? cut.indexOf(" ") : cut.lastIndexOf(" ");
  if (boundary >= 0) return fromEnd ? cut.slice(boundary + 1) : cut.slice(0, boundary);
  const wordBoundary = fromEnd ? phrase.lastIndexOf(" ") : phrase.indexOf(" ");
  return wordBoundary > 0 ? (fromEnd ? phrase.slice(wordBoundary + 1) : phrase.slice(0, wordBoundary)) : phrase;
}

function prefixPhraseEn(prefix: string): string {
  const run = EN_PHRASE_PREFIX_RE.exec(prefix)?.[0];
  if (!run) return "";
  const phrase = run.replace(/\s+/g, " ").trim();
  if (phrase.length < LABEL_MIN_CHARS) return "";
  return capEnPhraseAtWordBoundary(phrase, true);
}

function suffixPhraseEn(suffix: string): string {
  const run = EN_PHRASE_RE.exec(suffix)?.[0];
  if (!run) return "";
  const phrase = run.replace(/\s+/g, " ").trim();
  if (phrase.length < LABEL_MIN_CHARS) return "";
  return capEnPhraseAtWordBoundary(phrase, false);
}

export function projectCoachTimepoints(
  messages: ReadonlyArray<string>,
  options: { limit?: number; maxMs?: number } = {},
): CoachTimepoint[] {
  const { limit = COACH_TIMEPOINT_LIMIT, maxMs } = options;
  const gathered: CoachTimepoint[] = [];
  messages.forEach((text, messageIndex) => {
    const segments = parseTimeSegments(text);
    const prose = segments.filter((piece) => !piece.chip).map((piece) => piece.text).join("");
    const isZh = HAN_RE.test(prose) || !/[A-Za-z]/.test(prose);
    const fallbackLabel = isZh ? COACH_TIMEPOINT_FALLBACK_LABEL : COACH_TIMEPOINT_FALLBACK_LABEL_EN;
    let chipIndex = 0;
    let previousText = "";
    segments.forEach((piece, pieceIndex) => {
      if (!piece.chip) {
        previousText = piece.text;
        return;
      }
      const chip = piece.chip;
      const timeMs = chip.kind === "range" ? chip.startMs : chip.timeMs;
      const suffix = segments.slice(pieceIndex + 1).find((next) => !next.chip)?.text ?? "";
      const label = isZh
        ? (prefixPhrase(previousText) || suffixPhrase(suffix) || fallbackLabel)
        : (prefixPhraseEn(previousText) || suffixPhraseEn(suffix) || fallbackLabel);
      const withinRange = timeMs >= 0 && (maxMs === undefined || timeMs <= maxMs);
      if (withinRange) {
        gathered.push({ id: `coach-${messageIndex}-${chipIndex}`, timeMs, label });
      }
      chipIndex += 1;
    });
  });
  const deduped: CoachTimepoint[] = [];
  for (const point of gathered) {
    if (deduped.some((kept) => Math.abs(kept.timeMs - point.timeMs) <= COACH_TIMEPOINT_DEDUPE_MS)) continue;
    deduped.push(point);
  }
  return deduped
    .sort((left, right) => left.timeMs - right.timeMs)
    .slice(0, limit);
}


export interface CoachMessageRefInput {
  id: number;
  role: string;
  created_at?: string | null;
  content?: string;
}

export interface CoachAnalysisRefInput {
  id: number;
  attached_at?: string | null;
}

export function normalizeCoachTimestamp(value: string | null | undefined): number | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const trimmed = value.trim();
  const utcNaive = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(trimmed);
  const parsed = Date.parse(utcNaive ? `${trimmed.replace(" ", "T")}Z` : trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

export function resolveCoachMessageAnalysisRefs(
  messages: ReadonlyArray<CoachMessageRefInput>,
  refs: ReadonlyArray<CoachAnalysisRefInput>,
): Map<number, string[]> {
  const table = new Map<number, string[]>();
  const mountTimes = refs.map((ref) => normalizeCoachTimestamp(ref.attached_at));
  const allMountTimesUnknown = mountTimes.every((time) => time === null);
  let assistantSeen = 0;
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    const anchorCount = message.content === undefined
      ? 1
      : parseTimeSegments(message.content).filter((piece) => piece.chip).length;
    if (refs.length === 0) {
      table.set(message.id, []);
    } else if (allMountTimesUnknown) {
      const analysisRef = `analysis:${refs[Math.min(assistantSeen, refs.length - 1)]!.id}`;
      table.set(message.id, Array(anchorCount).fill(analysisRef));
      assistantSeen += 1;
    } else {
      const at = normalizeCoachTimestamp(message.created_at);
      let nearest = -1;
      for (let index = 0; index < refs.length; index++) {
        const mountAt = mountTimes[index];
        if (at !== null && mountAt !== null && mountAt <= at) nearest = index;
      }
      const selectedIndex = nearest >= 0 ? nearest : 0;
      const selectedTime = mountTimes[selectedIndex];
      const sameTurnMounts = nearest < 0 || selectedTime === null
        ? []
        : mountTimes.flatMap((time, index) => time === selectedTime ? [index] : []);
      if (anchorCount > 1 && sameTurnMounts.length > 1) {
        table.set(message.id, Array.from({ length: anchorCount }, (_, index) =>
          `analysis:${refs[sameTurnMounts[Math.min(index, sameTurnMounts.length - 1)]]!.id}`));
      } else {
        const analysisRef = `analysis:${refs[selectedIndex]!.id}`;
        table.set(message.id, Array(anchorCount).fill(analysisRef));
      }
    }
  }
  return table;
}
