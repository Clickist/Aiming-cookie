[CmdletBinding()]
param(
    [string]$RepoRoot
)

$ErrorActionPreference = "Stop"
if (-not $RepoRoot) { $RepoRoot = (Resolve-Path (Join-Path (Split-Path -Parent $PSCommandPath) "..")).Path }
$runtimeRoot = Join-Path $RepoRoot "webapp\frontend\src-tauri\resources\runtime"
$python = Join-Path $RepoRoot ".venv\Scripts\python.exe"
$entry = Join-Path $RepoRoot "scripts\desktop-runtime-entry.py"
$bun = (Get-Command bun -ErrorAction SilentlyContinue).Source

function Require-Path([string]$Path, [string]$Label) {
    if (-not (Test-Path -LiteralPath $Path)) {
        throw "$Label is missing: $Path"
    }
}

Require-Path $python "repository Python runtime"
Require-Path $entry "desktop runtime entry point"
if (-not $bun) { throw "bun is required to compile the Coach sidecar" }

$previousEap = $ErrorActionPreference
$ErrorActionPreference = "Continue"
& $python -m PyInstaller --version *> $null
$pyInstallerExit = $LASTEXITCODE
$ErrorActionPreference = $previousEap
if ($pyInstallerExit -ne 0) {
    throw "PyInstaller 6.21.0 is not installed in .venv. Run: .venv\Scripts\python.exe -m pip install -r webapp\requirements.txt"
}

if (Test-Path -LiteralPath $runtimeRoot) {
    Remove-Item -LiteralPath $runtimeRoot -Recurse -Force
}
New-Item -ItemType Directory -Path $runtimeRoot | Out-Null

$buildRoot = Join-Path $RepoRoot "webapp\frontend\src-tauri\resources\.runtime-build"
if (Test-Path -LiteralPath $buildRoot) { Remove-Item -LiteralPath $buildRoot -Recurse -Force }
New-Item -ItemType Directory -Path $buildRoot | Out-Null

$telemetryFiles = @(
    "camera_probe.py", "cleaner.py", "input_logger.py", "merge_channels.py", "names.py",
    "offset_resolver.py", "offsets.json", "reoffset.py", "target_poll2.py", "tp1.py"
)
$telemetrySource = Join-Path $RepoRoot "telemetry_capture"
$stagedTelemetry = Join-Path $buildRoot "telemetry_capture"
New-Item -ItemType Directory -Path $stagedTelemetry | Out-Null
foreach ($file in $telemetryFiles) {
    $source = Join-Path $telemetrySource $file
    Require-Path $source "production telemetry file"
    Copy-Item -LiteralPath $source -Destination $stagedTelemetry
}

$pyDistRoot = Join-Path $buildRoot "pyinstaller-dist"
$pyDist = Join-Path $pyDistRoot "aiming-cookie-runtime"
$pyWork = Join-Path $buildRoot "pyinstaller-work"
$pySpec = Join-Path $buildRoot "pyinstaller-spec"
$commonArgs = @(
    "-m", "PyInstaller", "--noconfirm", "--clean", "--onedir",
    "--name", "aiming-cookie-runtime",
    "--distpath", $pyDistRoot,
    "--workpath", $pyWork,
    "--specpath", $pySpec,
    "--paths", $RepoRoot,
    "--add-data", "$(Join-Path $RepoRoot 'knowledge');knowledge",
    "--add-data", "$stagedTelemetry;telemetry_capture",
    "--collect-submodules", "webapp.backend",
    "--collect-submodules", "kovaak_tracker",
    "--exclude-module", "pyarrow",
    "--exclude-module", "PIL",
    "--exclude-module", "cv2",
    "--exclude-module", "scipy",
    "--exclude-module", "pandas",
    "--exclude-module", "plotly",
    $entry
)
& $python @commonArgs
if ($LASTEXITCODE -ne 0) { throw "PyInstaller failed with exit code $LASTEXITCODE" }

$backendExe = Join-Path $pyDist "aiming-cookie-runtime.exe"
Require-Path $backendExe "packaged backend executable"
Copy-Item -LiteralPath $pyDist -Destination $runtimeRoot -Recurse
$backendExe = Join-Path $runtimeRoot "aiming-cookie-runtime\aiming-cookie-runtime.exe"
Require-Path $backendExe "packaged backend executable"

$coachExe = Join-Path $runtimeRoot "coach-sidecar.exe"
$relayUrlFile = Join-Path $RepoRoot "webapp\coach-runtime\relay-base-url.local.txt"
if (-not (Test-Path -LiteralPath $relayUrlFile)) {
    throw "relay-base-url.local.txt is missing (kept out of the repo on purpose; it carries the relay base_url consumed by provider-models.ts)."
}
$relayBaseUrl = (Get-Content -LiteralPath $relayUrlFile -Raw).Trim()
if (-not $relayBaseUrl) { throw "relay-base-url.local.txt is empty" }

$infraUrlFile = Join-Path $RepoRoot "infra-urls.local.txt"
$infraUrls = @{}
if (Test-Path -LiteralPath $infraUrlFile) {
    foreach ($line in Get-Content -LiteralPath $infraUrlFile) {
        $trimmed = $line.Trim()
        if (-not $trimmed -or $trimmed.StartsWith("#")) { continue }
        $separator = $trimmed.IndexOf("=")
        if ($separator -lt 1) { continue }
        $infraUrls[$trimmed.Substring(0, $separator).Trim()] = $trimmed.Substring($separator + 1).Trim()
    }
}
$infraDefines = @(
    @{ Define = "AC_ACCOUNTS_BASE_URL"; Key = "ACCOUNTS_BASE_URL"; Placeholder = "https://accounts.example.invalid" },
    @{ Define = "AC_MEMBER_GATEWAY_BASE_URL"; Key = "MEMBER_GATEWAY_BASE_URL"; Placeholder = "https://member-gateway.example.invalid:8443/member/v1" }
)
$infraDefineArgs = @()
foreach ($entry in $infraDefines) {
    $value = $infraUrls[$entry.Key]
    if (-not $value) { $value = $entry.Placeholder }
    $infraDefineArgs += @("--define", "process.env.$($entry.Define)=`"$value`"")
}

$coachBuildArgs = @(
    "build", (Join-Path $RepoRoot "webapp\coach-runtime\start-sidecar.ts"),
    "--compile", "--outfile", $coachExe,
    "--define", "process.env.AC_RELAY_BASE_URL=`"$relayBaseUrl`""
) + $infraDefineArgs
& (Join-Path $PSScriptRoot "invoke-bun-compile.ps1") -BunPath $bun -BuildArguments $coachBuildArgs
Require-Path $coachExe "packaged Coach executable"

Copy-Item -LiteralPath (Join-Path $RepoRoot "knowledge") -Destination (Join-Path $runtimeRoot "knowledge") -Recurse
$mappingSource = Join-Path $RepoRoot "knowledge\mapping"
Require-Path (Join-Path $mappingSource "vocabulary.v1.json") "mapping vocabulary resource"
Require-Path (Join-Path $mappingSource "official.v1.json") "official mapping resource"
New-Item -ItemType Directory -Path (Join-Path $runtimeRoot "knowledge\mapping") -Force | Out-Null
Copy-Item -LiteralPath (Join-Path $mappingSource "vocabulary.v1.json") -Destination (Join-Path $runtimeRoot "knowledge\mapping\vocabulary.v1.json")
Copy-Item -LiteralPath (Join-Path $mappingSource "official.v1.json") -Destination (Join-Path $runtimeRoot "knowledge\mapping\official.v1.json")
Copy-Item -LiteralPath (Join-Path $RepoRoot "webapp\coach-runtime\prompts\coach-system.md") -Destination (Join-Path $runtimeRoot "coach-system.md")
Copy-Item -LiteralPath (Join-Path $RepoRoot "webapp\coach-runtime\prompts\skills") -Destination (Join-Path $runtimeRoot "skills") -Recurse
New-Item -ItemType Directory -Path (Join-Path $runtimeRoot "pi\packages\agent") -Force | Out-Null
Copy-Item -LiteralPath (Join-Path $RepoRoot "third_party\pi\packages\agent\package.json") -Destination (Join-Path $runtimeRoot "pi\packages\agent\package.json")
New-Item -ItemType Directory -Path (Join-Path $runtimeRoot "artifacts\eloshapes\snapshots"), (Join-Path $runtimeRoot "artifacts\eloshapes\marketplace-mapping") -Force | Out-Null
Copy-Item -LiteralPath (Join-Path $RepoRoot "artifacts\eloshapes\snapshots\eloshapes_mouse_catalog_2026-07-31T211736Z.json") -Destination (Join-Path $runtimeRoot "artifacts\eloshapes\snapshots\eloshapes_mouse_catalog_2026-07-31T211736Z.json")
Copy-Item -LiteralPath (Join-Path $RepoRoot "artifacts\eloshapes\marketplace-mapping\marketplace-mapping.json") -Destination (Join-Path $runtimeRoot "artifacts\eloshapes\marketplace-mapping\marketplace-mapping.json")

$runtimeBytes = (
    Get-ChildItem -LiteralPath $runtimeRoot -Recurse -File |
        Measure-Object -Property Length -Sum
).Sum
$runtimeMb = [math]::Round($runtimeBytes / 1MB)
if ($runtimeMb -gt 300) {
    throw (
        "Packaged runtime is ${runtimeMb}MB uncompressed, over the 300MB gate " +
        "Inspect " +
        "$runtimeRoot\aiming-cookie-runtime\_internal for excluded packages " +
        "or other oversized modules before releasing."
    )
}

$excludedInternal = Join-Path $runtimeRoot "aiming-cookie-runtime\_internal"
$packagedTelemetry = Join-Path $excludedInternal "telemetry_capture"
foreach ($file in $telemetryFiles) {
    Require-Path (Join-Path $packagedTelemetry $file) "packaged telemetry file"
}
foreach ($item in Get-ChildItem -LiteralPath $packagedTelemetry -Force) {
    if ($item.PSIsContainer -or $item.Name -cnotin $telemetryFiles) {
        throw "Unexpected packaged telemetry entry: $($item.FullName)"
    }
}
foreach ($name in @("pyarrow", "PIL", "cv2", "scipy", "pandas", "plotly")) {
    $leaked = Join-Path $excludedInternal $name
    if (Test-Path -LiteralPath $leaked) {
        throw (
            "Excluded module '$name' leaked into the package: $leaked. " +
            "Remove the transitive import that pulls it back in, or upgraded " +
            "installs will break on startup."
        )
    }
}

if (Test-Path -LiteralPath $buildRoot) { Remove-Item -LiteralPath $buildRoot -Recurse -Force }
Write-Host "Packaged runtime ready: $runtimeRoot (${runtimeMb}MB uncompressed)"
