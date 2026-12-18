use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ExtractKind {
    Css,
    Json,
    Const,
    Regex,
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
#[serde(rename_all = "camelCase")]
pub struct ContentRule {
    #[serde(default)]
    pub title: Option<FieldRule>,
    pub content: FieldRule,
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
#[derive(Clone, Debug, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SavedCookie {
    pub name: String,
    pub value: String,
    /// 归属域名（host 或 .example.com）
    #[serde(default)]
    pub domain: String,
    /// 来源：login（网页登录）| cloudflare（Cloudflare 验证放行）
    #[serde(default)]
    pub origin: String,
    #[serde(default)]
    pub saved_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookSource {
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
    pub book_info: BookInfoRule,
    pub toc: TocRule,
    pub content: ContentRule,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub front_guard: Option<FrontGuardConfig>,
    /// 需要登录的书源：点击「登录」时打开的网页登录地址（Legado loginUrl 为 http(s) 地址时自动带入，也可手动填写）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub login_url: Option<String>,
    /// 已采集的登录 / Cloudflare 放行 Cookie
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub cookies: Vec<SavedCookie>,
}
fn default_format() -> String { "book-box/v1".into() }
fn default_true() -> bool { true }

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ConversionReport {
    pub source_name: String,
    pub engine: String,
    pub summary: Vec<String>,
    pub warnings: Vec<String>,
    pub field_mappings: Vec<FieldMapping>,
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
    pub unread: i64,
    /// 最近一次成功同步目录的时间（毫秒时间戳）
    pub toc_synced_at: i64,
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
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    /// dark | light | system
    pub theme: String,
    /// paper | sepia | green | night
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
    /// 阅读时自动预取后 N 章（0–5，默认 3）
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
    #[serde(default = "default_book_edges")]
    pub book_edges: bool,
    /// 纸张质感：none | subtle | paper | linen
    #[serde(default = "default_paper_texture")]
    pub paper_texture: String,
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

fn default_book_edges() -> bool {
    true
}

fn default_paper_texture() -> String {
    "paper".to_string()
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            theme: "dark".into(),
            reader_theme: "paper".into(),
            font_family: "serif".into(),
            font_size: 19.0,
            line_height: 1.85,
            page_width: 760,
            paragraph_gap: 0.95,
            page_turn: "slide".into(),
            custom_fonts: Vec::new(),
            timeout_ms: 15000,
            max_retries: 0,
            prefetch_chapters: 3,
            font_weight: 400,
            letter_spacing: 0.01,
            paragraph_indent: true,
            text_align: "justify".into(),
            dual_page: "auto".into(),
            book_edges: true,
            paper_texture: "paper".into(),
        }
    }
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
    /// 当前等待原因：reading | cooldown | batch
    pub wait_reason: Option<String>,
    pub last_error: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// 书架下拉刷新（全部书籍目录）的进度事件与结果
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
    /// start | progress | done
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
}