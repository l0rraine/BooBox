import { Channel, invoke } from "@tauri-apps/api/core";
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
  SearchProgress,
  ShelfRefreshEvent,
  ShelfRefreshResult,
  Delivery,
  LoginActionResult,
  SourceRecord,
  RuntimeShimStatus,
  TestProgress,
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

export type SourceServerSettings = { public: boolean; publicBase: string; enabled: boolean; base: string; hasToken: boolean };

export const api = {
  sourceServerSettings: () => call<SourceServerSettings>("source_server_settings"),
  saveSourceServer: (enabled: boolean, usePublic: boolean, base: string, token: string | null) =>
    call<SourceServerSettings>("save_source_server", { enabled, public: usePublic, base, token }),
  listSources: () => call<SourceRecord[]>("list_sources"),
  getSource: (id: string) => call<SourceRecord>("get_source", { id }),
  /** 新建一个空的 boobox/v1 书源，之后在详情页补选择器 */
  createSource: (name: string, url: string) =>
    call<SourceRecord>("create_source", { name, url }),
  renameSource: (id: string, name: string) => call<SourceRecord>("rename_source", { id, name }),
  /** 当前生效的兼容垫片信息 */
  runtimeShimStatus: () => call<RuntimeShimStatus>("runtime_shim_status"),
  /** 拉取并热切换兼容垫片；baseUrl 留空用设置中的地址 */
  refreshRuntimeShim: (baseUrl?: string) =>
    call<RuntimeShimStatus>("refresh_runtime_shim", { baseUrl: baseUrl?.trim() || null }),
  importLegadoBackup: (path: string) => call<{
    books: number; groups: number; sources: number; unmatched: number; skipped: number; issues: string[];
  }>("import_legado_backup", { path }),
  importLegadoSource: (payload: string, overwrite=false, onProgress?: (value: [number, number]) => void) => {
    const progress = new Channel<[number, number]>();
    if (onProgress) progress.onmessage = onProgress;
    return call<ImportResult>("import_legado_source", { payload, overwrite, progress });
  },
  /** 从网址拉取书源 JSON 文本（远程书源列表） */
  fetchSourceText: (url: string) => call<string>("fetch_source_text", { url }),
  deleteSource: (id: string) => call<void>("delete_source", { id }),
  sourceAccess: (id: string) => call<{ allSites: boolean; origins: string[] }>("source_access", { id }),
  revokeSourceAccess: (id: string, origin?: string) => call<void>("revoke_source_access", { id, origin: origin ?? null }),
  setSourceEnabled: (id: string, enabled: boolean) =>
    call<void>("set_source_enabled", { id, enabled }),
  /** 切换书源「有验证」标记：打开后内容为空时会检测站点验证并可能弹出验证窗口 */
  setSourceNeedsGuard: (id: string, needsGuard: boolean) =>
    call<SourceRecord>("set_source_needs_guard", { id, needsGuard }),
  /** 设置书源验证策略：inherit / auto / ask / off */
  setSourceGuardMode: (id: string, mode: "inherit" | "auto" | "ask" | "off") =>
    call<SourceRecord>("set_source_guard_mode", { id, mode }),
  /** 设置书源请求超时；null 表示跟随系统设置 */
  setSourceTimeout: (id: string, timeoutMs: number | null) =>
    call<SourceRecord>("set_source_timeout", { id, timeoutMs }),
  /** 修改单本书的自定义分组（空字符串 = 未分组） */
  setBookGroup: (bookId: string, group: string) =>
    call<Book>("set_book_group", { bookId, group }),
  /** 批量更换书籍归属书源（只改归属字段） */
  batchChangeBookSource: (bookIds: string[], sourceId: string) =>
    call<number>("batch_change_book_source", { bookIds, sourceId }),
  previewSource: (token:string,bookId:string,sourceId:string,bookUrl:string,bookmarks:number[],force?:boolean) =>
    call<import("./types").SourcePreview>("preview_source",{token,bookId,sourceId,bookUrl,bookmarks,force}),
  previewCatalog: (token:string,sourceId:string,bookUrl:string,force?:boolean,bookName?:string,author?:string) =>
    call<import("./types").SourcePreview>("preview_catalog",{token,sourceId,bookUrl,force,bookName,author}),
  selectPreviewStart: (token: string, idx: number, shelfId?: string) =>
    call<void>("select_preview_start", { token, idx, shelfId }),
  previewLocalCatalog: (token:string,bookId:string) =>
    call<import("./types").SourcePreview>("preview_local_catalog",{token,bookId}),
  previewContent: (token:string,idx:number) => call<string[]>("preview_content",{token,idx}),
  discardPreview: (token:string) => call<void>("discard_preview",{token}),
  confirmSource: (token:string,idx:number) => call<void>("confirm_source",{token,idx}),
  /** 导出备份到目录 */
  inspectBackup: (path: string) => call<"zip" | "db" | "gzip">("inspect_backup", { path }),
  exportDocument: (path: string) => call<import("./types").BackupInfo>("export_document", { path }),
  exportBackup: (dir: string) =>
    call<import("./types").BackupInfo>("export_backup", { dir }),
  /** 从本地备份文件恢复，返回恢复后的设置 */
  restoreBackup: (path: string) =>
    call<AppSettings>("restore_backup", { path }),
  autoFiles: () => call<import("./types").AutoFilesResult>("auto_files"),
  /** 清理超过保留天数的旧本地备份；dryRun 只返回将删数量/字节数 */
  cleanupLocalBackups: (keepDays: number, tzOffsetMinutes: number, dryRun: boolean) =>
    call<import("./types").LocalBackupCleanupResult>("cleanup_local_backups", {
      keepDays,
      tzOffsetMinutes,
      dryRun,
    }),
  /** 本地自动备份轮询：数据没变就什么都不做 */
  backupTick: (tzOffsetMinutes: number, allowCloud: boolean) =>
    call<{
      backedUp: boolean;
      lastBackupAt: number;
      lastAutoBackupAt: number;
      rev: number;
      report: import("./types").MergeReport | null;
    }>("backup_tick", { tzOffsetMinutes, allowCloud }),
  /** 连上 WiFi 时调用：有变更就顺手传云端（推送前会先拉取合并） */
  backupOnWifi: (tzOffsetMinutes: number) =>
    call<{
      backedUp: boolean;
      lastBackupAt: number;
      lastAutoBackupAt: number;
      rev: number;
      report: import("./types").MergeReport | null;
    }>("backup_on_wifi", { tzOffsetMinutes }),
  backupState: () =>
    call<{
      lastBackupAt: number;
      lastAutoBackupAt: number;
      lastBackupRev: number;
      lastCloudCheckAt: number;
      lastCloudBackupAt: number;
      lastCloudRev: number;
      lastCloudSeenAt: number;
    }>("backup_state"),
  /** 启动期结构迁移的结果；成功时 attempted 为 false 或 ok 为 true，前端无需提示 */
  migrationOutcome: () => call<import("@/components/SchemaGate").MigrationOutcome | null>("migration_outcome"),
  /** 迁移错误日志清单（新的在前） */
  migrationLogs: () => call<{ name: string; path: string; at: number }[]>("migration_logs"),
  readMigrationLog: (path: string) => call<string>("read_migration_log", { path }),
  /** 手动重试迁移：同样先写完整快照再迁移 */
  retrySchemaMigration: () =>
    call<import("@/components/SchemaGate").MigrationOutcome>("retry_schema_migration"),
  webdavFiles: (url:string,user:string,pass:string,folder:string) => call<import("./types").BackupFileInfo[]>("webdav_files",{url,user,pass,folder}),
  webdavTest: (url:string,user:string,pass:string,folder:string) => call<string>("webdav_test",{url,user,pass,folder}),
  webdavBackup: (url:string,user:string,pass:string,folder:string) => call<import("./types").CloudBackupResult>("webdav_backup",{url,user,pass,folder}),
  webdavRestore: (url:string,user:string,pass:string,folder:string,name:string) => call<AppSettings>("webdav_restore",{url,user,pass,folder,name}),
  /** 与云端同步一次：云端增就增、删就删、进度变了就覆盖。不询问，直接同步 */
  cloudSync: (force = false) =>
    call<import("./types").CloudSyncResult>("cloud_sync", { force }),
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
  testSource: (id: string, keyword: string, background: boolean, update: (event:TestProgress)=>void) => {
    const progress = new Channel<TestProgress>();
    progress.onmessage = update;
    return call<SourceTestResult>("test_source", { id, background, keyword, progress });
  },
  /** 手动停止正在进行的书源校验（包括排队任务开始时的那一项） */
  cancelSourceTest: () => call<void>("cancel_source_test"),
  /** 打开登录窗口/登录页，用户登录后采集 Cookie 并保存到书源 */
  startSourceLogin: (sourceId: string, loginUrl?: string) =>
    call<SourceRecord>("start_source_login", { sourceId, loginUrl: loginUrl ?? null }),
  /** 执行登录面板按钮的 action（如 login(true)），表单值作为 result 传入 */
  runSourceLoginAction: (sourceId: string, action: string, values: Record<string, string>) =>
    call<LoginActionResult>("run_source_login_action", { sourceId, action, values }),
  /** 读取已保存的登录信息（用于登录面板预填） */
  sourceLoginInfo: (sourceId: string) =>
    call<Record<string, unknown>>("source_login_info", { sourceId }),
  /** 按当前内核 ABI 与生效的兼容垫片复检交付状态 */
  checkSourceDelivery: (sourceId: string) =>
    call<Delivery>("check_source_delivery", { sourceId }),
  /** 清除书源的 Cookie（kind 为空清除全部；"login" 只清登录态） */
  clearSourceCookies: (sourceId: string, kind?: string) =>
    call<SourceRecord>("clear_source_cookies", { sourceId, kind: kind ?? null }),
  searchBooks: (keyword: string, sourceId?: string | null, options: {
    interactive?: boolean;
    requestId?: number;
    onProgress?: (progress: SearchProgress) => void;
  } = {}) => {
    const progress = new Channel<SearchProgress>();
    progress.onmessage = (event) => options.onProgress?.(event);
    return call<SearchResponse>("search_books", {
      keyword, sourceId: sourceId || null, interactive: options.interactive ?? false,
      requestId: options.requestId ?? null, progress,
    });
  },
  cancelSearchBooks: (requestId: number) => call<void>("cancel_search_books", { requestId }),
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
  /** 清理缓存：all（默认）| text | covers */
  clearCache: (kind?: "all" | "text" | "covers") =>
    call<AppOverview>("clear_cache", { kind: kind ?? null }),
  readTextFile: (path: string) => call<string>("read_text_file", { path }),
  /** 书架全部目录刷新：按站点排队刷新全部书籍目录（10 分钟内同步过的默认跳过，force 强制） */
  refreshShelf: (force = false, onProgress?: (event: ShelfRefreshEvent) => void) => {
    const progress = new Channel<ShelfRefreshEvent>();
    progress.onmessage = (event) => onProgress?.(event);
    return call<ShelfRefreshResult>("refresh_shelf", { force, progress });
  },
  /** 只刷新指定书籍的目录，可接收逐本进度事件（书架的“更新分类”也走这里） */
  refreshBooks: (bookIds: string[], force = true, onProgress?: (event: ShelfRefreshEvent) => void) => {
    const progress = new Channel<ShelfRefreshEvent>();
    progress.onmessage = (event) => onProgress?.(event);
    return call<ShelfRefreshResult>("refresh_books", { bookIds, force, progress });
  },
  /** 手动停止正在进行的批量目录刷新 */
  cancelCatalogRefresh: () => call<void>("cancel_catalog_refresh"),
  /** 阅读时自动预取后 N 章（P1 低优先级） */
  stopPrefetch: () => call<void>("stop_prefetch"),
  prefetchChapters: (bookId: string, fromIdx: number, count?: number | null) =>
    call<ChapterContent | null>("prefetch_chapters", { bookId, fromIdx, count: count ?? null }),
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
