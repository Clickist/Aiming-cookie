param(
    [switch]$SkipRuntimeRebuild
)
$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent $PSScriptRoot
Write-Host "== release-build: repo root = $repo =="

$confPath = Join-Path $repo "webapp\frontend\src-tauri\tauri.conf.json"
$version = (Get-Content $confPath -Raw | ConvertFrom-Json).version
if (-not $version) { throw "cannot read version from tauri.conf.json" }
Write-Host "== version: $version =="

$env:RUSTUP_TOOLCHAIN = "stable-x86_64-pc-windows-msvc"

Remove-Item Env:TAURI_SIGNING_PRIVATE_KEY -ErrorAction SilentlyContinue
Remove-Item Env:TAURI_SIGNING_PRIVATE_KEY_PATH -ErrorAction SilentlyContinue
Remove-Item Env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD -ErrorAction SilentlyContinue

foreach ($name in @("aiming-cookie-desktop", "aiming-cookie-runtime", "aiming-cookie-coach-sidecar")) {
    Get-Process -Name $name -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
}
Write-Host "== app processes killed =="

if ($SkipRuntimeRebuild) {
    Write-Host "== SKIP runtime rebuild (per flag) =="
} else {
    Write-Host "== rebuilding PyInstaller runtime (~3 min) =="
    & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $repo "scripts\build-windows-runtime.ps1")
    if ($LASTEXITCODE -ne 0) { throw "runtime rebuild failed (exit $LASTEXITCODE)" }
}

$nsis = Join-Path $repo "webapp\frontend\src-tauri\target\release\bundle\nsis"
$spaceExe = Join-Path $nsis "Aiming Cookie_${version}_x64-setup.exe"
if (Test-Path $spaceExe) { Remove-Item $spaceExe -Force }
Write-Host "== tauri NSIS build, unsigned (8-12 min) =="
& powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $repo "scripts\build-windows-installer.ps1") -Unsigned
$installerBuildExitCode = $LASTEXITCODE
Write-Host "== installer script returned (exit $installerBuildExitCode) =="
if ($installerBuildExitCode -ne 0) {
    throw "Installer build failed with exit code $installerBuildExitCode. See the original Tauri error above."
}
if (-not (Test-Path $spaceExe)) {
    throw "Installer build returned 0 but did not generate the expected artifact: $spaceExe"
}

$minInstallerBytes = 20MB
$deadline = (Get-Date).AddMinutes(6)
$stable = $null
while ((Get-Date) -lt $deadline) {
    if (Test-Path $spaceExe) {
        $len = (Get-Item $spaceExe).Length
        if ($null -ne $stable -and $stable -eq $len -and $len -gt $minInstallerBytes) { break }
        $stable = $len
    }
    Start-Sleep -Seconds 10
}
if (-not (Test-Path $spaceExe)) { throw "NSIS exe did not remain available after the build: $spaceExe" }
Write-Host ("== phase A done: {0:N0} bytes ==" -f (Get-Item $spaceExe).Length)

$uExe = Join-Path $nsis "Aiming_Cookie_${version}_x64-setup.exe"
Copy-Item $spaceExe $uExe -Force
Write-Host "== re-signing (bash) : $uExe =="
& bash (Join-Path $repo "scripts\resign.sh") $uExe
if ($LASTEXITCODE -ne 0) { throw "re-sign failed (exit $LASTEXITCODE)" }
$uSig = "$uExe.sig"
if (-not (Test-Path $uSig)) { throw "signature missing after re-sign: $uSig" }
if ((Get-Item $uSig).LastWriteTime -lt (Get-Date).AddMinutes(-5)) { throw "signature file is stale (not freshly written)" }

$hash = (Get-FileHash $uExe -Algorithm SHA256).Hash.ToLower()
$shaPath = "$uExe.sha256"
"$hash  Aiming_Cookie_${version}_x64-setup.exe" | Set-Content -Path $shaPath -Encoding ascii -NoNewline:$false

$sigLen = (Get-Item $uSig).Length
if ($sigLen -lt 400) { throw "signature suspiciously small (${sigLen}B)" }
$builtVer = (Get-Item $uExe).VersionInfo.ProductVersion
if ($builtVer -ne $version) { throw "built exe version '$builtVer' != tauri.conf.json '$version'" }

& powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $repo "scripts\generate-update-manifest.ps1") -InstallerPath $uExe
if ($LASTEXITCODE -ne 0) { throw "generate-update-manifest failed" }
$latest = Join-Path $nsis "latest.json"
$latestVer = (Get-Content $latest -Raw | ConvertFrom-Json).version
if ($latestVer -ne $version) { throw "latest.json version '$latestVer' != $version" }

Write-Host ""
Write-Host "== BUILD OK ==" -ForegroundColor Green
Write-Host "  version      : $version"
Write-Host "  installer    : $uExe"
Write-Host "  sig / sha256 : $uSig / $shaPath"
Write-Host "  latest.json  : $latest"
Write-Host "  sha256       : $hash"
