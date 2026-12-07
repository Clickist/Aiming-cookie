import assert from "node:assert/strict";
import { test } from "node:test";

import { installAndRelaunch } from "./updater";

test("completed installation distinguishes a returned relaunch from a rejected relaunch", async () => {
  const install = async () => undefined;
  assert.deepEqual(await installAndRelaunch(install, async () => undefined), {
    status: "restart-required",
    relaunch: "returned",
  });
  assert.deepEqual(await installAndRelaunch(install, async () => { throw new Error("relaunch failed"); }), {
    status: "restart-required",
    relaunch: "failed",
  });
});

test("installation failure rejects without attempting relaunch", async () => {
  let relaunchCalls = 0;
  await assert.rejects(
    installAndRelaunch(async () => { throw new Error("download failed"); }, async () => { relaunchCalls += 1; }),
    /download failed/,
  );
  assert.equal(relaunchCalls, 0);
});
