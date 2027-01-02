# 朗读分组与多音字

「设置 → 朗读」里的语义引擎开关控制本机 g2pW（INT8 ONNX）。打开后可下载或导入模型。关闭时停止语义分析，保留模型文件和各引擎的选择。声波样式和多音字列表也由全部引擎共用。

点引擎旁的齿轮可以单独调整声音和纠错，无需切换默认引擎。语义引擎开启、模型就绪且该引擎的语义纠错打开时，可以进入「语义测试」对比原文与纠错后的读法。

| 引擎 | 列表 + 词典纠错默认值 | 语义纠错默认值 |
| --- | --- | --- |
| Hojo、系统 TTS、ZONOS3 | 开 | g2pW 已安装且语义总开关开启时开 |
| MiMo 在线 | 关 | 关 |

纠错使用内置多音字列表（446 条）、pypinyin 词组词典（`src/lib/pinyinPhrases.ts`，45,502 条）、本地 LAC 分词与词性标注、g2pW 语义预测。每个引擎可选四种模式：

- `off`：三层都不参与，只保留弹幕中特定的问号、感叹号处理。
- `dictionary`：内置列表 + 词组词典，不需要模型。
- `semantic`：仅使用 g2pW，跳过列表和词组词典。
- `smart`：自定义与内置列表 + 词组词典 + LAC + g2pW。

选择保存在 `boobox.readingMode.<引擎>`；模型安装状态保存在 `boobox.g2pw.v1`，语义开关保存在 `boobox.g2pw.enabled`。关闭语义开关后，`smart` 暂时退回 `dictionary`，`semantic` 暂时退回 `off`。保留已有的明确选择。原文试听跳过所有纠错。MiMo 可能自行判断读音，额外纠错可能使音质和语义表达变差。在线试听会发送试听文本并使用 API 额度。

## 处理顺序

- 启用列表时，先执行用户正则与字面规则，再处理内置规则。同层字面规则按长词优先匹配。用户修改、用户自定义和明确停用的区间受保护。只有内置字面规则使用跨词检查，例如「步行长达」跳过「行长」。
- `smart` 额外保护「银行」「银行行长」「重庆」「睡着了」「睡着啦」「三小只」中的指定读音，避免模型高置信度误判。
- 在 `smart` 模式下，用户规则、停用区间、姓氏和少量固定读音优先。其余可逐字解析的内置替换、职务「长」和 pypinyin 词组读音都是候选。词组词典按正向最大匹配，只记录与单字默认读音不同的位置。LAC 在原文分词，不给合成文本插入空格或停顿。
- `readingDecision.ts` 逐字选音。长度单位、数量短语等结构提供明确读音。若原候选跨越词界，重新查询 LAC 完整词，例如「一着急」中的「着急」。普通冲突要求预测置信度达到 0.95。跨词或词性支持预测时降至 0.75。跨词且预测分数过低、读音冲突时保留原字。无冲突的模型门槛为 0.75。分词失败时仍可用 g2pW 与词典。语义测试页会展示发生冲突时的选音原因。
- 推荐用「门外传来」「为父亲买药」「这辆车长五米」「他一着急」「钱还清了」检查不同的选音路径。纯文本引擎若无法表示目标音或原字已是已知同音字，则保留原字。
- g2pW 在原文上预测，跳过已确定的位置及「一 / 不」。每个窗口取 400 个 Unicode 字符，两侧分别保留最多 32 字上下文，重叠区不重复预测。单字推理窗口最多 32 字，位置按 UTF-16 计算。缓存区分原文、预测位置和是否启用 LAC。
- 多音字列表用同音字保存。适配器只对有明确读音的替换字生成引擎标记，保留原词未改动的部分。Hojo 使用注音，系统语音和 MiMo 使用同音字；支持 IPA 注音的引擎直接按预测拼音注音，纯文本引擎只在同音字表（`src/lib/readingLexicon.ts`）有对应读音时替换。旧标记在读取时转换，不批量改写存储。
- 预测分组不会插入标点或额外静音。HOJO 和 MiMo 按原文标点和可播放缓冲合并短句。仅当 HOJO 返回生成上限错误且无法沿标点缩短时，尝试强韵律边界，再退到分词器。系统引擎联合分析相邻句，保留原生逐句回调。

## LAC 轻量版

百度 [LAC v2.0.0 安卓模型](https://github.com/baidu/lac/releases/download/v2.0.0/models_android.zip) 中的 `laclite_model` 采用 Apache-2.0 许可。许可、转换后的 ONNX、CRF 转移矩阵和三个原始词表在 `src-tauri/src/tts/g2pw/lac/`。模型随应用内置，仅 smart 首次推理时加载，复用本机 ONNX Runtime。删除下载的 g2pW 会释放两者的会话，内置 LAC 文件随应用保留。

在仓库根目录安装 Python 依赖 numpy 和 onnx 后，运行 `python scripts/convert-lac.py <解压目录>/models_android/laclite_model` 重新生成。脚本校验原始模型的 SHA-256，转换双向 GRU 的门布局与权重，导出每字 49 个标签得分。Rust 使用原始 CRF 权重解码，按换行分隔，返回 UTF-16 词首、词尾和词性。

设置下方两个模型环境变量后，在 `src-tauri` 运行 `cargo test --lib tts::g2pw -- --include-ignored --nocapture`。可额外设置 `G2PW_CORPUS` 为 UTF-8 文本文件路径，每行一句。测试会将原句与两种模型的完整输出写到标准输出，前缀为 `CORPUS `，适合前端复测。

## 模型维护

[g2pW](https://github.com/GitYCC/g2pW)（Interspeech 2022）使用社区导出的 INT8 ONNX 模型 [ONLY4DarkKnight/g2pW-int8-onnx](https://huggingface.co/ONLY4DarkKnight/g2pW-int8-onnx)，许可证为 Apache-2.0，位于 `src-tauri/src/tts/g2pw/LICENSE`。词表、多音字表、注音转拼音表和简繁映射随仓库放在 `src-tauri/src/tts/g2pw/`。

- 模型文件 `g2pw.int8.onnx` 约 159 MB（159,287,335 字节），固定 SHA-256 `f62c27a1cb918b06470a7b6030cf9786e9a8c068080b0ce50ec44ea21a9b1c22`。也可直接导入同一版本的 `g2pw.int8.onnx`。校验大小和哈希通过后才替换原文件，分析在本机运行。
- g2pW 只预测其多音字表（`POLYPHONIC_CHARS.txt`，1305 个注音标签）内的字；表外字（系、巷、尽等）由内置列表兜底。推理前按字符级简繁映射转为繁体，输出注音再转成带调拼音。
- 更新词组词典时运行 `python scripts/gen-pinyin-phrases.py`（需 pypinyin 0.55）重新生成 `src/lib/pinyinPhrases.ts`。内置列表的精简对账（1598 → 446 条，删除 78 条错规则）见 `docs/g2pw-list-audit.md`。
- 设好 `ORT_DYLIB` 指向运行库、`G2PW_MODEL` 指向本地 `g2pw.int8.onnx` 后，在 `src-tauri` 下执行 `cargo test --lib tts::g2pw::tests::local_model_analyze -- --ignored --nocapture` 可验证实际推理。前端回归测试见 `tests/frontend/reading-policy.test.mjs`、`tests/frontend/reading-zonos-ipa.test.mjs`。
