use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ExtractKind {
    Css,
    Json,
    Template,
    Const,
    Regex,
    Concat,
    Interleave,
    Fallback,
}

impl ExtractKind {
    pub fn is_group(&self) -> bool {
        matches!(self, Self::Concat | Self::Interleave | Self::Fallback)
    }
}

impl Default for ExtractKind {
    fn default() -> Self {
        ExtractKind::Css
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct FieldRule {
    #[serde(default)]
    pub kind: ExtractKind,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub parts: Vec<FieldRule>,
    #[serde(default)]
    pub expr: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attr: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub regex: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replacement: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SearchRule {
    pub url: String,
    /// Optional WebView transport for sites whose search result is rendered by page scripts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub render: Option<RenderOptions>,
    /// HTTP 方法（默认 GET）。Legado searchUrl 的 `,{"method":"POST"}` 选项转换而来。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub method: Option<String>,
    /// POST 请求体模板（支持 {{key}}，按 charset 指定的字符集做 URL 编码）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    /// 关键词 URL 编码字符集（如 gbk），默认 UTF-8
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub charset: Option<String>,
    pub list: String,
    pub name: FieldRule,
    pub book_url: FieldRule,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<FieldRule>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<FieldRule>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub word_count: Option<FieldRule>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_chapter: Option<FieldRule>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub intro: Option<FieldRule>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cover_url: Option<FieldRule>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct BookInfoRule {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub init: Option<String>,
    /// Optional WebView transport for a JavaScript-rendered detail page.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub render: Option<RenderOptions>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<FieldRule>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<FieldRule>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<FieldRule>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub word_count: Option<FieldRule>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_chapter: Option<FieldRule>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub intro: Option<FieldRule>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cover_url: Option<FieldRule>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub toc_url: Option<FieldRule>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TocRule {
    pub list: String,
    pub name: FieldRule,
    /// Optional WebView transport for a JavaScript-rendered directory page.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub render: Option<RenderOptions>,
    #[serde(default)]
    pub url: Option<FieldRule>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_url: Option<FieldRule>,
    /// Legado chapterList 以 `-` 开头时表示倒序，转换后在这里记录
    #[serde(default, skip_serializing_if = "is_false")]
    pub reverse: bool,
}

fn is_false(v: &bool) -> bool {
    !*v
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default = "RenderOptions::webview")]
pub struct RenderOptions {
    pub mode: String,
    pub wait_for: String,
    pub min_text_length: usize,
    pub stable_ms: u64,
    pub timeout_ms: u64,
    pub auto_scroll: bool,
    /// A heading that displays (第 N/M 页). Only follow the same chapter's page parameter.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page_info: Option<String>,
}

impl RenderOptions {
    pub fn webview() -> Self {
        Self { mode: "webview".into(), wait_for: String::new(), min_text_length: 1,
            stable_ms: 1500, timeout_ms: 20000, auto_scroll: false, page_info: None }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ContentRule {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub render: Option<RenderOptions>,
    #[serde(default)]
    pub title: Option<FieldRule>,
    pub content: FieldRule,
    /// 正文下一页链接（Legado ruleContent.nextContentUrl）。存在时引擎会继续抓取并拼接后续页。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_url: Option<FieldRule>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrontGuardConfig {
    pub base_url: String,
    #[serde(default = "default_renew")]
    pub renew_path: String,
    #[serde(default = "default_register")]
    pub register_path: String,
    #[serde(default = "default_challenge")]
    pub challenge_path: String,
    #[serde(default = "default_verify")]
    pub verify_path: String,
    #[serde(default = "default_chapter_api")]
    pub chapter_api_path: String,
    #[serde(default = "default_captcha_challenge")]
    pub captcha_challenge_path: String,
    #[serde(default = "default_captcha_verify")]
    pub captcha_verify_path: String,
    /// Optional directory API used by the same native signed session as chapters.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub toc_api_path: Option<String>,
    /// Requested page size for the directory API; the endpoint may return a smaller cap.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub toc_api_limit: Option<u32>,
}

impl Default for FrontGuardConfig {
    fn default() -> Self {
        Self {
            base_url: String::new(),
            renew_path: default_renew(),
            register_path: default_register(),
            challenge_path: default_challenge(),
            verify_path: default_verify(),
            chapter_api_path: default_chapter_api(),
            captcha_challenge_path: default_captcha_challenge(),
            captcha_verify_path: default_captcha_verify(),
            toc_api_path: None,
            toc_api_limit: None,
        }
    }
}
fn default_renew() -> String { "/browser/renew".into() }
fn default_register() -> String { "/browser/proof/register".into() }
fn default_challenge() -> String { "/browser/proof/challenge".into() }
fn default_verify() -> String { "/browser/proof/verify".into() }
fn default_chapter_api() -> String { "/book/queryReadPage".into() }
fn default_captcha_challenge() -> String { "/browser/captcha/slide".into() }
fn default_captcha_verify() -> String { "/browser/captcha/slide/verify".into() }

/// 从登录窗口 / Cloudflare 验证窗口采集并持久化的 Cookie。
#[derive(Clone, Debug, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SavedCookie {
    pub name: String,
    pub value: String,
    /// 归属域名（host 或 .example.com）
    #[serde(default)]
    pub domain: String,
    /// Cookie 的 Path。旧数据没有该字段时按 `/` 处理。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    /// 来源：login（网页登录）| cloudflare（Cloudflare 验证放行）
    #[serde(default)]
    pub origin: String,
    #[serde(default)]
    pub saved_at: i64,
}

/// Legado loginUi 表单条目：输入项与按钮（button 的 action 为点击时执行的 JS 表达式）。
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginUiItem {
    #[serde(default)]
    pub name: String,
    #[serde(default, rename = "type")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub style: Option<serde_json::Value>,
}

/// 随规则下发的可选登录配置（M3）：登录表单定义 + 登录脚本 + 登录态检测脚本。
/// 匿名阅读不依赖它；用户在登录面板点击按钮时由内核在沙箱内执行对应 JS。
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SourceLogin {
    /// loginUi 表单定义（text / password 输入项与带 action 的 button）
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub ui: Vec<LoginUiItem>,
    /// Legado loginUrl 登录脚本（定义 login()/register()/logout() 等）
    #[serde(skip_serializing_if = "String::is_empty")]
    pub script: String,
    /// Legado loginCheckJs 登录态检测脚本
    #[serde(skip_serializing_if = "String::is_empty")]
    pub check_script: String,
    /// 可提取的网页登录地址（literal loginUrl 或登录脚本中 startBrowserAwait 的字面量）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub web_url: Option<String>,
}

impl SourceLogin {
    pub fn is_empty(&self) -> bool {
        self.ui.is_empty() && self.script.trim().is_empty() && self.check_script.trim().is_empty()
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookSource {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scripts: Option<ScriptPlan>,
    /// 运行时声明：内核原语、兼容垫片范围与单源补丁（见 rules::primitives）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime: Option<crate::rules::primitives::RuntimeSpec>,
    #[serde(default = "default_format")]
    pub format: String,
    pub id: String,
    pub name: String,
    pub url: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub header: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_retries: Option<u32>,
    pub search: SearchRule,
    #[serde(default)]
    pub book_info: BookInfoRule,
    #[serde(default)]
    pub toc: TocRule,
    #[serde(default)]
    pub content: ContentRule,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub front_guard: Option<FrontGuardConfig>,
    /// 需要登录的书源：点击「登录」时打开的网页登录地址（Legado loginUrl 为 http(s) 地址时自动带入，也可手动填写）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub login_url: Option<String>,
    /// 可选登录配置：loginUi 表单 + 登录脚本（随规则下发，客户端按需执行）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub login: Option<SourceLogin>,
    /// 已采集的登录 / Cloudflare 放行 Cookie
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub cookies: Vec<SavedCookie>,
    /// 该书源可能带站点人机验证：内容为空时启用验证检测，命中则弹出验证窗口兜底
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub needs_guard: bool,
    /// 站点验证策略：inherit（继承全局）| auto（自动识别）| ask（询问）| off（关闭）；缺省 inherit
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub guard_mode: Option<String>,
}
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ScriptPlan {
    pub library: String,
    pub fields: BTreeMap<String, ScriptStep>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScriptStep {
    pub code: String,
    pub use_raw: bool,
    /// 脚本输出后继续抽取的 JSONPath（Legado 规则中脚本后接 `$.xxx` 的写法）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum EngineMode {
    Saver,
    #[default]
    Balanced,
    Performance,
}

impl EngineMode {
    pub fn limits(self) -> (usize, usize, usize, usize) {
        // Network, JS, static prefetch, rendered prefetch.
        match self {
            Self::Saver => (4, 1, 1, 0),
            Self::Balanced => (8, 2, 3, 1),
            Self::Performance => (16, 4, 5, 2),
        }
    }
}

fn default_format() -> String { "boobox/v1".into() }
fn default_wave_style() -> String { "wave".into() }
fn default_true() -> bool { true }

/// 交付复检原因（契约 1.3，与转换器 delivery.reasons 同码）。
#[derive(Clone, Debug, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeliveryReason {
    pub code: String,
    pub field: String,
}

/// 客户端交付复检结果（见 rules::delivery）。
#[derive(Clone, Debug, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Delivery {
    pub profile: String,
    pub version: String,
    pub minimum_version: String,
    /// candidate 可试跑 | review 需复核 | unsupported 当前客户端/规则不能交付
    pub status: String,
    pub reasons: Vec<DeliveryReason>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ConversionReport {
    pub source_name: String,
    pub engine: String,
    pub summary: Vec<String>,
    pub warnings: Vec<String>,
    pub field_mappings: Vec<FieldMapping>,
    /// 导入/保存时按当前内核与兼容垫片复检的交付状态
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery: Option<Delivery>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct FieldMapping {
    pub field: String,
    pub original: String,
    pub converted: String,
    /// converted | adapted | ignored | unsupported
    pub status: String,
    pub note: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceRecord {
    pub id: String,
    pub name: String,
    pub url: String,
    pub enabled: bool,
    pub rule: BookSource,
    pub report: ConversionReport,
    pub raw: serde_json::Value,
    pub test_ok: Option<bool>,
    pub test_msg: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportResult {
    pub imported: Vec<SourceRecord>,
    pub skipped: Vec<String>,
    pub errors: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchItem {
    pub source_id: String,
    pub source_name: String,
    pub book_url: String,
    pub name: String,
    pub author: String,
    pub cover: String,
    pub kind: String,
    pub word_count: String,
    pub last_chapter: String,
    pub intro: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceTiming {
    #[serde(default)]
    pub needs_verification: bool,
    pub source_id: String,
    pub source_name: String,
    pub ms: u64,
    pub count: usize,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResponse {
    pub items: Vec<SearchItem>,
    pub timings: Vec<SourceTiming>,
}

/// 全量搜索进度：每返回一个书源就附带它的结果，前端可边收边显示。
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchProgress {
    pub done: usize,
    pub total: usize,
    /// 某个书源返回后提供它自己的 timing / items；仅汇报进度时为 None。
    #[serde(default)]
    pub timing: Option<SourceTiming>,
    #[serde(default)]
    pub items: Vec<SearchItem>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Book {
    pub id: String,
    pub source_id: String,
    pub source_name: String,
    pub url: String,
    pub name: String,
    pub author: String,
    pub cover: String,
    pub intro: String,
    pub kind: String,
    pub word_count: String,
    pub last_chapter: String,
    pub toc_url: String,
    pub total_chapters: i64,
    pub current_chapter_idx: i64,
    pub current_chapter_title: String,
    /// 分页模式下的页内列号（从 0 开始）
    pub current_page_idx: i64,
    /// 滚动模式下的本章滚动比例（0~1）
    pub current_scroll_pct: f64,
    pub unread: i64,
    /// 最近一次成功同步目录的时间（毫秒时间戳）
    pub toc_synced_at: i64,
    /// 自定义书架分组名（空字符串 = 未分组）
    #[serde(default)]
    pub group: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddBookInput {
    pub source_id: String,
    pub book_url: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub cover: String,
    #[serde(default)]
    pub intro: String,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub word_count: String,
    #[serde(default)]
    pub last_chapter: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Chapter {
    pub idx: i64,
    pub title: String,
    pub url: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchTocResult {
    pub book: Book,
    pub pages: usize,
    pub total: usize,
    pub chapters: Vec<Chapter>,
    pub ms: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChapterContent {
    pub book_id: String,
    pub idx: i64,
    pub title: String,
    pub content: String,
    pub paragraphs: Vec<String>,
    pub cached: bool,
    pub ms: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestStep {
    pub key: String,
    pub label: String,
    pub ok: bool,
    pub ms: u64,
    pub message: String,
    pub details: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum TestProgress {
    Stage { stage: String },
    Step { step: TestStep },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceTestResult {
    pub ok: bool,
    pub keyword: String,
    pub total_ms: u64,
    pub steps: Vec<TestStep>,
    pub summary: String,
    pub sample_cover: Option<String>,
    pub sample_author: Option<String>,
    pub sample_intro: Option<String>,
    pub chapter_sample: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomFont {
    /// 字体文件内容 sha256 前 16 位，同时也是文件名
    pub id: String,
    /// 显示名（默认取文件名）
    pub name: String,
    /// 落盘绝对路径
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_slug: Option<String>,
}

/// 本地 Hojo 模型的采样参数。每个模型一份，存在设置的 ttsModelParams 里；
/// 缺省值取自官方 onnx_model.py（temperature 0.8 / top_p 0.95 / repetition 1.1 /
/// max_new_tokens 2048），改之前 Rust 侧硬编码成 0.7 / 0.9 / 1200，听感比官方更平、
/// 音色也更闷，这是「和浏览器里不一样」的主因。
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TtsModelParams {
    /// 采样温度：越大起伏和情绪越明显
    pub temperature: f32,
    /// 核采样阈值（累计概率）
    pub top_p: f32,
    /// 重复惩罚，>1 抑制复读
    pub repetition_penalty: f32,
    /// 单段最多生成多少声学 token（官方默认 2048；约 50 秒/1200）
    pub max_new_tokens: u32,
    /// 随机种子，固定则同一句结果可复现
    pub seed: u64,
}

impl Default for TtsModelParams {
    fn default() -> Self {
        Self {
            temperature: 0.9,
            top_p: 0.96,
            repetition_penalty: 1.1,
            max_new_tokens: 2048,
            seed: 42,
        }
    }
}

/// ZONOS3-Mini 的声学条件（loudness / fmax / speaking_rate），None = 自动（模型按未知桶处理）。
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ZonosConditions {
    pub loudness: Option<f32>,
    pub fmax: Option<f32>,
    pub speaking_rate: Option<f32>,
}

impl Default for ZonosConditions {
    fn default() -> Self {
        Self { loudness: None, fmax: None, speaking_rate: None }
    }
}

impl ZonosConditions {
    pub fn sanitize(&mut self) {
        if let Some(v) = self.loudness {
            self.loudness = Some(if v.is_finite() { v.clamp(-60.0, 0.0) } else { -21.0 });
        }
        if let Some(v) = self.fmax {
            self.fmax = Some(if v.is_finite() { v.clamp(1000.0, 24000.0) } else { 15000.0 });
        }
        if let Some(v) = self.speaking_rate {
            self.speaking_rate = Some(if v.is_finite() { v.clamp(1.0, 60.0) } else { 12.0 });
        }
    }
}

/// ZONOS3-Mini（WebGPU 引擎）的合成参数，存在设置的 ttsZonos 里。
/// 字段与 `/v2/generate` 请求一一对应，缺省值对齐官方 generation.json / openapi.yaml。
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ZonosParams {
    pub temperature: f32,
    pub top_k: u32,
    pub top_p: f32,
    pub min_p: f32,
    pub repetition_penalty: f32,
    pub repetition_window: u32,
    pub repetition_codebooks: u32,
    pub seed: u32,
    /// 0 = 自动（引擎默认 2000 帧，约 133 秒）
    pub max_tokens: u32,
    pub silence_prefill_frames: u32,
    pub start_immediately: bool,
    pub decode_context: bool,
    pub decode_context_frames: u32,
    pub laci: bool,
    pub short_text: String,
    pub speaker_mode: String,
    pub speaker_cfg_scale: f32,
    pub controls_cfg_scale: f32,
    /// 双音色混合（仅 embedding 模式，A/B 都非空且不同时生效）
    pub blend_voice_a: String,
    pub blend_voice_b: String,
    pub blend_t: f32,
    pub condition_values: ZonosConditions,
    pub headroom_db: Option<f32>,
    pub fade_out_ms: f32,
    pub stream: bool,
    pub stream_decode: String,
    pub stream_codebooks: u32,
    pub stream_codebooks_scope: String,
    pub language: String,
    /// 风格控制界面项 id → 数值（`accent:<id>` 表示口音项）
    pub control_values: std::collections::BTreeMap<String, f32>,
    pub steer_hold: f32,
    pub steer_onset_seconds: Option<f32>,
    pub steer_ramp_seconds: Option<f32>,
    /// 把模型分片缓存到浏览器 Cache Storage（默认关：省约 0.9GB，每次启动从本机回环读）
    pub cache: bool,
}

impl Default for ZonosParams {
    fn default() -> Self {
        Self {
            temperature: 0.75,
            top_k: 80,
            top_p: 0.69,
            min_p: 0.0,
            repetition_penalty: 2.4,
            repetition_window: 96,
            repetition_codebooks: 6,
            seed: 42,
            max_tokens: 0,
            silence_prefill_frames: 3,
            start_immediately: false,
            decode_context: false,
            decode_context_frames: 30,
            laci: true,
            short_text: "auto".into(),
            speaker_mode: "reference".into(),
            speaker_cfg_scale: 1.0,
            controls_cfg_scale: 1.0,
            blend_voice_a: String::new(),
            blend_voice_b: String::new(),
            blend_t: 0.5,
            condition_values: ZonosConditions::default(),
            headroom_db: None,
            fade_out_ms: 0.0,
            stream: false,
            stream_decode: "prefix".into(),
            stream_codebooks: 1,
            stream_codebooks_scope: "first".into(),
            language: "cmn".into(),
            control_values: Default::default(),
            steer_hold: 1.0,
            steer_onset_seconds: None,
            steer_ramp_seconds: None,
            cache: false,
        }
    }
}

fn finite_or(v: f32, fallback: f32) -> f32 {
    if v.is_finite() { v } else { fallback }
}

impl ZonosParams {
    pub fn sanitize(&mut self) {
        self.temperature = finite_or(self.temperature, 0.75).clamp(0.0, 2.0);
        self.top_k = self.top_k.clamp(1, 1024);
        self.top_p = finite_or(self.top_p, 0.69).clamp(0.0, 1.0);
        self.min_p = finite_or(self.min_p, 0.0).clamp(0.0, 1.0);
        self.repetition_penalty = finite_or(self.repetition_penalty, 2.4).clamp(0.5, 4.0);
        self.repetition_window = self.repetition_window.min(512);
        self.repetition_codebooks = self.repetition_codebooks.min(10);
        self.max_tokens = self.max_tokens.min(2000);
        self.silence_prefill_frames = self.silence_prefill_frames.min(30);
        self.decode_context_frames = self.decode_context_frames.clamp(1, 450);
        if !matches!(self.short_text.as_str(), "auto" | "off") {
            self.short_text = "auto".into();
        }
        if !matches!(self.speaker_mode.as_str(), "reference" | "embedding") {
            self.speaker_mode = "reference".into();
        }
        self.speaker_cfg_scale = finite_or(self.speaker_cfg_scale, 1.0).clamp(0.0, 10.0);
        self.controls_cfg_scale = finite_or(self.controls_cfg_scale, 1.0).clamp(0.0, 10.0);
        self.blend_voice_a = self.blend_voice_a.trim().to_string();
        self.blend_voice_b = self.blend_voice_b.trim().to_string();
        self.blend_t = finite_or(self.blend_t, 0.5).clamp(0.0, 1.0);
        self.condition_values.sanitize();
        if let Some(v) = self.headroom_db {
            self.headroom_db = Some(finite_or(v, 3.0).clamp(0.0, 24.0));
        }
        self.fade_out_ms = finite_or(self.fade_out_ms, 0.0).clamp(0.0, 5000.0);
        if !matches!(self.stream_decode.as_str(), "prefix" | "whole") {
            self.stream_decode = "prefix".into();
        }
        self.stream_codebooks = self.stream_codebooks.clamp(1, 10);
        if !matches!(self.stream_codebooks_scope.as_str(), "first" | "all") {
            self.stream_codebooks_scope = "first".into();
        }
        if !crate::tts::zonos::is_language(&self.language) {
            self.language = "cmn".into();
        }
        self.control_values
            .retain(|k, v| !k.trim().is_empty() && v.is_finite() && v.abs() > 0.0);
        for v in self.control_values.values_mut() {
            *v = v.clamp(-30.0, 30.0);
        }
        self.steer_hold = finite_or(self.steer_hold, 1.0).clamp(0.0, 1.0);
        if let Some(v) = self.steer_onset_seconds {
            self.steer_onset_seconds = Some(finite_or(v, 0.0).clamp(0.0, 600.0));
        }
        if let Some(v) = self.steer_ramp_seconds {
            self.steer_ramp_seconds = Some(finite_or(v, 0.0).clamp(0.0, 600.0));
        }
    }
}

/// 授权只保存在用户设置里，书源包和单站垫片无权自行声明。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ScriptGrant {
    pub source_id: String,
    pub origin: String,
    pub method: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    #[serde(default)]
    pub engine_mode: EngineMode,
    #[serde(default)]
    pub script_get_sources: Vec<String>,
    #[serde(default)]
    pub script_grants: Vec<ScriptGrant>,
    /// dark | light | system
    pub theme: String,
    /// paper | sepia | green（仅浅色外观下的纸色；深色外观由 theme 决定使用夜间配色）
    pub reader_theme: String,
    /// serif | sans | kai | custom:<id>
    pub font_family: String,
    pub font_size: f64,
    pub line_height: f64,
    pub page_width: i64,
    pub paragraph_gap: f64,
    /// slide | curl | scroll | none
    #[serde(default = "default_page_turn")]
    pub page_turn: String,
    /// 用户导入的自定义字体
    #[serde(default)]
    pub custom_fonts: Vec<CustomFont>,
    pub timeout_ms: u64,
    pub max_retries: u32,
    #[serde(default)]
    pub cache_retries: Option<u32>,
    /// 阅读时自动预取后 N 章（0–10，默认 3）
    #[serde(default = "default_prefetch_chapters")]
    pub prefetch_chapters: i64,
    /// 正文字重（400 / 500 / 600）
    #[serde(default = "default_font_weight")]
    pub font_weight: i64,
    /// 字间距（em）
    #[serde(default = "default_letter_spacing")]
    pub letter_spacing: f64,
    /// 段首缩进 2em
    #[serde(default = "default_paragraph_indent")]
    pub paragraph_indent: bool,
    /// justify | left
    #[serde(default = "default_text_align")]
    pub text_align: String,
    /// 双页排版：auto（横屏 / 宽屏自动）| single | spread
    #[serde(default = "default_dual_page")]
    pub dual_page: String,
    /// 书边页叠效果
    #[serde(default)]
    pub book_edges: bool,
    /// 纸张质感：none | subtle | paper | linen
    #[serde(default = "default_paper_texture")]
    pub paper_texture: String,
    /// 页面边距（px，0–64）：上 / 下 / 左 / 右
    #[serde(default)]
    pub page_margin_top: i64,
    #[serde(default)]
    pub page_margin_bottom: i64,
    #[serde(default)]
    pub page_margin_left: i64,
    #[serde(default)]
    pub page_margin_right: i64,
    /// 启用的站点验证检测器 id 列表（空表示全部启用）
    #[serde(default)]
    pub guard_detectors: Vec<String>,
    /// 用户在设置页手动添加的检测器（关键词 / 响应头 / 状态码）
    #[serde(default)]
    pub custom_detectors: Vec<crate::rules::verify::CustomDetector>,
    /// 按站点 host 持久化的检测器选择：host → 该站实际生效的检测器 id 列表。
    /// 键不存在表示该站未单独配置，沿用全局开关；空数组表示该站明确「一个都不用」。
    #[serde(default)]
    pub guard_site_rules: std::collections::BTreeMap<String, Vec<String>>,

    // ---- 朗读（TTS）----
    /// 朗读引擎：默认系统 TTS | hojo40 | hojo80 | mimo
    #[serde(default = "default_tts_provider")]
    pub tts_provider: String,
    /// 音色：本地模型是模型自带音色 / 参考音频文件名，在线是预置音色名
    #[serde(default)]
    pub tts_voice: String,
    /// 旧版全局语速倍率（0.5–2.0）：只用于迁移到按引擎独立的 tts_speeds，运行时不再读取
    #[serde(default = "default_tts_speed")]
    pub tts_speed: f64,
    /// 按引擎独立的语速倍率（provider → speed 0.5–2.0），缺省 1
    #[serde(default)]
    pub tts_speeds: std::collections::BTreeMap<String, f64>,
    /// 在线 MiMo 的 API Key
    #[serde(default)]
    pub tts_mimo_key: String,
    /// 在线风格指令（自然语言，可为空）
    #[serde(default)]
    pub tts_style: String,
    /// 朗读时是否跟随高亮当前段落
    #[serde(default = "default_true")]
    pub tts_highlight: bool,
    #[serde(default = "default_wave_style")]
    pub tts_wave_style: String,
    /// 每个本地模型各自的采样参数（键 = 模型 id，缺省用官方默认）
    #[serde(default)]
    pub tts_model_params: std::collections::BTreeMap<String, TtsModelParams>,
    /// ZONOS3-Mini（WebGPU 引擎）的合成参数
    #[serde(default)]
    pub tts_zonos: ZonosParams,


    // ---- 书架 / 站点守卫 / 朗读扩展 / 备份 ----
    /// 自定义书架分组（不含「全部」；「未分组」以空字符串表示，不在此列表里）
    #[serde(default)]
    pub shelf_groups: Vec<String>,
    #[serde(default)]
    pub hide_all_group: bool,
    #[serde(default)]
    pub shelf_by_added: bool,
    #[serde(default)]
    pub shelf_list_view: bool,
    #[serde(default)]
    pub shelf_columns: u8,
    #[serde(default)]
    pub webdav_folder: String,
    #[serde(default)]
    pub local_auto_backup: bool,
    /// 使用移动流量自动同步；连 WiFi 时不受此开关限制，始终自动同步。
    #[serde(default = "default_true")]
    pub webdav_mobile_sync: bool,
    /// 全局站点验证策略：auto | ask | off
    #[serde(default = "default_guard_mode")]
    pub global_guard_mode: String,
    /// 系统 TTS 音调 0.5–2.0
    #[serde(default = "default_tts_pitch")]
    pub tts_pitch: f64,
    /// 朗读时保持后台运行（Android 保活）
    #[serde(default = "default_true")]
    pub tts_keep_alive: bool,
    /// 按引擎独立记住音色选择（provider → voice）
    #[serde(default)]
    pub tts_voices: std::collections::BTreeMap<String, String>,
    /// 仅 Wi-Fi 下自动预取后续章节
    #[serde(default = "default_true")]
    pub prefetch_wifi_only: bool,
    /// 上次本地备份时间（毫秒时间戳，0 = 从未备份）
    #[serde(default)]
    pub last_backup_at: i64,
    /// 上次自动备份尝试时间（毫秒时间戳，0 = 从未自动备份）
    #[serde(default)]
    pub last_auto_backup_at: i64,
    /// 默认本地备份目录（供下次直接使用）
    #[serde(default)]
    pub backup_dir: String,
    /// 退出时自动上传备份到 WebDAV
    #[serde(default)]
    pub webdav_auto_backup: bool,
    /// 本地每日备份保留天数。0 = 永久保留（默认，用户明确要求）。
    #[serde(default)]
    pub local_backup_keep_days: i64,
    /// WebDAV 备份配置
    #[serde(default)]
    pub webdav_url: String,
    #[serde(default)]
    pub webdav_user: String,
    #[serde(default)]
    pub webdav_pass: String,
}

fn default_guard_mode() -> String {
    "auto".to_string()
}

fn default_tts_provider() -> String {
    "system".to_string()
}

fn default_tts_pitch() -> f64 {
    1.0
}

fn default_tts_speed() -> f64 {
    1.0
}

fn default_page_turn() -> String {
    "slide".to_string()
}

fn default_prefetch_chapters() -> i64 {
    3
}

fn default_font_weight() -> i64 {
    400
}

fn default_letter_spacing() -> f64 {
    0.01
}

fn default_paragraph_indent() -> bool {
    true
}

fn default_text_align() -> String {
    "justify".to_string()
}

fn default_dual_page() -> String {
    "auto".to_string()
}

fn default_paper_texture() -> String {
    "paper".to_string()
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            theme: "light".into(),
            reader_theme: "paper".into(),
            font_family: "serif".into(),
            font_size: 27.0,
            line_height: 1.6,
            page_width: 1200,
            paragraph_gap: 0.6,
            page_turn: "slide".into(),
            custom_fonts: Vec::new(),
            timeout_ms: 30000,
            max_retries: 0,
            cache_retries: None,
            engine_mode: EngineMode::default(),
            script_get_sources: Vec::new(),
            script_grants: Vec::new(),
            prefetch_chapters: 3,
            font_weight: 500,
            letter_spacing: 0.1,
            paragraph_indent: true,
            text_align: "justify".into(),
            dual_page: "auto".into(),
            book_edges: false,
            paper_texture: "paper".into(),
            page_margin_top: 24,
            page_margin_bottom: 16,
            page_margin_left: 12,
            page_margin_right: 12,
            guard_detectors: crate::rules::verify::builtin_ids(),
            custom_detectors: Vec::new(),
            guard_site_rules: Default::default(),
            tts_provider: default_tts_provider(),
            tts_voice: String::new(),
            tts_speed: 1.0,
            tts_speeds: Default::default(),
            tts_mimo_key: String::new(),
            tts_style: String::new(),
            tts_highlight: true,
            tts_wave_style: default_wave_style(),
            tts_model_params: Default::default(),
            tts_zonos: ZonosParams::default(),

            shelf_groups: Vec::new(),
            hide_all_group: false,
            shelf_by_added: false,
            shelf_list_view: false,
            shelf_columns: 0,
            webdav_folder: String::new(),
            local_auto_backup: false,
            webdav_mobile_sync: true,
            global_guard_mode: "auto".into(),
            tts_pitch: 1.0,
            tts_keep_alive: true,
            tts_voices: Default::default(),
            prefetch_wifi_only: true,
            last_backup_at: 0,
            last_auto_backup_at: 0,
            backup_dir: String::new(),
            webdav_auto_backup: false,
            local_backup_keep_days: 0,
            webdav_url: String::new(),
            webdav_user: String::new(),
            webdav_pass: String::new(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheFailure {
    pub idx: i64,
    pub title: String,
    pub error: String,
    pub attempts: u32,
    pub next_cursor: i64,
    pub retry_at: i64,
}

/// 整本批量缓存任务（持久化到 SQLite，可在重启后继续）
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheJob {
    pub book_id: String,
    /// running | paused | cancelled | done | error
    pub status: String,
    pub from_idx: i64,
    pub to_idx: i64,
    /// 下一个待处理的章节序号
    pub cursor_idx: i64,
    pub total: i64,
    /// 已处理（缓存命中 + 新抓取成功）的章节数
    pub done: i64,
    pub failed: i64,
    #[serde(default)]
    pub failures: Vec<CacheFailure>,
    /// 当前等待原因：reading | cooldown | batch
    pub wait_reason: Option<String>,
    pub last_error: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// 书架全部目录刷新（全部书籍目录）的进度事件与结果
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShelfRefreshFailure {
    pub book_id: String,
    pub name: String,
    pub error: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShelfRefreshResult {
    pub total: usize,
    pub refreshed: usize,
    pub skipped: usize,
    pub failed: Vec<ShelfRefreshFailure>,
    pub ms: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShelfRefreshEvent {
    /// start | book（开始更新某本书）| progress（某本书更新完成）| done
    pub phase: String,
    pub total: usize,
    pub done: usize,
    pub refreshed: usize,
    pub skipped: usize,
    pub failed: usize,
    pub book_id: Option<String>,
    pub book_name: Option<String>,
    pub ok: Option<bool>,
    pub error: Option<String>,
    pub host: Option<String>,
}

/// 单个站点的礼貌抓取状态（设置页展示用）
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchedulerHostStatus {
    pub host: String,
    /// 当前自适应后的请求间隔（未含随机抖动）
    pub interval_ms: u64,
    pub base_interval_ms: u64,
    pub cooldown_remaining_ms: u64,
    pub circuit_open: bool,
    pub consecutive_blocks: u32,
    pub total_requests: u64,
    pub total_blocks: u64,
    pub last_status: Option<u16>,
    pub last_latency_ms: u64,
    pub last_error: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchedulerStatus {
    pub hosts: Vec<SchedulerHostStatus>,
    pub base_interval_ms: u64,
    pub max_global_concurrency: usize,
    pub max_interval_ms: u64,
    pub cooldown_base_ms: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppOverview {
    pub books: i64,
    pub sources: i64,
    pub chapters: i64,
    pub cached_chapters: i64,
    /// 正文缓存占用（字节）
    #[serde(default)]
    pub cache_text_bytes: i64,
    /// 封面缓存占用（字节）与文件数
    #[serde(default)]
    pub cover_bytes: i64,
    #[serde(default)]
    pub cover_files: i64,
}

/// 备份文件信息
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupInfo {
    pub name: String,
    pub path: String,
    pub size: i64,
    pub created_at: i64,
    /// 远端（WebDAV）备份的地址
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_url: Option<String>,
}

/// 备份列表条目：文件名、大小与更新时间（毫秒时间戳）
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupFileInfo {
    pub name: String,
    pub size: i64,
    pub updated_at: i64,
    /// 本地文件的完整路径；云端条目为空
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zonos_params_sanitize_and_camel_case_roundtrip() {
        let mut p = ZonosParams::default();
        p.temperature = 99.0;
        p.top_k = 0;
        p.top_p = f32::NAN;
        p.min_p = -1.0;
        p.repetition_penalty = 99.0;
        p.repetition_window = 9999;
        p.repetition_codebooks = 99;
        p.max_tokens = 99999;
        p.silence_prefill_frames = 99;
        p.decode_context_frames = 0;
        p.short_text = "bad".into();
        p.speaker_mode = "bad".into();
        p.controls_cfg_scale = -5.0;
        p.condition_values.loudness = Some(f32::INFINITY);
        p.condition_values.fmax = Some(1.0);
        p.headroom_db = Some(99.0);
        p.fade_out_ms = -1.0;
        p.stream_decode = "bad".into();
        p.stream_codebooks = 0;
        p.stream_codebooks_scope = "bad".into();
        p.language = "xx".into();
        p.control_values.insert("".into(), 1.0);
        p.control_values.insert("happy".into(), 99.0);
        p.control_values.insert("zero".into(), 0.0);
        p.steer_hold = 2.0;
        p.steer_onset_seconds = Some(-1.0);
        p.sanitize();

        assert_eq!(p.temperature, 2.0);
        assert_eq!(p.top_k, 1);
        assert_eq!(p.top_p, 0.69);
        assert_eq!(p.min_p, 0.0);
        assert_eq!(p.repetition_penalty, 4.0);
        assert_eq!(p.repetition_window, 512);
        assert_eq!(p.repetition_codebooks, 10);
        assert_eq!(p.max_tokens, 2000);
        assert_eq!(p.silence_prefill_frames, 30);
        assert_eq!(p.decode_context_frames, 1);
        assert_eq!(p.short_text, "auto");
        assert_eq!(p.speaker_mode, "reference");
        assert_eq!(p.controls_cfg_scale, 0.0);
        assert_eq!(p.condition_values.loudness, Some(-21.0));
        assert_eq!(p.condition_values.fmax, Some(1000.0));
        assert_eq!(p.headroom_db, Some(24.0));
        assert_eq!(p.fade_out_ms, 0.0);
        assert_eq!(p.stream_decode, "prefix");
        assert_eq!(p.stream_codebooks, 1);
        assert_eq!(p.stream_codebooks_scope, "first");
        assert_eq!(p.language, "cmn");
        assert_eq!(p.control_values.get("happy"), Some(&30.0));
        assert!(!p.control_values.contains_key("zero"));
        assert!(!p.control_values.contains_key(""));
        assert_eq!(p.steer_hold, 1.0);
        assert_eq!(p.steer_onset_seconds, Some(0.0));

        let json = serde_json::to_value(&p).unwrap();
        assert!(json.get("topK").is_some());
        assert!(json.get("conditionValues").is_some());
        assert!(json["conditionValues"].get("speakingRate").is_some());
        assert!(json.get("controlValues").is_some());
        let back: ZonosParams = serde_json::from_value(json).unwrap();
        assert_eq!(back.language, "cmn");
        assert_eq!(back.temperature, 2.0);
    }

    #[test]
    fn old_settings_without_zonos_params_use_defaults() {
        let mut v = serde_json::to_value(AppSettings::default()).unwrap();
        v.as_object_mut().unwrap().remove("ttsZonos");
        let parsed: AppSettings = serde_json::from_value(v).unwrap();
        assert_eq!(parsed.tts_zonos.temperature, 0.75);
        assert_eq!(parsed.tts_zonos.language, "cmn");
        assert!(parsed.tts_zonos.laci);
        assert!(!parsed.tts_zonos.cache);
    }
}
