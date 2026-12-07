import type { CoachThreadMessageOut } from "./types";

export async function loadCoachSessionIfCurrent<T>(options: {
  sessionId: number;
  revision: number;
  currentRevision: () => number;
  signal: AbortSignal;
  load: (sessionId: number, signal: AbortSignal) => Promise<T>;
  commit: (value: T) => void;
}): Promise<boolean> {
  const value = await options.load(options.sessionId, options.signal);
  if (options.signal.aborted || options.revision !== options.currentRevision()) return false;
  options.commit(value);
  return true;
}

export function mergeCoachSessionMessages(
  current: CoachThreadMessageOut[],
  backendMessages: CoachThreadMessageOut[],
  optimisticOwnerIds: number[],
): CoachThreadMessageOut[] {
  const ownerIds = new Set(optimisticOwnerIds);
  const optimistic = current.filter((message) => message.id < 0 && ownerIds.has(message.id));
  const backendKeys = new Set(backendMessages.map((message) => `${message.role}\x00${message.content}`));
  const uniqueOptimistic = optimistic.filter(
    (message) => !backendKeys.has(`${message.role}\x00${message.content}`),
  );
  return [...backendMessages, ...uniqueOptimistic];
}

export function removeOptimisticCoachMessage<T extends { id: number }>(
  messages: T[],
  optimisticId: number,
): T[] {
  return messages.filter((message) => message.id !== optimisticId);
}

export function restoreCoachDraftAfterFailure(current: string, failedContent: string): string {
  return current.trim() ? current : failedContent;
}

export function restoreCoachSelectionAfterFailure<T>(current: T[], snapshot: T[]): T[] {
  return current.length ? current : snapshot;
}
