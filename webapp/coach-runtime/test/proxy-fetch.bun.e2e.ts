import assert from "node:assert/strict";
import * as net from "node:net";
import * as http from "node:http";

if ((globalThis as { Bun?: unknown }).Bun === undefined) {
  console.log("SKIP: bun-only e2e (run with `bun run test/proxy-fetch.bun.e2e.ts`)");
  process.exit(0);
}

const { installProxyFetch } = await import("../src/proxy-fetch.ts");

const connectTargets: string[] = [];
const proxy = net.createServer((socket) => {
  socket.once("data", (chunk: Buffer) => {
    const firstLine = chunk.toString("utf8").split("\r\n")[0] ?? "";
    connectTargets.push(firstLine);
    socket.destroy();
  });
  socket.on("error", () => {});
});
await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
const proxyPort = (proxy.address() as net.AddressInfo).port;

const local = http.createServer((_req, res) => {
  res.end("loopback-ok");
});
await new Promise<void>((resolve) => local.listen(0, "127.0.0.1", resolve));
const localPort = (local.address() as net.AddressInfo).port;

const { createWindowsProxyReader } = await import("../src/windows-proxy.ts");
const systemProxy = createWindowsProxyReader(() => `ProxyEnable    REG_DWORD    0x1\nProxyServer    REG_SZ    127.0.0.1:${proxyPort}`);
installProxyFetch({ env: {}, systemProxy });

let outboundFailed = false;
try {
  await fetch(new Request("https://proxy-e2e-target.invalid/x"), { signal: AbortSignal.timeout(3_000) });
} catch {
  outboundFailed = true;
}
assert.ok(outboundFailed, "outbound via dead fake proxy should fail");
assert.equal(connectTargets.length, 1, `expected exactly one CONNECT, got: ${JSON.stringify(connectTargets)}`);
assert.ok(
  connectTargets[0]!.startsWith("CONNECT proxy-e2e-target.invalid:443"),
  `unexpected CONNECT line: ${connectTargets[0]}`,
);

process.env.http_proxy = `http://127.0.0.1:${proxyPort}`;
process.env.no_proxy = "other.invalid";
const response = await fetch(`http://127.0.0.1:${localPort}/probe`, { signal: AbortSignal.timeout(3_000) });
assert.equal(await response.text(), "loopback-ok");
assert.equal(process.env.no_proxy, "other.invalid", "a direct request must preserve the process bypass settings");
assert.equal(connectTargets.length, 1, "loopback request must not hit the proxy");

proxy.close();
local.close();
console.log("PASS: CONNECT reached fake proxy for https target; loopback stayed direct");
process.exit(0);
