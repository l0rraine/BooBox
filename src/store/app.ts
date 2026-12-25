import { create } from "zustand";
import { customFontIdOf, loadCustomFont } from "@/lib/customFonts";
import { api } from "@/lib/api";
import { syncStatusBarWithTheme } from "@/lib/android";
import { normalizeReaderPaperTheme, type ResolvedTheme } from "@/lib/readerTheme";
import type { AppOverview, AppSettings, Book, SourceRecord } from "@/lib/types";
import { defaultSettings } from "./toast";

type ThemeSetting = AppSettings["theme"];

function resolveTheme(theme: ThemeSetting): ResolvedTheme {
  if (theme === "system") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  return theme;
}

function applyTheme(theme: ThemeSetting): ResolvedTheme {
  const resolved = resolveTheme(theme);
  document.documentElement.dataset.theme = resolved;
  document.documentElement.style.colorScheme = resolved;
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute("content", resolved === "dark" ? "#0F1012" : "#F6F4EF");
  // Android 状态栏留白不会自己跟着 CSS 变量变色，主题生效后要重新同步底色和图标明暗。
  syncStatusBarWithTheme();
  return resolved;
}

interface AppStore {
  settings: AppSettings;
  /** 外观模式解析后的实际明暗；跟随系统时也会随系统切换更新。 */
  resolvedTheme: ResolvedTheme;
  settingsLoaded: boolean;
  books: Book[];
  booksLoaded: boolean;
  sources: SourceRecord[];
  sourcesLoaded: boolean;
  overview: AppOverview;
  loadSettings: () => Promise<void>;
  updateSettingsLocal: (patch: Partial<AppSettings>) => void;
  persistSettings: (patch?: Partial<AppSettings>) => Promise<void>;
  refreshBookshelf: () => Promise<void>;
  refreshSources: () => Promise<void>;
  refreshOverview: () => Promise<void>;
  refreshAll: () => Promise<void>;
}

export const useAppStore = create<AppStore>((set, get) => ({
  settings: defaultSettings,
  resolvedTheme: "light",
  settingsLoaded: false,
  books: [],
  booksLoaded: false,
  sources: [],
  sourcesLoaded: false,
  overview: {
    books: 0,
    sources: 0,
    chapters: 0,
    cachedChapters: 0,
    cacheTextBytes: 0,
    coverBytes: 0,
    coverFiles: 0,
  },

  loadSettings: async () => {
    try {
      const loaded = await api.getSettings();
      const normalized = { ...loaded, readerTheme: normalizeReaderPaperTheme(loaded.readerTheme) };
      // 默认朗读方式为系统 TTS：旧数据里留空的引擎统一回落到 system
      const settings = normalized.ttsProvider ? normalized : { ...normalized, ttsProvider: "system" };
      const resolvedTheme = applyTheme(settings.theme);
      set({ settings, settingsLoaded: true, resolvedTheme });
      // 只预热当前阅读字体，不阻塞书架，也不读取其他字体或章节。
      const id = customFontIdOf(settings.fontFamily);
      if (id && (id.startsWith("sys-") || settings.customFonts?.some(font => font.id === id))) {
        void loadCustomFont({ id });
      }
    } catch {
      const fallback = defaultSettings;
      const resolvedTheme = applyTheme(fallback.theme);
      set({ settings: fallback, settingsLoaded: true, resolvedTheme });
    }
  },

  updateSettingsLocal: (patch) => {
    const next = { ...get().settings, ...patch };
    const resolvedTheme = patch.theme ? applyTheme(patch.theme) : get().resolvedTheme;
    set({ settings: next, resolvedTheme });
  },

  persistSettings: async (patch) => {
    const next = { ...get().settings, ...(patch ?? {}) };
    const resolvedTheme = patch?.theme ? applyTheme(patch.theme) : get().resolvedTheme;
    set({ settings: next, resolvedTheme });
    try {
      const saved = await api.saveSettings(next);
      const syncedTheme = applyTheme(saved.theme);
      set({ settings: saved, resolvedTheme: syncedTheme });
    } catch (e) {
      // 保持本地状态，但向上抛出由调用方提示
      throw e;
    }
  },

  refreshBookshelf: async () => {
    try {
      const books = await api.getBookshelf();
      set({ books, booksLoaded: true });
    } catch {
      set({ booksLoaded: true });
    }
  },

  refreshSources: async () => {
    try {
      const sources = await api.listSources();
      set({ sources, sourcesLoaded: true });
    } catch {
      set({ sourcesLoaded: true });
    }
  },

  refreshOverview: async () => {
    try {
      const overview = await api.getOverview();
      set({ overview });
    } catch {
      // 忽略
    }
  },

  refreshAll: async () => {
    await Promise.all([
      get().loadSettings(),
      get().refreshBookshelf(),
      get().refreshSources(),
      get().refreshOverview(),
    ]);
  },
}));

export function setupSystemThemeListener() {
  const mq = window.matchMedia("(prefers-color-scheme: dark)");
  const handler = () => {
    const { settings } = useAppStore.getState();
    if (settings.theme === "system") {
      const resolvedTheme = applyTheme("system");
      useAppStore.setState({ resolvedTheme });
    }
  };
  mq.addEventListener("change", handler);
  return () => mq.removeEventListener("change", handler);
}
