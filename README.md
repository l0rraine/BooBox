# BooBox（栖页）

Windows 和 Android 小说阅读器，支持多源搜索、离线缓存、语音朗读和 WebDAV 备份。

在「书源」中导入并启用 BooBox（`boobox/v1`）或 Legado 书源，即可按完整书名搜索。Legado 规则在本机转换，导入和阅读无需转换站。书架内可按书名或作者筛选。

在「设置 → 备份与恢复」可导入 Legado-E 的 ZIP 备份。依赖登录或搜索脚本的书源参见[兼容说明](docs/source-rules.md)；番茄站点的调研、登录排障和踩坑记录见[番茄专项说明](docs/fanqienovel.md)。

从 [GitHub Releases](https://github.com/l0rraine/BooBox/releases/latest) 下载 Windows x64 便携包或 Android ARM64 APK。每个版本附带 `SHA256SUMS.txt`。

「设置 → 应用更新」每天首次启动时检查 GitHub，可关闭。确认下载后自动校验 SHA-256。Android 通过系统安装程序更新，Windows 退出应用后解压覆盖。

## 桌面端启动

Windows 版依赖 WebView2，而 WebView2 不支持在启用了管理员令牌的进程中运行。若从管理员身份的命令行或快捷方式启动，栖页会自动用受限的普通权限重新启动自身。如果仍无法打开，请在“更改用户账户控制设置”中把 UAC 恢复为默认通知级别，注销或重启后再启动，不建议对阅读器使用“以管理员身份运行”。

## 发布

推送形如 `v1.2.3` 的标签后自动构建并发布两个平台的安装包。普通推送不构建。

首次发布前，用 JDK 17 和已登录的 GitHub CLI 在项目根目录运行以下命令，将本机发布签名配置到仓库 Actions Secrets。请离线备份密钥，后续版本沿用同一签名并递增版本号。旧临时签名包需先备份数据再卸载。

```powershell
java .github/ConfigureSigning.java --upload-to l0rraine/BooBox
```

## 开发与构建

- Windows 需要 Node.js、Rust（MSVC）、Visual Studio C++ 生成工具和 WebView2。
- 构建 Android 版还需 JDK 17、Android SDK 和 NDK，并配置 `JAVA_HOME`、`ANDROID_HOME` 和 `NDK_HOME`。

```powershell
npm ci
npm run tauri dev          # 启动桌面应用
npm run tauri build        # 打包 Windows 版

# Android ARM64 调试包
rustup target add aarch64-linux-android
npm run tauri -- android build --debug --apk --target aarch64
```

Windows 安装包位于 `src-tauri/target/release/bundle/`，APK 位于 `src-tauri/gen/android/app/build/outputs/apk/`。

本机快速构建用 `npm run build:win64`、`npm run build:apk_arm64`、`npm run build:apk_x86`（对应根目录同名 `.ps1` 脚本）。Android 需先完成常规构建并备好对应架构的 ONNX Runtime。

快速构建按本机最新正式标签自动编号，例如 `v0.1.1` 之后依次生成 `0.1.2-local.1`、`0.1.2-local.2`。同一次构建的两端版本一致，单独构建也占用一个编号。计数保存在本地 Git 目录，清理 target 不影响，失败的构建可能跳号。每两个正式版本之间预留 999 个本地编号。换电脑或重新克隆后请同步标签并保留原 Git 目录中的 `boobox-local-code`，以便继续覆盖安装。
