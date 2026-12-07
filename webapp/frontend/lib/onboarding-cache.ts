const ONBOARDING_DONE_KEY = "aiming-cookie.onboarding.completed";

export function readOnboardingCompletedFlag(): boolean | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(ONBOARDING_DONE_KEY);
    if (raw === "1") return true;
    if (raw === "0") return false;
    return null;
  } catch {
    return null;
  }
}

export function writeOnboardingCompletedFlag(done: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(ONBOARDING_DONE_KEY, done ? "1" : "0");
  } catch {
  }
}
