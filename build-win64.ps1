$ErrorActionPreference = 'Stop'
Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1"
Set-Location -LiteralPath $PSScriptRoot

# 给系统预留约 15% CPU：编译线程只用 85% 的逻辑核心，避免占满导致界面卡顿。
$cpuCores = [Environment]::ProcessorCount
$reservedCores = [Math]::Max(1, [int][Math]::Ceiling($cpuCores * 0.15))
$buildJobs = [Math]::Max(1, $cpuCores - $reservedCores)
if ($env:CARGO_BUILD_JOBS) {
    $buildJobs = [Math]::Min($buildJobs, [Math]::Max(1, [int]$env:CARGO_BUILD_JOBS))
}
$env:CARGO_BUILD_JOBS = [string]$buildJobs
Write-Host "CPU budget: $buildJobs / $cpuCores cores (reserved $reservedCores)"

function Invoke-BuildStep([string]$Name, [scriptblock]$Command) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    & $Command
    if ($LASTEXITCODE -ne 0) { throw "$Name failed ($LASTEXITCODE)" }
    Write-Host ("{0}: {1:N1}s" -f $Name, $timer.Elapsed.TotalSeconds)
}

$gitDir = git rev-parse --git-common-dir
if ($LASTEXITCODE -ne 0) { throw 'Run inside a Git checkout.' }
$counter = Join-Path (Resolve-Path -LiteralPath $gitDir).Path 'boobox-local-code'
$lock = [IO.File]::Open("$counter.lock", 'OpenOrCreate', 'ReadWrite', 'None')
$previousConfig = $env:TAURI_CONFIG
$previousName = $env:BOOBOX_VERSION_NAME
$previousCode = $env:BOOBOX_VERSION_CODE
try {
$buildJson = node .github/build-version.cjs --local $counter
if ($LASTEXITCODE -ne 0) { throw 'Could not reserve local version.' }
$version = $buildJson | ConvertFrom-Json
$env:BOOBOX_VERSION_NAME = $version.name
$env:BOOBOX_VERSION_CODE = [string]$version.code
$env:TAURI_CONFIG = @{ version = $version.name } | ConvertTo-Json -Compress
Write-Host "Local build: $($version.name) (Android $($version.code))"
$artifactTag = "v$($version.name)"

function Publish-VersionedArtifact([string]$Source, [string]$FileName) {
    if (!(Test-Path -LiteralPath $Source)) { throw "Missing build artifact: $Source" }
    $destination = Join-Path (Split-Path -Parent $Source) $FileName
    Copy-Item -LiteralPath $Source -Destination $destination -Force
    Get-Item -LiteralPath $destination | Select-Object FullName, Length
}

# Vite recreates dist. Preserve timestamps only for byte-identical assets
# so Cargo can reuse the embedded frontend on a no-change build.
$previous = @{}
if (Test-Path dist) {
    Get-ChildItem dist -Recurse -File | ForEach-Object {
        $previous[$_.FullName] = @((Get-FileHash -LiteralPath $_.FullName).Hash, $_.LastWriteTimeUtc)
    }
}
Invoke-BuildStep 'Frontend' { npm.cmd run build }
Get-ChildItem dist -Recurse -File | ForEach-Object {
    $old = $previous[$_.FullName]
    if ($old -and $old[0] -eq (Get-FileHash -LiteralPath $_.FullName).Hash) {
        $_.LastWriteTimeUtc = $old[1]
    }
}

Set-Location src-tauri
$env:CC_x86_64_pc_windows_msvc = 'cl.exe'
$env:CXX_x86_64_pc_windows_msvc = 'cl.exe'

# 删除上一版 Windows 编译产物，只保留本次构建生成的文件。
if (Test-Path -LiteralPath 'target/fast') {
    Get-ChildItem -LiteralPath 'target/fast' -Filter 'BooBox-*-Windows-x64.exe' -File |
        ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force }
}

Invoke-BuildStep 'Windows' { cargo build --profile fast --features tauri/custom-protocol --bin boobox --timings }
Publish-VersionedArtifact 'target/fast/boobox.exe' "BooBox-$artifactTag-Windows-x64.exe"

} finally {
    $env:TAURI_CONFIG = $previousConfig
    $env:BOOBOX_VERSION_NAME = $previousName
    $env:BOOBOX_VERSION_CODE = $previousCode
    $lock.Dispose()
    Set-Location -LiteralPath $PSScriptRoot
}
