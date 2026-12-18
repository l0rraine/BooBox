import { invoke } from "@tauri-apps/api/core";
import type {
  AddBookInput,
  AppOverview,
  AppSettings,
  Book,
  Chapter,
  ChapterContent,
  FetchTocResult,
  ImportResult,
  SearchResponse,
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
  importLegadoSource: (payload: string) =>
    call<ImportResult>("import_legado_source", { payload }),
  deleteSource: (id: string) => call<void>("delete_source", { id }),
  setSourceEnabled: (id: string, enabled: boolean) =>
    call<void>("set_source_enabled", { id, enabled }),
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
  updateReadingProgress: (bookId: string, idx: number, title: string) =>
    call<Book>("update_reading_progress", { bookId, idx, title }),
  removeBook: (bookId: string) => call<void>("remove_book", { bookId }),
  getSettings: () => call<AppSettings>("get_settings"),
  saveSettings: (settings: AppSettings) =>
    call<AppSettings>("save_settings", { settings }),
  getOverview: () => call<AppOverview>("get_overview"),
  clearCache: () => call<AppOverview>("clear_cache"),
  readTextFile: (path: string) => call<string>("read_text_file", { path }),
};