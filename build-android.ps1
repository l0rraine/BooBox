# book-box Android 打包助手：绕开 tauri CLI 在 Windows 上创建符号链接失败的问题。
# 用法：powershell -File build-android.ps1 -Abi x86_64
param(
  [ValidateSet('x86_64','arm64-v8a')]
  [string]$Abi = 'x86_64'
)

$ErrorActionPreference = 'Stop'
$root = 'D:\work\book-box'
$ndk  = 'D:\Android\Sdk\ndk\26.1.10909125'
$strip = Join-Path $ndk 'toolchains\llvm\prebuilt\windows-x86_64\bin\llvm-strip.exe'
$target = if ($Abi -eq 'x86_64') { 'x86_64-linux-android' } else { 'aarch64-linux-android' }
# tauri CLI 的 --target 只认 aarch64 / x86_64 这种短名，和 jniLibs 目录名不同
$cliTarget = if ($Abi -eq 'x86_64') { 'x86_64' } else { 'aarch64' }
$frag   = if ($Abi -eq 'x86_64') { 'X86_64' } else { 'Arm64' }

$gradleAbiDir = if ($Abi -eq 'x86_64') { 'x86_64Debug' } else { 'arm64Debug' }
$buildDir = Join-Path $root 'src-tauri\gen\android\app\build'
foreach ($p in @("$buildDir\intermediates\merged_native_libs\$gradleAbiDir",
                 "$buildDir\intermediates\merged_jni_libs\$gradleAbiDir",
                 "$buildDir\intermediates\stripped_native_libs\$gradleAbiDir",
                 "$buildDir\outputs\apk\$(if($Abi -eq 'x86_64'){'x86_64'}else{'arm64'})")) {
  # 输出目录常被资源管理器 / 预览进程占用，删不掉不算致命，gradle 会覆盖
  if (Test-Path $p) { Remove-Item -LiteralPath $p -Recurse -Force -ErrorAction SilentlyContinue }
}

# 1) Rust 侧（tauri CLI 只负责 cargo build，失败在 symlink 也没关系）
# CC/CXX 必须指向 cl.exe：tauri-build -> embed-resource -> vswhom-sys 是给 Windows exe
# 加资源用的 host 依赖，它的 build.rs 里 cc crate 会读到 TARGET=android；若此时找不到
# cl.exe 就会退化到 msys 的 g++，编出的 .o 带 libstdc++ 符号，链接 Windows build script
# 时报 __gxx_personality_seh0 / _Unwind_Resume 未定义。别在这里加 CC_<target> 覆盖，
# 那会连带污染 ring / libsqlite3-sys 真正的交叉编译。
$env:CC = 'cl.exe'; $env:CXX = 'cl.exe'
$env:ANDROID_HOME = 'D:\Android\Sdk'; $env:NDK_HOME = $ndk
Push-Location $root
cmd /c "`"C:\Program Files\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat`" >nul 2>&1 && npx tauri android build --apk --debug --target $cliTarget > $root\build-tauri-$Abi.log 2>&1"
Pop-Location
$log = Get-Content "$root\build-tauri-$Abi.log" -Raw
if (-not (Select-String -LiteralPath "$root\build-tauri-$Abi.log" -Pattern 'Finished' -Quiet)) { throw "cargo build 未完成，见 build-tauri-$Abi.log" }

# 2) strip + 放进 jniLibs（tauri 的 symlink 在 Windows 上会报 os error 6）
$src = "$root\src-tauri\target\$target\debug\libbook_box_lib.so"
$dst = "$root\src-tauri\gen\android\app\src\main\jniLibs\$Abi\libbook_box_lib.so"
$tmp = Join-Path $env:TEMP "book_box_lib_$Abi.stripped.so"
if (Test-Path -LiteralPath $dst) { Remove-Item -LiteralPath $dst -Force }
if (Test-Path $tmp) { Remove-Item $tmp -Force }
& $strip --strip-debug -o $tmp $src
Copy-Item -LiteralPath $tmp -Destination $dst -Force

# 3) gradle 出包
Push-Location "$root\src-tauri\gen\android"
cmd /c ".\gradlew.bat assemble$($frag)Debug -x rustBuild$($frag)Debug --console=plain --no-daemon > $root\build-gradle-$Abi.log 2>&1"
$code = $LASTEXITCODE
Pop-Location
if ($code -ne 0) { throw "gradle 失败，见 build-gradle-$Abi.log" }

$apkDir = if ($Abi -eq 'x86_64') { 'x86_64' } else { 'arm64' }
$apk = "$buildDir\outputs\apk\$apkDir\debug\app-$apkDir-debug.apk"
Get-Item $apk | Select-Object FullName, Length, LastWriteTime
