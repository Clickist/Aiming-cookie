import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";

import { queryInternetSettings } from "../src/windows-proxy.ts";

test("read the four Internet Settings values from an isolated HKCU key", { skip: process.platform !== "win32" }, () => {
  const key = "Software\\AimingCookieProxyTest-" + randomUUID();
  const reg = (...args: string[]) => execFileSync(join(process.env.SystemRoot!, "System32", "reg.exe"), args, {
    windowsHide: true, stdio: "pipe",
  });
  const path = "HKCU\\" + key;
  reg("add", path);
  try {
    assert.deepEqual(queryInternetSettings(key), {});
    reg("add", path, "/v", "ProxyEnable", "/t", "REG_DWORD", "/d", "1");
    reg("add", path, "/v", "ProxyServer", "/d", "proxy.test:80");
    const bypass = "printer;*.test;".repeat(40);
    reg("add", path, "/v", "ProxyOverride", "/d", bypass);
    reg("add", path, "/v", "AutoConfigURL", "/t", "REG_EXPAND_SZ", "/d", "%SystemRoot%/proxy.pac");
    assert.deepEqual(queryInternetSettings(key), {
      ProxyEnable: 1, ProxyServer: "proxy.test:80", ProxyOverride: bypass,
      AutoConfigURL: process.env.SystemRoot + "/proxy.pac",
    });
    assert.deepEqual(queryInternetSettings(key + "\\absent"), {});
    const unicode = "例外😀;".repeat(100);
    reg("add", path, "/v", "ProxyOverride", "/d", unicode, "/f");
    assert.equal(queryInternetSettings(key).ProxyOverride, unicode);
    if (process.versions.bun) {
      reg("add", path, "/v", "ProxyEnable", "/t", "REG_SZ", "/d", "1", "/f");
      assert.throws(() => queryInternetSettings(key), { code: 1630 });
    }
  } finally {
    reg("delete", path, "/f");
  }
});
