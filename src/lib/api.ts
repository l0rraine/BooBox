import { invoke } from "@tauri-apps/api/core";
import type {
  AddBookInput,
  AppOverview,
  AppSettings,
  Book,
  CacheJob,
  Chapter,
  ChapterContent,
  CustomDetector,
  FetchTocResult,
  GuardDetector,
  ImportResult,
  SchedulerStatus,
  SearchResponse,
  ShelfRefreshResult,
  SourceRecord,
  SourceTestResult,
} from "./types";

function normalizeError(err: unknown): string {
  if (typeof err === "string") return err;
  if (err instanceof Error) return err.message;
  if (err && typeof err === "object" && "message" in err) {
    return String((err as { message: unknown }).message);
  }
  return "操作失败，请稍后重试";
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(cmd, args);
  } catch (e) {
    throw new Error(normalizeError(e));
  }
}

export const api = {
  listSources: () => call<SourceRecord[]>("list_sources"),
  getSource: (id: string) => call<SourceRecord>("get_source", { id }),
  /** 新建一个空的 book-box/v1 书源，之后在详情页补选择器 */
  createSource: (name: string, url: string) =>
    call<SourceRecord>("create_source", { name, url }),
  importLegadoSource: (payload: string) =>
    call<ImportResult>("import_legado_source", { payload }),
  /** 从网址拉取书源 JSON 文本（远程书源列表） */
  fetchSourceText: (url: string) => call<string>("fetch_source_text", { url }),
  deleteSource: (id: string) => call<void>("delete_source", { id }),
  setSourceEnabled: (id: string, enabled: boolean) =>
    call<void>("set_source_enabled", { id, enabled }),
  /** 切换书源「有验证」标记：打开后内容为空时会检测站点验证并可能弹出验证窗口 */
  setSourceNeedsGuard: (id: string, needsGuard: boolean) =>
    call<SourceRecord>("set_source_needs_guard", { id, needsGuard }),
  /** 站点验证检测器清单（内置 + 自定义） */
  listGuardDetectors: () => call<GuardDetector[]>("list_guard_detectors"),
  /** 设置页新增一个自定义检测器 */
  addCustomDetector: (detector: CustomDetector) =>
    call<AppSettings>("add_custom_detector", { detector }),
  /** 删除一个自定义检测器（同时从全局开关与各站点规则里清掉） */
  removeCustomDetector: (id: string) =>
    call<AppSettings>("remove_custom_detector", { id }),
  /** 按站点 host 保存检测器选择；detectors 传 null 表示删除单独配置、沿用全局开关 */
  setSiteGuardRule: (host: string, detectors: string[] | null) =>
    call<AppSettings>("set_site_guard_rule", { host, detectors }),
  testSource: (id: string, keyword?: string) =>
    call<SourceTestResult>("test_source", { id, keyword: keyword ?? null }),
  /** 打开登录窗口/登录页，用户登录后采集 Cookie 并保存到书源 */
  startSourceLogin: (sourceId: string, loginUrl?: string) =>
    call<SourceRecord>("start_source_login", { sourceId, loginUrl: loginUrl ?? null }),
  /** 清除书源的 Cookie（kind 为空清除全部；"login" 只清登录态） */
  clearSourceCookies: (sourceId: string, kind?: string) =>
    call<SourceRecord>("clear_source_cookies", { sourceId, kind: kind ?? null }),
  searchBooks: (keyword: string, sourceId?: string | null) =>
    call<SearchResponse>("search_books", { keyword, sourceId: sourceId || null }),
  addBook: (input: AddBookInput) => call<Book>("add_book", { input }),
  getBookshelf: () => call<Book[]>("get_bookshelf"),
  getBook: (id: string) => call<Book>("get_book", { id }),
  refreshBook: (bookId: string) => call<FetchTocResult>("refresh_book", { bookId }),
  getChapters: (bookId: string) => call<Chapter[]>("get_chapters", { bookId }),
  getChapterContent: (bookId: string, idx: number, forceRefresh = false) =>
    call<ChapterContent>("get_chapter_content", { bookId, idx, forceRefresh }),
  updateReadingProgress: (
    bookId: string,
    idx: number,
    title: string,
    pageIdx?: number,
    scrollPct?: number,
  ) =>
    call<Book>("update_reading_progress", { bookId, idx, title, pageIdx, scrollPct }),
  removeBook: (bookId: string) => call<void>("remove_book", { bookId }),
  getSettings: () => call<AppSettings>("get_settings"),
  saveSettings: (settings: AppSettings) =>
    call<AppSettings>("save_settings", { settings }),
  getOverview: () => call<AppOverview>("get_overview"),
  clearCache: () => call<AppOverview>("clear_cache"),
  readTextFile: (path: string) => call<string>("read_text_file", { path }),
  /** 书架下拉刷新：按站点排队刷新全部书籍目录（10 分钟内同步过的默认跳过，force 强制） */
  refreshShelf: (force = false) => call<ShelfRefreshResult>("refresh_shelf", { force }),
  /** 阅读时自动预取后 N 章（P1 低优先级） */
  prefetchChapters: (bookId: string, fromIdx: number, count?: number | null) =>
    call<void>("prefetch_chapters", { bookId, fromIdx, count: count ?? null }),
  startBulkCache: (bookId: string, fromIdx?: number | null, toIdx?: number | null) =>
    call<CacheJob>("start_bulk_cache", {
      bookId,
      fromIdx: fromIdx ?? null,
      toIdx: toIdx ?? null,
    }),
  pauseBulkCache: (bookId: string) => call<CacheJob>("pause_bulk_cache", { bookId }),
  resumeBulkCache: (bookId: string) => call<CacheJob>("resume_bulk_cache", { bookId }),
  cancelBulkCache: (bookId: string) => call<CacheJob>("cancel_bulk_cache", { bookId }),
  getCacheStatus: (bookId: string) => call<CacheJob | null>("get_cache_status", { bookId }),
  listCacheJobs: () => call<CacheJob[]>("list_cache_jobs"),
  getSchedulerStatus: () => call<SchedulerStatus>("get_scheduler_status"),
  resetSchedulerCooldown: (host?: string | null) =>
    call<void>("reset_scheduler_cooldown", { host: host ?? null }),
};