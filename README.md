# BooBox（书巢）

Windows 和 Android 小说阅读器，支持多源搜索、离线缓存、语音朗读和 WebDAV 备份。

在「书源」中导入并启用 BooBox（`boobox/v1`）或 Legado 书源，即可按书名或作者搜索。

每次推送后可在 [GitHub Actions](https://github.com/l0rraine/BooBox/actions/workflows/build.yml) 的构建记录中下载 Windows x64 便携包和 Android ARM64 APK。APK 使用临时测试签名，无法跨次覆盖安装。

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

本机快速构建用 `npm run build:fast`，可追加 `-- exe` 或 `-- arm64` 单独构建。Android 需先完成常规构建并备好 ARM64 版 ONNX Runtime。
