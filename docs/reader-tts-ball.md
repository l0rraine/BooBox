# 朗读悬浮球与实时频谱设计

状态：已实施（2026-12-27）。

## 当前听书行为

- 阅读页和播放器分别保存章节及位置。手动翻页、切章、点目录只影响正文。向前跨章落到末屏，向后跨章落到首页。朗读追上可见页后恢复跟随。选「从本页听」或点句跳读才移动朗读位置。
- 听书控制面板和通知栏的章节操作以音频章节为准。面板保留定时、声波样式、点句跳读。每个引擎分别保存声音和语速，所有引擎共用声波样式。停止入口在展开的悬浮球上。
- 通话、系统中断或耳机断开后保留暂停。返回前台不主动恢复，点播放才继续。原生系统 TTS 会尽量按引擎报告的字位续读。
- 本地和在线合成的同批短句共用音频。ttsTiming.ts 按 WAV 能量检测停顿，再按朗读顺序与原文匹配。没有可靠停顿时按发音字数和标点估计。仅更新高亮，不修改音频，也不删除连续相同的正文。

## 设计沿革

本文记录阅读页朗读悬浮球这一轮改动的目标、最终交互、音频/频谱数据流、原生桥约束以及踩过的坑。后续再改朗读 UI 或频谱时，请先读这份文档，尤其是「经验与坑」一节。

---

## 1. 背景与最终体验

改造前有两个朗读控件：

- 阅读页内的「朗读悬浮条」（带三根 CSS 波形和朗读设置/暂停/关闭）；
- 切到其他页面后显示的「朗读胶囊」（封面 + 进度环播放键 + 关闭）。

两者外观不同、位置各自为政、切换生硬，而且没有真实频谱。这一轮之后统一为一个**全局悬浮球**：

### 1.1 两种形态

| 形态 | 外观 | 出现时机 |
|---|---|---|
| **mini 球** | 72×72 圆形封面 + 外圈章节进度弧（带进度端点圆点） | 起播 3 秒后；播放中；从暂停恢复后 |
| **完整形态** | 固定 **188×72** 的双块胶囊：右端是封面/开始按钮块；左边整块是控制区，上排 `✕` 与 `⚙` 靠下与播放按钮同高，下排为 9px 弱化的居中「引擎 · 倍速」注释 | 首次起播时短暂显示 3 秒；**暂停时自动展开并常驻** |

两种形态是**同一个 DOM 容器**在 `left/top/width/height` 上的连续形变（180ms ease），不是两个元素切换。锚点始终是封面球所在的端点；完整形态宽度固定，切换引擎或倍速不会改变外形。

### 1.2 交互规则

| 当前状态 | 用户操作 | 结果 |
|---|---|---|
| 开始朗读（首次挂载） | 自动 | 展开完整形态，显示 3 秒后缩回 mini |
| 播放中 · mini | 点击球 | 原地展开，继续朗读，3 秒后自动收起 |
| 播放中 · 完整形态 | 点击封面上的暂停按钮 | 暂停并保持展开 |
| 暂停 · 完整形态 | 点击封面上的橙色开始按钮 | 恢复播放，直接缩回 mini 频谱 |
| 暂停 · 完整形态 | 点击红色退出叉 | 停止朗读并关闭悬浮球 |
| 任意 · 完整形态 | 点击设置图标 | 打开听书控制面板。底部引擎行进入声音与语速设置 |
| 加载中（buffering） | 自动 | 封面内显示旋转图标。本地引擎加载期间，封面旁出现「正在加载模型」气泡 |
| 暂停 | 自动 | 封面内显示橙色圆形开始按钮；不显示频谱 |
| 播放中 · mini | 自动 | 封面内显示白色频谱柱，系统 TTS 在拿不到 PCM 时不显示 |
| 任意页面 · 完整形态 | 点击设置 | 打开听书面板，保持当前播放状态 |
| 任意页面 | 拖动球/面板 | 移动本身，不触发点击；详见第 4 节 |
| 暂停 · 切到其他页面 | 自动 | 暂停面板继续保留；阅读页隐藏期间组件仍由 `ReadingSessions` 保活 |

没有「正在朗读 / 已暂停 / 正在准备语音」状态文案；状态由图标、封面叠层和开始按钮表达。引擎/倍速文字只是一行低优先级注释。

### 1.3 不再保留的行为

- 已删除旧的「朗读悬浮条」「拖到底部展平」双形态逻辑；
- 已删除「非阅读页点球先跳转阅读页」逻辑（`onBackToReader` 已移除）；
- 已删除完整形态中的大播放按钮、状态文案、频谱占位；
- 不再显示「正在播放第 N 段」。

---

## 2. 文件地图

| 文件 | 职责 |
|---|---|
| `src/components/FloatingTtsBall.tsx` | 悬浮球全部 UI、mini/full 状态机、自动收起定时器、拖动/吸附、封面叠层、镜像布局 |
| `src/lib/readerToolbar.ts` | 悬浮球位置读写（`reader.tts.ball.v1`）、边缘吸附、视口/安全区钳制、贴边方向判定 |
| `src/lib/useAudioSpectrum.ts` | 频谱驱动 hook：本地/MiMo 的 WAV 离线分析路径 + 系统 TTS 的实时 PCM 流路径 |
| `src/lib/wavEnvelope.ts` | 纯函数：解析后端 WAV、1024 点 Hann/800 步长 FFT、6 频段包络、RMS 响度、PCM base64 解码 |
| `src/lib/tts.ts` | `TtsPlayerLike.audioElement`（合成音频播放器暴露同一 `<audio>` 供离线分析读取 `src/currentTime`） |
| `src/lib/systemTts.ts` | 系统 TTS 播放器：接收原生 `audio` 事件并按 session token 过滤后转发给 `subscribeSystemTtsAudio`；转发每句 `start` 事件 |
| `src-tauri/gen/android/app/src/main/java/com/boobox/reader/SystemTtsBridge.kt` | 原生系统 TTS 桥：`UtteranceProgressListener.onAudioAvailable` 把 PCM 分成 base64 事件推给 WebView |
| `src/pages/Reader.tsx` | 提供 `ttsPhase`、`audioElement`、书名/封面/进度/引擎/倍速；仅在 `ttsOn` 时挂载一个 `FloatingTtsBall` |
| 声波 | WaveStylePicker 与 wavePainter 共用 Canvas 绘制。所有引擎共用同一设置 |
| `tests/frontend/reader-tts-toolbar.test.mjs` | 交互状态机、布局、频谱数据源、原生桥协议与防回归断言 |
| `tests/frontend/wav-envelope.test.mjs` | WAV 解析、FFT 包络、频率归属、PCM base64 解码、流式/离线窗一致性 |

---

## 3. 悬浮球状态机

### 3.1 组件状态

- `mode: "mini" | "full"`：UI 形态；
- `drag: {left, top} | null`：拖动中的迷你球跟手位置（非空时强制按迷你几何渲染）；
- `ttsPhase` 由上层 `Reader` 传入：`idle | buffering | playing | paused`；
- `timerRef`：播放态的 3 秒自动收起定时器（暂停态必须为空）；
- `prevPhase` / `prevVisible`：检测相位和页面可见性变化。

### 3.2 关键函数

```ts
clearTimer();                    // 清除自动收起定时器
collapse();                      // 清除定时器 + mode = "mini"
openFull(autoCollapse: boolean); // 清除定时器 + mode = "full"
                                // true: 3 秒后自动 mini；false: 常驻完整形态
```

`AUTO_COLLAPSE_MS = 3000`。

### 3.3 状态迁移

```
首次挂载（ttsOn 变 true）
        │
        ▼
  openFull(true) ──3s──▶ mini（播放/加载中）
        ▲                    │
        │              点击球展开，再点封面（onToggleSpeak）
        │                    ▼
        │              ttsPhase = paused
        │                    │
        │              openFull(false)（暂停常驻，无定时器）
        │                    │
        └──点击封面开始按钮（恢复）──┘
                prevPhase === "paused" 且当前 !== paused
                        │
                        ▼
                    collapse() → mini
```

补充规则：

- **暂停**：`ttsPhase === "paused"` 时立刻 `openFull(false)`（包括在起播 3 秒内暂停），并清除定时器；
- **恢复**：检测 `prevPhase === "paused"` 且当前相位不再是 paused 时 `collapse()`，不等待 3 秒；
- **切页**：`visible` 改变时，如果当前是 paused 则保持/恢复完整形态常驻；否则 `collapse()` 回 mini（`pendingExpand` 已删除，切页不强制展开）；
- **拖动结束**：拖动前是完整形态时，暂停态 `openFull(false)`，播放态 `openFull(true)` 重新计时；拖动前是 mini 则保持 mini；
- **隐藏**：阅读页上出现上下工具条或排版面板时，通过 `hidden` prop 传 `true`（`Reader` 中 `hidden={visible && (barsVisible || settingsOpen)}`），组件返回 `createPortal(null, document.body)`，不卸载 hook/计时器。

### 3.4 点击与拖动互斥

- `pointerdown` 只记录起点，**绝不调用 `setPointerCapture` / `preventDefault`**：否则会吞掉内部按钮 click，并干扰 Android 系统边缘返回手势（这是前几轮踩过的真实问题）。
- 移动超过 6px 才进入拖拽；用 window 级 `pointermove/pointerup/pointercancel` 监听。
- 拖动结束后的 300ms 内通过 `suppressClickUntil` 屏蔽补发的 click，防止拖拽误触暂停/继续。
- 整球在 mini 态是 `role="button"`；完整态外层是 `role="region"`，封面区域本身成为 `role="button"`（`aria-label` = 暂停/继续朗读）。设置和退出是独立按钮。

---

## 4. 位置、吸附与形变

- 尺寸常量：`BALL_SIZE = 72`、`BALL_MARGIN = 10`、`FULL_HEIGHT = 72`、`BALL_SNAP_RANGE = 48`（磁吸范围）；`TTS_RING_RADIUS = 26`、`TTS_RING_STROKE_WIDTH = 2.5` 同时供进度环绘制和展开态右侧占位计算。
- **固定宽度与可见右块**：`EXPANDED_BALL_WIDTH = 188`。右边封面槽仍是 72px（50px 圆封面 + 四周 11px 让进度弧可见），但计算左控制区宽度时**只算进度环真实外径**：`TTS_RING_OUTER_DIAMETER = 26×2+2.5 = 54.5px`；槽内环外每侧 8.75px 白边不算右侧宽度。`COVER_RING_OUTSET = (72−54.5)/2 = 8.75px`。边框内 186px 减去可见右块（到环最左外缘 122.75px）得左控制区 `EXPANDED_CONTROLS_WIDTH = 186−72+8.75 = 122.75px`，中轴 x=61.375px。该左区覆盖到封面槽左侧的透明留白，因此两按钮比按 72px 整槽计算时整体右移 4.375px；设置图标与大进度环的可见间距正好与两小按钮之间协调。
- **视口钳制**：`expandedBallWidth(viewportWidth)` 不再接收文字宽度，只返回 `min(188, viewportWidth−20)`；`expandedControlsWidth(ballWidth)` 随钳制后宽度收缩（如总宽 160 时左区 94.75px）。组件不再有文字测量 state、隐藏副本、`ResizeObserver` 或首帧宽度门控；宽度恒定后 mini↔full 的 180ms 形变仍保留，切换引擎/倍速不会重排按钮。
- 位置存 `{ left, top }`（迷你球左上角，视口 CSS 像素）到 `localStorage["reader.tts.ball.v1"]`。
- 读取/保存时按当前视口与安全区钳制：顶部取 `max(10, statusBarHeightCss() + 8)`；非阅读页底部避让由 `hostPathname` 计算（详情页 96，隐藏底栏页 24，带底栏页 92）；桌面/大屏同用视口宽度钳制。
- **边缘磁吸**：先按安全区钳制；松手位置距左停靠位 `BALL_MARGIN` 或右停靠位 `vp.width - barWidth - BALL_MARGIN` 不超过 `BALL_SNAP_RANGE`（48px）时才吸附，其余区域原地停留，垂直位置始终自由。极窄屏两区重叠时吸到更近的停靠位，等距取左。365px 宽时停靠位为 10/283：松手 ≤58 吸左、≥235 吸右，59–234 保留原位。
- **位置恢复**：读取已保存位置、resize 复用同一条件吸附，所以自由区位置能跨页/重启保留；视口缩小使位置被钳进磁吸区才会贴边。resize 即使还没拖动过也会把实际位置读入 state 再重算。
- **展开方向**：`ballSide(pos, vp)`——球在右半边时 `side = "left"`（完整形态向左展开，封面留在右端）；在左半边时向右展开。主容器与图标行随方向镜像（`flex-row-reverse`）；左控制块相对封面槽做 `±COVER_RING_OUTSET` 的水平补偿，使右锚定和左锚定都精确覆盖到进度环外缘。按钮与注释始终以同一左区中轴居中，不因左右方向偏移。
- **自由区展开**：先按方向算出让封面留在迷你锚点的 `fullLeft`，再钳制到 `[BALL_MARGIN, vp.width - fullWidth - BALL_MARGIN]`。屏幕足够宽时封面不移动；只有窄屏中间确实放不下完整面板时才水平平移刚好够用的距离，缩回仍回到保存的迷你位置。此时开始拖动以**实际画出的封面端**为起点（左锚定取完整面板左边，右锚定取 `left + fullWidth - BALL_SIZE`，迷你态取锚点），避免按下先跳一下。
- **拖动过程中**：无论当前是 mini 还是 full，都按 72×72 迷你球几何跟手移动（整屏水平自由），不会受完整形态宽度限制；松手后按拖动前 mode 恢复。
- **形变**：`left/top/width/height` 带 180ms 过渡；拖动中 `transition: none`。mini/full 是同一元素，封面 DOM 在锚点端着不动，其余控件只做 opacity 淡入淡出。
- 完整形态宽度没有为频谱预留任何宽度；频谱叠层在封面圆内。

---

## 5. 完整形态最终布局

```
右边缘锚定（向左展开）：              左边缘锚定（向右展开，镜像）：

┌──────────────┬──────────┐            ┌──────────┬──────────────┐
│   ✕      ⚙    │ ╭──────╮ │            │ ╭──────╮ │    ⚙      ✕   │
│              │ │ 封面 │ │            │ │ 封面 │ │              │
│  引擎 · 倍速  │ │/播放 │ │            │ │/播放 │ │  引擎 · 倍速  │
│              │ ╰──────╯ │            │ ╰──────╯ │              │
└──────────────┴──────────┘            └──────────┴──────────────┘
     左控制块       封面块                  封面块       左控制块
```

- **两块结构**：右边整块是封面槽，保持 72×72 的锚定与全部绘制；左边整块是控制区，内部上下分区。左区有效宽 `122.75px`，一直延伸到进度环最左外缘；环外白边既不参与右侧宽度也不放控件。
- **上排两个小按钮**：`EXPANDED_ACTION_SIZE = 36`、`EXPANDED_ACTION_GAP = 6`，整行 78px 在左区居中，故距左缘 `EXPANDED_ACTION_INSET = (122.75−78)/2 = 22.375px`；两按钮中心依次为 **40.375 / 82.375px**，中轴 61.375px。左控制块高 72px、从顶部 `pt-[18px]` 起排：按钮 hitbox 占 y=18–54，中心 y=36；右侧暂停时橙色 32px 播放圆底也在封面圆心 y=36，播放三角中心相同。三颗主按钮横向中心间距约为 `42px / 73px`：小按钮保持紧凑一组，大封面因为视觉体量大单独留更宽空隙；不要再按三个圆心等距排，否则会显得 X 独占一大片、设置与大环贴在一起。右锚定 DOM 行用 `flex-row-reverse` 让红色 `X` 在左、设置在右；左锚定时顺序镜像。封面/开始按钮、`Settings2`、红色 `X` 的图标尺寸与颜色保持原样（`--ux-danger`，hover 淡红底）。
- **下排注释**：仍是 `text-[9px] leading-[11px] text-[var(--ux-ink-3)]` 的低优先级单行小字，但用 `absolute inset-x-0 bottom-2 px-3 justify-center` 放在**整个左控制区**底部居中（与按钮组同一左区中轴），不是挂在设置按钮那一小列下方。正常宽度下左侧由按钮组定义 78px 骨架，右侧由大封面撑视觉重量；文字短（系统 TTS）时居中收在按钮之间，文字稍长（Hojo）时向两侧自然伸展但不影响按钮位置。引擎名是 `min-w-0 truncate` 的可收缩片段，`· 倍速` 是 `shrink-0 tabular-nums` 的整体；未知超长名称只省略引擎名，倍速不收缩。
- **封面的绘制尺寸**：容器宽 72px（50px 圆封面 + 四周 11px 进度弧空间）。封面 50px 填满进度环内圈（环内径 49.5px），由 **`relative h-full w-full overflow-hidden rounded-[25px]`** 的内层圆定位与裁切，`BookCover` 同样 `rounded-[25px]` 并用 `object-cover` 居中缩放；内层 `relative` 不能省，否则暂停/频谱的 `absolute inset-0` 会相对 72px 外框铺成灰色方块。
- **展示简称**：保持固定 188px 时，悬浮球里 Hojo 40M/80M 去掉冗余的「本地」（显示 `Hojo 40M` / `Hojo 80M`），倍速照常完整显示；完整名称仍在设置页，其他引擎映射不变。若以后新增超长引擎名，不通过加宽面板解决，沿用引擎名省略。
- 各代宽度调整：345 → 316 → 220 → 188 → 164 → 188 → 204 → 自适应 168–199 → 对称留白自适应 168–219 → **固定 188px 双块布局（当前）**。164/188px 时旧注释贴底且与按钮组不同轴，会造成半圆裁切或左偏；204px 固定宽让短标签旁空出大片；自适应到 214–219px 时左区中轴随文字右移，X 外移、设置与大封面间距失衡，切引擎还会改变外形。现在布局不再由文字撑宽，按钮按视觉轮廓间距固定；设置图标试过胶囊边框、拉伸 `SlidersHorizontal`、自绘滑块，最终仍是标准 `Settings2`（不要再装饰性拉伸）。

---

## 6. 频谱整体架构

频谱有三条可能路径，取决于朗读引擎：

| 引擎 | 播放路径 | 频谱数据源 |
|---|---|---|
| Hojo 40M / 80M（本地 WAV） | 原生 `HTMLAudioElement` 直接播放 `data:audio/wav;base64,...` | 离线解析同一 WAV 的 PCM，按 `audio.currentTime` 取帧 |
| MiMo（在线合成 WAV） | 同上 | 同上 |
| Android 系统 TTS | 系统 `TextToSpeech.speak` 在引擎进程内播放，WebView 拿不到 `<audio>` | 原生 `UtteranceProgressListener.onAudioAvailable` 实时 PCM 分片 → JS 流式分析 |

**所有路径都不创建 AudioContext，也不接管任何播放输出。** 系统 TTS 发声路径完全没变；本地/MiMo 的 `<audio>` 仍直接播放，音量与加入频谱前一致。

---

## 7. 本地 / MiMo 频谱：WAV 离线分析

### 7.1 输入格式

后端 `src-tauri/src/tts/mod.rs::wav_data_url()` 把合成结果编码为固定格式：

- WAV RIFF，PCM 16bit，单声道；
- 采样率 `SAMPLE_RATE = 24_000`；
- 前端拿到 `data:audio/wav;base64,...`，`TtsPlayer` 将它赋给复用的 `HTMLAudioElement.src`；
- `TtsPlayerLike.audioElement` 暴露这个元素；`SystemTtsPlayer.audioElement = null`。

### 7.2 管线

```
audio.src (data:audio/wav;base64,...)
   │ analyzeWavDataUrl(src)（按 src 字符串缓存，最多 6 段）
   ▼
parseWavDataUrl：校验 RIFF/WAVE、PCM16 单声道、读 fmt/data chunk
   ▼
computeEnvelope(samples, 24000, fps=30)
   │ 每帧：1024 点 Hann 窗 FFT，步长 hop=800 样本（约 224 重叠）
   │      RMS dBFS 同时记录在 rmsDb
   ▼
6 个频段： [80,200] [200,350] [350,520] [520,760] [760,1060] [1060,1500] Hz
   │ 频段内 RMS 能量 → amp；bar = clamp(0.12, 1, amp * 6)
   ▼
rAF 按 audio.currentTime 取 levelsAtTime(envelope, currentTime)
   ▼
直接写 6 根柱子的 style.transform = scaleY(level)（不进 React state）
```

- `levelsAtTime` 对越界时间做首/尾帧钳制；解析失败返回 `null`，不显示频谱但不影响播放；
- 解析在 `setTimeout(0)` 中做，避免卡切换片段的播放启动；
- 暂停/缓冲/隐藏时柱子落回 `scaleY(0.12)`；
- `audioElement` 的来源是 `Reader` 的 `playerRef.current?.audioElement ?? null`。
- **整段包络在 Worker 计算**（`src/lib/wavSpectrum.worker.ts`）：`useAudioSpectrum` 只在 `loadstart` / 换段时通过 `audio.getAttribute("src")` 读取一次 data URL，带 `generation` 派发给模块 Worker，主线程不再逐帧读 `audio.src` 或做全段 FFT；`loadstart` 晚到时只有 src 真的变了才作废在途结果。Worker 构造或运行失败时回落到主线程同步分析一次，保证旧 WebView 下频谱仍可用。

### 7.3 为什么不用 Web Audio 实时分析？

这台 Android WebView 上测过两条 Web Audio 路线，都不理想：

1. `createMediaElementSource(audio)` → analyser → destination：
   - 会接管整条 `<audio>` 输出链路，实测输出音量变轻；
   - 加 `GainNode(value=1.35)` 补偿只是经验值，无法保证不同设备/音量下等同原生。
2. `audio.captureStream()` → `MediaStreamAudioSource` → analyser（不接 destination）：
   - 理论上旁路取样不动输出，但实测 Android WebView 上会间歇性静音：状态仍 `running`，analyser 却长时间全 0；重新 capture 也只能弱恢复。

因此彻底改为**离线 WAV 分析**：输出路径 100% 原生，不走音频节点，音量零改动。

---

## 8. 系统 TTS 实时频谱：`onAudioAvailable`

### 8.1 为什么能拿到

`SystemTtsBridge` 使用标准 Android `TextToSpeech`，其 `UtteranceProgressListener` 从 **Android 8.0（API 26）** 起有公开回调：

```kotlin
override fun onAudioAvailable(utteranceId: String?, audio: ByteArray?) {
    if (utteranceId == null || audio == null || audio.isEmpty() || speakingId == null) return
    val obj = JSONObject()
    obj.put("id", utteranceId)
    obj.put("type", "audio")
    obj.put("data", Base64.encodeToString(audio, Base64.NO_WRAP))
    activity.runJs("... window.__bbTtsEvent(${obj.toString()}) ...")
}
```

- 这是 Android 公共 API，不是荣耀/Harmony 私有接口，不含任何厂商包名；
- **是否调用由系统 TTS 引擎实现决定**：有的第三方引擎可能不回调，此时不显示频谱、朗读照常；
- API < 26 没有此回调（项目 minSdk 24，Android 7.x 系统 TTS 无频谱）；
- 在本机（荣耀 PTP-AN10，Android WebView 151，系统 TTS 引擎）实测：回调持续实时返回 PCM，分片字节数 8192 / 512 / 2048 等，24kHz 单声道 16bit **小端**（由 AudioPolicy 日志的 AudioTrack 采样率与回调数据验证），且每句回调提前于播放（引擎会提前合成当前句甚至排队后续句）。因此必须按句隔离并用 `onStart` 对齐。

### 8.2 JS 事件与订阅

```
native onAudioAvailable
  → window.__bbTtsEvent({id:"t2-...-0:1", type:"audio", data:"<base64 pcm>"})
  → systemTts.ts window.__bbTtsEvent 路由：id.split(":")[0] 找到当前 SystemTtsPlayer listener
  → SystemTtsPlayer.handleEvent(my token 校验通过)
       ├─ type "audio": phase 非 paused/idle → audioListeners.forEach(l => l({type:"audio", id, data}))
       └─ type "start": 更新 idx/curId/phase=playing → 通知 l({type:"start", id})
  → useAudioSpectrum 的系统分支订阅这些事件
```

- `subscribeSystemTtsAudio(listener)` 返回取消订阅函数；
- 系统分支只在 `audio === null` 时启用；
- 旧 session 的事件被 `my !== this.token` 过滤；暂停/停止时 `pause()/stop()` 清空原生队列并递增 token。

### 8.3 流式分析：每句独立队列（关键！）

最初把所有 PCM 帧塞进一个全局队列，会出现严重延迟与错位，原因有两个：

1. **引擎预合成**：当前句播放期间，系统引擎会提前合成本句剩余部分，甚至排队后面几句。回调产生速度可快于 30fps 的消费速度，全局队列不断变大直到上限，频谱越来越滞后。
2. **rAF 节拍漂移**：之前用 `if (now - last < 33) return` 做 30fps 节流，在 60Hz rAF 抖动下实际常掉到约 20–24fps，队列必然增长。

当前实现：

```
onAudioAvailable(audio, utteranceId)
   │  base64 → decodePcm16Base64 → Float32Array
   │  按 utteranceId 取 residuals[id]（不足 1024 的余量）
   ▼
合并 → 当累计 ≥ 1024 样本：
   │  frame = 前 1024 样本
   │  levels = computeEnvelope(frame, 24000, 30).levels[0]  // 与本地离线同窗
   │  queues[utteranceId].push(levels)
   │  offset += 800（保留 224 样本重叠）
   ▼
每句 onStart 通知：
   │  丢弃上句队列；activeId = ev.id
   │  activeQueue = queues[ev.id]（若音频先到则已有预缓存帧）
   │  nextFrameAt = performance.now()   // 从第一帧重新计时
   ▼
rAF tick（仅 phase === "playing" 时消费）：
   while activeQueue 非空 && now >= nextFrameAt && painted < 3：
       paintLevels(activeQueue.shift())
       nextFrameAt += 1000/30        // 绝对时间节拍，不受 rAF 帧率抖动影响
```

其它细节：

- 单句队列上限 `MAX_SYSTEM_FRAMES = 1800`（约 60 秒），只防异常，不再用 3 秒上限误删长句；
- 暂停/停止/`document.hidden` 时 `reset()`：清空所有 `queues`/`residuals`、清 `enabled`、柱子落回低位；
- `visibilitychange` 时清空队列，回前台靠新分片继续；
- 开头 `phase === "buffering"` 时只收集不消费，等真正的 `start` 事件与 `phase = "playing"` 后从第一帧开始；
- `onStart` 事件到 React `ttsPhase` 更新有一帧以内延迟；`nextFrameAt` 已在事件回调里按 `performance.now()` 记下，因此最多晚一帧，不会累计错位；
- 分片开头或句首有静音时，频谱会自然落低；这是真实 PCM 的静音，不是卡死；
- **采样窗延迟 FFT**：`onAudioAvailable` 只解码 PCM 并按 1024 点窗 + 800 步长缓存 `Float32Array`，只对实际显示的一帧做 FFT；引擎提前推送整句时不会抢占翻页手势。所有句子的采样窗合计上限 `MAX_SYSTEM_TOTAL_FRAMES = 3600`（约 120 秒 / 14MB），优先裁掉非当前句队列末尾尚未播放的帧，防止预合成整章时内存膨胀；
- 系统引擎若不是回调式实时流，而是整句先合成完再播，JS 会在该句 `queues[id]` 里缓存整句帧，`onStart` 后按 30fps 逐帧播放，仍保持同步（只要不超 1800 帧上限）。

实测数据（埋点临时加入，已移除）：

- 45 次采样中 28 次有有效柱形、28 种不同柱形组合，说明确实随语音变化；
- 修复后每句 `onStart` 开始时本句队列约 24 帧（引擎预合成余量），句内稳定在 20–28 帧，句尾自然排空到 1 帧，然后下一句重新开始——**不再跨句累积到上限**。

### 8.4 系统 TTS 文本/时间轴

系统 TTS 的「暂停」实际是 `TextToSpeech.stop()` 并记录当前句字位偏移，恢复时从该偏移重新 `speak`；因此暂停会中断原生说话，恢复时是新的 utterance（新的 `id`），`onStart` 会重新对齐频谱队列。系统 TTS 的 `onAudioAvailable` 数据无法被 JS 主动拉取，只能被动接收；不要试图在 JS 侧缓存跨暂停的旧队列。

---

## 9. 原生事件协议与数据结构

### 9.1 `SystemTtsBridge.kt` → JS

现有 `window.__bbTtsEvent` 事件增加音频类型：

```json
{ "id": "t2-my4pvh88-0:1", "type": "audio", "data": "<base64 16bit LE mono PCM>" }
```

- `id` 与 `start/done/error` 相同（基础句 id 带 `:序号` 后缀）；
- `data` 仅 `type === "audio"` 存在；
- 每次 `onAudioAvailable` 直接推送，原生不缓存、不改播放；
- `speakingId == null` 或 audio 为空时丢弃。

### 9.2 `systemTts.ts`

```ts
export type SystemAudioEvent =
  | { type: "audio"; id: string; data: string }
  | { type: "start"; id: string };

export function subscribeSystemTtsAudio(
  listener: (ev: SystemAudioEvent) => void
): () => void;
```

- `SystemTtsPlayer` 仍保持 `TtsPlayerLike` 接口与 `audioElement = null`；
- 每句 `start`、`done`、`error` 原有逻辑不变，只是额外向音频监听者广播 `start`；
- `audio` 事件不参与句索引推进。

### 9.3 `wavEnvelope.ts` 纯函数 API

- `parseWavDataUrl(dataUrl): WavPcm | null`
- `computeEnvelope(samples, sampleRate, fps = 30): Envelope`
- `levelsAtTime(envelope, seconds): Float32Array | null`
- `analyzeWavDataUrl(dataUrl, fps = 30): Envelope | null`（带 6 段缓存）
- `decodePcm16Base64(base64): Float32Array`（系统 TTS 分片解码）

---

## 10. 经验与坑（按时间顺序）

1. **选词工具条 vs 朗读条混淆**：最初误改了阅读选词工具条，后来还原；这一轮只改朗读控件。
2. **完整形态文字与三按钮的布局**：早期宽度 268px 时，72px 封面 + 频谱 + 三个按钮把文字区挤到约 5px。最终去掉完整形态里的频谱和大播放按钮，宽度收到 164px，文字 9px 作为注释。后来 164/188px 对 Hojo 长标签不够或贴底被半圆裁切，一度固定 204px 但空白太多，随后两版自适应 168–199 / 168–219 虽能显示完整标签，却出现两个问题：文字中心只对得上小按钮组、对不上整颗胶囊的视觉重心；文字越长左区中轴越右移，X 被推向外侧而设置往大封面靠。最新版把右侧封面当作一整块、左侧控制与注释当作一整块，按进度环可见外缘算左区（122.75px），固定总宽 188px，屏幕上的按钮位置不再被文字牵着走。小按钮和注释都在左区内居中，大封面因视觉体量更大留更宽间距；注释以整块左区为轴，不再被误读为设置按钮的附属说明。Hojo 展示简称去掉「本地」以适配固定宽，倍速仍作为不可收缩片段完整保留。
3. **胶囊边框设置图标丑**：试过透明胶囊加边框、横向拉伸标准 `SlidersHorizontal`、自绘长条滑块，最后回到原有标准 `Settings2`；不要再加边框胶囊或非等比拉伸图标。
4. **拖拽只上下动**：完整形态按 292px 宽度钳制导致水平范围极小；改为拖动时按 72px 迷你球几何钳制，整屏自由。
5. **松手跳位置**：早期完整形态展开位置与保存的迷你锚点不一致；现在唯一锚点是迷你球，展开/缩回同一容器以锚点形变。后续支持停在自由区：只有距停靠位 48px 内才磁吸，窄屏展开被视口钳制时从实际封面端起拖，不能退回「按屏幕中心吸到最近边」或从保存的旧锚点起拖。
6. **点封面/按钮无响应、返回手势失效**：`pointerdown` 调 `setPointerCapture`/`preventDefault` 会吞 click 和边缘手势；现在只记起点、window 监听、6px 阈值、拖后 300ms 屏蔽 click。
7. **音量变小**：Web Audio `createMediaElementSource` 接管输出；改为离线 WAV 分析后恢复原生直放（无 GainNode）。
8. **频谱偶发消失**：`captureStream` 在 Android WebView 间歇性断流；弃用 Web Audio 实时分析后不再存在。
9. **频谱开始有后来没有**：全局流队列在切句/预合成时累积、上限截断；改为按 utteranceId 独立队列 + 每句 `onStart` 重置节拍 + 绝对 30fps 时钟。
10. **系统 TTS 频谱看起来怪/延迟**：①流式帧只取 800 样本却按 1024 点 Hann 窗做 FFT，频谱泄漏严重 → 改为 1024 点窗 + 800 步长重叠；②引擎提前合成后续句、全局队列累积 → 按句隔离并在 `onStart` 对齐。两条都已修复并有单测/埋点验证。
11. **两处频谱实例抢 barsRef**：曾同时渲染 mini 叠层和隐藏的完整行各一份，隐藏实例覆盖 ref 导致可见柱不动；现在 `spectrum()` 只在封面叠层渲染一份。
12. **进度环被裁**：原先进度环 SVG 放在封面 `overflow-hidden` 内部且向外扩 5px，被裁掉；已移到封面容器外层，尺寸 72×72。
13. **切页时两个朗读条并存**：`ReadingSessions` 保活时必须在可见态判断上区分 `visible`；阅读页只渲染一个 `FloatingTtsBall`，非阅读页隐藏态由同一实例呈现。
14. **切书/暂停后球形封面变方形**：50px 封面内层漏了 `relative`，`absolute inset-0` 的暂停黑罩与频谱暗层改为相对外层 72px 容器铺满，圆角裁不到，实际图片没坏但看起来像封面图片溢出。补上 `relative` 并改用显式 `rounded-[25px]` 后叠层被 50px 圆裁切；注释行同时加 `overflow-hidden`，引擎名/倍速只能在自己的行内省略，不再探出。
15. **朗读时前后滑动卡顿·第一轮（2026-12-28）**：频谱在主线程做全段 WAV 解码 + 1024 点 FFT、悬浮球每次渲染同步跨桥读状态栏、`left/top` 逐帧布局形变、`locateCue` 的 `Range.getBoundingClientRect()` 强制布局，这些开销确实存在，已改为 Worker 离线分析 + 系统 TTS 延迟 FFT + 翻页/滚动动画期间 `isPageTurning()` 暂停绘制 + 状态栏高度 state 缓存 + `translate3d` 形变 + 同句 `measuredCue` 页码缓存。`loadstart` 可能晚于 rAF 派发到达，必须用 `requestedSrc` 判断，否则会把有效 Worker 结果误丢导致频谱永久消失。**但这些不是剩余卡顿的真因，做完后真机仍卡。**
16. **翻页动画与频谱**：`PageStrip` slide 的拖动/回弹/程序翻页统一为线性补间，时长 `300ms × 剩余位移比例`（键盘整段翻页可传 100ms；详见第 19 条）/ curl 440–520ms 以及滚动模式的 `scrollSettled` 窗口内，`isPageTurning()` 为真，频谱跳过本帧绘制且不补画已经过去的波形；手势/动画结束后再静默 `TURN_SETTLE_MS`（600ms）等 WebView 完成新页落位与补栅格，随后直接从 `audio.currentTime` / 播放时钟对应帧续上，音频播放和跟随语义完全不变。
17. **真因：频谱画布没有独立合成层（2026-12-28 真机 CDP 实测）**。WebView 151 / Android 真机系统朗读 1.6×，用 CDP `PerformanceObserver` 抓 `long-animation-frame` 与 rAF 间隔：
   - 稳定播放不滑动 15s：0 个 LoAF，仅 1 次 rAF 间隔 25ms；
   - 播放中连续正反滑：每次运行出现 7–13 个 LoAF，单帧 51–139ms（blocking 最高 73ms），rAF 最大间隔 109ms；
   - 暂停后滑动：无 LoAF，rAF 间隔 25–30ms；
   - 播放中把画布 `display:none`（JS/rAF/包络计算照常跑，仅不栅格化）：无 LoAF，最大间隔 30ms；
   - 只给画布加 `transform:translateZ(0); will-change:transform`：单次短测曾干净，但连续多轮复测仍出现每次滑动 1–3 个 50–80ms LoAF，**提升合成层只能缓解、不能根治**；
   - 在画布绘制外再模拟「动画结束后静默 150 / 250 / 400ms」：三个冷却值各 3–4 轮连续滑动均为 0 LoAF、rAF 最大间隔 ≤33.3ms，画布恢复绘制；冷却 0ms 的对照轮仍出现 4–5 个 LoAF（单帧 52–84ms）。
   Chrome trace 显示 6s 内 `ThreadPoolForegroundWorker` 的 `RasterTask`（高分辨率正文图层）累计 2.3–3.1s，约每次滑动 250ms 栅格工作量；主线程多次在翻页动画结束后 20–40ms 卡 36–63ms。即使画布隐藏，翻页本身仍会在后台补栅格新露出的页面，只是不再阻塞主线程；**原实现的问题是在动画刚结束、栅格余量最紧张的 200ms 窗口立刻恢复 30fps 画布重绘，把后台栅格压力推成主线程长帧**。
   第二轮修复两层（频谱与正文争抢合成/栅格资源的关系）：
   1. `WaveCanvas` 播放态（传入 `painter`）给 `<canvas>` 固定 `translateZ(0)` + `will-change:transform`，让画布更新只影响自己的小图层；设置页模拟预览不提升。
   2. `useAudioSpectrum` 两条 rAF 分支在 `isPageTurning()` 为真时每帧记录 `settleUntil = now + TURN_SETTLE_MS`（600ms）；动画/手势结束后仍在 `now < settleUntil` 的冷却窗口内跳过绘制。系统 TTS 的帧队列继续接收，冷却结束直接按播放时钟取最新帧，不补画过期帧；本地/MiMo 按 `audio.currentTime` 取帧，音频播放完全不受影响。无音频链路改动。**不要再把冷却删掉只留合成层提升或只留 Worker。**
18. **滑动翻页本身的问题（2026-12-28 第三轮真机定位）**。频谱冷却后用户仍反馈卡、并怀疑动画本身；逐帧 mark 与轻量 trace 证实有三处独立问题：
   - **不跟手**：原实现只在 `touchend` 识别方向后调用 `advancePage` 才开始 WAAPI，整个手指拖动过程页面完全不动，松手后才滑 220ms，手感就是“拖不动、松手才突然动”。
   - **新页在动画中才首次栅格**：真机 `RasterTask` 只有一条实际干活的 `ThreadPoolForegroundWorker` 线程；每次滑入时新页第一次进入视口才逐块高分辨率栅格（约 100–250ms），主线程 commit 要等可见 tile，实测 220ms 动画内嵌 50–130ms 长帧、rAF 间隔 80–130ms。暂停频谱/只做 canvas 合成层救不了这段正文栅格。
   - **落位后重定位二次重栅格**：`onfinish` 里 `center(x)` 改正文 transform 再 `cancel()`，当前页在固定层内换了局部坐标，WebView 会再整页栅格一次（trace 中落位后另有 10–14 个 RasterTask）；只在动画结束后延长频谱冷却只能躲开一部分，不能消除滑动过程本身的大帧。
   第三轮修复（均为 slide 模式，curl 3D 与滚动模式保持原行为）：
   1. `PageStrip` 新增 `beginDrag()/dragTo(delta)/cancelDrag()`：`touchstart` 即接管（含打断仍在跑的动画，按当前 progress 换算视觉位置）；`touchmove` 只写图层 `translate3d`，限制在一屏以内、不触发 React 重渲染；松手后 `moveTo` 从当前手指偏移续动，时长按剩余距离缩放（110–220ms）；未过阈值、取消、加载中、本章边界都从当前位置回弹到原页。点击未移动/切页/销毁也不会停在半页。
   2. 相邻页预热：slide 模式的裁剪宿主（PageStrip 的 `layer.parentElement`）保持 `opacity:0.999` 合成组并设 `overflow:visible`；左右相邻页静止时都在屏幕外，画面不变，但同一 `layerId` 会把上一页、下一页一起栅格化进 tile 缓存，真正滑动时不再临时等 tile。**不要在 touchstart/动画开始才把 overflow 改回 clip**：切换裁剪会让预热 tile 失效并在手指刚落下时重栅格，真机实测反而更卡。只在隐藏、切出/销毁、非 slide 时清掉宿主内联样式。也不要给 pager article 常驻 `will-change:transform`：会把整章拉成超大合成层，预热后实测反而出现 60–170ms LoAF，已回退。
   3. `TURN_SETTLE_MS` 250→600ms，覆盖松手动画 + 落位重定位/背景预热尾段，避免频谱在收尾阶段恢复再撞一轮。音频与跟随语义仍完全不变。
   真机逐帧（系统朗读 1.6×，从当前朗读页开始只向前翻真实新页，不再两页往返刷）：
   - 改前每次滑动能抓到 50–130ms LoAF、单轮 7–13 个；改后 1.3s 间隔单滑 6 轮中 3 轮完全 0 掉帧，其余每轮仅 1 个 25–29ms 短 gap、无 LoAF；连续向前快滑多轮常整轮 0 gap/0 LoAF，偶发单次短 gap，**不再出现滑动动画里的百毫秒长帧，也不会手指拖动时画面静止**。
    - 对照：无预热时拖动/动画阶段反复 28–30ms gap；同层预热后拖动+松手动画阶段多为 0 gap；冷却 600ms 后落位尾段不再与频谱叠撞。仍建议在低端机观察 tile 内存占用。
19. **对标什锦铺 `ch6vip/novel-sound` 的手势与接缝动画（第四轮，仍只改 slide）**。第三轮解决了跟手与预热，但松手补间仍是指数减速曲线、长短不一（110–220ms，打断 155ms），回弹用同一条急停曲线，越短距离观感越像“粘一下/弹一下”；且滑过中点后回退仍按最近页提交。对照什锦铺阅读器的 `_SlidePageTransition` / 横向手势后重做：
    - **纯状态机**：新增 `src/lib/pageTurnMotion.ts`（无 DOM，可单测）。`ReaderTurnDrag` 水平累计 6px 才锁方向；推进/回退用 2px 滞回，锁后记录已推进极值，1px 抖动不改写回退状态；松手只要仍在推进就提交，只有明显回退（超过滞回）才取消，即使已过中点也不例外。距离夹在 `[0, width]`，接手落位动画时以 `initialOffset` 保留 signed offset；章界不挪纸，累计推进超过 32px 才请求跨章；`settleMs(from,to,total=300)` 按剩余进度四舍五入、限制在总时长内。
    - **线性剩余补间**：`PageStrip.moveTo(x,durationMs=300)`、`cancelDrag()`、接手已有动画全部改为 `settleMs` 算时长、`easing:"linear"`，不再有 110/155/180/220ms 特例或 cubic-bezier。拖动时只写图层 `translate3d`；松手 commit 保留 `dragActive/dragOffset`，由紧随的 `moveTo` 从手指位置补完剩余距离；cancel 从当前偏移线性回弹。程序翻页 300ms，键盘方向键整段 100ms。
    - **Reader 接线**：`touchstart` 的 `beginDrag()` 返回初始偏移（curl/none 返回 null），slide 交给 `ReaderTurnDrag`；`touchmove` 只在横向意图明确后喂入 `clientX`，方向锁定后查当前章边界，非边界调用 `dragTo(drag.offset,dir)`，边界保持纸页静止；`touchend` 用 `release({atEdge})` 的 commit/cancel/boundary 分支，commit 走原 `advancePage`（章内翻页或跨章），cancel 线性回弹，boundary 先回弹再交给原跨章逻辑。拖动全程不 setState，也不改正文布局；curl/scroll/none 继续原 `pageSwipe`。
    - **接缝光影**：slide 模式在图层内追加两个 `aria-hidden`、`pointer-events:none` 的绝对定位阴影节点（不叠加在文章字流里、不触发 React 渲染、不参与命中与选区）。正向新页从右进入时压在新页左缘，反向镜像；渐变从 34% 黑到透明，宽约 30 物理像素且不超过宿主宽度 8%。透明度 `sin(π × progress)`，progress=0/1 严格为 0；拖动直接写当前强度。两个光影节点从创建起就带 `will-change:opacity` 常驻合成层（不是每轮动画时临时提升，也不改正文的 will-change）：普通 commit/cancel 用 13 个 opacity 关键帧（12 段 sin(πp) 采样）的 WAAPI 与图层位移同长线性补间，交给合成器；只有接手动画后继续向前、offset 跨过 0 使露出侧切到另一张纸的少见分支才用 rAF 兜底同步位置，位置/宽度在常见路径上只写一次。`clearShadow()/cancel()` 取消光影动画并归零，`destroy()` 移除节点。
    - **实测踩坑**：不要删掉光影的 `will-change:opacity`，也不要退回普通 rAF 逐帧改 opacity。真机无朗读、8 次快速连滑对照里，未常驻提升的 WAAPI 光影一次出现 5 个 52–86ms 长任务（max gap 83.2ms）；逐帧 rAF 版仍有 1 个 56ms 长任务（max gap 49.9ms）；常驻提升后最终版两段各 8 次连滑均为 0 个 >24ms 帧间隔、0 长任务（见下）。WAAPI 里 13 个关键帧的透明度误差远小于一个像素的视觉阈值，真正关键的是避免每次松手临时建/拆合成层。
    - 纯单测 `tests/frontend/reader-turn-motion.test.mjs` 覆盖方向锁与 2px 滞回、过中点回退仍取消、反向越过起点不跳向、接手动画 signed offset、章界 32px、剩余时长与零剩余；回归测试同时锁定线性补间、两片接缝光影与常驻提升、预热保留与 Reader 分支接线。
    - **第四轮真机结果（PTP-AN10 / Android 17 / WebView 151，debug local.16，系统朗读 1.6×）**：在章 144 从第 1 页起只向前翻真实新页，130ms 间隔连续 8 次为一段：第一段 1→9 页，330 帧、max gap **16.8ms**、>24ms 间隔 **0**、LongTask **0**、LoAF **0**；第二段 9→17 页，318 帧、max gap **16.7ms**、>24ms 间隔 **0**、LongTask **0**、LoAF **0**。真实触摸断言：拖 140px 松手补 **191ms linear**（剩余 246/386 × 300）；过中点后回退（-205px）即使仍过半也回弹 **159ms linear** 到原页；回退后再推进会重新提交（-260px，98ms）；反向拖 +140px 时阴影镜像在左侧旧页右缘；5px 抖动不锁方向、无动画；20px 推进提交且补 284ms；运行中动画接手 held=143.368px、再拖 80px 松手以 300ms 补完并继续下一真实页；键盘整段 100ms。章末 20px 拖拽纸页全程静止且不换章，60px（>32px）才进入下一章首页；释放中光影 computed opacity 实测 0.966（早段）→0.257（尾段）→最终 0，动画对象随落位清理。

---

## 11. 验证与测试

### 11.1 自动化

```bash
npm run build
node --test tests/frontend/*.test.mjs
```

当前 156 项全通过。相关测试覆盖：

- `tests/frontend/wav-envelope.test.mjs`：
  - WAV 固定格式解析、坏数据返回 null；
  - 离线包络随 PCM 幅度变化、静音落回 0.12；
  - 300Hz / 900Hz 落在预期柱子、`levelsAtTime` 越界钳制；
  - 16bit 小端 PCM base64 解码一致性；
  - 流式首帧（1024 样本）与整段离线分析首帧完全一致。
- `tests/frontend/reader-swipe-performance.test.mjs`：Worker 离线分析、`loadstart` 竞态与降级、系统 TTS 延迟 FFT 与总帧上限、`isPageTurning` 翻页/滚动暂停、`measuredCue` 缓存、状态栏跨桥缓存、`translate3d` 形变、进度条松手提交；播放态频谱画布独立合成层（`translateZ(0)` + `will-change:transform`）且设置页预览不提升；滑动翻页线性剩余补间、接缝光影与进度归零、相邻页预热宿主样式及销毁还原、无 touchstart 切裁剪。
- `tests/frontend/reader-turn-motion.test.mjs`：方向锁 6px、2px 回退滞回、推进提交/回退取消、距离夹取、反向与接手 signed offset、章界 32px 静止、300ms 线性剩余时长。
- `tests/frontend/reader-tts-toolbar.test.mjs`：
  - 状态机：起播 `openFull(true)`→3s mini；暂停 `openFull(false)` 常驻；恢复 `collapse()`；切页暂停保持完整、否则 mini；
  - 点击迷你球调用 `openFull(true)`，点击展开后的封面调用 `onToggleSpeak`；
  - 拖动按迷你球几何、松手只在距停靠位 48px 内吸附并重启/保持计时；自由区保存原位置，极窄屏重叠选最近边；
  - 频谱只渲染在封面叠层，加载/暂停不显示频谱；`header` 内无占位；
  - 设置图标 `Settings2`、退出红色；展开固定 188px；右侧只按进度环外径 54.5px 计宽，左区 122.75px，按钮中心 40.375/82.375 与注释中轴 61.375 对齐；断言不再存在文字测宽/隐藏副本，Hojo 悬浮球展示简称已缩短且倍速仍不可收缩；
  - 频谱源码无 `AudioContext/createMediaElementSource/captureStream/createGain/createAnalyser/destination`；
  - 系统 TTS 原生桥 `onAudioAvailable` + `subscribeSystemTtsAudio` + 按句队列/启动重置/1024 窗断言。

### 11.2 真机验证方法（Android，Wi-Fi ADB + WebView CDP）

- 安装调试包前临时在 `MainActivity.onWebViewCreate` 加 `WebView.setWebContentsDebuggingEnabled(true)`（验证结束必须还原，不要提交）；
- `adb forward tcp:9223 localabstract:webview_devtools_remote_<pid>` 后通过 CDP `Runtime.evaluate` 查 DOM 状态/柱高/宽度/裁切；`Input.dispatchTouchEvent` 模拟真实触摸点击/拖动；
- 用 `adb exec-out screencap -p` 截图核对视觉布局；
- 系统 TTS 的 PCM 回调可在原生临时记录 `onAudioAvailable` 到 `window.__bbTtsProbe`，验证回调实时性、分片大小、每句队列深度；完成后删除埋点；
- 临时测试过的引擎/设置（例如把 Hojo 换成系统朗读）要恢复原设置并停止播放，避免影响用户。

### 11.3 已实测记录（2026-12-26 ~ 2026-12-27）

- 悬浮球默认贴右/左吸附、展开方向、180ms 形变、拖动松手位置记忆、切页恢复；完整形态宽度 345→316→220→188→**164** 的裁切/可见性逐代截图确认；
- 完整形态三图标一行、设置/退出在注释上方、文字贴封面侧左对齐（右锚定镜像右对齐）已截图确认；
- Hojo 注释修复：桌面 Edge headless 以项目样式实测，164px 放不下整行，188px 时 H 的左下角仍被胶囊圆角裁切；最终 204px，倍速从可省略的引擎名中独立出来，并在外侧留 22px 圆角安全区；
- 系统 TTS（本机默认引擎）通过 `onAudioAvailable` 拿到实时 PCM：45 次采样中 28 次有效、28 种不同柱形；修复按句对齐后每句队列 20–28 帧稳定并在句尾排空；
- 本地/MiMo：真机 PCM/离线包络柱高 0.35–0.89 变化，播放期间无 AudioContext，音量与原生直放一致；
- 系统朗读期间切页/非阅读页原地暂停、暂停 3.8 秒仍常驻完整面板、点封面恢复直接回 mini 均已 CDP 实测。
- 最终双块胶囊（local.70）：Edge headless 以项目真实字体测得总宽 188×72、左区 122.75px；右锚定两小按钮中心距外框 41.375/83.375px（间距 42），x/设置/橙色播放圆底中心均在 y=36；左锚定精确镜像（设置中心距右框 83.375、宽度仍 122.75）。系统 TTS、MiMo 在线·自然、Hojo 40M·1.25× 三种注释都完整不省略，实测宽 64.77 / 75.59 / 80.78px，字形中心与左区中轴偏差小于 0.01px。Android 真机重装后暂停展开实际显示 Hojo 40M · 1×，X 与设置间距、注释居中和右侧封面分离正常；点 X 停止后悬浮球消失。
- 朗读前后滑动基准（`.tmp-reader-swipe/check.mjs`，6 次连续正反滑，Hojo 40M / MiMo / 系统 TTS 三引擎）：HEAD 基线每次滑动期间状态栏跨桥 20 次、`Range.getBoundingClientRect` 7 次、`HTMLMediaElement.src` 读取 26 次、canvas 绘制 17–101 次，同步耗时 1.6–4.0ms；优化后跨桥 0、Range 0、`src` 读取 0、滑动期间绘制 0（动画结束后恢复 8 次），同步耗时 1.3–2.7ms，音频 start/stop 无额外变化。

---

## 12. 已知边界与后续改进

1. **系统 TTS 引擎依赖**：`onAudioAvailable` 是公共 API，但需要系统 TTS 引擎实现；不回调的引擎只显示进度环/封面，不显示频谱；Android < 8.0 无此回调。
2. **采样率假设**：当前按本机引擎实测 24kHz 处理流式 PCM；其它引擎若为 16k/44.1k/48k，频段/节奏可能有偏差。后续可在原生检测引擎 AudioTrack 采样率或由 JS 根据回调样本速率自适应，并随事件下发 `sampleRate`。
3. **引擎预合成提前量**：当前在 `onStart` 从第一帧按墙钟 30fps 释放，延迟由 `onStart` 到 React 渲染的一帧左右 + 首次 chunk 到达决定；如果某些引擎 `onStart` 与首帧输出偏差较大，可按 `onRangeStart` 做进一步校准。
4. **系统 TTS 长句内存**：单句队列上限 1800 帧（约 60s）；极端超长句可能截断旧帧；可按需调大或改环形缓冲。
5. **本地/MiMo 换引擎**：只识别 `data:audio/wav`（当前后端全部输出此格式）；若后端改为 mp3/ogg/非 16bit，需要扩展解析器或退回隐藏频谱（不影响播放）。
6. **无障碍**：完整形态封面/设置/退出的 aria-label、role 已按语义设置；可继续补充语音播报状态（当前状态主要靠视觉图标/封面叠层）。
7. **旧代码清理**：`ReaderTools.tsx` 是阅读选词工具条，与朗读无关；不要把它和朗读控件混在一起改。`FloatingTtsBall.tsx` 中旧 `statusTitle`/大播放按钮已移除，勿重新引入状态文案。

---

## 13. 相关提交

| 提交 | 内容 |
|---|---|
| `1219189` | 初版：移除阅读页朗读悬浮条，单一悬浮球，mini/full、位置记忆、真实频谱 |
| `7576d43` / `89cae4f` | 环形声波曲线尝试（后因不直观被横向柱状取代）+ 忙碌圈 |
| `c8c2054` | Web Audio 稳定链路尝试（后续被离线 WAV 方案替代） |
| `cab0b9e` | 频谱改为离线解析原生 WAV PCM，朗读恢复原生直放 |
| `f3b12f3` | 修复完整形态文字被裁（临时加宽） |
| `4a0fb34` | 频谱只保留 mini，完整形态 3 秒自动收起 |
| `68d8807` | 展开态封面内也显示频谱并收窄完整形态 |
| `9303064` | 点球切换暂停；暂停常驻完整面板；起播 3 秒→mini；恢复直接回 mini |
| `5009416` / `b81df47` | 设置/退出图标排布迭代；最终标准 `Settings2` + 红色退出 + 注释贴封面左对齐，宽度 164 |
| `17ad2fc` | 系统 TTS 通过 `onAudioAvailable` 实时 PCM 驱动频谱 |
| `191f525` | 系统 TTS 流式频谱改用与本地一致的 1024 点重叠窗（修频谱怪） |
| `effc0de` | 系统 TTS 按句隔离队列 + `onStart` 重置节拍（修频谱延迟） |
