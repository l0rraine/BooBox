param([ValidateSet('both', 'exe', 'arm64')][string]$Target = 'both')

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
$gradleWorkers = [Math]::Min(8, $buildJobs)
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

# Default (both) compiles ARM64 first, then the Windows exe; --exe builds exe only, --arm64 builds ARM64 only.
if ($Target -ne 'exe') {
  # QuickJS uses bindgen for Android. Use the NDK headers and the host libclang.
  if (!$env:LIBCLANG_PATH) {
    $clang = Get-Command clang.exe -ErrorAction SilentlyContinue
    if ($clang -and (Test-Path (Join-Path (Split-Path $clang.Source) 'libclang.dll'))) {
      $env:LIBCLANG_PATH = Split-Path $clang.Source
    }
  }
  $sysroot = Join-Path $env:NDK_HOME 'toolchains\llvm\prebuilt\windows-x86_64\sysroot'
  $sysroot = $sysroot.Replace('\','/')
  $env:BINDGEN_EXTRA_CLANG_ARGS_aarch64_linux_android = "--target=aarch64-linux-android24 --sysroot=""$sysroot"""
  $env:BINDGEN_EXTRA_CLANG_ARGS_x86_64_linux_android = "--target=x86_64-linux-android24 --sysroot=""$sysroot"""
  $tools = Join-Path $env:NDK_HOME 'toolchains\llvm\prebuilt\windows-x86_64\bin'
  $env:TARGET_CC = Join-Path $tools 'aarch64-linux-android24-clang.cmd'
  $env:TARGET_CXX = Join-Path $tools 'aarch64-linux-android24-clang++.cmd'
  $env:TARGET_AR = Join-Path $tools 'llvm-ar.exe'
  $env:CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER = $env:TARGET_CC
  $env:CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS = '-Clink-arg=-landroid -Clink-arg=-llog -Clink-arg=-lOpenSLES'
  if (!(Test-Path $env:TARGET_CC)) { throw 'Check NDK_HOME.' }
  if (!(Test-Path 'gen/android/app/src/main/java/com/boobox/reader/generated/Rust.kt')) {
    throw 'Initialize Android with a normal Tauri Android build first.'
  }
  Invoke-BuildStep 'ARM64' { cargo build --profile fast --features tauri/custom-protocol --lib --target aarch64-linux-android --timings }

  $jni = 'gen/android/app/build/fast/jniLibs/arm64-v8a'
  New-Item -ItemType Directory -Force -Path $jni | Out-Null
  foreach ($src in 'target/aarch64-linux-android/fast/libboobox_lib.so',
                   'gen/android/app/src/main/jniLibs/arm64-v8a/libonnxruntime.so') {
    $dst = Join-Path $jni (Split-Path $src -Leaf)
    if (!(Test-Path $dst) -or (Get-FileHash $src).Hash -ne (Get-FileHash $dst).Hash) {
      Copy-Item -LiteralPath $src -Destination $dst -Force
    }
  }

  Set-Location gen/android
  Invoke-BuildStep 'APK' {
    .\gradlew.bat :app:assembleArm64Release -x rustBuildArm64Release -PbooboxFast=true --build-cache --console=plain --max-workers=$gradleWorkers
  }
  Publish-VersionedArtifact 'app/build/fast/outputs/apk/arm64/release/app-arm64-release.apk' "BooBox-$artifactTag-Android-arm64.apk"
  Set-Location -LiteralPath (Join-Path $PSScriptRoot 'src-tauri')
}

if ($Target -ne 'arm64') {
  Invoke-BuildStep 'Windows' { cargo build --profile fast --features tauri/custom-protocol --bin boobox --timings }
  Publish-VersionedArtifact 'target/fast/boobox.exe' "BooBox-$artifactTag-Windows-x64.exe"
}
if ($Target -eq 'exe') { return }

} finally {
    $env:TAURI_CONFIG = $previousConfig
    $env:BOOBOX_VERSION_NAME = $previousName
    $env:BOOBOX_VERSION_CODE = $previousCode
    $lock.Dispose()
    Set-Location -LiteralPath $PSScriptRoot
}
