# Hojo 40M 实现审计（2026-12-24）

## 本次已修

1. 前端 42 字硬编码移除（`src/lib/tts.ts`）
   - `buildSpeakItems` 默认上限 42 → 110（与 tts-test 的 Hojo V1 实验一致）。
   - 超长时先找上限内最后一个逗号/顿号等；没有就向后找下一个自然标点（上限 260）；完全无标点才硬切兜底。
   - 不再把正常句子在 42 字处切断后再由后端补「。」。
2. Hojo 40M 截断不再静默返回（`src-tauri/src/tts/hojo40.rs`）
   - 到 `max_new` 仍没吐出 `[target_speech_end]` 时直接报错，而不是返回半句或拖尾噪声。
3. 默认「感情充沛」预设
   - `SpeechControls.tsx` 新增风格：temperature 0.90 / topP 0.96，并设为默认；`types.ts`、`models.rs` 默认参数同步。

## 尚未修 / 已知缺陷

- 省略号启发式改写：句中省略号改逗号、句尾改句号；引号未剥离，引号密集对白可能出长停顿。
- 语速用线性重采样，会同时改音高（界面已有提示）；WSOLA/时间拉伸此前试过会有金属音，未采用。
- Android 线程数固定最多 2；SM8750 上 4 线程未复测。
- 没有音频尾静音裁剪，句间停顿完全依赖模型。

## 未完成：Hojo V2 接入

Hojo-TTS-Light V2（Qwen 7 层 LM + DiT + VAE）尚未接进 BooBox Android，只做过独立 v2bench 手机探针（4 步 + fp32 Qwen，cap512/256，预算 1.5×，RTF 0.69-0.81）。完整接入还差：
- 文本 SentencePiece 分词（已确认可转 tokenizer.json，vocab 16385，编码一致）
- 音色前缀嵌入与参考音色条件预计算（计划固定中文名音色，如「初霁」「知夏」）
- 模型安装/下载链路、UI 自定义参数（DiT 步数、guidance、seed、停顿阈值）
- 真机耗电量与 Hojo40 对比（batterystats）
