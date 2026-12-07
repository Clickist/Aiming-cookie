import assert from "node:assert/strict";
import { test } from "node:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

import SessionRail from "../components/task7/SessionRail";
import { CoachConnectionDot } from "../components/task3/CoachConnectionDot";
import { createCoachAgentRun, getCoachAgentRun, retryCoachAgentRun, setDefaultProviderProfile, testProviderProfile } from "../lib/api";
import { memberChipView } from "../lib/member";
import { useProviderConnectionFailed } from "../lib/provider-connection";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Rail({ profileId }: { profileId: number }) {
  const name = "Custom " + profileId;
  const failed = useProviderConnectionFailed(profileId);
  const chip = memberChipView(null, { providerName: name, connected: true, failed });
  return <>
    <CoachConnectionDot capability="ready" failed={failed} />
    <SessionRail sessions={[]} account={{ ...chip, engine: name, pct: null }} />
  </>;
}

test("BYOK rail follows completed provider requests, through network failures, retries and a change of profile", async (ctx) => {
  const originalFetch = globalThis.fetch;
  Reflect.set(globalThis, "window", new EventTarget());
  let response: unknown;
  globalThis.fetch = async () => Response.json(response);
  let renderer!: ReactTestRenderer;
  ctx.after(async () => {
    try { await act(() => renderer.unmount()); }
    finally {
      globalThis.fetch = originalFetch;
      Reflect.deleteProperty(globalThis, "window");
    }
  });
  const select = async (profileId: number) => {
    response = { id: profileId };
    await setDefaultProviderProfile(profileId);
    await act(() => {
      const rail = <Rail profileId={profileId} />;
      if (renderer) renderer.update(rail);
      else renderer = create(rail);
    });
  };
  const assertStatus = (text: string, tone: string) => {
    const chip = renderer.root.findByProps({ "data-kind": "byok" });
    assert.equal(chip.props["data-tone"], tone);
    assert.equal(chip.findByProps({ className: "task7-session-rail__account-status" }).children.join(""), text);
    const dot = renderer.root.findByProps({ className: "task3-coach-status-dot" });
    assert.equal(dot.props["data-state"], tone === "error" ? "unavailable" : "ready");
  };
  const submit = async (ref: string, parent?: string) => {
    response = { run_ref: ref, status: "queued", error: null };
    await act(async () => { if (parent) await retryCoachAgentRun(parent); else await createCoachAgentRun("hello"); });
  };
  const complete = async (ref: string, error?: { domain: string; code: string }) => {
    response = { run_ref: ref, status: error ? "failed" : "succeeded", error };
    await act(async () => { await getCoachAgentRun(ref); });
  };

  await select(1);
  assertStatus("⚙ Custom 1 · 已连接", "default");
  await submit("earlier-session");
  await submit("r1");
  await complete("r1", { domain: "network", code: "network_transient" });
  assertStatus("⚙ Custom 1 · 连接异常", "error");
  response = { run_ref: "earlier-session", status: "succeeded", finished_at: "2026-01-01T00:00:00Z" };
  await act(async () => { await getCoachAgentRun("earlier-session"); });
  assertStatus("⚙ Custom 1 · 连接异常", "error");
  await submit("r2", "r1");
  assertStatus("⚙ Custom 1 · 连接异常", "error");
  await complete("r2");
  assertStatus("⚙ Custom 1 · 已连接", "default");
  await submit("r3");
  await select(2);
  await complete("r3", { domain: "network", code: "service_overloaded" });
  assertStatus("⚙ Custom 2 · 已连接", "default");
  await submit("r4");
  await complete("r4", { domain: "model", code: "quota_exhausted" });
  assertStatus("⚙ Custom 2 · 已连接", "default");
  await select(1);
  assertStatus("⚙ Custom 1 · 连接异常", "error");
  response = { profile_id: 1, status: "ready" };
  await act(async () => { await testProviderProfile(1); });
  assertStatus("⚙ Custom 1 · 已连接", "default");
});
