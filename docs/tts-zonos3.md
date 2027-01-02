# ZONOS3-Mini 本地朗读（WebGPU）

栖页把 [zyphra/zonos3-mini](https://github.com/zyphra/zonos3-mini) 的浏览器内服务器（`servers/web` 的预构建产物
`engine.js` / `worker.js` / `codec-worker.js`）接成第四个朗读引擎 `zonos3`。合成在 WebView 的 WebGPU Worker 里完成，
Rust 只负责模型文件管理和一个本机回环文件服务。

## 最小集（约 880 MB）

| 保留 | 内容 | 大小 |
| --- | --- | --- |
| `backbone/` | Q4_0 专家 + Q8_0 混合量化骨干（manifest + 11 个分片） | 643.8 MiB |
| `zac/` | 默认 keep2 解码器（manifest + 5 个分片） | 234.2 MiB |
| `companions/steer.gguf` | 39 个风格控制项（角色 / 口音 / 质感 / 空间 / 表达 / 情绪） | 0.2 MiB |
| `laci/` | `index.json` + 43 个语种对齐头 | 0.3 MiB |
| `voices/` | 裁剪后的 `voices.json` + 2 个中文预置音色（codes + embedding + 预览） | 1.1 MiB |
| **合计** | 纯 TTS，开箱即用 | **879.6 MiB（922,311,964 B）** |

剔除：`encoder/`、`teacher/`、`spk/`（现场克隆用，−2.7 GB）、`edit/`、`aligner/`（语音编辑，−0.64 GB）、
`zac-full_mr/`（全尺寸解码器，−1.17 GB）、其余 23 个预置音色。

引擎里这些都是懒加载：`spk` / `encoder` / `teacher` 只在从音频现场克隆时加载；`edit` / `aligner` / `zac-full_mr`
的 manifest 不存在时自动跳过。因此最小集只提供预置音色与自备音色，界面里没有克隆和编辑入口。

## 架构

```
WebView 页面 / Worker (WebGPU)
  ├─ /web-engine/engine.js + worker.js + codec-worker.js   ← public/web-engine/（约 1 MB，打进安装包）
  ├─ invoke("zonos_server") → http://127.0.0.1:<随机端口>/models/
  │     Rust 只读回环 HTTP 服务，根目录 = app_data_dir/models/zonos3/
  └─ invoke("zonos_model_download" / "zonos_import" / "zonos_voice_import")
        Rust 负责下载 / 导入 / 音色管理，模型不放进 APK
```

* 引擎默认 `cache: false`：每次启动直接从本机回环读分片，不再往浏览器 Cache Storage 复制第二份（省约 0.9 GB）。
  设置里可打开「缓存模型分片到浏览器」，首次加载后写入 Cache Storage，缓存键忽略回环端口，重启后可直接复用，代价是再占约 0.9 GB。下载、替换或删除模型后会清空缓存。
* 回环服务只监听 `127.0.0.1` 随机端口，只响应 `GET` / `HEAD` / `OPTIONS`，拒绝 `..` 和越界路径；
  响应带 `Access-Control-Allow-Origin: *` 与 `Cache-Control: no-store`，避免 WebView HTTP 缓存再存一份。
* APK / 安装包只带页面和引擎加载器（约 1 MB 增量），模型由应用内下载（hf-mirror）或导入（桌面文件夹、双端 zip）。

## 模型来源与导入

* **应用内下载**：`设置 → 朗读 → ZONOS3-Mini → 下载模型`，从 `hf-mirror.com/Zyphra/ZONOS3-Mini` 拉取上述最小集，
  已存在文件跳过，可断点续下。
* **导入文件夹（桌面）**：选包含 `backbone/`、`zac/`、`companions/`、`laci/`、`voices/` 的目录（或它的上级目录），
  只复制最小集需要的文件，自动剔除 `encoder/teacher/spk/edit/aligner/zac-full_mr`。
* **导入 ZIP（双端）**：Android 用系统文件选择器选 zip（支持 `content://`），同样只落盘最小集。
* **直接导入克隆音色（桌面和 Android）**。先安装 ZONOS3-Mini，进入「设置 → 朗读 → ZONOS3-Mini → 导入克隆音色 → 导入 NPY」。导入完成后从「音色」列表选择并试听，不改变当前选中的声音，无需重启。
  * 从 Lite 下载的单个音色向量可以改名为 `轻声.npy`，直接选取，无需压缩。也支持单独的 `轻声.embedding.npy` 或 `旁白.codes.npy`。需要 192 维、float32 的 NPY，合成使用 embedding 模式。
  * 原「导入音色 ZIP」入口继续保留。ZIP 里可以放 `旁白.codes.npy` 和 `旁白.embedding.npy`，两者同名。也支持仅放参考码，格式为小端 int32 或 int64 的 [帧数, 10]，最多使用前 900 帧。无需准备 voices.json。
  * 每包一个音色，取包内文件名作为音色名，允许外层目录。重名时保留原音色，请修改包内文件名再打包。ZIP 最大 32 MiB，单个 NPY 最大 1 MiB。预览音频和其他非 NPY 文件会忽略。
  * 导入只在本机处理。音色条件单独保存在模型目录的 `voice-packs.json` 中，删除或整体替换模型时会一起移除，请保留原始 NPY 或 ZIP。
* **导入克隆音色文件夹（桌面）**。原文件夹入口仍使用 `*.codes.npy` 和 `*.embedding.npy`，可选一条预览音频。音色名取文件夹名，写进 `voices/voices.json`，重启应用生效。

## 可调参数

界面里所有参数都写进设置的 `ttsZonos`（Rust 侧 `AppSettings::tts_zonos`，启动时做范围校验），
构造 `/v2/generate` 请求时一一对应：

| 分类 | 参数 | 说明 |
| --- | --- | --- |
| 采样 | `temperature` / `topK` / `topP` / `minP` | 有声书 0.60 / 60 / 0.60 / 0，官方默认 0.75 / 80 / 0.69 / 0 |
| 采样 | `repetitionPenalty` / `repetitionWindow` / `repetitionCodebooks` | 官方默认 2.4 / 96 / 6 |
| 采样 | `seed` | 0–4294967295；「换一种读法」只加 1 |
| 生成 | `maxTokens` | 0 = 引擎默认 2000 帧（15 帧/秒，约 133 秒） |
| 生成 | `silencePrefillFrames` | 0–30，默认 3；`startImmediately` 且保持 3 时交给引擎自动清零 |
| 生成 | `startImmediately` / `shortText` / `laci` | 立即起读 / 短文本保护 auto·off / 对齐保护（默认开） |
| 生成 | `decodeContext` / `decodeContextFrames` | 参考上下文解码，默认开启，30 帧（最多 450） |
| 音色 | `speakerCfgScale` | 参考 CFG（预置音色与参考码包走 reference，Lite 向量走 embedding） |
| 音色 | `conditionValues` | `loudness`（LUFS）/ `fmax`（Hz）/ `speakingRate`（bytes/s），各自可设自动 |
| 输出 | `headroomDb` / `fadeOutMs` | 输出余量（null = 解码器默认 3 dB）/ 尾部淡出 |
| 流式 | `stream` / `streamDecode` / `streamCodebooks` / `streamCodebooksScope` | 默认关闭（整段解码最稳）；开启后可用前缀流式 |
| 控制 | `controlValues` → `controls` | 13 个参考码模式可用的风格控制项（表达 Delivery 5 项 + 情绪 Mood 8 项；角色/口音/质感/空间属于音色设计，精简模型不提供） |
| 控制 | `steerHold` / `steerOnsetSeconds` / `steerRampSeconds` | 精简模型没有 `steer_release`，界面隐藏这些选项，生成请求忽略旧版保存的释放参数 |
| 引擎 | `cache` | 是否缓存分片到 Cache Storage，默认关，重启生效 |

开启前缀流式解码时，未缓存的首段通过 Web Audio 调度 PCM 块，后续预取段继续用完整 WAV 播放。Web Audio 无法启动时回退到整段播放。首次初始化仍需加载模型。

更新上游产物时需要保留两处适配。 `engine.js` 用 `createEngine()` 管理 Worker 生命周期，致命错误会结束在途请求并允许下次重建。 `worker.js` 用 `booboxCacheKey` 消除端口差异，模型格式变化时同步递增缓存版本。

通用「语速」倍率在拿到 PCM 后做线性重采样（和 Hojo 一样会同时改变音调），与原生 `delivery.tempo` / `speaking_rate` 独立。

### 多音字注音（列表 / 语义 → 按引擎渲染）

多音字决策由 `readingPolicy.ts` 统一产出（`{offset, length, pinyin, confidence, source}`），来源为用户纠错列表、内置词级规则与语义模型，优先应用用户规则与固定读音。智能模式结合 LAC 词边界、词性和 g2pW 置信度，详见[朗读策略](tts-reading-policy.md)；`readingAdapters.ts` 负责按引擎渲染：

* Hojo：`<zh_pinyin>` 注音 token（原逻辑）。
* ZONOS3：拼音经 `pinyinIpa.ts` 转 IPA（五度声调字母 ˥˦˧˨˩、舌尖元音 `ɨ`、轻声不加调号、`ü` 用 `y/ɥ`），写成 `U+E000 IPA U+E001` 音素组。相邻字都被改读时合并进同一个组（实测相邻两个组会乱读）；拼音无法转换或音素不在表内时退回同音字。
* MiMo / 系统 TTS：同音字替换。

音素表固定为 Web 模型 `text_tokenizer_spec.phonemes.symbols` 的 136 个符号；声调与舌尖元音的写法是按音素表推断并经初步实测的结果，实测脚本在 `D:\work\zonos3-mini-web\.tools\test-ipa.mjs` 与 `test-ipa-probe.mjs`。

### 有声书和其他朗读风格

“有声书”是默认风格。轻柔、明快、深情沿用相同的采样参数、种子 42 和每秒 13 字节的语速条件，只改变表达与情绪。风格切换会清除上一套情绪控制，并保留缓存、流式等偏好。旧版自然、平稳迁移到有声书，生动迁移到明快，深情沿用同名风格。单独设置过的控制值和语速条件优先。

所有 ZONOS3 音色（含自备音色）共用以下处理。

* 优先合成完整自然段。较长段落仍按标点分批，尽量将短对白与邻近旁白放在一起。
* 合成后按 320 毫秒分窗，用 20 毫秒有声帧估算均方根电平，平滑调整增益并软限幅。整段和流式使用相同处理。
* 完整 WAV 播放时，中文长段的估算语速偏差超过 8% 才进行保调补偿，最多调整 8%。短对白、数字和中英混排跳过补偿。流式首段播放时尚不知道总时长，使用模型语速条件。语速条件为自动时不做额外的时长补偿。

## 已知边界

* 引擎是 WebGPU 实现，需要 `navigator.gpu` 且 `requestAdapter()` 成功（Windows WebView2 / Android WebView 121+，
  具体取决于设备和驱动）。不可用时设置页会明确提示，不会下载模型。
* 最小集不含 `encoder/teacher/spk`，不能在应用内从音频现场克隆；克隆请在电脑上用官方 studio 完成后再导入。
* 最小集不含 `edit/aligner`，没有语音编辑；不含 `zac-full_mr`，解码器固定为 `keep2_plain`。
* 朗读语言固定为中文普通话（`cmn`），设置里不再提供多语种切换。
* 引擎自带分词与文本处理，但浏览器版不做数字 / 日期 / 货币口语化规范化（官方 web 端同样关闭）；合成前前端会调用 Rust 侧
  `tts_normalize_zh`（`clean_symbols` + `normalize_zh`）把数字、时间、百分比、单位等转成中文读法再送进引擎；多音字由栖页的列表 / 语义纠错决策，ZONOS3 用音素组注音（其他引擎走注音 token 或同音字）。
* 删除模型会同时清掉 `zonos3-web-models-*` 的 Cache Storage；如果引擎已经加载过，会自动刷新页面释放 GPU 显存。
