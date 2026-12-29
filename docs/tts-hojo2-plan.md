# Hojo V2 接入 BooBox · 任务清单

更新时间：2026-12-24 07:51（你出门前）

## 约定

- **电脑不睡眠**：20:00 自动睡眠兜底已取消；活儿干完也不睡，留着你回来检查。
- **手机白天照常用**，我不占用。需要你配合的只有一个 20–30 分钟窗口：手机在 Wi-Fi 下、有电（插不插充电器都行）、**无线调试开着**，屏幕锁着也能跑（adb 安装/启动/取值不需要解锁）。窗口开始掉了连接也没事，代码和日志都在电脑上。
- 已做的手机改动：关闭了“ADB 安装确认弹窗”（`verifier_verify_adb_installs=0`）；之前开的“充电屏幕常亮”已还原。

## 已完成（截至 07:51）

- [x] 去掉 42 字硬编码：`src/lib/tts.ts` 默认上限 42 → 110，优先在自然标点切分
- [x] Hojo 40M 触顶截断改为报错（不再静默返回半句/拖尾）：`src-tauri/src/tts/hojo40.rs`
- [x] 新增“感情充沛”风格并设为默认：`SpeechControls.tsx` / `types.ts` / `models.rs`
- [x] Hojo1 缺陷审计：`docs/tts-hojo1-audit.md`
- [x] arm64 debug APK 已编出：`src-tauri/gen/android/app/build/outputs/apk/arm64/debug/app-arm64-debug.apk`（75MB，**只含以上改动，不含 V2**）

## 待做

### A. Hojo V2 引擎（Rust，新增 `src-tauri/src/tts/hojo2.rs`）

- [ ] 模型档位 `hojo_v2` 加进 `MODELS`（保留 `hojo40`；V2 文件约 1GB：prefill 279MB + decode 279MB + DiT240MB + VAE92MB + 资源）
- [ ] 资源导出（桌面 Python，走 `D:\work\kokoro-best\src\` 现有脚本）
  - [ ] `tokenizer.json`：SentencePiece 转 tokenizers JSON，与官方 `HojoSentencePieceTokenizer` 逐句核对 ids（流程已在 `src/test_tok_convert.py` 验证过）
  - [ ] `token_embedding` 矩阵 `[vocab, 1024]` f32 bin（给设备端拼文本 embedding）
  - [ ] 每个内置参考音色的固定前缀 embeds：`_VOICE_CLONE_PREFIX` + speaker 槽位 + `_VOICE_CLONE_AFTER_SPEAKER` + 参考音频 latent tokens（每音色约 100–200KB）
  - [ ] 每个音色的 DiT 条件（speaker 相关）：按 **2 步 / 4 步** × guidance 2.0 预算好存 bin；guidance/步数改动时看是否要在设备端算（待定，见下）
  - [ ] 全局常量进 `manifest.json`：`stop_w/stop_b`（[2,1024]/[2]）、`scaling`、`bias`、`stop_threshold`、`min_decode_length`、`vae_states` 形状、`hidden_size=1024`、`num_layers=7`
- [ ] 设备端推理链路（照 `D:\work\v2bench\src\main.rs` 搬）：
  `tokenize -> 查 embedding -> 拼 [音色前缀 | 文本 | <|endofprompt|>] -> prefill -> 循环[stop_prob -> DiT(2/4步) -> (VAE decode ‖ Qwen decode) 并行 -> 写 PCM]`
- [ ] 文本前端：`clean_symbols` + `normalize_zh` + 去中文引号 + 按句/逗号切块（≤110 字；问题块拆小句）
- [ ] 停顿治理（47 号音色暴露的坑）：小句间显式间隔、块内过长静默压缩（>0.55s → 0.45s），不能只靠后端整段
- [ ] 512 容量优先，天然短块（≤15 字左右）走 256；预算系数 1.5×
- [ ] **不用 int8**：停顿错位（结论已定，FP32 Qwen）

### B. 参数 / 界面

- [ ] 音色中文名（替代 zf_047 / 47 号这类难记的编号），内置音色全给中文名，界面显示中文名
- [ ] V2 自定义参数：`steps(2/4)`、`guidance`、`seed`、`stop_threshold`、停顿收紧阈值、`budget_factor` 等接入 `TtsModelParams` / 设置页
- [ ] 选模型界面同时展示 Hojo 40M（保留）和 Hojo V2（新增），文案/体积/音色数写准
- [ ] 默认风格“感情充沛”在 V2 下也生效（V2 temperature 是否影响解码需确认，可能只作用于种子/噪声）

### C. 验证与对比

- [ ] 桌面先跑通 Rust 引擎，和 v2bench/PyTorch 输出对齐（hidden cos / ASR）
- [ ] 手机窗口：装 APK → 47 号音色整段实测（8 块）→ 逐块 ASR 核对 → RTF/首帧
- [ ] 耗电对比：`dumpsys battery` + `batterystats` 采样，V2 vs Hojo1 40M（连续合成同一段 N 次，记录 mAh / 温度 / 每百字耗时）
- [ ] 音质主观对比：同一段文字 V2(4步) vs V2(2步) vs Hojo1 40M，网页并排放

### D. 收尾

- [ ] 编译最终 arm64 APK（V2 接入后）
- [ ] 结果摘要写到 `docs/`（实测数据、限制、遗留问题）
- [ ] 电脑保持唤醒，不睡眠

## 待定的技术问题（做到时定）

1. **DiT 条件与 steps/guidance**：`times/delta/strength/step_condition/modulation` 依赖 speaker + 步数 + guidance。可选：按 (音色 × 2/4 步 × guidance 2.0) 预打表；或从 `cpu/sessions/wrappers.py` 的 `precompute_dit_conditions` 导出小 ONNX 在设备端算（`wrappers.py` 路径待重新定位）。
2. **V2 采样参数**：V2 的 Qwen decode 是直接取 latent（v2bench 里只有噪声采样随机数），temperature/topP 不用于 token 采样；需确认前端参数哪些对 V2 真正有意义（至少 steps/guidance/seed/stop_threshold 有意义）。
3. **模型下载源**：V2 文件（1GB）从本机现成文件还是打包进 APK / 单独分发，需按 `tts_model_download` 的现有机制落地（hf-mirror 上 V2 是否有对应仓库待查）。
