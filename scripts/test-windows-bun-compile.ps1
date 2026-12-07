[CmdletBinding()]
param(
    [string]$BunPath = (Get-Command bun.exe -ErrorAction Stop).Source,
    [string]$ScratchRoot = [IO.Path]::GetTempPath()
)

$ErrorActionPreference = "Stop"
$ScratchRoot = (Resolve-Path -LiteralPath $ScratchRoot).Path
if ($ScratchRoot -match '[^\x00-\x7F]') { throw "Pass an ASCII directory as -ScratchRoot for the control case." }
$work = New-Item -ItemType Directory -Path (Join-Path $ScratchRoot ("ac-compile-test-" + [guid]::NewGuid()))
$savedTemp = $env:TEMP
$savedTmp = $env:TMP
try {
    $unicodeName = [string][char]0x6D4B + [char]0x8BD5
    $unicode = New-Item -ItemType Directory -Path (Join-Path $work.FullName $unicodeName)
    $stageParent = New-Item -ItemType Directory -Path (Join-Path $work.FullName "staging")
    $source = Join-Path $unicode.FullName "entry.ts"
    $output = Join-Path $unicode.FullName "output.exe"
    Set-Content -LiteralPath $source -Value "console.log(Bun.version)" -Encoding ascii
    $expected = & $BunPath --version
    if ($LASTEXITCODE -ne 0) { throw "Cannot run the selected Bun compiler." }
    $compile = Join-Path $PSScriptRoot "invoke-bun-compile.ps1"
    $argsForBuild = @("build", $source, "--compile", "--outfile", $output)
    foreach ($directory in @($work, $unicode)) {
        $binary = Join-Path $directory.FullName "bun.exe"
        [IO.File]::Copy($BunPath, $binary)
        $shim = Join-Path $directory.FullName "winget-link.exe"
        & python -c "import os, sys; os.symlink(sys.argv[1], sys.argv[2])" $binary $shim
        if ($LASTEXITCODE -ne 0) { throw "Enable Windows Developer Mode or run this link fixture in an elevated test environment." }
        $env:TEMP = if ($directory -eq $unicode) { $stageParent.FullName } else { $unicode.FullName }
        $env:TMP = $env:TEMP
        foreach ($candidate in @($binary, $shim)) {
            & $compile -BunPath $candidate -BuildArguments $argsForBuild
            if ((& $output) -ne $expected -or $LASTEXITCODE -ne 0) { throw "Unexpected compiled runtime." }
            [IO.File]::Delete($output)
        }
    }
    $failed = $false
    try { & $compile -BunPath $binary -BuildArguments @("build", (Join-Path $work.FullName "missing.ts"), "--compile") }
    catch { if ($_.Exception.Message -notlike "Bun Coach compilation failed with exit code *") { throw }; $failed = $true }
    if (!$failed -or (Get-ChildItem -LiteralPath $stageParent.FullName -Force)) { throw "Compilation failure or staging cleanup was lost." }
    Write-Host "Bun $expected verified for ASCII and Unicode compiler paths, executable links and staging cleanup."
} finally {
    $env:TEMP = $savedTemp
    $env:TMP = $savedTmp
    if ($work.Parent.FullName -eq $ScratchRoot.TrimEnd('\') -and $work.Name.StartsWith("ac-compile-test-")) {
        Remove-Item -LiteralPath $work.FullName -Recurse -Force
    }
}
