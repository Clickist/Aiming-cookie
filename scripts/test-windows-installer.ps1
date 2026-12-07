[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$InstallerPath,
    [string]$ExpectedAppDataDirectory,
    [string]$ProtectedAppDataDirectory,
    [string]$PreservationMarkerPath,
    [switch]$RequireValidSignature,
    [switch]$InstallSmoke,
    [switch]$WebViewSmoke
)

$ErrorActionPreference = "Stop"
if (-not (Test-Path -LiteralPath $InstallerPath)) { throw "Installer is missing: $InstallerPath" }
$hash = (Get-FileHash -LiteralPath $InstallerPath -Algorithm SHA256).Hash.ToLowerInvariant()
Write-Host "Installer SHA-256: $hash"
$signature = Get-AuthenticodeSignature -FilePath $InstallerPath
Write-Host "Installer signature: $($signature.Status)"
if ($signature.Status -eq "Valid") { Write-Host "Signer: $($signature.SignerCertificate.Subject)" }
if ($RequireValidSignature -and $signature.Status -ne "Valid") {
    throw "Installer is not validly signed: $($signature.Status)"
}

if ($InstallSmoke) {
    if (-not $ExpectedAppDataDirectory -or -not $ProtectedAppDataDirectory -or -not $PreservationMarkerPath) {
        throw "Install smoke requires an isolated Windows profile, its expected app-data directory, the protected existing app-data directory, and a preservation marker path."
    }
    $tauriConfigPath = Join-Path (Split-Path -Parent $PSScriptRoot) "webapp\frontend\src-tauri\tauri.conf.json"
    $appIdentifier = (Get-Content -LiteralPath $tauriConfigPath -Raw | ConvertFrom-Json).identifier
    if (-not $appIdentifier) { throw "Tauri app identifier is missing: $tauriConfigPath" }
    $knownAppData = [Environment]::GetFolderPath([Environment+SpecialFolder]::ApplicationData)
    $resolvedAppDataDirectory = [IO.Path]::GetFullPath((Join-Path $knownAppData $appIdentifier)).TrimEnd([IO.Path]::DirectorySeparatorChar)
    $expectedAppData = [IO.Path]::GetFullPath($ExpectedAppDataDirectory).TrimEnd([IO.Path]::DirectorySeparatorChar)
    $protectedAppData = [IO.Path]::GetFullPath($ProtectedAppDataDirectory).TrimEnd([IO.Path]::DirectorySeparatorChar)
    $markerPath = [IO.Path]::GetFullPath($PreservationMarkerPath)
    if (-not [string]::Equals($resolvedAppDataDirectory, $expectedAppData, [StringComparison]::OrdinalIgnoreCase)) {
        throw "Current Windows Known Folder resolves Tauri app data to '$resolvedAppDataDirectory', not the isolated target '$expectedAppData'."
    }
    if ([string]::Equals($expectedAppData, $protectedAppData, [StringComparison]::OrdinalIgnoreCase)) {
        throw "Install smoke refuses to launch against the protected existing app-data directory '$protectedAppData'."
    }
    $markerPrefix = $protectedAppData + [IO.Path]::DirectorySeparatorChar
    if (-not $markerPath.StartsWith($markerPrefix, [StringComparison]::OrdinalIgnoreCase)) {
        throw "Preservation marker must be inside the protected app-data directory '$protectedAppData'."
    }
    if (-not (Test-Path -LiteralPath $markerPath -PathType Leaf)) {
        throw "Preservation marker is missing: $markerPath"
    }
    $preservationMarkerHash = (Get-FileHash -LiteralPath $markerPath -Algorithm SHA256).Hash
    $markerRelativePath = $markerPath.Substring($markerPrefix.Length)
    $isolatedMarkerPath = Join-Path $expectedAppData $markerRelativePath
    if (Test-Path -LiteralPath $isolatedMarkerPath) {
        throw "Isolated app-data directory already contains the protected marker: $isolatedMarkerPath"
    }
    $existingAppDataEntry = Get-ChildItem -LiteralPath $expectedAppData -Force -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($existingAppDataEntry) {
        throw "Install smoke requires an empty first-launch app-data directory: $expectedAppData"
    }

    $installRoot = Join-Path ([IO.Path]::GetTempPath()) ("aiming-cookie-install-smoke-" + [guid]::NewGuid().ToString("N"))
    $smokeAppData = Join-Path ([IO.Path]::GetTempPath()) ("aiming-cookie-appdata-smoke-" + [guid]::NewGuid().ToString("N"))
    $previousAppData = $env:APPDATA
    $previousBrowserArgs = $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS
    $previousCdpUrl = $env:AIMING_COOKIE_TAURI_CDP_URL
    $previousExpectedAppData = $env:AIMING_COOKIE_EXPECTED_APP_DATA
    $previousScreenshot = $env:AIMING_COOKIE_TAURI_SMOKE_SCREENSHOT
    $smokeRegKey = "HKCU:\Software\Aimingcookie\Aiming Cookie"
    $previousInstallKeyExisted = Test-Path -LiteralPath $smokeRegKey
    $previousInstallDir = if ($previousInstallKeyExisted) {
        (Get-ItemProperty -LiteralPath $smokeRegKey -ErrorAction SilentlyContinue).'(default)'
    } else {
        $null
    }
    New-Item -ItemType Directory -Path $installRoot | Out-Null
    try {
        Start-Process -FilePath $InstallerPath -ArgumentList @("/S", "/D=$installRoot") -Wait -NoNewWindow
        $app = Get-ChildItem -LiteralPath $installRoot -Filter *.exe -File -ErrorAction SilentlyContinue | Select-Object -First 1
        if (-not $app) { throw "Installer did not place an executable in $installRoot" }
        Write-Host "Install smoke placed: $($app.FullName)"
        New-Item -ItemType Directory -Path $smokeAppData | Out-Null
        $env:APPDATA = $smokeAppData
        if ($WebViewSmoke) {
            $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
            $listener.Start()
            try { $cdpPort = $listener.LocalEndpoint.Port } finally { $listener.Stop() }
            $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=$cdpPort"
            $env:AIMING_COOKIE_TAURI_CDP_URL = "http://127.0.0.1:$cdpPort"
            $env:AIMING_COOKIE_EXPECTED_APP_DATA = $expectedAppData
            $env:AIMING_COOKIE_TAURI_SMOKE_SCREENSHOT = Join-Path (
                Split-Path -Parent $InstallerPath
            ) "$([IO.Path]::GetFileNameWithoutExtension($InstallerPath))-launch-smoke.png"
        }
        $first = Start-Process -FilePath $app.FullName -PassThru
        try {
            $windowDeadline = [DateTime]::UtcNow.AddSeconds(45)
            do {
                Start-Sleep -Milliseconds 250
                $first.Refresh()
            } while (-not $first.HasExited -and $first.MainWindowHandle -eq 0 -and [DateTime]::UtcNow -lt $windowDeadline)
            if ($first.HasExited) { throw "Installed application exited before showing its main window" }
            if ($first.MainWindowHandle -eq 0) { throw "Installed application did not show its main window" }
            if ($WebViewSmoke) {
                $cdpDeadline = [DateTime]::UtcNow.AddSeconds(60)
                do {
                    try {
                        $cdpPages = Invoke-RestMethod "$($env:AIMING_COOKIE_TAURI_CDP_URL)/json/list" -ErrorAction Stop
                    } catch {
                        $cdpPages = $null
                        Start-Sleep -Milliseconds 250
                    }
                } while (-not $cdpPages -and [DateTime]::UtcNow -lt $cdpDeadline)
                if (-not $cdpPages) { throw "Packaged WebView CDP endpoint did not become ready" }

                Push-Location (Join-Path (Split-Path -Parent $PSScriptRoot) "webapp\frontend")
                try {
                    & npx.cmd playwright test packaged-release.spec.ts
                    if ($LASTEXITCODE -ne 0) { throw "Packaged WebView smoke failed with exit code $LASTEXITCODE" }
                } finally {
                    Pop-Location
                }
            }
            if (-not (Test-Path -LiteralPath $expectedAppData)) {
                throw "Installed application did not create its isolated app-data directory: $expectedAppData"
            }
            if (Test-Path -LiteralPath $isolatedMarkerPath) {
                throw "Protected existing configuration marker appeared in the isolated app-data directory: $isolatedMarkerPath"
            }

            $second = Start-Process -FilePath $app.FullName -PassThru
            if (-not $second.WaitForExit(15000)) {
                Stop-Process -Id $second.Id -Force -ErrorAction SilentlyContinue
                throw "Second application launch remained running; single-instance enforcement failed"
            }
            Start-Sleep -Milliseconds 500
            $first.Refresh()
            if ($first.HasExited -or $first.MainWindowHandle -eq 0) {
                throw "The existing application window was not preserved after the second launch"
            }
            $installedInstances = @(Get-Process -Name $app.BaseName -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $app.FullName })
            if ($installedInstances.Count -ne 1) {
                throw "Expected one installed application process after the second launch; found $($installedInstances.Count)"
            }
            foreach ($processName in @("aiming-cookie-runtime", "coach-sidecar")) {
                $visibleSidecars = @(Get-Process -Name $processName -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 })
                if ($visibleSidecars.Count -ne 0) {
                    throw "$processName opened a visible console window"
                }
            }
            Write-Host "Single-instance launch smoke passed: main=$($first.Id) second=$($second.Id)"
        } finally {
            if (-not $first.HasExited) {
                $null = $first.CloseMainWindow()
                if (-not $first.WaitForExit(10000)) {
                    Stop-Process -Id $first.Id -Force -ErrorAction SilentlyContinue
                }
            }
        }
        $uninstaller = Join-Path $installRoot "uninstall.exe"
        if (Test-Path -LiteralPath $uninstaller) {
            Start-Process -FilePath $uninstaller -ArgumentList "/S" -Wait -NoNewWindow
            if (Test-Path -LiteralPath $installRoot) { Write-Warning "Uninstaller left files at $installRoot" }
        } else {
            Write-Warning "Uninstaller was not found; launch/close smoke must be run manually"
        }
    } finally {
        $env:APPDATA = $previousAppData
        $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = $previousBrowserArgs
        $env:AIMING_COOKIE_TAURI_CDP_URL = $previousCdpUrl
        $env:AIMING_COOKIE_EXPECTED_APP_DATA = $previousExpectedAppData
        $env:AIMING_COOKIE_TAURI_SMOKE_SCREENSHOT = $previousScreenshot
        if (Test-Path -LiteralPath $installRoot) { Remove-Item -LiteralPath $installRoot -Recurse -Force -ErrorAction SilentlyContinue }
        if (Test-Path -LiteralPath $smokeAppData) { Remove-Item -LiteralPath $smokeAppData -Recurse -Force -ErrorAction SilentlyContinue }
        if ($previousInstallKeyExisted) {
            New-Item -Path $smokeRegKey -Force | Out-Null
            if ($null -ne $previousInstallDir) {
                Set-ItemProperty -LiteralPath $smokeRegKey -Name '(default)' -Value $previousInstallDir
            } else {
                Remove-ItemProperty -LiteralPath $smokeRegKey -Name '(default)' -ErrorAction SilentlyContinue
            }
        } elseif (Test-Path -LiteralPath $smokeRegKey) {
            Remove-Item -LiteralPath $smokeRegKey -Recurse -Force -ErrorAction SilentlyContinue
        }
        $preservedMarkerHash = if (Test-Path -LiteralPath $markerPath -PathType Leaf) {
            (Get-FileHash -LiteralPath $markerPath -Algorithm SHA256).Hash
        } else {
            $null
        }
        if ($preservedMarkerHash -ne $preservationMarkerHash) {
            throw "Protected configuration marker changed during install smoke: $markerPath"
        }
    }
}
