#!/usr/bin/env node
import { createHash } from "node:crypto";
import { manualWindowsProxy, queryInternetSettings, windowsProxyErrorCode } from "./src/windows-proxy.ts";
import { installProxyFetch } from "./src/proxy-fetch.ts";

import { registerBunOAuthFlows } from "../../third_party/pi/packages/ai/src/bun-oauth.ts";

if (process.platform === "win32" && process.argv.slice(2).includes("--check-windows-proxy")) {
  try {
    const settings = manualWindowsProxy(queryInternetSettings());
    console.log(createHash("sha256").update(JSON.stringify(settings)).digest("hex"));
  } catch (error) {
    process.stderr.write(`Windows proxy check failed (${windowsProxyErrorCode(error)})\n`);
    process.exit(1);
  }
  process.exit(0);
}

installProxyFetch();
if ((globalThis as { Bun?: unknown }).Bun !== undefined) {
  registerBunOAuthFlows();
}

import {
  DEFAULT_SIDECAR_HOST,
  DEFAULT_SIDECAR_PORT,
  startSidecarServer,
} from "./src/sidecar-server.ts";
import { ensureAppDataDirs } from "./src/app-data.ts";
import { installProcessGuards } from "./src/process-guards.ts";

installProcessGuards();

ensureAppDataDirs();

const port = Number(process.env.COACH_SIDECAR_PORT ?? String(DEFAULT_SIDECAR_PORT));
const host = process.env.COACH_SIDECAR_HOST ?? DEFAULT_SIDECAR_HOST;

const server = startSidecarServer({ host, port });

server.on("listening", () => {
  const address = server.address();
  const bound =
    typeof address === "object" && address !== null
      ? `http://${host}:${address.port}`
      : `http://${host}:${port}`;
  process.stderr.write(`coach sidecar listening on ${bound}\n`);
});

server.on("error", (error) => {
  process.stderr.write(
    `coach sidecar failed: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});

if (process.env.AIMING_COOKIE_WATCH_PARENT_STDIN === "1") {
  process.stdin.resume();
  process.stdin.once("end", () => {
    server.close();
    server.closeAllConnections?.();
    process.exit(0);
  });
}
