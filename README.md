# BooBox（书巢）

一款从第一天就支持 Windows 与 Android 的本地阅读器。拥有自己的书源规则格式 `boobox/v1`，支持把 Legado 书源导入并转换为 BooBox 规则。

## 功能

- **书架**：顶部「正在阅读」Hero 卡片（当前书源、章节名、进度条，一点继续阅读，另有「听书」直达朗读 `/read/:id?tts=1`）；网格视图卡片只保留书名 / 作者与未读角标（>99 显示 `99+`，读完隐藏），支持网格 / 列表切换，网格列数可在标题栏切换 **自动 / 3 列 / 4 列 / 5 列**（记在 `localStorage["boobox:columns"]`）；自定义分组 pill 单行横向滚动、尾部渐隐 + 右侧管理按钮，可新建 / 删除分组；长按或右键书籍弹出操作面板（改分组 / 换源 / 移出）。封面首次加载后缓存到本地磁盘，离线也能显示。
- **搜索**：输入即实时过滤书架（卡片只带书源标签，点击进详情）并匹配搜索历史；点右侧强调色放大镜 / 回车 / 点历史词 / 从换源跳转（`?q=...&run=1`）才会并发检索已启用书源。搜索历史 `localStorage["bb_search_history_v1"]` 保存最近 30 条，默认折叠显示 8 条，可展开全部、管理删除或清空。结果卡只显示书名、作者 · 字数、书源与分类标签；已加入的书可一键「移除书架」，未加入的弹底部 Sheet 选择分组（可新建分组并加入）。
- **书籍详情**：封面、作者 · 当前书源（内联「换源」）、分类、字数、最新章节、可展开简介、阅读进度与剩余未读章节数；右上角书签按钮实心表示已在书架（点击移出），书名旁一键复制。分组可随时点开修改；操作区提供「听书」「继续阅读」「加入/移出书架」。换源优先展示上次搜索缓存，再列其他书源（点选即重新搜索），底部可跳转搜索页查全部书源。支持刷新目录与章节预览。
- **书源**：右上角「导入」下拉菜单选择 粘贴 JSON / 读取 URL / 扫码导入；书源卡片显示启用开关、可用状态与验证策略角标。书源详情页可切换启用、验证连接、设置验证策略（跟随全局 / 自动 / 询问 / 禁用）、查看规则摘要与删除；「该书源下的书籍」支持勾选 / 全选后批量更换归属书源（`batch_change_book_source`，只改归属、不重新搜索、不刷新目录），「网页登录 / Cookie」打开应用内登录采集 Cookie（含 HttpOnly）并可清除。
- **阅读器**：独立全屏阅读界面，默认隐藏上下工具栏、正文铺满整屏；屏幕按 3×3 九宫格分区——点击正中格呼出 / 收起上下工具栏，点击其余八格向后翻一页（分页模式翻下一页，滚动模式平滑滚动一屏；本章到底则接下一章）。移动端手势：向左滑翻下一页（向前读），向右滑翻上一页，一次滑动只翻一页（手指移动后浏览器补发的 click 会被屏蔽）；分页模式下视口设 `touch-action: none`，滚动模式设 `pan-y`，保证横向滑动不会被浏览器手势吞掉。支持 4 套阅读主题（日间 / 羊皮纸 / 护眼 / 夜间）、宋体 / 黑体 / 楷体 / **自定义字体**（见下）、字号、行间距、段间距、版心宽度；**翻页动画**可选 滑动 / 仿真 / 滚动 / 无动画（前三种为分页模式，用 CSS 多列分栏排版、`transform` + Web Animations 在合成层上翻页；滚动为连续纵向阅读）。工具栏底部带本章进度条，可拖动调整本章内位置（分页模式按页、滚动模式按滚动比例）。目录抽屉支持章节搜索与任意跳转；上一章 / 下一章、键盘 ← / → 翻页；静默预取下一章（受 `prefetchChapters` 与「仅 Wi-Fi 自动预取」约束），命中缓存约 0.1 秒打开。带 `?tts=1` 进入时正文就绪后自动开始朗读。
- **朗读（TTS）**：设置 → 朗读提供引擎单选卡片（Hojo 40M / Hojo 80M 本地模型、MiMo 在线、系统 TTS），模型可下载 / 删除；音色在底部 Sheet 中选择，支持搜索、按 女声 / 男声 / 旁白 筛选与逐条试听，并按引擎分别记住所选音色（`ttsVoices`）；语速通用，音调仅系统 TTS 显示；本地模型可调 Temperature / Top P / Repetition Penalty / Max New Tokens / Seed；MiMo 填 API Key（带显隐切换）；支持 Android 后台听书保活。
- **自定义字体**：阅读设置 →「自定义字体」打开字体库，列出内置三款 + 已导入字体；点「选择字体文件」走系统文件选择器（ttf / otf / ttc / woff / woff2，单文件上限 60MB），文件复制到应用数据目录 `fonts/`（命名为字体内容 sha256 前 16 位，重复导入自动复用），设置里记为 `fontFamily: "custom:<id>"` 并持久化；启动时由 Rust 命令读回字节、用 `FontFace` 注册到 `document.fonts`，字体加载完成后重新计算一次分页。删除字体时同步删文件，若正在使用则回退到宋体。
- **书源工作台**：导入 Legado JSON 书源并转换为自有规则，保留转换报告（字段映射、适配、警告）；支持分步试跑（搜索 → 详情 → 目录 → 正文）与规则 / 原始 Legado 查看。
- **设置**：外观模式三段（跟随系统 / 浅色 / 深色）、默认阅读纸色内联色块（日间 / 羊皮 / 护眼 / 夜间）、朗读入口与后台保活；正文与缓存子页含请求超时（10s / 15s / 30s）、最大重试次数（0–3）、自动预取章节（关闭 / 3 / 5 / 10 章）、仅 Wi-Fi 自动预取、正文与封面缓存分项清理；站点守卫子页含内置检测器开关、自定义检测器增删（id 必须以 `custom:` 开头）、全局默认策略（自动处理 / 询问弹出 / 禁用守卫）与已单独配置的书源列表；备份与恢复子页含本地备份目录 + 上次备份时间、WebDAV 地址 / 账号 / 应用密码（显隐切换）、退出时自动备份（`webdavAutoBackup`，退出拦截后后台上传）与本地 / 云端的手动备份恢复。
- **双端**：桌面侧栏 / 移动底部导航；Tauri 2 同时支持 Windows 与 Android。

## 技术栈

- 前端：React 19 + TypeScript + Vite 7 + Tailwind CSS 4 + shadcn/Radix 风格组件 + motion + Zustand + React Router
- 后端：Tauri 2 + Rust + SQLite（rusqlite bundled）+ reqwest（rustls）+ scraper + p256 / hmac / sha2
- 规则格式：`boobox/v1`，字段提取支持 CSS / JSON / 正则 / 常量四类；运行时不依赖 Legado 运行时
- 书海阁适配：`book.washai.net` 的 FrontGuard 浏览器证明（ECDSA P-256 + HMAC-SHA256）与滑块验证码求解均在 Rust 端纯 HTTP 完成，不使用隐藏 WebView
- 主题色约定：所有带透明度的主题色统一写成 `rgb(var(--ux-xxx-rgb) / 0.16)` 形式（`index.css` 里为每个颜色登记了 `-rgb` 通道变量）。**不要用 `color-mix()`**：Android WebView（Chromium 110 及以下）不支持，Tailwind 会降级成完全不透明实色，导致浅底按钮上的同色文字「消失」（如详情页「移出书架」、阅读设置里的选中项）
- GPU 渲染：Windows 侧在 `tauri.conf.json` 的 `additionalBrowserArgs` 打开 `--enable-gpu-rasterization`、`--enable-zero-copy`、`--enable-accelerated-2d-canvas`、`--ignore-gpu-blocklist`（WebView2 走 ANGLE/D3D11）；Android 侧 manifest 显式声明 `android:hardwareAccelerated="true"`。翻页只改 `transform`，并配 `will-change: transform`，避免每帧重排

## 开发与构建

前置要求：Node.js 20+、Rust 1.80+、Tauri CLI（已加入 devDependencies，`npm run tauri` 可用）。

```bash
npm install
npm run tauri dev          # 开发模式（Windows）
npm run build              # 仅构建前端（tsc + vite build）
npm run tauri build        # 构建 Windows 安装包（MSI / NSIS）
cargo tauri build --debug --no-bundle   # 快速生成调试 exe（src-tauri/target/debug/boobox.exe）
```

> Windows 上如果全局 Cargo 配置把 `CC/CXX` 指向 MinGW gcc，链接 MSVC 目标前需要：
> `$env:CC='cl.exe'; $env:CXX='cl.exe'`。

### Android

环境要求：`ANDROID_HOME`、`JAVA_HOME`（JDK 17）、NDK（如 26.1.10909125），以及 `rustup target add aarch64-linux-android`。

```bash
cargo tauri android init
cargo tauri android build --debug --apk --target aarch64 --ci
cargo tauri android build --apk --target aarch64 --ci        # release APK
```

APK 输出位置：`src-tauri/gen/android/app/build/outputs/apk/`。

Windows 构建产物：
- 免安装 exe：`src-tauri/target/release/boobox.exe`
- NSIS 安装包：`src-tauri/target/release/bundle/nsis/BooBox_0.1.0_x64-setup.exe`

> Windows 无符号链接权限时，Tauri 同步 `.so` 到 `jniLibs` 会报 `os error 6`。此时手动把
> `src-tauri/target/<target>/debug/libboobox_lib.so` 复制到
> `src-tauri/gen/android/app/src/main/jniLibs/<abi>/`（例如 `arm64-v8a` 或 `x86_64`），
> 再在 `src-tauri/gen/android` 目录执行 Gradle 并跳过 Rust 任务：
> `gradlew :app:assembleArm64Debug -x rustBuildArm64Debug`（x86_64 为 `assembleX86_64Debug -x rustBuildX86_64Debug`）。
> 生成的 debug APK 自带前端资源（已嵌入 `.so`），可直接安装到对应架构设备或模拟器。
> `jniLibs` 下只保留要打包的 ABI，多个 ABI 目录混放会让增量构建把两份 `.so` 都塞进 APK（体积翻倍）；
> 换 ABI 时先删掉另一份，或先 `gradlew :app:clean`。

Android 端固定竖屏：`src-tauri/gen/android/app/src/main/AndroidManifest.xml` 中 `MainActivity` 的
`android:screenOrientation="portrait"`。想放开旋转改成 `fullSensor` 或直接删掉该属性即可，改完重新打包 APK。

## 书源导入与转换

在「书源」页点击「导入 Legado 书源」，选择 Legado 导出的 JSON 文件（数组或单个对象），或直接粘贴 JSON：

1. Rust 端解析 Legado 规则并转换为 `boobox/v1` 结构；
2. 书海阁（`book.washai.net`）会自动启用内置 FrontGuard 原生适配，正文改为请求 `/book/queryReadPage` 接口；
3. 转换结果写入 SQLite，并在书源详情页提供「规则详情 / 转换报告 / 原始 Legado」三个页签；
4. 转换报告逐项记录每个字段的原始规则、转换后规则、状态（已转换 / 已适配 / 已忽略 / 不支持）与说明。

暂不支持发现页（`exploreUrl` / `ruleExplore`），相关字段会保留在原始书源中并在转换报告中提示。

### 书源登录与 Cloudflare 验证（应用层）

- **书源登录**：书源卡片 / 详情页的「登录」按钮会打开书源配置的 `loginUrl`（可在登录框里手动填写网页登录地址）。桌面端弹独立窗口，Android 端将主界面临时跳到登录页、按系统返回键回到 BooBox；关闭（或返回）后自动采集 webview Cookie（含 HttpOnly）并持久化到书源的 `rule.cookies`（`origin: login`），后续所有请求自动携带；支持「清除登录状态」。Legado 的 `loginUrl` 为 `@js:` 登录脚本（如 `loginUi` 账号密码表单）时无法执行 JS，转换报告会给出警告，需要手动填写网页登录地址。
- **Cloudflare 自动处理**：请求命中 Cloudflare 质询（`cf-mitigated: challenge`、挑战页标题 / `challenges.cloudflare.com` 等标记）时，引擎返回 `bb-cf::` 标记错误，由 `test_source / search_books / refresh_book / get_chapter_content` 外层弹出验证窗口；桌面端检测到交互式验证框会尝试自动点击，通过后采集 `cf_clearance` 等 Cookie 并把验证窗口的 UA 一起写入书源 header，然后自动重试原请求（Cloudflare 的 `cf_clearance` 与 UA 绑定，所以二者必须成对复用）。Android 端同样走主 webview 临时跳转、过验证后自动返回，搜索页会用 `sessionStorage` 记录待续跑的关键词并自动重新搜索。
- **POST 搜索与 GBK**：Legado `searchUrl` 的 `,{"method":"POST","body":"...","charset":"gbk"}` 选项会转换为 `search.method / search.body / search.charset`，关键词按 `charset` 做 URL 编码后以 `application/x-www-form-urlencoded` 提交；响应体按响应头 / `<meta charset>` / BOM 自动识别字符集（GBK、GB2312 等）解码。

## 书海阁书源

本机验证用书源文件位于 `D:\work\legado-bs-maker\sources\book.washai.net.json`。首次导入后书源详情会显示：

- 搜索：`https://book.washai.net/book/bookclass.html?k={{key}}`
- 详情 / 目录 / 正文：由 `boobox/v1` 规则与 FrontGuard 适配共同处理
- 目录分页：`#indexPager a.pgBtn:contains(下一页)@href`，实测 5 页 456 章

## 测试

```bash
cd src-tauri
cargo test --lib                                                   # 单元测试
cargo test --lib integration_tests::live_washai_full_chain -- --ignored --nocapture   # 书海阁实时全链路测试
```

## 数据存储

- 数据库：`%APPDATA%\com.boobox.reader\boobox.db`（Windows）；Android 位于应用私有目录。
- 封面缓存：`%APPDATA%\com.boobox.reader\covers\`（按封面 URL 的 SHA-256 命名，最多 8 MB/张），读取时转成 data URL 交给前端，读盘约 5 ms；删掉该目录即可强制重新下载。
- 表：`sources`（书源与转换报告）、`books`、`chapters`、`chapter_cache`、`settings`。
- 未读章节数 = `total_chapters - (current_chapter_idx + 1)`；从未打开过的书未读数等于全部章节，读完为 0。

## 目录结构

```
src/                       前端（页面、组件、状态、API）
  pages/                   Bookshelf / Search / BookDetail / Reader / Sources / SourceDetail / Settings
src-tauri/
  src/lib.rs               Tauri 命令与应用初始化
  src/db.rs                SQLite 持久化
  src/models.rs            数据模型与 AppSettings
  src/rules/legado.rs      Legado → boobox/v1 转换
  src/rules/extract.rs     CSS / JSON / 正则 / 常量提取
  src/rules/engine.rs      搜索、详情、目录、正文引擎与系统代理探测
  src/rules/front_guard.rs 书海阁 FrontGuard 证明与正文接口
  src/rules/captcha.rs     滑块验证码求解
  gen/android/             Tauri 生成的 Android 工程
```