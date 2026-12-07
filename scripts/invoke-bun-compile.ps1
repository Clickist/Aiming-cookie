[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$BunPath,
    [Parameter(Mandatory)][string[]]$BuildArguments
)

$ErrorActionPreference = "Stop"
$item = Get-Item -LiteralPath $BunPath
$compiler = $item.FullName
if ($item.LinkType -eq "SymbolicLink") {
    $target = @($item.Target)[0]
    $compiler = if ([IO.Path]::IsPathRooted($target)) { $target } else { Join-Path $item.DirectoryName $target }
}

$stage = $null
try {
    if ($compiler -match '[^\x00-\x7F]') {
        $temp = [IO.Path]::GetTempPath()
        if ($temp -match '[^\x00-\x7F]') {
            throw "Use an ASCII path for bun.exe or set both TMP and TEMP to an ASCII directory before compiling."
        }
        $stage = New-Item -ItemType Directory -Path (Join-Path $temp ("ac-bun-" + [guid]::NewGuid()))
        Copy-Item -LiteralPath $compiler -Destination (Join-Path $stage.FullName "bun.exe")
        $compiler = Join-Path $stage.FullName "bun.exe"
    }
    & $compiler @BuildArguments
    if ($LASTEXITCODE -ne 0) { throw "Bun Coach compilation failed with exit code $LASTEXITCODE" }
} finally {
    if ($stage) {
        [IO.File]::Delete((Join-Path $stage.FullName "bun.exe"))
        [IO.Directory]::Delete($stage.FullName)
    }
}
