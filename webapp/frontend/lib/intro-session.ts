
export type IntroSessionStatus = {
  created: boolean;
  session_id: number | null;
  has_messages: boolean;
};
export type IntroSessionCreated = {
  created: boolean;
  session_id: number;
  run_ref: string | null;
  provider_ready: boolean;
};

export type IntroSessionDeps = {
  getStatus: (signal?: AbortSignal) => Promise<IntroSessionStatus>;
  create: (signal?: AbortSignal) => Promise<IntroSessionCreated>;
  onError?: (error: unknown) => void;
};

export async function triggerIntroSession(
  deps: IntroSessionDeps,
  signal?: AbortSignal,
): Promise<{ created: boolean; sessionId: number | null } | null> {
  try {
    const status = await deps.getStatus(signal);
    if (status.created && status.has_messages) {
      return { created: false, sessionId: status.session_id ?? null };
    }
    const created = await deps.create(signal);
    const sessionId = created.session_id;
    if (!Number.isSafeInteger(sessionId) || sessionId <= 0) {
      throw new Error("intro session response missing a valid session_id");
    }
    return { created: !status.created, sessionId };
  } catch (error) {
    if (isAbortError(error)) return null;
    deps.onError?.(error);
    return null;
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}
