export type ExtractKind = "css" | "json" | "template" | "const" | "regex" | "concat" | "interleave" | "fallback";

export interface FieldRule {
  kind: ExtractKind;
  parts?: FieldRule[];
  expr: string;
  attr?: string;
  regex?: string;
  replacement?: string;
}

export interface SearchRule {
  url: string;
  render?: RenderOptions;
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
  init?: string;
  render?: RenderOptions;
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
  render?: RenderOptions;
  url?: FieldRule;
  nextUrl?: FieldRule;
}

export interface RenderOptions {
  mode: "webview";
  waitFor?: string;
  minTextLength?: number;
  stableMs?: number;
  timeoutMs?: number;
  autoScroll?: boolean;
  pageInfo?: string;
}

export interface ContentRule {
  nextUrl?: FieldRule;
  render?: RenderOptions;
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
  tocApiPath?: string;
  tocApiLimit?: number;
}

export interface LoginUiItem {
  name: string;
  type: string;
  action?: string;
  style?: Record<string, unknown>;
}

/** 随规则下发的可选登录配置：表单定义 + 登录脚本 + 登录态检测脚本 */
export interface SourceLogin {
  ui?: LoginUiItem[];
  script?: string;
  checkScript?: string;
  webUrl?: string;
}

export interface LoginActionResult {
  value: string;
  messages: string[];
  logs: string[];
}

export interface BookSource {
  runtime?: { abi: string; compat: string; primitives: string[]; patches: { id: string; code: string }[] };
  scripts?: { library: string; fields: Record<string, { code: string; useRaw: boolean }> };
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
  /** 可选登录配置：loginUi 表单与登录脚本（按需在客户端沙箱执行） */
  login?: SourceLogin;
  /** 已采集并持久化的登录 / Cloudflare 放行 Cookie */
  cookies?: SavedCookie[];
  /** 该书源可能带站点人机验证：内容为空时跑验证检测，命中则弹出验证窗口 */
  needsGuard?: boolean;
  /** 站点验证策略：inherit（继承全局）| auto | ask | off；缺省 inherit */
  guardMode?: "inherit" | "auto" | "ask" | "off";
}

export type GuardMode = "inherit" | "auto" | "ask" | "off";
export type GlobalGuardMode = "auto" | "ask" | "off";

export interface BackupInfo {
  name: string;
  path: string;
  size: number;
  createdAt: number;
  remoteUrl?: string;
}

/** 备份列表条目：文件名、字节大小与更新时间（毫秒） */
export interface BackupFileInfo {
  name: string;
  size: number;
  updatedAt: number;
  path?: string;
}

export interface AutoFilesResult {
  dir: string;
  files: BackupFileInfo[];
}

export interface LocalBackupCleanupResult {
  keepDays: number;
  keptCount: number;
  removedCount: number;
  freedBytes: number;
  removedNames: string[];
}

/** 一次云端同步的结果 */
export interface MergeReport {
  booksAdded: number;
  booksUpdated: number;
  booksDeleted: number;
  sourcesAdded: number;
  sourcesUpdated: number;
  sourcesDeleted: number;
  /** 被同步删除的书名 */
  booksDeletedNames: string[];
  /** 被同步删除的书源名 */
  sourcesDeletedNames: string[];
  /** 因书源被删而失去书源的书：「书源名：书名、书名」 */
  orphanedBooks: string[];
  /** 因本地没有对应书源而跳过的书 */
  booksSkipped: string[];
}

export interface CloudSyncResult {
  /** 本次是否真的去云端了（没到间隔、没配 WebDAV 时为 false） */
  checked: boolean;
  /** 本次是否真的改了本地库 */
  changed: boolean;
  /** 云端备份文件名 */
  name: string;
  /** 云端快照的变更时间 */
  cloudUpdatedAt: number;
  /** 同步结果；没同步时为 null */
  report: MergeReport | null;
}

/** 手动「备份到云端」的结果：上传本身 + 上传前先拉取合并的报告 */
export interface CloudBackupResult {
  info: BackupInfo;
  /** 上传前从云端拉取合并的结果；云端没有本机没见过的版本时为 null */
  report: MergeReport | null;
}

/** 自定义检测器的匹配方式 */
export type CustomDetectorKind = "body" | "header" | "status";

/** 用户在设置页手动添加的检测器 */
export interface CustomDetector {
  /** `custom:` 前缀 + 随机串 */
  id: string;
  name: string;
  desc?: string;
  kind: CustomDetectorKind;
  /** body：关键词；header：`头名` 或 `头名:期望值`；status：状态码列表，逗号分隔 */
  value: string;
}

/** 站点验证检测器（设置页列表项 / 书源规则选择项） */
export interface GuardDetector {
  id: string;
  name: string;
  desc: string;
  /** true 内置注册表项，false 用户手动添加 */
  builtin: boolean;
  kind?: CustomDetectorKind;
  value?: string;
}

/** 从登录窗口 / Cloudflare 验证窗口采集并持久化的 Cookie */
export interface SavedCookie {
  name: string;
  value: string;
  domain?: string;
  /** Cookie 的 Path；旧记录没有时按根路径处理 */
  path?: string;
  /** login（网页登录）| cloudflare（Cloudflare 验证放行） */
  origin?: string;
  savedAt?: number;
}

/** 站点守卫（登录窗口 / Cloudflare 验证）状态事件 */
export interface GuardStatusEvent {
  phase: "opening" | "waiting" | "auto-click" | "passed" | "failed";
  kind: "login" | "cloudflare" | "site";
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

export interface DeliveryReason {
  code: string;
  field: string;
}

/** 客户端交付复检结果（契约 1.3） */
export interface Delivery {
  profile: string;
  version: string;
  minimumVersion: string;
  status: "candidate" | "review" | "unsupported" | string;
  reasons: DeliveryReason[];
}

export interface ConversionReport {
  sourceName: string;
  engine: string;
  summary: string[];
  warnings: string[];
  fieldMappings: FieldMapping[];
  delivery?: Delivery;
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
  needsVerification: boolean;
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

export interface SearchProgress {
  done: number;
  total: number;
  timing: SourceTiming | null;
  items: SearchItem[];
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
  /** 分页模式下的页内列号（从 0 开始） */
  currentPageIdx: number;
  /** 滚动模式下的本章滚动比例（0~1） */
  currentScrollPct: number;
  unread: number;
  /** 最近一次成功同步目录的时间（毫秒时间戳） */
  tocSyncedAt: number;
  /** 自定义分组名（空字符串 = 未分组） */
  group: string;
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

export interface SourcePreview {
  name: string;
  author: string;
  titles: string[];
  aligned: number | null;
  /** 原书目录未加载时按当前阅读章节序号得到的定位；不是可靠章名匹配。 */
  indexFallback: number | null;
  previous: number | null;
  bookmarks: (number | null)[];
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

export type TestProgress =
  | { kind: "stage"; stage: string }
  | { kind: "step"; step: TestStep };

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
  /** 字体元数据中的显示名 */
  name: string;
  /** 落盘绝对路径 */
  path: string;
  sourceSlug?: string;
}

/** 本地模型的采样参数（每个模型一份，存进设置的 ttsModelParams） */
export interface TtsModelParams {
  /** 采样温度：越大起伏和情绪越明显（官方 0.8） */
  temperature: number;
  /** 核采样阈值（官方 0.95） */
  topP: number;
  /** 重复惩罚，>1 抑制复读（官方 1.1） */
  repetitionPenalty: number;
  /** 单段最多生成多少声学 token，1200 ≈ 50 秒（官方 2048） */
  maxNewTokens: number;
  /** 随机种子，固定则同一句可复现 */
  seed: number;
}

/** 官方 onnx_model.py 的默认采样参数 */
export const TTS_PARAMS_DEFAULT: TtsModelParams = {
  temperature: 0.9,
  topP: 0.96,
  repetitionPenalty: 1.1,
  maxNewTokens: 2048,
  seed: 42,
};

/** ZONOS3-Mini 的声学条件；null = 自动（模型按未知桶处理） */
export interface ZonosConditions {
  loudness: number | null;
  fmax: number | null;
  speakingRate: number | null;
}

/** ZONOS3-Mini（WebGPU 引擎）的合成参数，字段与 `/v2/generate` 请求一一对应 */
export interface ZonosParams {
  // 采样
  temperature: number;
  topK: number;
  topP: number;
  minP: number;
  repetitionPenalty: number;
  repetitionWindow: number;
  repetitionCodebooks: number;
  seed: number;
  // 生成长度 / 静音 / 防跳读
  maxTokens: number;
  silencePrefillFrames: number;
  startImmediately: boolean;
  decodeContext: boolean;
  decodeContextFrames: number;
  laci: boolean;
  shortText: "auto" | "off";
  // 音色
  speakerMode: "reference" | "embedding";
  speakerCfgScale: number;
  controlsCfgScale: number;
  /** 双音色混合（仅 embedding 模式，且 A/B 都已选时生效） */
  blendVoiceA: string;
  blendVoiceB: string;
  blendT: number;
  conditionValues: ZonosConditions;
  // 输出
  headroomDb: number | null;
  fadeOutMs: number;
  // 流式解码
  stream: boolean;
  streamDecode: "prefix" | "whole";
  streamCodebooks: number;
  streamCodebooksScope: "first" | "all";
  // 语言与风格控制
  language: string;
  controlValues: Record<string, number>;
  steerHold: number;
  steerOnsetSeconds: number | null;
  steerRampSeconds: number | null;
  // 浏览器 Cache Storage 缓存（默认关：省约 0.9GB）
  cache: boolean;
}

/** 官方 generation.json / openapi.yaml 的默认值 */
export const ZONOS_PARAMS_DEFAULT: ZonosParams = {
  temperature: 0.75,
  topK: 80,
  topP: 0.69,
  minP: 0,
  repetitionPenalty: 2.4,
  repetitionWindow: 96,
  repetitionCodebooks: 6,
  seed: 42,
  maxTokens: 0,
  silencePrefillFrames: 3,
  startImmediately: false,
  decodeContext: false,
  decodeContextFrames: 30,
  laci: true,
  shortText: "auto",
  speakerMode: "reference",
  speakerCfgScale: 1,
  controlsCfgScale: 1,
  blendVoiceA: "",
  blendVoiceB: "",
  blendT: 0.5,
  conditionValues: { loudness: null, fmax: null, speakingRate: null },
  headroomDb: null,
  fadeOutMs: 0,
  stream: false,
  streamDecode: "prefix",
  streamCodebooks: 1,
  streamCodebooksScope: "first",
  language: "cmn",
  controlValues: {},
  steerHold: 1,
  steerOnsetSeconds: null,
  steerRampSeconds: null,
  cache: false,
};

export interface AppSettings {
  scriptGetSources?: string[];
  scriptGrants?: { sourceId: string; origin: string; method: string }[];
  engineMode?: "saver" | "balanced" | "performance";
  theme: "dark" | "light" | "system";
  /** 阅读纸色只影响浅色外观；深色外观由外观模式自动决定。 */
  readerTheme: "paper" | "sepia" | "green";
  /** serif | sans | kai | custom:<字体 id> */
  fontFamily: "serif" | "sans" | "kai" | `custom:${string}` | `system:${string}`;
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
  cacheRetries?: number | null;
  /** 0 关闭自动预取，正值按运行模式决定预取量 */
  prefetchChapters: number;
  /** 正文字重 400–800，每 100 一档；渲染时用常规字形 + 递进描边实现均匀变化 */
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
  /** 页面边距（px，0–64）：上 / 下 / 左 / 右 */
  pageMarginTop: number;
  pageMarginBottom: number;
  pageMarginLeft: number;
  pageMarginRight: number;
  /** 启用的站点验证检测器 id 列表（空表示全部启用） */
  guardDetectors: string[];
  /** 用户在设置页手动添加的检测器 */
  customDetectors: CustomDetector[];
  /** 按站点 host 持久化的检测器选择；键不存在 = 沿用全局开关，空数组 = 该站一个都不用 */
  guardSiteRules: Record<string, string[]>;
  /** 朗读引擎：空 = 还没选过 | hojo40 | hojo80 | mimo */
  ttsProvider: string;
  /** 音色（本地模型自带音色 / 参考音频文件名 / 在线预置音色名） */
  ttsVoice: string;
  /** 语速倍率 0.5–2.0（旧版全局字段，仅兼容旧数据；新逻辑按引擎存 ttsSpeeds） */
  ttsSpeed: number;
  /** 按引擎独立的语速倍率（provider → speed 0.5–2.0），缺省 1 */
  ttsSpeeds?: Record<string, number>;
  /** 在线 MiMo 的 API Key */
  ttsMimoKey: string;
  /** 在线风格指令 */
  ttsStyle: string;
  /** 朗读时高亮当前段落 */
  ttsHighlight: boolean;
  ttsWaveStyle: "bars" | "wave" | "aurora" | "dots" | "random" | "off";
  /** 每个本地模型各自的采样参数，键为模型 id；缺省用 TTS_PARAMS_DEFAULT */
  ttsModelParams?: Record<string, TtsModelParams>;
  /** ZONOS3-Mini（WebGPU 引擎）的合成参数 */
  ttsZonos?: ZonosParams;

  /** 自定义书架分组 */
  shelfGroups: string[];
  hideAllGroup?: boolean;
  shelfByAdded?: boolean;
  shelfListView?: boolean;
  shelfColumns?: number;
  webdavFolder?: string;
  localAutoBackup?: boolean;
  /** 全局站点验证策略 */
  globalGuardMode: GlobalGuardMode;
  /** 系统 TTS 音调 0.5–2.0 */
  ttsPitch: number;
  /** 朗读时保持后台运行（Android 保活） */
  ttsKeepAlive: boolean;
  /** 按引擎独立记住的音色选择（provider → voice） */
  ttsVoices?: Record<string, string>;
  /** 仅 Wi-Fi 下自动预取后续章节 */
  prefetchWifiOnly?: boolean;
  /** 上次本地备份时间（毫秒时间戳） */
  lastBackupAt?: number;
  /** 上次自动备份尝试时间（毫秒时间戳） */
  lastAutoBackupAt?: number;
  /** 默认本地备份目录 */
  backupDir?: string;
  /** 每日自动备份到 WebDAV（先本地后云端） */
  webdavAutoBackup?: boolean;
  /** 使用移动流量自动同步；连 WiFi 时始终自动同步，不受此开关限制 */
  webdavMobileSync?: boolean;
  /** 本地每日备份保留天数；0 或留空 = 永久保留 */
  localBackupKeepDays?: number;
  webdavUrl: string;
  webdavUser: string;
  webdavPass: string;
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
  failures: { idx: number; title: string; attempts: number; error: string }[];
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
  /** start | book（开始更新某本书）| progress（某本书更新完成）| done */
  phase: "start" | "book" | "progress" | "done" | string;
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
  /** 正文缓存占用（字节） */
  cacheTextBytes: number;
  /** 封面缓存占用（字节）与文件数 */
  coverBytes: number;
  coverFiles: number;
}
