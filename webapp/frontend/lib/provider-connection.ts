import { useSyncExternalStore } from "react";
import type { CoachAgentRunV1 } from "./types";

// A run response has no provider id. Bind it to the active profile when submitted,
// so a late response from a previous profile cannot change the current badge.
let activeProfileId: number | null = null;
const runProfiles = new Map<string, number>();
const lastResult = new Map<number, { failed: boolean; at: number }>();
const listeners = new Set<() => void>();

export function setActiveConnectionProfile(id: number | null) {
  activeProfileId = id;
}

export function activeConnectionProfile() {
  return activeProfileId;
}

export function observeProviderRun(run: CoachAgentRunV1, submittedProfile?: number | null) {
  const id = submittedProfile === undefined ? runProfiles.get(run.run_ref) : submittedProfile;
  if (id == null) return run;
  if (run.status === "queued" || run.status === "running") {
    runProfiles.set(run.run_ref, id);
    return run;
  }
  runProfiles.delete(run.run_ref);
  const failed = run.status === "failed" && run.error?.domain === "network";
  if (failed || run.status === "succeeded") {
    setProviderConnectionFailed(id, failed, run.finished_at ? Date.parse(run.finished_at) : Date.now());
  }
  return run;
}

export function setProviderConnectionFailed(id: number, failed: boolean, at = Date.now()) {
  const previous = lastResult.get(id);
  if (previous && previous.at > at) return;
  lastResult.set(id, { failed, at });
  if (failed !== (previous?.failed ?? false)) {
    for (const listener of listeners) listener();
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useProviderConnectionFailed(id: number | null) {
  return useSyncExternalStore(subscribe, () => id !== null && lastResult.get(id)?.failed === true, () => false);
}
