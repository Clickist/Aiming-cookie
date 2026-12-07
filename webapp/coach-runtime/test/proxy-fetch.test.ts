import assert from "node:assert/strict";
import test from "node:test";

import { installProxyFetch, resolveProxyForUrl as resolve } from "../src/proxy-fetch.ts";
import { createWindowsProxyReader } from "../src/windows-proxy.ts";
import { createResilientFetch } from "../src/net-resilience.ts";

const PROXY = "http://proxy.internal:7897";
const resolveProxyForUrl = (url: string, env: Record<string, string>) => resolve(url, env, () => null);

function registry(server: string, bypass = "", enabled = 1) {
  return { ProxyEnable: enabled, ProxyServer: server, ProxyOverride: bypass, AutoConfigURL: "" };
}

test("Windows single and per-scheme proxy addresses are used when that scheme has no environment proxy", () => {
  const single = createWindowsProxyReader(() => registry("127.0.0.1:7897"));
  for (const scheme of ["http", "https"]) {
    assert.equal(resolve(scheme + "://api.example", {}, single), "http://127.0.0.1:7897");
    assert.equal(resolve(scheme + "://api.example", { ALL_PROXY: PROXY }, single), PROXY);
  }
  const split = createWindowsProxyReader(() => registry("http=one:81;https=https://two:82"));
  assert.equal(resolve("https://api.example", { HTTP_PROXY: PROXY }, split), "https://two:82");
  assert.equal(resolve("http://api.example", {}, split), "http://one:81");
  const httpOnly = createWindowsProxyReader(() => registry("http=one:81"));
  assert.equal(resolve("https://api.example", {}, httpOnly), null);
  assert.equal(resolve("https://api.example", {}, createWindowsProxyReader(() => registry("old:90", "", 0))), null);
});

test("Windows exceptions combine with NO_PROXY, including local names, ports, wildcards and loopback", () => {
  const read = createWindowsProxyReader(() => registry("proxy:81", "<local>;*.corp.test;192.168.*;only.test:8443"));
  const env = { ALL_PROXY: PROXY, NO_PROXY: ".env.test" };
  for (const host of ["printer", "a.corp.test", "192.168.8.9", "only.test:8443", "a.env.test", "127.0.0.1", "localhost", "[::1]"]) {
    assert.equal(resolve("https://" + host, env, read), null, host);
  }
  for (const host of ["only.test:443", "notcorp.test", "192x168x8.test"]) {
    assert.equal(resolve("https://" + host, env, read), PROXY, host);
  }
});

test("registry changes take effect after 30 seconds, and a PAC-only configuration logs without exposing its URL", () => {
  let clock = 0;
  let content = registry("first:81");
  const warnings: string[] = [];
  const read = createWindowsProxyReader(() => content, () => clock, (line) => warnings.push(line));
  const route = () => resolve("https://outside.test", {}, read);
  assert.equal(route(), "http://first:81");
  content = registry("second:82");
  clock = 29_999;
  assert.equal(route(), "http://first:81");
  clock++;
  assert.equal(route(), "http://second:82");
  content = { ...registry("", "", 0), AutoConfigURL: "https://private.test/pac" };
  clock += 30_000;
  assert.equal(route(), null);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /PAC/);
  assert.ok(!warnings[0]!.includes("private.test"));
});

test("a failed lookup keeps the last settings and reports only its exit code", () => {
  let clock = 0;
  const warnings: string[] = [];
  const read = createWindowsProxyReader(() => {
    if (clock) throw Object.assign(new Error("private proxy details"), { status: 1 });
    return registry("proxy:81");
  }, () => clock, (warning) => warnings.push(warning));
  const original = read();
  clock = 30_000;
  assert.deepEqual(read(), original);
  assert.match(warnings[0]!, /exit_1/);
  assert.doesNotMatch(warnings[0]!, /private proxy details/);
});

test("a failed system proxy never triggers direct IPv4 rescue, even with a previous sticky rescue", async () => {
  let directCalls = 0;
  const refused = Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" });
  const read = createWindowsProxyReader(() => registry("proxy:81", "direct.example"));
  const request = createResilientFetch({
    primary: async () => { throw refused; },
    usesProxy: (url) => resolve(url, {}, read) !== null,
    forced4: async () => { directCalls++; return new Response("direct"); },
    dns4: async () => [], dns6: async () => [], writeLog: () => {},
  });
  await assert.rejects(request("https://external.example"), (error) => error === refused);
  assert.equal(directCalls, 0);
  assert.equal(await (await request("https://direct.example")).text(), "direct");
  await assert.rejects(request("https://external.example"), (error) => error === refused);
  assert.equal(directCalls, 1);
});

test("resolveProxyForUrl honors per-scheme proxy env (curl semantics)", () => {
  const env = { HTTPS_PROXY: PROXY, HTTP_PROXY: "http://http-only:8080" };
  assert.equal(resolveProxyForUrl("https://auth.x.ai/oauth2/device/code", env), PROXY);
  assert.equal(resolveProxyForUrl("http://example.com/api", env), "http://http-only:8080");
});

test("resolveProxyForUrl reads lowercase env and falls back to ALL_PROXY", () => {
  assert.equal(
    resolveProxyForUrl("https://auth.x.ai", { https_proxy: "http://lower:1" }),
    "http://lower:1",
  );
  assert.equal(resolveProxyForUrl("https://auth.x.ai", { ALL_PROXY: PROXY }), PROXY);
  assert.equal(resolveProxyForUrl("http://example.com", { all_proxy: PROXY }), PROXY);
});

test("resolveProxyForUrl appends scheme to scheme-less proxy values", () => {
  assert.equal(resolveProxyForUrl("https://auth.x.ai", { HTTPS_PROXY: "127.0.0.1:7897" }), "http://127.0.0.1:7897");
});

test("loopback targets are never proxied regardless of env", () => {
  const env = { HTTPS_PROXY: PROXY, HTTP_PROXY: PROXY };
  for (const url of [
    "http://127.0.0.1:8000/api/health",
    "https://127.200.1.2:9/x",
    "http://localhost:3000/",
    "https://localhost/x",
    "http://[::1]:8080/v1",
    "http://0.0.0.0/x",
  ]) {
    assert.equal(resolveProxyForUrl(url, env), null, url);
  }
});

test("NO_PROXY entries: wildcard, exact host, dot suffix", () => {
  const env = { HTTPS_PROXY: PROXY };
  assert.equal(resolveProxyForUrl("https://auth.x.ai", { HTTPS_PROXY: PROXY, NO_PROXY: "*" }), null);
  assert.equal(resolveProxyForUrl("https://x.ai", { HTTPS_PROXY: PROXY, NO_PROXY: "x.ai" }), null);
  assert.equal(resolveProxyForUrl("https://api.x.ai", { HTTPS_PROXY: PROXY, NO_PROXY: ".x.ai" }), null);
  assert.equal(resolveProxyForUrl("https://api.x.ai", { HTTPS_PROXY: PROXY, NO_PROXY: "*.x.ai" }), null);
  assert.equal(resolveProxyForUrl("https://notx.ai", { HTTPS_PROXY: PROXY, NO_PROXY: "x.ai" }), PROXY);
  assert.equal(resolveProxyForUrl("https://API.X.AI", { HTTPS_PROXY: PROXY, NO_PROXY: "x.ai" }), null);
});

test("no proxy env means direct connection", () => {
  assert.equal(resolveProxyForUrl("https://auth.x.ai", {}), null);
  assert.equal(resolveProxyForUrl("not a url", { HTTPS_PROXY: PROXY }), null);
  assert.equal(resolveProxyForUrl("ftp://example.com", { HTTPS_PROXY: PROXY }), null);
});

test("installed wrapper passes init through verbatim on node runtime (proxy injection is bun-only)", async () => {
  const calls: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
  const spy = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ input, init });
    return new Response("ok");
  }) as typeof fetch;

  installProxyFetch({
    fetchImpl: spy,
    env: { HTTPS_PROXY: PROXY },
    warn: () => {},
  });

  await fetch("https://outbound.test/device/code", { method: "POST" });
  await fetch("http://127.0.0.1:8000/api/health");
  await fetch(new URL("https://outbound.test/via-url-object"));

  assert.equal(calls.length, 3);
  for (const call of calls) {
    assert.equal((call.init as RequestInit & { proxy?: string })?.proxy, undefined);
  }
  assert.equal((calls[0]!.init as RequestInit)?.method, "POST");
});
