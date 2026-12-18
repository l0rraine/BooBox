export type ExtractKind = "css" | "json" | "const" | "regex";

export interface FieldRule {
  kind: ExtractKind;
  expr: string;
  attr?: string;
  regex?: string;
  replacement?: string;
}

export interface SearchRule {
  url: string;
  method?: string;
  body?: string;
  charset?: string;
  list: string;
  name: FieldRule;
  bookUrl: FieldRule;
  author?: FieldRule;
  kind?: FieldRule;
  wordCount?: FieldRule;
  lastChapter?: FieldRule;
  intro?: FieldRule;
  coverUrl?: FieldRule;
}

export interface BookInfoRule {
  name?: FieldRule;
  author?: FieldRule;
  kind?: FieldRule;
  wordCount?: FieldRule;
  lastChapter?: FieldRule;
  intro?: FieldRule;
  coverUrl?: FieldRule;
  tocUrl?: FieldRule;
}

export interface TocRule {
  list: string;
  name: FieldRule;
  url?: FieldRule;
  nextUrl?: FieldRule;
}

export interface ContentRule {
  title?: FieldRule;
  content: FieldRule;
}

export interface FrontGuardConfig {
  baseUrl: string;
  renewPath: string;
  registerPath: string;
  challengePath: string;
  verifyPath: string;
  chapterApiPath: string;
  captchaChallengePath: string;
  captchaVerifyPath: string;
}

export interface BookSource {
  format: string;
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  header: Record<string, string>;
  timeoutMs?: number;
  maxRetries?: number;
  search: SearchRule;
  bookInfo: BookInfoRule;
  toc: TocRule;
  content: ContentRule;
  frontGuard?: FrontGuardConfig;
  /** 网页登录地址（Legado loginUrl 为 http(s) 地址时自动带入，也可手动填写） */
  loginUrl?: string;
  /** 已采集并持久化的登录 / Cloudflare 放行 Cookie */
  cookies?: SavedCookie[];
}

/** 从登录窗口 / Cloudflare 验证窗口采集并持久化的 Cookie */
export interface SavedCookie {
  name: string;
  value: string;
  domain?: string;
  /** login（网页登录）| cloudflare（Cloudflare 验证放行） */
  origin?: string;
  savedAt?: number;
}

/** 站点守卫（登录窗口 / Cloudflare 验证）状态事件 */
export interface GuardStatusEvent {
  phase: "opening" | "waiting" | "auto-click" | "passed" | "failed";
  kind: "login" | "cloudflare";
  host: string;
  message: string;
}

export interface FieldMapping {
  field: string;
  original: string;
  converted: string;
  status: "converted" | "adapted" | "ignored" | "unsupported" | string;
  note: string;
}

export interface ConversionReport {
  sourceName: string;
  engine: string;
  summary: string[];
  warnings: string[];
  fieldMappings: FieldMapping[];
}

export interface SourceRecord {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  rule: BookSource;
  report: ConversionReport;
  raw: unknown;
  testOk: boolean | null;
  testMsg: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ImportResult {
  imported: SourceRecord[];
  skipped: string[];
  errors: string[];
}

export interface SearchItem {
  sourceId: string;
  sourceName: string;
  bookUrl: string;
  name: string;
  author: string;
  cover: string;
  kind: string;
  wordCount: string;
  lastChapter: string;
  intro: string;
}

export interface SourceTiming {
  sourceId: string;
  sourceName: string;
  ms: number;
  count: number;
  error: string | null;
}

export interface SearchResponse {
  items: SearchItem[];
  timings: SourceTiming[];
}

export interface Book {
  id: string;
  sourceId: string;
  sourceName: string;
  url: string;
  name: string;
  author: string;
  cover: string;
  intro: string;
  kind: string;
  wordCount: string;
  lastChapter: string;
  tocUrl: string;
  totalChapters: number;
  currentChapterIdx: number;
  currentChapterTitle: string;
  unread: number;
  /** 最近一次成功同步目录的时间（毫秒时间戳） */
  tocSyncedAt: number;
  createdAt: number;
  updatedAt: number;
}

export interface AddBookInput {
  sourceId: string;
  bookUrl: string;
  name?: string;
  author?: string;
  cover?: string;
  intro?: string;
  kind?: string;
  wordCount?: string;
  lastChapter?: string;
}

export interface Chapter {
  idx: number;
  title: string;
  url: string;
}

export interface FetchTocResult {
  book: Book;
  pages: number;
  total: number;
  chapters: Chapter[];
  ms: number;
}

export interface ChapterContent {
  bookId: string;
  idx: number;
  title: string;
  content: string;
  paragraphs: string[];
  cached: boolean;
  ms: number;
}

export interface TestStep {
  key: string;
  label: string;
  ok: boolean;
  ms: number;
  message: string;
  details: string[];
}

export interface SourceTestResult {
  ok: boolean;
  keyword: string;
  totalMs: number;
  steps: TestStep[];
  summary: string;
  sampleCover: string | null;
  sampleAuthor: string | null;
  sampleIntro: string | null;
  chapterSample: string | null;
}

export interface CustomFont {
  /** 字体内容 sha256 前 16 位，同时是文件名 */
  id: string;
  /** 显示名，默认取文件名 */
  name: string;
  /** 落盘绝对路径 */
  path: string;
}

export interface AppSettings {
  theme: "dark" | "light" | "system";
  readerTheme: "paper" | "sepia" | "green" | "night";
  /** serif | sans | kai | custom:<字体 id> */
  fontFamily: "serif" | "sans" | "kai" | `custom:${string}`;
  fontSize: number;
  lineHeight: number;
  pageWidth: number;
  paragraphGap: number;
  /** 翻页动画：slide 滑动 | curl 仿真 | scroll 滚动 | none 无动画 */
  pageTurn: "slide" | "curl" | "scroll" | "none";
  /** 导入的自定义字体 */
  customFonts: CustomFont[];
  timeoutMs: number;
  maxRetries: number;
  /** 阅读时自动预取后 N 章（0–5，默认 3） */
  prefetchChapters: number;
  /** 正文字重 400 / 500 / 600 */
  fontWeight: number;
  /** 字间距（em） */
  letterSpacing: number;
  /** 段首缩进 2em */
  paragraphIndent: boolean;
  /** 段落对齐：justify 两端对齐 | left 左对齐 */
  textAlign: "justify" | "left";
  /** 双页排版：auto 横屏/宽屏自动 | single 单页 | spread 双页 */
  dualPage: "auto" | "single" | "spread";
  /** 书边页叠效果 */
  bookEdges: boolean;
  /** 纸张质感：none | subtle | paper | linen */
  paperTexture: "none" | "subtle" | "paper" | "linen";
}

/** 整本批量缓存任务 */
export interface CacheJob {
  bookId: string;
  /** running | paused | cancelled | done | error */
  status: "running" | "paused" | "cancelled" | "done" | "error" | string;
  fromIdx: number;
  toIdx: number;
  cursorIdx: number;
  total: number;
  /** 已处理（缓存命中 + 新抓取成功）的章节数 */
  done: number;
  failed: number;
  /** reading | cooldown | batch */
  waitReason: string | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ShelfRefreshFailure {
  bookId: string;
  name: string;
  error: string;
}

export interface ShelfRefreshResult {
  total: number;
  refreshed: number;
  skipped: number;
  failed: ShelfRefreshFailure[];
  ms: number;
}

export interface ShelfRefreshEvent {
  phase: "start" | "progress" | "done" | string;
  total: number;
  done: number;
  refreshed: number;
  skipped: number;
  failed: number;
  bookId: string | null;
  bookName: string | null;
  ok: boolean | null;
  error: string | null;
  host: string | null;
}

export interface SchedulerHostStatus {
  host: string;
  intervalMs: number;
  baseIntervalMs: number;
  cooldownRemainingMs: number;
  circuitOpen: boolean;
  consecutiveBlocks: number;
  totalRequests: number;
  totalBlocks: number;
  lastStatus: number | null;
  lastLatencyMs: number;
  lastError: string | null;
}

export interface SchedulerStatus {
  hosts: SchedulerHostStatus[];
  baseIntervalMs: number;
  maxGlobalConcurrency: number;
  maxIntervalMs: number;
  cooldownBaseMs: number;
}

export interface AppOverview {
  books: number;
  sources: number;
  chapters: number;
  cachedChapters: number;
}