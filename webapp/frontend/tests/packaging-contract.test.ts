import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";

const frontendRoot = path.resolve(import.meta.dirname, "..");
const repoRoot = path.resolve(frontendRoot, "..", "..");
const invariantChecker = path.join(repoRoot, "scripts", "check-frontend-invariants.mjs");
const execFileAsync = promisify(execFile);

async function source(relativePath: string): Promise<string> {
  return readFile(path.join(frontendRoot, relativePath), "utf8");
}

test("Tauri embeds the static export and enables the NSIS bundle", async () => {
  const config = JSON.parse(await source("src-tauri/tauri.conf.json"));
  assert.equal(config.build.frontendDist, "../out");
  assert.equal(config.bundle.active, true);
  assert.deepEqual(config.bundle.targets, ["nsis"]);
  assert.equal(config.app.windows.length, 1);
  assert.equal(config.app.windows[0].label, "main");
});

test("Tauri package uses the app toolbar instead of a native title bar", async () => {
  const config = JSON.parse(await source("src-tauri/tauri.conf.json"));
  const capability = JSON.parse(await source("src-tauri/capabilities/default.json"));
  assert.equal(config.app.windows[0].decorations, false);
  assert.equal(config.app.windows[0].visible, false);
  assert.deepEqual(capability.permissions.filter((permission: string) => permission.startsWith("core:window:")), [
    "core:window:allow-close",
    "core:window:allow-is-maximized",
    "core:window:allow-minimize",
    "core:window:allow-set-focus",
    "core:window:allow-show",
    "core:window:allow-start-dragging",
    "core:window:allow-toggle-maximize",
  ]);
});

test("Next production build is a static export", async () => {
  const config = await source("next.config.ts");
  assert.match(config, /output:\s*"export"/);
  assert.match(config, /images:\s*\{\s*unoptimized:\s*true/);
});

test("Coach session route is a static-export-compatible single page", async () => {
  const page = await source("app/s/page.tsx");
  assert.doesNotMatch(page, /generateStaticParams|\[sessionId\]/);
  assert.match(page, /CoachWorkspacePage/);
  assert.ok(!existsSync(path.join(frontendRoot, "app", "s", "[sessionId]")),
    "dynamic [sessionId] directory must not exist");
});

test("build:tauri emits out/index.html and the static /s shell", { timeout: 240_000 }, async () => {
  await execFileAsync("npm.cmd", ["run", "build:tauri"], {
    cwd: frontendRoot,
    timeout: 200_000,
    maxBuffer: 10 * 1024 * 1024,
    shell: true,
  });
  assert.ok(existsSync(path.join(frontendRoot, "out", "index.html")),
    "out/index.html must exist after build:tauri");
  assert.ok(existsSync(path.join(frontendRoot, "out", "s", "index.html")),
    "out/s/index.html must exist after build:tauri");
  await execFileAsync(process.execPath, [invariantChecker], {
    cwd: frontendRoot,
    maxBuffer: 10 * 1024 * 1024,
  });
});

test("build:tauri gates on the frontend invariant checker", { timeout: 240_000 }, async () => {
  const script = await source("../../scripts/build-tauri-frontend.ps1");
  assert.match(script, /check-frontend-invariants\.mjs/,
    "build:tauri must run scripts/check-frontend-invariants.mjs after the build");
  assert.match(script, /Frontend build invariant check failed/,
    "the invariant checker must fail the build, not warn");
  assert.match(script, /\.env\.production\.local/,
    "the build must mirror production env files into the staging build dir");
  assert.match(script, /aiming-cookie-desktop-\*/,
    "the build must purge the tauri asset embed cache");
  const pkg = JSON.parse(await source("package.json"));
  assert.equal(pkg.scripts["check:frontend-invariants"],
    "node ../../scripts/check-frontend-invariants.mjs");
});

test("frontend invariant checker detects uninlined NEXT_PUBLIC_* chunks", { timeout: 60_000 }, async () => {
  const fixtureRoot = await mkdtemp(path.join(tmpdir(), "ac-frontend-invariants-"));
  const chunks = path.join(fixtureRoot, "_next", "static", "chunks");
  await mkdir(chunks, { recursive: true });

  try {
    const staleChunk = path.join(chunks, "stale.js");
    await writeFile(
      staleChunk,
      'let w=e.default.env.NEXT_PUBLIC_DIAGNOSTICS_UPLOAD_TOKEN??"";fetch(u,{headers:{"X-AC-Token":w}})',
      "utf8",
    );
    await assert.rejects(
      execFileAsync(process.execPath, [invariantChecker, fixtureRoot], { cwd: frontendRoot }),
      (error: Error & { code?: number }) => error.code === 1,
      "the checker must exit 1 when the env symbol is still present",
    );

    await rm(staleChunk, { force: true });
    await writeFile(
      path.join(chunks, "fresh.js"),
      'fetch(u,{headers:{"X-AC-Token":"0123456789012345678901234567890123456789012345"}})',
      "utf8",
    );
    const { stdout, stderr } = await execFileAsync(process.execPath, [invariantChecker, fixtureRoot], { cwd: frontendRoot });
    assert.match(`${stdout}${stderr}`, /已内联/);
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true });
  }
});

test("frontend invariant checker resolves minified identifiers in their lexical scope", { timeout: 60_000 }, async () => {
  const fixtureRoot = await mkdtemp(path.join(tmpdir(), "ac-frontend-invariants-scope-"));
  const chunks = path.join(fixtureRoot, "_next", "static", "chunks");
  await mkdir(chunks, { recursive: true });

  try {
    const validChunk = path.join(chunks, "valid.js");
    await writeFile(
      validChunk,
      'function a(){let e=""}function b(){let e="0123456789012345678901234567890123456789012345";fetch(u,{headers:{"X-AC-Token":e}})}',
      "utf8",
    );
    await execFileAsync(process.execPath, [invariantChecker, fixtureRoot], { cwd: frontendRoot });

    await writeFile(
      validChunk,
      'function a(){let e="0123456789012345678901234567890123456789012345"}function b(){let e="";fetch(u,{headers:{"X-AC-Token":e}})}',
      "utf8",
    );
    await assert.rejects(
      execFileAsync(process.execPath, [invariantChecker, fixtureRoot], { cwd: frontendRoot }),
      (error: Error & { code?: number }) => error.code === 1,
      "an unrelated non-empty assignment must not hide an empty token in another scope",
    );
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true });
  }
});

test("legacy analysis routes stay bounded compatibility redirects", async () => {
  const shell = await source("app/analysis/page.tsx");
  const legacy = await source("app/analysis/[analysisId]/page.tsx");
  assert.match(shell, /redirect\("\/history"\)/);
  assert.match(legacy, /redirect\("\/history"\)/);
  assert.match(legacy, /generateStaticParams/);
});

test("Windows packaging keeps signing explicit and resource builds source-independent", async () => {
  const buildScript = await source("../../scripts/build-windows-installer.ps1");
  const runtimeScript = await source("../../scripts/build-windows-runtime.ps1");
  assert.match(buildScript, /Unsigned mode is explicit/);
  assert.match(buildScript, /CertificateThumbprint/);
  assert.match(buildScript, /Get-AuthenticodeSignature/);
  assert.match(runtimeScript, /PyInstaller/);
  for (const name of ["scipy", "pandas", "plotly", "cv2", "PIL", "pyarrow"]) {
    assert.ok(runtimeScript.includes(`"--exclude-module", "${name}"`), name);
    const leakCheck = runtimeScript.match(/foreach \(\$name in @\(([^)]+)\)\)/);
    assert.ok(leakCheck?.[1].includes(`"${name}"`), name);
  }
  assert.match(runtimeScript, /--compile/);
  assert.match(runtimeScript, /coach-system\.md/);
});

test("Windows runtime stages and checks only the production telemetry files", async () => {
  const script = await source("../../scripts/build-windows-runtime.ps1");
  const expected = [
    "camera_probe.py", "cleaner.py", "input_logger.py", "merge_channels.py", "names.py",
    "offset_resolver.py", "offsets.json", "reoffset.py", "target_poll2.py", "tp1.py",
  ];
  const list = script.match(/\$telemetryFiles\s*=\s*@\(([^)]*)\)/);
  assert.ok(list, "the runtime must declare an explicit telemetry allowlist");
  assert.deepEqual(list[1].split(",").map(item => JSON.parse(item.trim())).sort(), expected);
  assert.match(script, /\$stagedTelemetry = Join-Path \$buildRoot "telemetry_capture"/);
  assert.match(script, /foreach \(\$file in \$telemetryFiles\)\s*\{\s*\$source = Join-Path \$telemetrySource \$file\s+Require-Path \$source [^\r\n]+\s+Copy-Item -LiteralPath \$source -Destination \$stagedTelemetry/);
  assert.deepEqual(script.match(/"--add-data", "[^"\r\n]+;telemetry_capture"/g), [
    '"--add-data", "$stagedTelemetry;telemetry_capture"',
  ]);
  assert.match(script, /Require-Path \(Join-Path \$packagedTelemetry \$file\)/);
  assert.match(script, /Get-ChildItem -LiteralPath \$packagedTelemetry -Force\)\s*\{\s*if \(\$item\.PSIsContainer -or \$item\.Name -cnotin \$telemetryFiles\)\s*\{\s*throw/);
});

test("unsigned installer builds accept progress on stderr and only the expected signing error", {
  skip: process.platform !== "win32",
}, async () => {
  const fixture = await mkdtemp(path.join(tmpdir(), "ac installer "));
  const frontend = path.join(fixture, "webapp", "frontend");
  const bundle = path.join(frontend, "src-tauri", "target", "release", "bundle", "nsis");
  const scripts = path.join(fixture, "scripts");
  const exe = path.join(bundle, "fixture.exe");
  try {
    await mkdir(bundle, { recursive: true });
    await mkdir(scripts);
    for (const name of ["build-windows-runtime.ps1", "test-packaged-runtime.ps1"]) {
      await writeFile(path.join(scripts, name), "param([string]$RepoRoot)\nexit 0");
    }
    await writeFile(path.join(scripts, "npm.cmd"), '@echo off\r\nnode "%~dp0build.cjs"\r\nexit /b %errorlevel%\r\n');
    await writeFile(path.join(scripts, "build.cjs"), [
      'const fs = require("node:fs");',
      'const mode = process.env.AC_TEST_BUILD;',
      'console.error("signing progress");',
      'if (mode !== "missing") {',
      '  const fd = fs.openSync("src-tauri/target/release/bundle/nsis/fixture.exe", "w");',
      '  fs.ftruncateSync(fd, 21 * 1024 * 1024); fs.closeSync(fd);',
      '}',
      'if (mode === "unsigned") console.error("Error A public key has been found, but no private key. Make sure to set `TAURI_SIGNING_PRIVATE_KEY` environment variable.");',
      'if (mode === "disk") console.error("Error writing bundle: disk full");',
      'process.exitCode = ["disk", "unsigned"].includes(mode) ? 1 : 0;',
    ].join("\n"));
    const pathKey = Object.keys(process.env).find(key => key.toLowerCase() === "path")!;
    const shellEnv = { ...process.env, [pathKey]: scripts + path.delimiter + process.env[pathKey] };
    for (const key of Object.keys(shellEnv)) {
      if (key.toLowerCase() === "psmodulepath") delete shellEnv[key];
    }
    const run = (mode: string) => execFileAsync("powershell.exe", [
      "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(repoRoot, "scripts", "build-windows-installer.ps1"),
      "-RepoRoot", fixture, "-Unsigned",
    ], { env: { ...shellEnv, AC_TEST_BUILD: mode } });
    for (const mode of ["success", "unsigned"]) {
      await run(mode);
      assert.ok(existsSync(exe + ".unsigned.txt"));
      await rm(exe);
      await rm(exe + ".unsigned.txt");
    }
    await assert.rejects(run("disk"), /disk full/);
    await rm(exe);
    await assert.rejects(run("missing"), /did not generate a fresh installer/);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test("release wrapper stops on build failure or a missing installer", async () => {
  const releaseScript = await source("../../scripts/release-build.ps1");
  assert.match(releaseScript, /\$installerBuildExitCode -ne 0/);
  assert.match(releaseScript, /Installer build returned 0 but did not generate the expected artifact/);
});

test("installer first-launch smoke requires an isolated Tauri Known Folder", async () => {
  const smokeScript = await source("../../scripts/test-windows-installer.ps1");
  const packagedSmoke = await source("e2e/packaged-release.spec.ts");
  assert.match(smokeScript, /ExpectedAppDataDirectory/);
  assert.match(smokeScript, /Environment\+SpecialFolder\]::ApplicationData/);
  assert.match(smokeScript, /empty first-launch app-data directory/);
  assert.match(smokeScript, /preservationMarkerHash/);
  assert.match(smokeScript, /isolatedMarkerPath/);
  assert.match(smokeScript, /AIMING_COOKIE_EXPECTED_APP_DATA = \$expectedAppData/);
  assert.match(packagedSmoke, /desktop_storage_location_status/);
  assert.match(smokeScript, /previousInstallKeyExisted/);
  assert.match(packagedSmoke, /\.task3-onboarding/);
  assert.doesNotMatch(packagedSmoke, /task7-session-rail__brand/);
});

test("desktop startup is single-instance and focuses the existing main window", async () => {
  const rustSource = await source("src-tauri/src/lib.rs");
  assert.match(rustSource, /tauri_plugin_single_instance::init/);
  assert.match(rustSource, /get_webview_window\("main"\)/);
  assert.match(rustSource, /window\.show\(\)/);
  assert.match(rustSource, /window\.set_focus\(\)/);
});
