import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { AnimatePresence, motion } from "motion/react";
import {
  AlertCircle,
  ArrowLeft,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  List,
  ListTree,
  Loader2,
  Minus,
  Pause,
  Play,
  Plus,
  RotateCw,
  Search,
  Settings2,
  Square,
  Volume2,
  X,
} from "lucide-react";
import { EmptyState } from "@/components/PageHeader";
import { Skeleton } from "@/components/ui/misc";
import { Slider } from "@/components/ui/controls";
import { api } from "@/lib/api";
import { setStatusBarHidden, setStatusBarBackground, setTtsKeepAlive, isAndroid } from "@/lib/android";
import { cleanError, formatMs } from "@/lib/utils";
import { useAppStore } from "@/store/app";
import { toast } from "@/store/toast";
import { FontPickerDialog } from "@/components/FontPickerDialog";
import { TtsSetupDialog } from "@/components/TtsSetupDialog";
import { buildSpeakItems, createTtsPlayer, type TtsPlayerLike } from "@/lib/tts";
import { createPowerMeter } from "@/lib/power";
import {
  cssFamilyOf,
  customFontError,
  customFontIdOf,
  isCustomFamily,
  loadCustomFont,
} from "@/lib/customFonts";
import type { AppSettings, Book, Chapter, ChapterContent } from "@/lib/types";

const serifStack = "var(--font-reading-serif)";
const sansStack = "var(--font-reading-sans)";
const kaiStack = "var(--font-reading-kai)";

const themeOptions: { value: AppSettings["readerTheme"]; label: string; swatch: string }[] = [
  { value: "paper", label: "日间", swatch: "#F7F3EA" },
  { value: "sepia", label: "羊皮纸", swatch: "#EDE2CB" },
  { value: "green", label: "护眼", swatch: "#DCE8DC" },
  { value: "night", label: "夜间", swatch: "#111218" },
];

const fontOptions: { value: AppSettings["fontFamily"]; label: string; sample: string }[] = [
  { value: "serif", label: "宋体", sample: "书" },
  { value: "sans", label: "黑体", sample: "书" },
  { value: "kai", label: "楷体", sample: "书" },
];

const pageTurnOptions: {
  value: AppSettings["pageTurn"];
  label: string;
  hint: string;
}[] = [
  { value: "slide", label: "滑动", hint: "整页横向滑入，最顺滑" },
  { value: "curl", label: "仿真", hint: "带轻微翻折与明暗变化" },
  { value: "scroll", label: "滚动", hint: "纵向连续滚动，不分页" },
  { value: "none", label: "无动画", hint: "瞬间切换，最省电" },
];

const fontWeightOptions: { value: number; label: string; sample: string }[] = [
  { value: 400, label: "常规", sample: "Aa" },
  { value: 500, label: "中等", sample: "Aa" },
  { value: 600, label: "偏粗", sample: "Aa" },
];

const textAlignOptions: { value: AppSettings["textAlign"]; label: string; hint: string }[] = [
  { value: "justify", label: "两端对齐", hint: "左右边缘齐整，长段更接近纸书" },
  { value: "left", label: "左对齐", hint: "右侧自然参差，字距更均匀" },
];

const dualPageOptions: { value: AppSettings["dualPage"]; label: string; hint: string }[] = [
  { value: "auto", label: "自动", hint: "横屏或宽屏自动双页，其余单页" },
  { value: "single", label: "单页", hint: "始终单栏阅读" },
  { value: "spread", label: "双页", hint: "始终并排两页（滚动模式除外）" },
];

const paperTextureOptions: {
  value: AppSettings["paperTexture"];
  label: string;
  hint: string;
}[] = [
  { value: "none", label: "无", hint: "纯色纸面" },
  { value: "subtle", label: "细纸", hint: "细腻纸浆颗粒" },
  { value: "paper", label: "纸纹", hint: "细颗粒与横向纸纤维" },
  { value: "linen", label: "亚麻", hint: "交织纹理，质感最明显" },
];

const BOOK_EDGE_WIDTH = 12;
const BOOK_EDGE_LAYERS = 6;
const BOOK_EDGE_INSET = 1.2;
const BOOK_EDGE_SPREAD_GUTTER = 60;
const BOOK_EDGE_SPREAD_MIN_WIDTH = 960;

/**
 * 版心宽度档位。
 *
 * 实际栏宽是 `min(可用宽度, pageWidth)`，所以**只有最窄档也小于可用宽度时这些选项才有区别**。
 * 手机竖屏可用宽度只有 500 多 px，四档全部被裁到同一个值，设置项毫无意义——
 * 这时不该把选项摆给用户看。
 */
const PAGE_WIDTH_OPTIONS = [
  { value: 640, label: "窄版 · 舒适" },
  { value: 760, label: "标准" },
  { value: 920, label: "宽版" },
  { value: 1200, label: "铺满 · 大屏" },
];
const PAGE_WIDTH_MIN = Math.min(...PAGE_WIDTH_OPTIONS.map((o) => o.value));

/** 仅在明确处于移动网络（cellular 等）时返回 false；拿不到连接类型时按 Wi-Fi 处理 */
function isWifiConnection(): boolean {
  if (typeof navigator === "undefined") return true;
  const conn = (navigator as Navigator & { connection?: { type?: string } }).connection;
  const type = conn?.type;
  if (!type) return true;
  return type === "wifi" || type === "ethernet" || type === "unknown";
}

export function ReaderPage() {
  const { bookId } = useParams<{ bookId: string }>();
  const [searchParams] = useSearchParams();
  const chapterParam = searchParams.get("chapter");
  const openTocParam = searchParams.get("toc");
  const navigate = useNavigate();
  const location = useLocation();

  const settings = useAppStore((s) => s.settings);
  const updateSettingsLocal = useAppStore((s) => s.updateSettingsLocal);
  const refreshBookshelf = useAppStore((s) => s.refreshBookshelf);
  const refreshOverview = useAppStore((s) => s.refreshOverview);

  const [book, setBook] = useState<Book | null>(null);
  const [chapters, setChapters] = useState<Chapter[]>([]);
  const [fatal, setFatal] = useState<string | null>(null);
  const [booted, setBooted] = useState(false);

  const [currentIdx, setCurrentIdx] = useState(-1);
  const [content, setContent] = useState<ChapterContent | null>(null);
  const [contentLoading, setContentLoading] = useState(false);
  const [contentError, setContentError] = useState<string | null>(null);
  const [contentElapsed, setContentElapsed] = useState(0);

  const [tocOpen, setTocOpen] = useState(false);
  // 阅读设置是独立的整页（?settings=1），不再是从右侧滑出的浮层抽屉。
  // 打开时往历史栈压一条记录：Android 返回键 / 手势返回会先关掉设置回到阅读页，
  // 再按一次才退出到书籍详情。
  const settingsOpen = searchParams.get("settings") === "1";
  const setSettingsOpen = useCallback(
    (next: boolean) => {
      const cur = new URLSearchParams(location.search);
      const isOpen = cur.get("settings") === "1";
      if (next === isOpen) return;
      if (next) {
        cur.set("settings", "1");
        navigate({ pathname: location.pathname, search: `?${cur.toString()}` });
      } else if (location.key !== "default") {
        navigate(-1);
      } else {
        cur.delete("settings");
        const s = cur.toString();
        navigate({ pathname: location.pathname, search: s ? `?${s}` : "" }, { replace: true });
      }
    },
    [location.pathname, location.search, location.key, navigate],
  );
  // 自定义字体加载完成后 +1，触发一次重新分页（字体度量变了，页数要重算）
  const [fontEpoch, setFontEpoch] = useState(0);

  const scrollRef = useRef<HTMLDivElement>(null);
  const requestTokenRef = useRef(0);
  const chaptersRef = useRef<Chapter[]>([]);
  chaptersRef.current = chapters;
  const currentIdxRef = useRef(-1);
  currentIdxRef.current = currentIdx;
  const currentTitleRef = useRef("");
  currentTitleRef.current =
    currentIdx >= 0 ? (chapters[currentIdx]?.title ?? content?.title ?? "") : "";
  const loadingRef = useRef(false);
  loadingRef.current = contentLoading;
  const persistTimerRef = useRef<number | null>(null);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const touchMovedRef = useRef(false);
  // 滑动结束后浏览器若仍补发一次 click，用它把这次点击挡掉，避免「滑一页又翻一页」
  const suppressTapRef = useRef(0);
  const contentTopTimerRef = useRef<number | null>(null);

  // ---------- 分页 / 工具栏 ----------
  const [barsVisible, setBarsVisible] = useState(false);
  const [pageIdx, setPageIdx] = useState(0);
  const [pageCount, setPageCount] = useState(1);
  // 切到上一章时置位：等新章内容排好版后直接落到最后一页/最底部，而不是从开头读
  const landAtEndRef = useRef(false);
  // 打开书/重新加载时要恢复到的页内位置（分页列号 + 滚动比例）
  const restoreProgressRef = useRef<{ page: number; scrollPct: number } | null>(null);
  // 正文排版/恢复完成前不回写页号，避免加载瞬间的 0 覆盖已保存进度
  const progressReadyRef = useRef(false);
  const progressTimerRef = useRef<number | null>(null);
  const [scrollProgress, setScrollProgress] = useState(0);
  const pageIdxRef = useRef(0);
  pageIdxRef.current = pageIdx;
  const scrollProgressRef = useRef(0);
  scrollProgressRef.current = scrollProgress;
  const pagedRef = useRef(true);
  pagedRef.current = settings.pageTurn !== "scroll";
  const [size, setSize] = useState({ w: 0, h: 0 });
  const viewportRef = useRef<HTMLDivElement>(null);
  const pagerRef = useRef<HTMLDivElement>(null);
  const animRef = useRef<Animation | null>(null);
  const prevXRef = useRef<number | null>(null);

  // ---------- 朗读 ----------
  const [ttsOn, setTtsOn] = useState(false);
  const [ttsPhase, setTtsPhase] = useState<"idle" | "buffering" | "playing" | "paused">("idle");
  // 当前正在读的段落下标，用来画高亮 + 对齐翻页
  const [speakPara, setSpeakPara] = useState(-1);
  const [ttsSetupOpen, setTtsSetupOpen] = useState(false);
  const playerRef = useRef<TtsPlayerLike | null>(null);
  // 本章读完、要自动接下一章时置位；等新章节内容到了再起播
  const autoNextRef = useRef<number | null>(null);
  // 朗读中的章号（换章续读用）与「已预热过的下一章」标记
  const speakChapterRef = useRef<number | null>(null);
  const warmChapterRef = useRef<number | null>(null);
  const warmNextChapterRef = useRef<(() => void) | null>(null);
  const hintedLoadRef = useRef(false);
  const meterRef = useRef<ReturnType<typeof createPowerMeter> | null>(null);

  // ---------- 正文加载 ----------
  const persistProgress = useCallback(
    (page: number, scrollPct: number, idxOverride?: number, titleOverride?: string) => {
      if (!bookId) return;
      const idx = idxOverride ?? currentIdxRef.current;
      if (idx < 0) return;
      const title = titleOverride ?? currentTitleRef.current;
      void api
        .updateReadingProgress(
          bookId,
          idx,
          title,
          Math.max(0, Math.round(page)),
          Math.max(0, Math.min(1, scrollPct)),
        )
        .catch(() => {});
    },
    [bookId],
  );

  const loadChapter = useCallback(
    async (
      target: number,
      force = false,
      landAtEnd = false,
      restore: { page: number; scrollPct: number } | null = null,
    ) => {
      if (!bookId) return;
      const list = chaptersRef.current;
      if (target < 0 || target >= list.length) return;
      const token = ++requestTokenRef.current;
      if (progressTimerRef.current) {
        window.clearTimeout(progressTimerRef.current);
        progressTimerRef.current = null;
      }
      landAtEndRef.current = landAtEnd;
      restoreProgressRef.current = restore;
      progressReadyRef.current = false;
      setCurrentIdx(target);
      setContent(null);
      setContentError(null);
      setContentLoading(true);
      setContentElapsed(0);
      scrollRef.current?.scrollTo({ top: 0 });
      setPageIdx(0);
      pageIdxRef.current = 0;
      setScrollProgress(0);
      scrollProgressRef.current = 0;
      prevXRef.current = null;
      try {
        const res = await api.getChapterContent(bookId, target, force);
        if (token !== requestTokenRef.current) return;
        setContent(res);
        setContentLoading(false);
        const title = list[target]?.title ?? res.title;
        // 恢复打开书时的页进度；换新章/上一章先写 0，排版完成后再写实际页号
        const initPage = restore && !landAtEnd ? Math.max(0, Math.round(restore.page)) : 0;
        const initPct = restore && !landAtEnd ? Math.max(0, Math.min(1, restore.scrollPct)) : 0;
        // 更新阅读进度（异步，不阻塞阅读）
        void api
          .updateReadingProgress(bookId, target, title, initPage, initPct)
          .then((updated) => {
            if (token !== requestTokenRef.current) return;
            setBook((prev) =>
              prev
                ? {
                    ...prev,
                    currentChapterIdx: updated.currentChapterIdx,
                    currentChapterTitle: updated.currentChapterTitle,
                    currentPageIdx: updated.currentPageIdx,
                    currentScrollPct: updated.currentScrollPct,
                  }
                : prev,
            );
            void refreshBookshelf();
            void refreshOverview();
          })
          .catch(() => {});
        // 交给后端调度器静默预取后 N 章（P1，低于当前章 P0；命中缓存不重复请求）
        const st = useAppStore.getState().settings;
        const prefetchCount = st.prefetchChapters ?? 3;
        const wifiOk = !(st.prefetchWifiOnly ?? true) || isWifiConnection();
        if (prefetchCount > 0 && wifiOk && target + 1 < list.length) {
          void api.prefetchChapters(bookId, target + 1, prefetchCount).catch(() => {});
        }
      } catch (e) {
        if (token !== requestTokenRef.current) return;
        setContentError(cleanError(e));
        setContentLoading(false);
      }
    },
    [bookId, refreshBookshelf, refreshOverview],
  );

  // ---------- 初始化 ----------
  useEffect(() => {
    if (!bookId) return;
    let cancelled = false;
    setBooted(false);
    setFatal(null);
    setContent(null);
    setContentError(null);
    setContentLoading(false);
    setTocOpen(openTocParam === "1");

    void (async () => {
      try {
        const [b, chs] = await Promise.all([api.getBook(bookId), api.getChapters(bookId)]);
        if (cancelled) return;
        setBook(b);
        chaptersRef.current = chs;
        setChapters(chs);
        if (chs.length === 0) {
          setFatal("这本书还没有目录。请返回详情页点击“刷新目录”，同步完成后再开始阅读。");
          setBooted(true);
          return;
        }
        const paramNum = chapterParam !== null ? Number(chapterParam) : NaN;
        const initial =
          Number.isInteger(paramNum) && paramNum >= 0 && paramNum < chs.length
            ? paramNum
            : b.currentChapterIdx >= 0 && b.currentChapterIdx < chs.length
              ? b.currentChapterIdx
              : 0;
        setBooted(true);
        const sameAsSaved = initial === b.currentChapterIdx;
        const restore = sameAsSaved
          ? { page: b.currentPageIdx ?? 0, scrollPct: b.currentScrollPct ?? 0 }
          : null;
        void loadChapter(initial, false, false, restore);
      } catch (e) {
        if (cancelled) return;
        setFatal(cleanError(e));
        setBooted(true);
      }
    })();

    return () => {
      cancelled = true;
      requestTokenRef.current++;
      if (contentTopTimerRef.current) window.clearTimeout(contentTopTimerRef.current);
    };
  }, [bookId, chapterParam, openTocParam, loadChapter]);

  // ---------- 加载计时 ----------
  useEffect(() => {
    if (!contentLoading) return;
    const start = Date.now();
    const timer = window.setInterval(() => {
      setContentElapsed((Date.now() - start) / 1000);
    }, 100);
    return () => window.clearInterval(timer);
  }, [contentLoading]);

  // ---------- 设置持久化（防抖） ----------
  const patchSettings = useCallback(
    (patch: Partial<AppSettings>) => {
      updateSettingsLocal(patch);
      if (persistTimerRef.current) window.clearTimeout(persistTimerRef.current);
      persistTimerRef.current = window.setTimeout(() => {
        persistTimerRef.current = null;
        void useAppStore
          .getState()
          .persistSettings()
          .catch(() => {});
      }, 450);
    },
    [updateSettingsLocal],
  );

  useEffect(() => {
    return () => {
      if (persistTimerRef.current) {
        window.clearTimeout(persistTimerRef.current);
        persistTimerRef.current = null;
        void useAppStore
          .getState()
          .persistSettings()
          .catch(() => {});
      }
    };
  }, []);

  // ---------- Android 状态栏（仅阅读页生效，离开时复位） ----------
  const hideStatusBar = settings.hideStatusBar ?? false;
  useEffect(() => {
    setStatusBarHidden(hideStatusBar);
  }, [hideStatusBar]);

  // 状态栏透明，背景就是页面顶部留白区。阅读页主题可能是浅色（纸色/护眼绿），
  // 必须把留白区刷成阅读桌面色，否则状态栏会是一条黑带、图标也看不见。
  const readerTheme = settings.readerTheme;
  useEffect(() => {
    if (!isAndroid()) return;
    const id = window.requestAnimationFrame(() => {
      const shell = document.querySelector<HTMLElement>(".reader-shell");
      if (!shell) return;
      const desk = window.getComputedStyle(shell).getPropertyValue("--rd-desk").trim();
      if (desk) setStatusBarBackground(desk);
    });
    return () => window.cancelAnimationFrame(id);
  }, [readerTheme]);

  useEffect(() => {
    return () => {
      // 退出阅读页必须恢复状态栏，否则书架等页面会一直缺状态栏
      setStatusBarHidden(false);
      if (isAndroid()) {
        const page = window
          .getComputedStyle(document.documentElement)
          .getPropertyValue("--ux-page")
          .trim();
        setStatusBarBackground(page || "#07080D");
      }
    };
  }, []);

  // ---------- 章节切换 ----------
  const goRelative = useCallback(
    (delta: number) => {
      if (contentLoading) return;
      const list = chaptersRef.current;
      const target = currentIdxRef.current + delta;
      if (target < 0 || target >= list.length) return;
      setTocOpen(false);
      setSettingsOpen(false);
      // 后退到上一章（翻页到本章开头、滑到顶、或点“上一章”）时，落在上一章的末尾
      void loadChapter(target, false, delta < 0);
    },
    [contentLoading, loadChapter],
  );

  const selectChapter = useCallback(
    (idx: number) => {
      setTocOpen(false);
      setSettingsOpen(false);
      if (idx === currentIdxRef.current && content && !contentError) return;
      void loadChapter(idx, false);
    },
    [content, contentError, loadChapter],
  );

  const reloadChapter = useCallback(
    (force = false) => {
      if (currentIdxRef.current < 0) return;
      void loadChapter(currentIdxRef.current, force, false, {
        page: pagedRef.current ? pageIdxRef.current : 0,
        scrollPct: pagedRef.current ? 0 : scrollProgressRef.current,
      });
    },
    [loadChapter],
  );

  // ---------- 键盘快捷键 ----------
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.key === "Escape") {
        if (tocOpen) setTocOpen(false);
        if (settingsOpen) setSettingsOpen(false);
        return;
      }
      if (tocOpen || settingsOpen) return;
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [tocOpen, settingsOpen]);

  const paragraphs = useMemo(() => {
    if (!content) return [];
    if (content.paragraphs.length > 0) return content.paragraphs;
    return content.content
      .split(/\n+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }, [content]);

  const currentChapter = currentIdx >= 0 ? chapters[currentIdx] : undefined;
  const hasPrev = currentIdx > 0;
  const hasNext = currentIdx >= 0 && currentIdx < chapters.length - 1;

  // ---------- 分页排版 ----------
  // 正文实际使用的 font-family：内置字体走 CSS 变量，自定义字体走 FontFace 注册的家族名
  const fontFamilyCss = cssFamilyOf(settings.fontFamily, settings.customFonts);
  const paged = settings.pageTurn !== "scroll";
  const isLandscape = size.w > size.h * 1.08;
  const spreadWanted =
    settings.dualPage === "spread" ||
    (settings.dualPage === "auto" && size.w >= BOOK_EDGE_SPREAD_MIN_WIDTH && isLandscape);
  const spread = paged && spreadWanted;
  const colsPerView = spread ? 2 : 1;
  const edgeW = paged && settings.bookEdges ? BOOK_EDGE_WIDTH : 0;
  const outerPad = size.w >= 768 ? 28 : 10;
  const innerPadX = size.w >= 768 ? 40 : 20;
  const paperPadY = 22;
  // 系统状态栏已在原生侧（MainActivity.hideStatusBar）隐藏，这里两端统一留白
  const padYTop = 26;
  const padYBottom = 26;
  const usableW = Math.max(260, size.w - (outerPad + edgeW + innerPadX) * 2);
  const pageGap = Math.max(44, innerPadX * 2);
  const columnGap = spread ? BOOK_EDGE_SPREAD_GUTTER : pageGap;
  const singleW = spread
    ? Math.max(220, Math.min((usableW - columnGap) / 2, settings.pageWidth))
    : Math.max(220, Math.min(usableW, settings.pageWidth));
  const contentW = spread ? singleW * 2 + columnGap : singleW;
  // 版心宽度设置项只有在各档位真能产生差异时才有意义，否则等于给用户一个无效开关。
  // 分页模式栏宽 = min(可用宽度, pageWidth)；滚动模式是 maxWidth = pageWidth + 80
  // 配 w-[calc(100%-24px)]，即 min(视口宽 - 24, pageWidth + 80)。手机竖屏下四档全被裁到同一值。
  const pageWidthMatters = paged
    ? spread
      ? (usableW - columnGap) / 2 > PAGE_WIDTH_MIN
      : usableW > PAGE_WIDTH_MIN
    : size.w - 24 > PAGE_WIDTH_MIN + 80;
  // 单页宽度 = 单栏宽度 + 栏间距，CSS 多栏的每一栏是一页
  const stride = singleW + columnGap;
  const pageH = Math.max(160, size.h - padYTop - padYBottom);
  const paperW = contentW + (edgeW + innerPadX) * 2;
  const paperLeft = Math.max(outerPad, (size.w - paperW) / 2);
  const offsetLeft = paperLeft + edgeW + innerPadX;
  const viewCount = Math.max(1, Math.ceil(pageCount / colsPerView));
  const viewIdx = Math.floor(pageIdx / colsPerView);
  const pageLabel =
    colsPerView === 2
      ? `第 ${Math.min(pageIdx + 1, pageCount)}–${Math.min(pageIdx + 2, pageCount)} / ${pageCount} 页`
      : `本章第 ${pageIdx + 1} / ${pageCount} 页`;
  const paperTextureClass = `paper-tex-${settings.paperTexture}`;
  const readerArticleVars = {
    ["--reader-line-height" as string]: String(settings.lineHeight),
    ["--reader-paragraph-gap" as string]: String(settings.paragraphGap),
    ["--reader-indent" as string]: settings.paragraphIndent ? "2em" : "0em",
    ["--reader-text-align" as string]: settings.textAlign,
  } as React.CSSProperties;
  const typographyStyle: React.CSSProperties = {
    fontFamily: fontFamilyCss,
    fontSize: `${settings.fontSize}px`,
    fontWeight: settings.fontWeight,
    lineHeight: settings.lineHeight,
    letterSpacing: `${settings.letterSpacing}em`,
    textAlign: settings.textAlign,
  };

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const sync = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, [booted]);

  // 自定义字体：只加载当前选中的字体（二进制经分片 IPC 读取），失败时明确提示而不是静默回退
  useEffect(() => {
    let alive = true;
    const fonts = settings.customFonts ?? [];
    if (!isCustomFamily(settings.fontFamily)) {
      setFontEpoch((n) => n + 1);
      return;
    }
    const id = customFontIdOf(settings.fontFamily);
    const font = fonts.find((f) => f.id === id);
    if (!font) {
      setFontEpoch((n) => n + 1);
      toast.error("自定义字体加载失败", "字体已不存在，请在字体库重新选择或导入");
      return;
    }
    void loadCustomFont(font).then((ok) => {
      if (!alive) return;
      setFontEpoch((n) => n + 1);
      if (!ok) {
        toast.error("自定义字体加载失败", customFontError(id) || "字体文件可能已损坏，请重新导入");
      }
    });
    return () => {
      alive = false;
    };
  }, [settings.customFonts, settings.fontFamily]);

  // 重新计算本章页数
  useEffect(() => {
    if (!paged) {
      setPageCount(1);
      return;
    }
    // 加载中/没有正文时不能排版测量：否则会按加载占位算出 1 页，把「落在上一章末尾」的标记提前消耗掉
    if (contentLoading || !content) return;
    const el = pagerRef.current;
    if (!el) return;
    let cancelled = false;
    const measure = () => {
      if (cancelled) return;
      const total = el.scrollWidth;
      if (total <= 0) return;
      const n = Math.max(1, Math.round((total + columnGap) / stride));
      setPageCount(n);
      const maxStart = Math.max(0, (Math.ceil(n / colsPerView) - 1) * colsPerView);
      if (landAtEndRef.current) {
        // 从下一章切回上一章：直接停到最后一屏（双栏时是最后一屏的起始列）
        landAtEndRef.current = false;
        setPageIdx(maxStart);
        pageIdxRef.current = maxStart;
        persistProgress(maxStart, 0);
        window.setTimeout(() => {
          if (!cancelled) progressReadyRef.current = true;
        }, 0);
        return;
      }
      const restore = restoreProgressRef.current;
      if (restore) {
        // 重新打开书：回到上次读到的页（排版变化时按新页数夹取并落到整屏起始列）
        restoreProgressRef.current = null;
        const clamped = Math.max(0, Math.min(Math.round(restore.page), n - 1));
        const aligned = Math.min(maxStart, clamped - (clamped % colsPerView));
        setPageIdx(aligned);
        pageIdxRef.current = aligned;
        persistProgress(aligned, 0);
        window.setTimeout(() => {
          if (!cancelled) progressReadyRef.current = true;
        }, 0);
        return;
      }
      setPageIdx((p) => {
        const clamped = Math.max(0, Math.min(p, n - 1));
        return Math.min(maxStart, clamped - (clamped % colsPerView));
      });
      window.setTimeout(() => {
        if (!cancelled) progressReadyRef.current = true;
      }, 0);
    };
    const timer = window.setTimeout(measure, 40);
    void document.fonts?.ready.then(measure).catch(() => {});
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    paged,
    contentLoading,
    content,
    paragraphs,
    settings.fontSize,
    settings.lineHeight,
    settings.paragraphGap,
    settings.fontFamily,
    settings.fontWeight,
    settings.letterSpacing,
    settings.paragraphIndent,
    settings.textAlign,
    fontEpoch,
    contentW,
    singleW,
    columnGap,
    stride,
    pageH,
    colsPerView,
    persistProgress,
  ]);

  // 滚动模式：恢复上次滚动位置 / 从下一章切回上一章时落到上一章底部
  useEffect(() => {
    if (paged || contentLoading || !content) return;
    const el = scrollRef.current;
    if (!el) return;
    const landAtEnd = landAtEndRef.current;
    const restore = restoreProgressRef.current;
    if (!landAtEnd && !restore) {
      progressReadyRef.current = true;
      return;
    }
    landAtEndRef.current = false;
    restoreProgressRef.current = null;
    const targetPct = landAtEnd ? 1 : Math.max(0, Math.min(1, restore?.scrollPct ?? 0));
    const jump = () => {
      const max = Math.max(0, el.scrollHeight - el.clientHeight);
      el.scrollTop = targetPct * max;
      setScrollProgress(targetPct);
      scrollProgressRef.current = targetPct;
      progressReadyRef.current = true;
      persistProgress(0, targetPct);
    };
    const raf = window.requestAnimationFrame(() => window.requestAnimationFrame(jump));
    const timer = window.setTimeout(jump, 140);
    return () => {
      window.cancelAnimationFrame(raf);
      window.clearTimeout(timer);
    };
  }, [paged, contentLoading, content, persistProgress]);

  // 分页模式：页码变化后防抖写回（排版恢复期间跳过，恢复/落尾由 measure 显式写入）
  useEffect(() => {
    if (!paged || !bookId || contentLoading || !content) return;
    if (!progressReadyRef.current) return;
    if (progressTimerRef.current) window.clearTimeout(progressTimerRef.current);
    const idx = currentIdxRef.current;
    const title = currentTitleRef.current;
    const page = pageIdx;
    progressTimerRef.current = window.setTimeout(() => {
      progressTimerRef.current = null;
      void api.updateReadingProgress(bookId, idx, title, page, 0).catch(() => {});
    }, 280);
    return () => {
      if (progressTimerRef.current) {
        window.clearTimeout(progressTimerRef.current);
        progressTimerRef.current = null;
      }
    };
  }, [paged, contentLoading, content, pageIdx, bookId]);

  // 离开阅读页 / 切到后台时立即落盘最新页进度，避免防抖窗口内退出丢失
  useEffect(() => {
    const flush = () => {
      if (!bookId || !progressReadyRef.current) return;
      const idx = currentIdxRef.current;
      if (idx < 0) return;
      const page = pagedRef.current ? pageIdxRef.current : 0;
      const pct = pagedRef.current ? 0 : scrollProgressRef.current;
      const title = currentTitleRef.current;
      void api.updateReadingProgress(bookId, idx, title, page, pct).catch(() => {});
    };
    const onVis = () => {
      if (document.visibilityState === "hidden") flush();
    };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onVis);
      if (progressTimerRef.current) {
        window.clearTimeout(progressTimerRef.current);
        progressTimerRef.current = null;
      }
      flush();
    };
  }, [bookId]);

  const layoutKey = `${singleW}|${columnGap}|${pageH}|${colsPerView}`;
  const layoutKeyRef = useRef(layoutKey);
  useEffect(() => {
    if (layoutKeyRef.current !== layoutKey) {
      layoutKeyRef.current = layoutKey;
      prevXRef.current = null;
      animRef.current?.cancel();
      animRef.current = null;
    }
  }, [layoutKey]);

  // 翻页位移（只改 transform，交给 GPU 合成）
  useEffect(() => {
    if (!paged) {
      prevXRef.current = null;
      animRef.current?.cancel();
      animRef.current = null;
      return;
    }
    const el = pagerRef.current;
    if (!el) return;
    const x = pageIdx * stride;
    const from = prevXRef.current;
    prevXRef.current = x;
    animRef.current?.cancel();
    animRef.current = null;
    if (from === null || from === x || settings.pageTurn === "none") {
      el.style.transform = `translate3d(${-x}px, 0, 0)`;
      return;
    }
    const dir = x > from ? 1 : -1;
    const curl = settings.pageTurn === "curl";
    const frames: Keyframe[] = curl
      ? [
          {
            transform: `translate3d(${-from}px, 0, 0) rotateY(${dir * 8}deg)`,
            filter: "brightness(0.94)",
          },
          { transform: `translate3d(${-x}px, 0, 0) rotateY(0deg)`, filter: "brightness(1)" },
        ]
      : [
          { transform: `translate3d(${-from}px, 0, 0)` },
          { transform: `translate3d(${-x}px, 0, 0)` },
        ];
    animRef.current = el.animate(frames, {
      duration: curl ? 420 : 300,
      easing: "cubic-bezier(.22,1,.36,1)",
      fill: "forwards",
    });
  }, [pageIdx, stride, paged, settings.pageTurn]);

  const turnPage = useCallback(
    (dir: number) => {
      if (contentLoading) return;
      if (!paged) return;
      const next = pageIdx + dir * colsPerView;
      if (next < 0) {
        if (hasPrev) goRelative(-1);
        return;
      }
      if (next >= pageCount) {
        if (hasNext) goRelative(1);
        return;
      }
      setPageIdx(next);
    },
    [contentLoading, paged, pageIdx, pageCount, colsPerView, hasPrev, hasNext, goRelative],
  );

  // 滚动模式下「翻一页」= 平滑滚动一屏；已到本章底部/顶部则接上一章/下一章
  const scrollPage = useCallback(
    (dir: number) => {
      const el = scrollRef.current;
      if (!el) return;
      const step = Math.max(160, Math.round(el.clientHeight * 0.86));
      if (dir > 0) {
        const max = el.scrollHeight - el.clientHeight;
        const remain = max - el.scrollTop;
        if (remain <= 12) {
          if (hasNext) goRelative(1);
          return;
        }
        el.scrollBy({ top: Math.min(step, remain), behavior: "smooth" });
      } else {
        if (el.scrollTop <= 12) {
          if (hasPrev) goRelative(-1);
          return;
        }
        el.scrollBy({ top: -Math.min(step, el.scrollTop), behavior: "smooth" });
      }
    },
    [hasNext, hasPrev, goRelative],
  );

  // 统一的「前进/后退一页」入口：分页模式翻页，滚动模式滚动一屏
  const advancePage = useCallback(
    (dir: number) => {
      if (paged) turnPage(dir);
      else scrollPage(dir);
    },
    [paged, turnPage, scrollPage],
  );

  const chapterPct = paged
    ? viewCount > 1
      ? Math.round((viewIdx / (viewCount - 1)) * 100)
      : 100
    : Math.round(scrollProgress * 100);

  // 切换翻页模式时保持本章内相对位置
  const lastFractionRef = useRef(0);
  const modeRef = useRef(settings.pageTurn);
  useEffect(() => {
    lastFractionRef.current = paged
      ? viewCount > 1
        ? viewIdx / (viewCount - 1)
        : 0
      : scrollProgress;
  }, [paged, viewIdx, viewCount, scrollProgress]);

  useEffect(() => {
    if (modeRef.current === settings.pageTurn) return;
    const toPaged = settings.pageTurn !== "scroll";
    modeRef.current = settings.pageTurn;
    const fraction = lastFractionRef.current;
    const timer = window.setTimeout(() => {
      if (toPaged) {
        const targetView = Math.round(fraction * Math.max(0, Math.ceil(pageCount / colsPerView) - 1));
        setPageIdx(targetView * colsPerView);
      } else {
        const el = scrollRef.current;
        if (el) el.scrollTop = fraction * Math.max(0, el.scrollHeight - el.clientHeight);
      }
    }, 80);
    return () => window.clearTimeout(timer);
  }, [settings.pageTurn, pageCount, colsPerView]);

  const seekChapter = (pct: number) => {
    const clamped = Math.max(0, Math.min(100, pct));
    if (paged) {
      const views = Math.max(1, Math.ceil(pageCount / colsPerView));
      const targetView = views > 1 ? Math.round((clamped / 100) * (views - 1)) : 0;
      setPageIdx(targetView * colsPerView);
      return;
    }
    const el = scrollRef.current;
    if (!el) return;
    const max = el.scrollHeight - el.clientHeight;
    el.scrollTop = (clamped / 100) * Math.max(0, max);
  };

  // ---------- 朗读：分段 → 合成 → 播放 → 对齐翻页 ----------
  const hasNextRef = useRef(hasNext);
  hasNextRef.current = hasNext;
  const goRelativeRef = useRef(goRelative);
  goRelativeRef.current = goRelative;

  const locatePara = useCallback((i: number) => {
    return pagerRef.current?.querySelector<HTMLElement>(`[data-para="${i}"]`) ?? null;
  }, []);

  // 当前视口第一段的段号：从这一页/这一屏开始读，而不是每次都跳回章首
  const firstVisiblePara = useCallback(() => {
    const pager = pagerRef.current;
    const nodes = pager ? Array.from(pager.querySelectorAll<HTMLElement>("[data-para]")) : [];
    if (nodes.length === 0) return 0;
    if (paged && pager) {
      const pr = pager.getBoundingClientRect();
      const edge = pageIdx * stride - 2;
      for (const n of nodes) {
        if (n.getBoundingClientRect().left - pr.left >= edge) {
          return Number(n.dataset.para ?? 0);
        }
      }
      return 0;
    }
    const sc = scrollRef.current;
    if (!sc) return 0;
    const top = sc.getBoundingClientRect().top + 4;
    for (const n of nodes) {
      if (n.getBoundingClientRect().bottom > top) return Number(n.dataset.para ?? 0);
    }
    return 0;
  }, [paged, pageIdx, stride]);

  // 把某一段翻/滚进视野。分页模式下按段落左边缘落在第几栏来算页码。
  const revealPara = useCallback(
    (i: number) => {
      const el = locatePara(i);
      if (!el) return;
      if (paged) {
        const pager = pagerRef.current;
        if (!pager) return;
        const pr = pager.getBoundingClientRect();
        // pager 与段落都被同一个 transform 平移到当前页，差值就是内容坐标系里的 x
        const col = Math.round((el.getBoundingClientRect().left - pr.left) / stride);
        const clamped = Math.max(0, Math.min(pageCount - 1, col));
        const target = clamped - (clamped % colsPerView);
        setPageIdx((cur) => (cur === target ? cur : target));
        return;
      }
      const sc = scrollRef.current;
      if (!sc) return;
      const r = el.getBoundingClientRect();
      const sr = sc.getBoundingClientRect();
      if (r.top >= sr.top - 2 && r.bottom <= sr.bottom) return;
      sc.scrollTo({ top: sc.scrollTop + (r.top - sr.top) - 12, behavior: "smooth" });
    },
    [paged, stride, pageCount, colsPerView, locatePara],
  );

  const ensurePlayer = useCallback(() => {
    // 每次都从 store 取最新配置：刚在弹窗里选完模型时组件还没重渲染
    const s = useAppStore.getState().settings;
    const cfg = {
      provider: s.ttsProvider,
      voice: s.ttsVoice,
      speed: s.ttsSpeed ?? 1,
      pitch: s.ttsPitch ?? 1,
      apiKey: s.ttsMimoKey,
      style: s.ttsStyle,
      params: s.ttsModelParams?.[s.ttsProvider],
    };
    let p = playerRef.current;
    // 已有播放器但朗读方式换了（比如本地 Hojo ↔ Android 系统 TTS）：接口不同，必须重建
    if (p && (s.ttsProvider === "system") !== p.isSystem) {
      p.stop();
      playerRef.current = null;
      p = null;
    }
    if (!p) {
      p = createTtsPlayer(cfg);
      p.onIndex = (item) => {
        setSpeakPara(item.para);
        revealPara(item.para);
      };
      p.onState = (s) => setTtsPhase(s);
      p.onError = (msg) => {
        toast.error("朗读中断", msg);
        setTtsOn(false);
        setTtsPhase("idle");
      };
      p.onEnd = () => {
        setTtsPhase("idle");
        if (hasNextRef.current) {
          // 本章读完直接接下一章：换章后由「换章续读」effect 起播
          goRelativeRef.current(1);
        } else {
          toast.info("已读完最后一章");
          setTtsOn(false);
          setSpeakPara(-1);
        }
      };
      // 本章快读完时提前合成下一章开头，翻过去能立刻出声
      p.onNearEnd = () => warmNextChapterRef.current?.();
      playerRef.current = p;
    } else {
      p.setConfig(cfg);
    }
    return p;
  }, [revealPara]);

  const startSpeak = useCallback(
    (fromPara?: number) => {
      if (!useAppStore.getState().settings.ttsProvider) {
        setTtsSetupOpen(true);
        return;
      }
      autoNextRef.current = null;
      speakChapterRef.current = currentIdxRef.current;
      const items = buildSpeakItems(paragraphs, { fromPara: fromPara ?? firstVisiblePara() });
      if (items.length === 0) {
        toast.info("本章没有可朗读的正文");
        return;
      }
      if (!hintedLoadRef.current) {
        hintedLoadRef.current = true;
        toast.info("开始朗读", "本地模型首次加载要十几秒，之后这句接一句就快了");
      }
      setTtsOn(true);
      ensurePlayer().start(items, 0);
    },
    [paragraphs, firstVisiblePara, ensurePlayer],
  );

  const stopSpeak = useCallback(() => {
    playerRef.current?.stop();
    autoNextRef.current = null;
    speakChapterRef.current = null;
    setTtsOn(false);
    setTtsPhase("idle");
    setSpeakPara(-1);
  }, []);

  // 提前合成下一章开头（读到本章倒数第二段时触发一次），翻章时就不用再等
  const warmNextChapter = useCallback(() => {
    if (!bookId) return;
    const nextIdx = currentIdxRef.current + 1;
    if (nextIdx >= chaptersRef.current.length) return;
    if (warmChapterRef.current === nextIdx) return;
    const p = playerRef.current;
    if (!p) return;
    warmChapterRef.current = nextIdx;
    void (async () => {
      try {
        const res = await api.getChapterContent(bookId, nextIdx, false);
        const paras =
          res.paragraphs && res.paragraphs.length > 0
            ? res.paragraphs
            : (res.content ?? "")
                .split(/\n+/)
                .map((s) => s.trim())
                .filter(Boolean);
        const texts = buildSpeakItems(paras)
          .slice(0, 3)
          .map((it) => it.text);
        if (texts.length > 0) await p.warm(texts);
      } catch {
        // 预取失败就允许下次再试，不影响当前朗读
        warmChapterRef.current = null;
      }
    })();
  }, [bookId]);
  warmNextChapterRef.current = warmNextChapter;

  const toggleSpeak = useCallback(() => {
    if (!ttsOn || ttsPhase === "idle") {
      startSpeak();
      return;
    }
    if (ttsPhase === "paused") playerRef.current?.resume();
    else playerRef.current?.pause();
  }, [ttsOn, ttsPhase, startSpeak]);

  // 从书架「听书」/ 详情页进入（?tts=1）：正文就绪后自动开始朗读
  const autoTtsParam = searchParams.get("tts") === "1";
  const autoTtsFiredRef = useRef(false);
  useEffect(() => {
    if (!autoTtsParam || autoTtsFiredRef.current) return;
    if (!booted || contentLoading || !content || paragraphs.length === 0) return;
    autoTtsFiredRef.current = true;
    startSpeak(0);
  }, [autoTtsParam, booted, contentLoading, content, paragraphs, startSpeak]);

  // 自动跨章续读由下面的「换章续读」统一处理，这里不再单独起播

  // 换章（手动翻章或朗读接下一章）不打断朗读：新章内容到位后直接接着念。
  // 上一章快读完时已经 warm 过新章开头，所以这里通常秒起播。
  useEffect(() => {
    if (!ttsOn) return;
    if (contentLoading || !content) return;
    if (speakChapterRef.current === currentIdx) return;
    speakChapterRef.current = currentIdx;
    const items = buildSpeakItems(paragraphs);
    if (items.length === 0) {
      setTtsOn(false);
      setTtsPhase("idle");
      return;
    }
    setTtsOn(true);
    ensurePlayer().start(items, 0);
  }, [content, contentLoading, currentIdx, paragraphs, ttsOn, ensurePlayer]);

  // 朗读期间通知原生保持 WebView 运行 + WakeLock，切后台/熄屏后当前段播完还能继续下一段
  const keepAliveAllowed = useAppStore((s) => s.settings.ttsKeepAlive ?? true);
  useEffect(() => {
    setTtsKeepAlive(isAndroid() && ttsOn && keepAliveAllowed);
    return () => {
      setTtsKeepAlive(false);
    };
  }, [ttsOn, keepAliveAllowed]);

  // 朗读「准备中」计时：模型首次加载可能要几十秒，必须让用户看到时间在走
  const [ttsBusySec, setTtsBusySec] = useState(0);
  useEffect(() => {
    if (ttsPhase !== "buffering") {
      setTtsBusySec(0);
      return;
    }
    const t0 = Date.now();
    setTtsBusySec(0);
    const id = window.setInterval(() => setTtsBusySec(Math.floor((Date.now() - t0) / 1000)), 1000);
    return () => window.clearInterval(id);
  }, [ttsPhase]);

  // 耗电：阅读页在场就开窗采样，朗读窗口与纯阅读窗口分别累计到 settings
  useEffect(() => {
    const s = useAppStore.getState().settings;
    const meter = createPowerMeter({
      initial: {
        readMwh: s.readPowerMwh ?? 0,
        readSecs: s.readPowerSecs ?? 0,
        ttsMwh: s.ttsPowerMwh ?? 0,
        ttsSecs: s.ttsPowerSecs ?? 0,
      },
      flush: (b) => {
        useAppStore.getState().updateSettingsLocal({
          readPowerMwh: b.readMwh,
          readPowerSecs: b.readSecs,
          ttsPowerMwh: b.ttsMwh,
          ttsPowerSecs: b.ttsSecs,
          powerUpdatedAt: Date.now(),
        });
        void useAppStore.getState().persistSettings().catch(() => {});
      },
    });
    meterRef.current = meter;
    meter.start();
    return () => {
      meter.stop();
      meterRef.current = null;
    };
  }, []);

  useEffect(() => {
    meterRef.current?.setMode(ttsOn ? "tts" : "read");
  }, [ttsOn]);

  useEffect(() => {
    return () => {
      playerRef.current?.stop();
      playerRef.current = null;
    };
  }, []);

  // 九宫格：正中格切换工具栏，其余八格点击向后翻一页
  const handleTap = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest("button, a, input, textarea, select, [role='slider']")) return;
    // 刚结束一次滑动手势，忽略浏览器可能补发的 click
    if (Date.now() - suppressTapRef.current < 400) return;
    const el = viewportRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;
    const col = Math.floor(((e.clientX - rect.left) / rect.width) * 3);
    const row = Math.floor(((e.clientY - rect.top) / rect.height) * 3);
    if (col === 1 && row === 1) {
      setBarsVisible((v) => !v);
      return;
    }
    if (contentLoading || contentError) return;
    advancePage(1);
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (tocOpen || settingsOpen) return;
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        advancePage(-1);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        advancePage(1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [advancePage, tocOpen, settingsOpen]);

  const readerThemeClass =
    settings.readerTheme === "paper"
      ? "reader-paper"
      : settings.readerTheme === "sepia"
        ? "reader-sepia"
        : settings.readerTheme === "green"
          ? "reader-green"
          : "reader-night";

  if (!booted) {
    return (
      <div className={`reader-shell ${readerThemeClass} flex h-full flex-col`}>
        <div className="flex h-14 items-center gap-3 border-b border-[var(--rd-line)] px-4">
          <Skeleton className="h-8 w-8 rounded-xl" />
          <div className="flex-1 space-y-1.5">
            <Skeleton className="h-3.5 w-40 rounded-md" />
            <Skeleton className="h-2.5 w-24 rounded-md" />
          </div>
        </div>
        <div className="mx-auto w-full max-w-[760px] flex-1 space-y-3.5 px-6 py-10">
          <Skeleton className="h-7 w-1/2 rounded-lg" />
          <Skeleton className="h-3 w-28 rounded-md" />
          <div className="pt-6">
            {Array.from({ length: 12 }).map((_, i) => (
              <Skeleton
                key={i}
                className="mb-3.5 h-4 rounded-md"
                // 模拟段落长短
              />
            ))}
          </div>
        </div>
      </div>
    );
  }

  if (fatal) {
    return (
      <div className={`reader-shell ${readerThemeClass} flex h-full flex-col overflow-hidden`}>
        <ReaderTopBar
          bookName={book?.name ?? "阅读"}
          chapterTitle=""
          onBack={() => navigate(bookId ? `/book/${bookId}` : "/")}
          onOpenToc={() => {}}
          onOpenSettings={() => {}}
          onReload={() => {}}
          disableTools
        />
        <div className="scroll-area flex-1 overflow-y-auto p-5 md:p-8">
          <div className="mx-auto max-w-xl">
            <EmptyState
              icon={<AlertCircle className="h-7 w-7" />}
              title="无法开始阅读"
              description={fatal}
              action={
                <>
                  <button
                    type="button"
                    onClick={() => navigate(bookId ? `/book/${bookId}` : "/")}
                    className="rounded-xl bg-[var(--rd-accent)] px-4 py-2 text-sm font-medium text-white"
                  >
                    返回书籍详情
                  </button>
                  <button
                    type="button"
                    onClick={() => navigate("/")}
                    className="rounded-xl border border-[var(--rd-line)] px-4 py-2 text-sm font-medium"
                  >
                    返回书架
                  </button>
                </>
              }
            />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={`reader-shell ${readerThemeClass} relative h-full overflow-hidden`}>
      <motion.div
        className={`absolute inset-x-0 top-0 z-40 ${barsVisible ? "pointer-events-auto" : "pointer-events-none"}`}
        initial={false}
        animate={{ y: barsVisible ? 0 : "-108%" }}
        transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
      >
        <ReaderTopBar
          bookName={book?.name ?? "阅读"}
          chapterTitle={currentChapter?.title ?? ""}
          onBack={() => navigate(bookId ? `/book/${bookId}` : "/")}
          onOpenToc={() => setTocOpen(true)}
          onOpenSettings={() => setSettingsOpen(true)}
          onReload={() => reloadChapter(true)}
          loading={contentLoading}
        />
      </motion.div>

      <div
        ref={viewportRef}
        className="absolute inset-0 select-none"
        style={{ touchAction: paged ? "none" : "pan-y" }}
        onClick={handleTap}
        onTouchStart={(e) => {
          const t = e.touches[0];
          if (t) {
            touchStartRef.current = { x: t.clientX, y: t.clientY };
            touchMovedRef.current = false;
          }
        }}
        onTouchMove={(e) => {
          const start = touchStartRef.current;
          const t = e.touches[0];
          if (!start || !t || touchMovedRef.current) return;
          if (Math.abs(t.clientX - start.x) > 10 || Math.abs(t.clientY - start.y) > 10) {
            touchMovedRef.current = true;
          }
        }}
        onTouchCancel={() => {
          touchStartRef.current = null;
          touchMovedRef.current = false;
        }}
        onTouchEnd={(e) => {
          const start = touchStartRef.current;
          const moved = touchMovedRef.current;
          touchStartRef.current = null;
          touchMovedRef.current = false;
          if (!start) return;
          if (!moved) return; // 纯点击交给 onClick 处理
          const t = e.changedTouches[0];
          if (!t) return;
          const dx = t.clientX - start.x;
          const dy = t.clientY - start.y;
          // 无论是否判定成翻页手势，只要手指移动过就挡掉随后可能补发的 click
          suppressTapRef.current = Date.now();
          if (contentLoading) return;
          // 向左滑（dx < 0）向前翻一页，向右滑（dx > 0）向后翻一页
          if (Math.abs(dx) > Math.abs(dy) * 1.5 && Math.abs(dx) > 44) {
            advancePage(dx < 0 ? 1 : -1);
          }
        }}
      >
        <div
          className={paged ? "absolute inset-0 overflow-hidden" : "h-full"}
          style={paged ? { perspective: "1600px" } : undefined}
        >
          {paged && (
            <div className="pointer-events-none absolute inset-0 z-0" aria-hidden>
              <div
                className={`reader-paper-surface ${paperTextureClass}`}
                style={{
                  left: `${paperLeft}px`,
                  top: `${padYTop - paperPadY}px`,
                  width: `${paperW}px`,
                  height: `${pageH + paperPadY * 2}px`,
                }}
              >
                <div className="reader-paper-texture" />
                <div className="reader-vignette" />
                {settings.bookEdges && (
                  <>
                    <BookEdge side="left" width={edgeW} />
                    <BookEdge side="right" width={edgeW} />
                  </>
                )}
                {spread && (
                  <div
                    className="reader-spine"
                    style={{
                      left: `${edgeW + innerPadX + singleW + columnGap / 2 - 22}px`,
                      width: "44px",
                    }}
                  />
                )}
              </div>
            </div>
          )}
          <main
            ref={scrollRef}
            className={
              paged
                ? "relative z-10 h-full overflow-hidden"
                : "scroll-area relative h-full overflow-y-auto"
            }
            onScroll={
              paged
                ? undefined
                : () => {
                    const el = scrollRef.current;
                    if (!el) return;
                    const max = el.scrollHeight - el.clientHeight;
                    const pct = max > 0 ? el.scrollTop / max : 0;
                    setScrollProgress(pct);
                    scrollProgressRef.current = pct;
                    if (!bookId || !progressReadyRef.current || currentIdxRef.current < 0) return;
                    if (progressTimerRef.current) window.clearTimeout(progressTimerRef.current);
                    const idx = currentIdxRef.current;
                    const title = currentTitleRef.current;
                    progressTimerRef.current = window.setTimeout(() => {
                      progressTimerRef.current = null;
                      void api.updateReadingProgress(bookId, idx, title, 0, pct).catch(() => {});
                    }, 320);
                  }
            }
          >
            <div
              className={paged ? "absolute z-10 overflow-hidden" : "contents"}
              style={
                paged
                  ? {
                      left: `${offsetLeft}px`,
                      top: `${padYTop}px`,
                      width: `${contentW}px`,
                      height: `${pageH}px`,
                    }
                  : undefined
              }
            >
            <article
              ref={pagerRef as React.RefObject<HTMLElement>}
              className={
                paged
                  ? "absolute overflow-visible"
                  : `reader-paper-sheet ${paperTextureClass} relative mx-auto my-4 w-[calc(100%-24px)] overflow-hidden px-6 py-9 md:my-6 md:px-10 md:py-12`
              }
              style={
                paged
                  ? {
                      left: "0px",
                      top: "0px",
                      width: `${contentW}px`,
                      height: `${pageH}px`,
                      columnWidth: `${singleW}px`,
                      columnGap: `${columnGap}px`,
                      columnFill: "auto" as const,
                      ...typographyStyle,
                      ...readerArticleVars,
                      willChange: "transform",
                      transform: "translate3d(0, 0, 0)",
                      backfaceVisibility: "hidden",
                    }
                  : {
                      maxWidth: `${settings.pageWidth + 80}px`,
                      ...typographyStyle,
                      ...readerArticleVars,
                    }
              }
            >
              {!paged && <div className="reader-paper-texture" aria-hidden />}
          {contentLoading || !content ? (
            contentLoading ? (
              <div>
                <div className="mb-3 flex items-center gap-3">
                  <div className="grid h-10 w-10 place-items-center rounded-xl bg-[rgb(var(--rd-accent-rgb)_/_0.14)] text-[var(--rd-accent)]">
                    <Loader2 className="h-5 w-5 animate-spin" />
                  </div>
                  <div>
                    <p className="text-sm font-medium">正在加载正文…</p>
                    <p className="mt-0.5 text-xs tabular-nums text-[var(--rd-muted)]">
                      已用时 {contentElapsed.toFixed(1)} s
                    </p>
                  </div>
                </div>
                <h1 className="mt-6 text-[1.5em] font-semibold leading-snug">
                  {currentChapter?.title ?? "加载中"}
                </h1>
                <p className="mt-2 text-xs text-[var(--rd-muted)]">
                  首次加载需要完成站点浏览器校验，通常需要几秒；成功后会自动缓存。
                </p>
                <div className="reader-article mt-8 space-y-3.5 opacity-70">
                  {Array.from({ length: 10 }).map((_, i) => (
                    <Skeleton
                      key={i}
                      className={`h-[1em] rounded-md ${i % 4 === 3 ? "w-3/5" : i % 3 === 0 ? "w-[92%]" : "w-full"}`}
                    />
                  ))}
                </div>
              </div>
            ) : contentError ? (
              <ChapterErrorPanel
                chapterTitle={currentChapter?.title}
                error={contentError}
                hasPrev={hasPrev}
                hasNext={hasNext}
                onReload={() => reloadChapter(false)}
                onForceReload={() => reloadChapter(true)}
                onPrev={() => goRelative(-1)}
                onNext={() => goRelative(1)}
              />
            ) : (
              <div className="py-6">
                <h1 className="text-[1.5em] font-semibold leading-snug">
                  {currentChapter?.title ?? "章节"}
                </h1>
              </div>
            )
          ) : (
            <motion.div
              key={`${content.idx}-${content.cached ? "c" : "n"}`}
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.35, ease: [0.2, 0.8, 0.2, 1] }}
            >
              <header className="mb-8 border-b border-[var(--rd-line)] pb-6 md:mb-10">
                <h1 className="text-[1.55em] font-semibold leading-snug tracking-tight">
                  {content.title || currentChapter?.title || `第 ${currentIdx + 1} 章`}
                </h1>
                <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-[0.7em] text-[var(--rd-muted)]">
                  <span>
                    第 {currentIdx + 1} / {chapters.length} 章
                  </span>
                  <span>·</span>
                  <span>{paragraphs.length} 段</span>
                  <span>·</span>
                  <span>
                    {content.cached ? "本地缓存" : `首次解析 ${formatMs(content.ms)}`}
                  </span>
                  {content.cached && content.ms > 0 && (
                    <>
                      <span>·</span>
                      <span>缓存耗时 {formatMs(content.ms)}</span>
                    </>
                  )}
                </div>
              </header>

              <div className="reader-article">
                {paragraphs.length > 0 ? (
                  paragraphs.map((p, i) => (
                    <p
                      key={i}
                      data-para={i}
                      className={
                        settings.ttsHighlight && i === speakPara ? "tts-speaking" : undefined
                      }
                    >
                      {p}
                    </p>
                  ))
                ) : (
                  <p className="text-[var(--rd-muted)]">本章没有可显示的正文内容。</p>
                )}
              </div>

              {!paged && (
                <footer className="mt-12 border-t border-[var(--rd-line)] pt-7">
                  <div className="flex items-center justify-between gap-3">
                    <button
                      type="button"
                      disabled={!hasPrev}
                      onClick={() => goRelative(-1)}
                      className="inline-flex h-11 flex-1 items-center justify-center gap-1.5 rounded-2xl border border-[var(--rd-line)] bg-[var(--rd-surface)] px-4 text-sm font-medium transition-colors hover:border-[var(--rd-accent)] disabled:pointer-events-none disabled:opacity-35"
                    >
                      <ChevronLeft className="h-4 w-4" />
                      上一章
                    </button>
                    <button
                      type="button"
                      disabled={!hasNext}
                      onClick={() => goRelative(1)}
                      className="inline-flex h-11 flex-1 items-center justify-center gap-1.5 rounded-2xl bg-[var(--rd-accent)] px-4 text-sm font-medium text-white transition-opacity hover:opacity-90 disabled:pointer-events-none disabled:opacity-35"
                    >
                      下一章
                      <ChevronRight className="h-4 w-4" />
                    </button>
                  </div>
                  <p className="mt-4 text-center text-[0.7em] text-[var(--rd-muted)]">
                    {hasNext ? "点屏幕正中显示工具栏 · 点其他位置或左滑翻下一页" : "已是最后一章"}
                  </p>
                </footer>
              )}
            </motion.div>
          )}
        </article>
            </div>
          </main>
        </div>
      </div>

      <motion.div
        className={`absolute inset-x-0 bottom-0 z-40 ${barsVisible ? "pointer-events-auto" : "pointer-events-none"}`}
        initial={false}
        animate={{ y: barsVisible ? 0 : "118%" }}
        transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
      >
        <ReaderBottomBar
          pct={chapterPct}
          onSeek={seekChapter}
          paged={paged}
          pageLabel={pageLabel}
          chapterIdx={currentIdx}
          chapterTotal={chapters.length}
          hasPrev={hasPrev}
          hasNext={hasNext}
          loading={contentLoading}
          onPrev={() => goRelative(-1)}
          onNext={() => goRelative(1)}
          onOpenToc={() => setTocOpen(true)}
          ttsOn={ttsOn}
          ttsPhase={ttsPhase}
          onToggleTts={toggleSpeak}
          onStopTts={stopSpeak}
          onOpenTtsSetup={() => setTtsSetupOpen(true)}
          ttsBusySec={ttsBusySec}
        />
      </motion.div>

      <TocDrawer
        open={tocOpen}
        onClose={() => setTocOpen(false)}
        bookName={book?.name ?? ""}
        chapters={chapters}
        currentIdx={currentIdx}
        onSelect={selectChapter}
      />

      <ReaderSettingsPage
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        settings={settings}
        themeClass={readerThemeClass}
        onPatch={patchSettings}
        onReload={() => reloadChapter(true)}
        pageWidthMatters={pageWidthMatters}
      />

      <TtsSetupDialog
        open={ttsSetupOpen}
        onOpenChange={setTtsSetupOpen}
        onReady={() => startSpeak()}
      />
    </div>
  );
}

function ChapterErrorPanel({
  chapterTitle,
  error,
  hasPrev,
  hasNext,
  onReload,
  onForceReload,
  onPrev,
  onNext,
}: {
  chapterTitle?: string;
  error: string;
  hasPrev: boolean;
  hasNext: boolean;
  onReload: () => void;
  onForceReload: () => void;
  onPrev: () => void;
  onNext: () => void;
}) {
  return (
    <div className="mx-auto max-w-xl py-6">
      <div className="rounded-2xl border border-[rgb(var(--rd-accent-rgb)_/_0.35)] bg-[var(--rd-surface)] p-5 md:p-6">
        <div className="flex items-start gap-3">
          <div className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-[rgb(var(--rd-accent-rgb)_/_0.14)] text-[var(--rd-accent)]">
            <AlertCircle className="h-5 w-5" />
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="text-base font-semibold">本章正文加载失败</h2>
            {chapterTitle && <p className="mt-1 text-xs text-[var(--rd-muted)]">{chapterTitle}</p>}
            <p className="mt-3 whitespace-pre-wrap break-words rounded-xl bg-[rgb(var(--rd-ink-rgb)_/_0.05)] p-3 text-xs leading-relaxed opacity-85">
              {error}
            </p>
            <div className="mt-4 flex flex-wrap gap-2">
              <button
                type="button"
                onClick={onReload}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--rd-accent)] px-3.5 py-2 text-xs font-medium text-white transition-opacity hover:opacity-90"
              >
                <RotateCw className="h-3.5 w-3.5" />
                重新加载
              </button>
              <button
                type="button"
                onClick={onForceReload}
                className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--rd-line)] px-3.5 py-2 text-xs font-medium transition-colors hover:bg-[rgb(var(--rd-ink-rgb)_/_0.06)]"
              >
                忽略缓存重试
              </button>
              {hasPrev && (
                <button
                  type="button"
                  onClick={onPrev}
                  className="inline-flex items-center gap-1 rounded-xl px-3 py-2 text-xs font-medium opacity-75 hover:opacity-100"
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                  上一章
                </button>
              )}
              {hasNext && (
                <button
                  type="button"
                  onClick={onNext}
                  className="inline-flex items-center gap-1 rounded-xl px-3 py-2 text-xs font-medium opacity-75 hover:opacity-100"
                >
                  下一章
                  <ChevronRight className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function iconButtonClass(disabled?: boolean) {
  return `grid h-9 w-9 shrink-0 place-items-center rounded-xl text-[var(--rd-ink)] transition-colors hover:bg-[rgb(var(--rd-ink-rgb)_/_0.08)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--rd-accent)] ${
    disabled ? "pointer-events-none opacity-35" : ""
  }`;
}

function ReaderBottomBar({
  pct,
  onSeek,
  paged,
  pageLabel,
  chapterIdx,
  chapterTotal,
  hasPrev,
  hasNext,
  loading,
  onPrev,
  onNext,
  onOpenToc,
  ttsOn,
  ttsPhase,
  onToggleTts,
  onStopTts,
  onOpenTtsSetup,
  ttsBusySec = 0,
}: {
  pct: number;
  onSeek: (pct: number) => void;
  paged: boolean;
  pageLabel: string;
  chapterIdx: number;
  chapterTotal: number;
  hasPrev: boolean;
  hasNext: boolean;
  loading: boolean;
  onPrev: () => void;
  onNext: () => void;
  onOpenToc: () => void;
  ttsOn: boolean;
  ttsPhase: "idle" | "buffering" | "playing" | "paused";
  onToggleTts: () => void;
  onStopTts: () => void;
  onOpenTtsSetup: () => void;
  ttsBusySec?: number;
}) {
  const navClass =
    "inline-flex h-9 shrink-0 items-center gap-1 rounded-xl px-2.5 text-xs font-medium text-[var(--rd-ink)] transition-colors hover:bg-[rgb(var(--rd-ink-rgb)_/_0.08)] disabled:pointer-events-none disabled:opacity-35";
  return (
    <div className="border-t border-[var(--rd-line)] bg-[var(--rd-surface)] px-3 pb-[max(10px,env(safe-area-inset-bottom))] pt-2.5 backdrop-blur-xl">
      <div className="flex items-center gap-2">
        <button type="button" disabled={!hasPrev || loading} onClick={onPrev} className={navClass}>
          <ChevronLeft className="h-4 w-4" />
          上一章
        </button>
        <div className="min-w-0 flex-1">
          <div className="mb-0.5 flex items-center justify-between text-[10px] tabular-nums text-[var(--rd-muted)]">
            <span>{paged ? pageLabel : "本章进度"}</span>
            <span>{pct}%</span>
          </div>
          <Slider
            min={0}
            max={100}
            step={1}
            value={[pct]}
            onValueChange={(v) => v[0] !== undefined && onSeek(v[0])}
          />
        </div>
        <button type="button" disabled={!hasNext || loading} onClick={onNext} className={navClass}>
          下一章
          <ChevronRight className="h-4 w-4" />
        </button>
      </div>
      <div className="mt-1.5 flex min-w-0 items-center gap-1 px-0.5">
        <button
          type="button"
          onClick={onOpenToc}
          className="inline-flex h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded-lg px-1.5 text-[11px] font-medium text-[var(--rd-muted)] transition-colors hover:text-[var(--rd-ink)]"
        >
          <List className="h-3.5 w-3.5 shrink-0" />
          目录
        </button>

        {/* 中部：朗读控制（不换行，窄屏只压缩文字不挤乱图标） */}
        <div className="flex min-w-0 flex-1 items-center justify-center gap-0.5">
          <button
            type="button"
            onClick={onToggleTts}
            disabled={loading}
            aria-label={ttsOn ? (ttsPhase === "paused" ? "继续朗读" : "暂停朗读") : "朗读本页"}
            className={`inline-flex h-8 min-w-0 shrink items-center justify-center gap-1 whitespace-nowrap rounded-xl px-2.5 text-[12px] font-medium transition-colors disabled:pointer-events-none disabled:opacity-40 ${
              ttsOn
                ? "bg-[rgb(var(--rd-accent-rgb)_/_0.16)] text-[var(--rd-accent)]"
                : "border border-[var(--rd-line)] text-[var(--rd-ink)] hover:border-[var(--rd-accent)]/60"
            }`}
          >
            {ttsPhase === "buffering" ? (
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
            ) : ttsOn && ttsPhase === "playing" ? (
              <Pause className="h-3.5 w-3.5 shrink-0" />
            ) : ttsOn && ttsPhase === "paused" ? (
              <Play className="h-3.5 w-3.5 shrink-0" />
            ) : (
              <Volume2 className="h-3.5 w-3.5 shrink-0" />
            )}
            <span className="truncate">
              {!ttsOn
                ? "朗读"
                : ttsPhase === "paused"
                  ? "继续"
                  : ttsPhase === "buffering"
                    ? ttsBusySec > 0
                      ? `准备中 ${ttsBusySec}s`
                      : "准备中"
                    : "暂停"}
            </span>
          </button>
          {/* 朗读配置按钮常驻：未开始朗读时也能直接打开朗读方式/模型配置 */}
          <button
            type="button"
            onClick={onOpenTtsSetup}
            aria-label="朗读设置"
            className="grid h-8 w-8 shrink-0 place-items-center rounded-xl text-[var(--rd-muted)] transition-colors hover:bg-[rgb(var(--rd-ink-rgb)_/_0.08)] hover:text-[var(--rd-ink)]"
          >
            <Settings2 className="h-3.5 w-3.5" />
          </button>
          {ttsOn && (
            <button
              type="button"
              onClick={onStopTts}
              aria-label="停止朗读"
              className="grid h-8 w-8 shrink-0 place-items-center rounded-xl text-[var(--rd-muted)] transition-colors hover:bg-[rgb(var(--rd-ink-rgb)_/_0.08)] hover:text-[var(--rd-ink)]"
            >
              <Square className="h-3 w-3" />
            </button>
          )}
        </div>

        <span className="shrink-0 whitespace-nowrap text-[11px] tabular-nums text-[var(--rd-muted)]">
          第 {chapterIdx + 1}/{chapterTotal} 章
        </span>
      </div>
    </div>
  );
}

function ReaderTopBar({
  bookName,
  chapterTitle,
  onBack,
  onOpenToc,
  onOpenSettings,
  onReload,
  loading,
  disableTools,
}: {
  bookName: string;
  chapterTitle: string;
  onBack: () => void;
  onOpenToc: () => void;
  onOpenSettings: () => void;
  onReload: () => void;
  loading?: boolean;
  disableTools?: boolean;
}) {
  return (
    <header className="z-30 flex h-14 shrink-0 items-center gap-1.5 border-b border-[var(--rd-line)] bg-[var(--rd-surface)] px-2.5 pt-[env(safe-area-inset-top)] backdrop-blur-xl md:px-4">
      <button type="button" aria-label="返回书籍详情" title="返回书籍详情" className={iconButtonClass()} onClick={onBack}>
        <ArrowLeft className="h-4.5 w-4.5" />
      </button>
      <div className="min-w-0 flex-1 px-1">
        <p className="truncate text-sm font-medium leading-tight">{bookName}</p>
        {chapterTitle && (
          <p className="mt-0.5 truncate text-[11px] leading-tight text-[var(--rd-muted)]">
            {chapterTitle}
          </p>
        )}
      </div>
      <button
        type="button"
        aria-label="重新加载当前章节"
        title="重新加载当前章节（忽略缓存）"
        className={iconButtonClass(disableTools || loading)}
        onClick={onReload}
        disabled={disableTools || loading}
      >
        <RotateCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
      </button>
      <button
        type="button"
        aria-label="目录"
        title="目录"
        className={iconButtonClass(disableTools)}
        onClick={onOpenToc}
        disabled={disableTools}
      >
        <ListTree className="h-4 w-4" />
      </button>
      <button
        type="button"
        aria-label="阅读设置"
        title="阅读设置"
        className={iconButtonClass(disableTools)}
        onClick={onOpenSettings}
        disabled={disableTools}
      >
        <Settings2 className="h-4 w-4" />
      </button>
    </header>
  );
}

function ReaderDrawer({
  open,
  onClose,
  title,
  subtitle,
  children,
  widthClass = "w-[min(90vw,400px)]",
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  children: React.ReactNode;
  widthClass?: string;
}) {
  return (
    <AnimatePresence>
      {open && (
        <motion.div
          className="fixed inset-0 z-50 flex justify-end"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.2 }}
        >
          <div
            className="absolute inset-0 bg-black/45 backdrop-blur-[2px]"
            onClick={onClose}
            aria-hidden
          />
          <motion.aside
            initial={{ x: "100%" }}
            animate={{ x: 0 }}
            exit={{ x: "100%" }}
            transition={{ type: "spring", stiffness: 380, damping: 36 }}
            className={`relative flex h-full ${widthClass} flex-col border-l border-[var(--rd-line)] bg-[var(--rd-bg)] text-[var(--rd-ink)] shadow-[-24px_0_60px_-30px_rgba(0,0,0,0.6)]`}
          >
            <div className="flex h-14 shrink-0 items-center justify-between gap-3 border-b border-[var(--rd-line)] px-4">
              <div className="min-w-0">
                <p className="truncate text-sm font-semibold">{title}</p>
                {subtitle && (
                  <p className="mt-0.5 truncate text-[11px] text-[var(--rd-muted)]">{subtitle}</p>
                )}
              </div>
              <button
                type="button"
                aria-label="关闭"
                onClick={onClose}
                className={iconButtonClass()}
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            {children}
          </motion.aside>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

function TocDrawer({
  open,
  onClose,
  bookName,
  chapters,
  currentIdx,
  onSelect,
}: {
  open: boolean;
  onClose: () => void;
  bookName: string;
  chapters: Chapter[];
  currentIdx: number;
  onSelect: (idx: number) => void;
}) {
  const [filter, setFilter] = useState("");
  const activeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) {
      setFilter("");
      return;
    }
    const raf = requestAnimationFrame(() => {
      activeRef.current?.scrollIntoView({ block: "center" });
    });
    return () => cancelAnimationFrame(raf);
  }, [open]);

  const kw = filter.trim().toLowerCase();
  const filtered = useMemo(() => {
    if (!kw) return chapters;
    return chapters.filter(
      (ch) => ch.title.toLowerCase().includes(kw) || String(ch.idx + 1) === kw,
    );
  }, [chapters, kw]);

  return (
    <ReaderDrawer
      open={open}
      onClose={onClose}
      title="目录"
      subtitle={`${bookName ? `${bookName} · ` : ""}共 ${chapters.length} 章`}
    >
      <div className="shrink-0 border-b border-[var(--rd-line)] p-3">
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--rd-muted)]" />
          <input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="搜索章节名或章节号"
            className="h-10 w-full rounded-xl border border-[var(--rd-line)] bg-[rgb(var(--rd-ink-rgb)_/_0.04)] pl-9 pr-8 text-sm outline-none transition-colors placeholder:text-[var(--rd-muted)] focus:border-[var(--rd-accent)]"
          />
          {filter && (
            <button
              type="button"
              aria-label="清空筛选"
              onClick={() => setFilter("")}
              className="absolute right-2.5 top-1/2 grid h-6 w-6 -translate-y-1/2 place-items-center rounded-full opacity-65 hover:opacity-100"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>
        <p className="mt-2 px-1 text-[11px] text-[var(--rd-muted)]">
          {kw ? `匹配 ${filtered.length} 章` : `当前阅读：第 ${currentIdx + 1} 章`}
        </p>
      </div>

      <div className="scroll-area flex-1 overflow-y-auto overscroll-contain">
        {filtered.length === 0 ? (
          <div className="px-4 py-12 text-center text-sm text-[var(--rd-muted)]">
            没有匹配“{filter}”的章节
          </div>
        ) : (
          filtered.map((ch) => {
            const active = ch.idx === currentIdx;
            return (
              <button
                key={ch.idx}
                ref={active ? activeRef : undefined}
                type="button"
                onClick={() => onSelect(ch.idx)}
                className={`relative flex w-full items-center gap-3 border-b border-[var(--rd-line)] px-4 py-3 text-left transition-colors ${
                  active
                    ? "bg-[rgb(var(--rd-accent-rgb)_/_0.14)]"
                    : "hover:bg-[rgb(var(--rd-ink-rgb)_/_0.05)]"
                }`}
              >
                {active && (
                  <span className="absolute left-0 top-1/2 h-6 w-[3px] -translate-y-1/2 rounded-r-full bg-[var(--rd-accent)]" />
                )}
                <span
                  className={`w-9 shrink-0 text-right text-[11px] tabular-nums ${
                    active ? "font-semibold text-[var(--rd-accent)]" : "text-[var(--rd-muted)]"
                  }`}
                >
                  {ch.idx + 1}
                </span>
                <span
                  className={`min-w-0 flex-1 line-clamp-2 text-[13px] leading-5 ${
                    active ? "font-medium text-[var(--rd-accent)]" : ""
                  }`}
                >
                  {ch.title}
                </span>
                {active && (
                  <span className="shrink-0 rounded-full bg-[var(--rd-accent)] px-2 py-0.5 text-[10px] font-medium leading-none text-white">
                    当前
                  </span>
                )}
              </button>
            );
          })
        )}
      </div>
    </ReaderDrawer>
  );
}

function BookEdge({ side, width }: { side: "left" | "right"; width: number }) {
  if (width <= 0) return null;
  const layerW = width / BOOK_EDGE_LAYERS;
  return (
    <div className={`reader-book-edge ${side}`} style={{ width }} aria-hidden>
      {Array.from({ length: BOOK_EDGE_LAYERS }, (_, idx) => {
        // 从最外层开始画，内层最后覆盖，形成纸页叠放的接缝
        const i = BOOK_EDGE_LAYERS - 1 - idx;
        return (
          <span
            key={i}
            className={`reader-edge-layer edge-layer-${i}`}
            style={{
              left: side === "left" ? width - (i + 1) * layerW : i * layerW,
              width: layerW,
              top: i * BOOK_EDGE_INSET,
              bottom: i * BOOK_EDGE_INSET,
            }}
          />
        );
      })}
    </div>
  );
}

function ReaderSettingsPage({
  open,
  onClose,
  settings,
  themeClass,
  onPatch,
  onReload,
  pageWidthMatters,
}: {
  open: boolean;
  onClose: () => void;
  settings: AppSettings;
  themeClass: string;
  onPatch: (patch: Partial<AppSettings>) => void;
  onReload: () => void;
  /** 版心宽度各档位在当前屏幕下是否真能产生差异；false 时整组隐藏 */
  pageWidthMatters: boolean;
}) {
  const [fontOpen, setFontOpen] = useState(false);
  // 状态栏开关只在 Android 端有意义，PC 上不显示这一组
  const android = useMemo(() => isAndroid(), []);
  // 页面一关就把字体库状态清掉，避免下次打开阅读设置时字体选择弹窗"自己冒出来"
  useEffect(() => {
    if (!open) setFontOpen(false);
  }, [open]);
  return (
    <>
    <AnimatePresence>
      {open && (
        /* 整页切换（占满阅读页区域、顶部不再被状态栏遮住），不再是右侧浮动抽屉 */
        <motion.div
          key="reader-settings-page"
          className="absolute inset-0 z-50 flex flex-col bg-[var(--rd-bg)] text-[var(--rd-ink)]"
          initial={{ x: "100%" }}
          animate={{ x: 0 }}
          exit={{ x: "100%" }}
          transition={{ duration: 0.26, ease: [0.22, 1, 0.36, 1] }}
        >
          <header className="flex h-14 shrink-0 items-center gap-1 border-b border-[var(--rd-line)] pl-2 pr-4">
            <button
              type="button"
              aria-label="返回阅读"
              onClick={onClose}
              className={iconButtonClass()}
            >
              <ArrowLeft className="h-5 w-5" />
            </button>
            <div className="min-w-0 flex-1">
              <p className="truncate text-[15px] font-semibold">阅读设置</p>
              <p className="mt-0.5 truncate text-[11px] text-[var(--rd-muted)]">字体、版心与主题</p>
            </div>
          </header>
          <div className="scroll-area flex-1 overflow-y-auto overscroll-contain">
            <div className="mx-auto w-full max-w-2xl space-y-7 px-4 pb-[max(28px,env(safe-area-inset-bottom))] pt-5 md:px-8">
        {/* 主题 */}
        <section>
          <p className="mb-3 text-xs font-semibold tracking-wide text-[var(--rd-muted)]">背景主题</p>
          <div className="grid grid-cols-4 gap-2">
            {themeOptions.map((opt) => {
              const active = settings.readerTheme === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => onPatch({ readerTheme: opt.value })}
                  className={`flex flex-col items-center gap-2 rounded-2xl border p-2.5 transition-all ${
                    active
                      ? "border-[var(--rd-accent)] bg-[rgb(var(--rd-accent-rgb)_/_0.12)]"
                      : "border-[var(--rd-line)] hover:border-[var(--rd-accent)]"
                  }`}
                >
                  <span
                    className="grid h-9 w-9 place-items-center rounded-full border border-[var(--rd-line)] text-[11px] font-semibold"
                    style={{
                      background: opt.swatch,
                      color: opt.value === "night" ? "#D8D4CA" : "#3A3228",
                    }}
                  >
                    Aa
                  </span>
                  <span className="text-[11px] font-medium">{opt.label}</span>
                </button>
              );
            })}
          </div>
        </section>

        {/* 字体 */}
        <section>
          <p className="mb-3 text-xs font-semibold tracking-wide text-[var(--rd-muted)]">阅读字体</p>
          <div className="grid grid-cols-3 gap-2">
            {fontOptions.map((opt) => {
              const active = settings.fontFamily === opt.value;
              const stack =
                opt.value === "serif" ? serifStack : opt.value === "sans" ? sansStack : kaiStack;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => onPatch({ fontFamily: opt.value })}
                  className={`flex flex-col items-center gap-1 rounded-2xl border py-3 transition-all ${
                    active
                      ? "border-[var(--rd-accent)] bg-[rgb(var(--rd-accent-rgb)_/_0.12)] text-[var(--rd-accent)]"
                      : "border-[var(--rd-line)] hover:border-[var(--rd-accent)]"
                  }`}
                >
                  <span className="text-xl leading-none" style={{ fontFamily: stack }}>
                    {opt.sample}
                  </span>
                  <span className="text-[11px] font-medium">{opt.label}</span>
                </button>
              );
            })}
          </div>
          {(() => {
            const customActive = isCustomFamily(settings.fontFamily);
            const currentId = customFontIdOf(settings.fontFamily);
            const currentName =
              settings.customFonts?.find((f) => f.id === currentId)?.name ?? "未选择";
            return (
              <button
                type="button"
                onClick={() => setFontOpen(true)}
                className={`mt-2 flex w-full items-center gap-3 rounded-2xl border px-3.5 py-2.5 text-left transition-all ${
                  customActive
                    ? "border-[var(--rd-accent)] bg-[rgb(var(--rd-accent-rgb)_/_0.12)] text-[var(--rd-accent)]"
                    : "border-dashed border-[var(--rd-line)] hover:border-[var(--rd-accent)]"
                }`}
              >
                <span
                  className="grid h-9 w-9 shrink-0 place-items-center rounded-xl border border-[var(--rd-line)] text-lg leading-none"
                  style={{
                    fontFamily: customActive
                      ? cssFamilyOf(settings.fontFamily, settings.customFonts)
                      : undefined,
                  }}
                >
                  书
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-[13px] font-medium">自定义字体</span>
                  <span className="block truncate text-[11px] text-[var(--rd-muted)]">
                    {customActive ? `当前：${currentName}` : "从本地导入 ttf / otf 字体文件"}
                  </span>
                </span>
                <span className="shrink-0 text-[11px] font-medium text-[var(--rd-accent)]">
                  {customActive ? "更换" : "选择"}
                </span>
              </button>
            );
          })()}
        </section>

        {/* 字号 */}
        <section>
          <div className="mb-2 flex items-center justify-between">
            <p className="text-xs font-semibold tracking-wide text-[var(--rd-muted)]">字号</p>
            <span className="text-xs font-medium tabular-nums">{settings.fontSize} px</span>
          </div>
          <div className="flex items-center gap-3">
            <button
              type="button"
              aria-label="减小字号"
              onClick={() => onPatch({ fontSize: Math.max(14, settings.fontSize - 1) })}
              className="grid h-9 w-9 shrink-0 place-items-center rounded-xl border border-[var(--rd-line)] transition-colors hover:border-[var(--rd-accent)]"
            >
              <Minus className="h-4 w-4" />
            </button>
            <div className="flex-1">
              <Slider
                min={14}
                max={28}
                step={1}
                value={[settings.fontSize]}
                onValueChange={(v) => v[0] !== undefined && onPatch({ fontSize: v[0] })}
              />
            </div>
            <button
              type="button"
              aria-label="增大字号"
              onClick={() => onPatch({ fontSize: Math.min(28, settings.fontSize + 1) })}
              className="grid h-9 w-9 shrink-0 place-items-center rounded-xl border border-[var(--rd-line)] transition-colors hover:border-[var(--rd-accent)]"
            >
              <Plus className="h-4 w-4" />
            </button>
          </div>
        </section>

        {/* 行距 */}
        <section>
          <div className="mb-2 flex items-center justify-between">
            <p className="text-xs font-semibold tracking-wide text-[var(--rd-muted)]">行间距</p>
            <span className="text-xs font-medium tabular-nums">{settings.lineHeight.toFixed(2)}</span>
          </div>
          <Slider
            min={1.4}
            max={2.4}
            step={0.05}
            value={[settings.lineHeight]}
            onValueChange={(v) =>
              v[0] !== undefined && onPatch({ lineHeight: Math.round(v[0] * 100) / 100 })
            }
          />
        </section>

        {/* 段间距 */}
        <section>
          <div className="mb-2 flex items-center justify-between">
            <p className="text-xs font-semibold tracking-wide text-[var(--rd-muted)]">段间距</p>
            <span className="text-xs font-medium tabular-nums">{settings.paragraphGap.toFixed(2)}</span>
          </div>
          <Slider
            min={0.2}
            max={1.8}
            step={0.05}
            value={[settings.paragraphGap]}
            onValueChange={(v) =>
              v[0] !== undefined && onPatch({ paragraphGap: Math.round(v[0] * 100) / 100 })
            }
          />
        </section>

        {/* TaleTin 第一批：文字细节 */}
        <section>
          <p className="mb-3 text-xs font-semibold tracking-wide text-[var(--rd-muted)]">文字排版</p>

          <div className="mb-4">
            <div className="mb-2 flex items-center justify-between">
              <span className="text-[11px] text-[var(--rd-muted)]">字重</span>
              <span className="text-[11px] tabular-nums text-[var(--rd-muted)]">{settings.fontWeight}</span>
            </div>
            <div className="grid grid-cols-3 gap-2">
              {fontWeightOptions.map((opt) => {
                const active = settings.fontWeight === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => onPatch({ fontWeight: opt.value })}
                    className={`flex items-center justify-center gap-1.5 rounded-xl border py-2 transition-all ${
                      active
                        ? "border-[var(--rd-accent)] bg-[rgb(var(--rd-accent-rgb)_/_0.12)] text-[var(--rd-accent)]"
                        : "border-[var(--rd-line)] hover:border-[var(--rd-accent)]"
                    }`}
                  >
                    <span className="text-sm leading-none" style={{ fontWeight: opt.value }}>
                      {opt.sample}
                    </span>
                    <span className="text-[11px] font-medium">{opt.label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="mb-4">
            <div className="mb-2 flex items-center justify-between">
              <span className="text-[11px] text-[var(--rd-muted)]">字间距</span>
              <span className="text-[11px] tabular-nums text-[var(--rd-muted)]">
                {settings.letterSpacing.toFixed(2)} em
              </span>
            </div>
            <Slider
              min={0}
              max={0.12}
              step={0.01}
              value={[settings.letterSpacing]}
              onValueChange={(v) =>
                v[0] !== undefined && onPatch({ letterSpacing: Math.round(v[0] * 100) / 100 })
              }
            />
          </div>

          <div className="mb-4">
            <span className="mb-2 block text-[11px] text-[var(--rd-muted)]">段落对齐</span>
            <div className="grid grid-cols-2 gap-2">
              {textAlignOptions.map((opt) => {
                const active = settings.textAlign === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    title={opt.hint}
                    onClick={() => onPatch({ textAlign: opt.value })}
                    className={`rounded-xl border px-3 py-2 text-left transition-all ${
                      active
                        ? "border-[var(--rd-accent)] bg-[rgb(var(--rd-accent-rgb)_/_0.12)] text-[var(--rd-accent)]"
                        : "border-[var(--rd-line)] hover:border-[var(--rd-accent)]"
                    }`}
                  >
                    <span className="block text-xs font-medium">{opt.label}</span>
                    <span className="mt-0.5 block text-[10px] leading-tight opacity-70">
                      {opt.hint}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          <button
            type="button"
            onClick={() => onPatch({ paragraphIndent: !settings.paragraphIndent })}
            className={`flex w-full items-center justify-between rounded-xl border px-3.5 py-2.5 text-left transition-all ${
              settings.paragraphIndent
                ? "border-[var(--rd-accent)] bg-[rgb(var(--rd-accent-rgb)_/_0.12)]"
                : "border-[var(--rd-line)] hover:border-[var(--rd-accent)]"
            }`}
          >
            <span>
              <span className="block text-xs font-medium">段首缩进 2 字</span>
              <span className="mt-0.5 block text-[10px] text-[var(--rd-muted)]">
                关闭后段落顶格，段间距承担分段
              </span>
            </span>
            <span
              className={`relative h-5 w-9 shrink-0 rounded-full transition-colors ${
                settings.paragraphIndent ? "bg-[var(--rd-accent)]" : "bg-[rgb(var(--rd-ink-rgb)_/_0.18)]"
              }`}
            >
              <span
                className={`absolute top-0.5 h-4 w-4 rounded-full bg-white shadow-sm transition-all ${
                  settings.paragraphIndent ? "left-[18px]" : "left-0.5"
                }`}
              />
            </span>
          </button>
          <p className="mt-2 text-[11px] leading-relaxed text-[var(--rd-muted)]">
            已启用中文避头尾与标点挤压（浏览器支持时生效），并保留两端对齐与孤行控制。
          </p>
        </section>

        {/* TaleTin 第三批：双页、书边与纸张质感 */}
        <section>
          <p className="mb-3 text-xs font-semibold tracking-wide text-[var(--rd-muted)]">书页与双页</p>

          <div className="mb-4">
            <span className="mb-2 block text-[11px] text-[var(--rd-muted)]">分页布局</span>
            <div className="grid grid-cols-3 gap-2">
              {dualPageOptions.map((opt) => {
                const active = settings.dualPage === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    title={opt.hint}
                    onClick={() => onPatch({ dualPage: opt.value })}
                    className={`rounded-xl border px-3 py-2 text-left transition-all ${
                      active
                        ? "border-[var(--rd-accent)] bg-[rgb(var(--rd-accent-rgb)_/_0.12)] text-[var(--rd-accent)]"
                        : "border-[var(--rd-line)] hover:border-[var(--rd-accent)]"
                    }`}
                  >
                    <span className="block text-xs font-medium">{opt.label}</span>
                    <span className="mt-0.5 block text-[10px] leading-tight opacity-70">
                      {opt.hint}
                    </span>
                  </button>
                );
              })}
            </div>
            {settings.pageTurn === "scroll" && (
              <p className="mt-1.5 text-[10px] leading-relaxed text-[var(--rd-muted)]">
                当前为滚动模式，双页分栏仅在分页翻页模式下生效。
              </p>
            )}
          </div>

          <div className="mb-4">
            <span className="mb-2 block text-[11px] text-[var(--rd-muted)]">纸张质感</span>
            <div className="grid grid-cols-4 gap-2">
              {paperTextureOptions.map((opt) => {
                const active = settings.paperTexture === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    title={opt.hint}
                    onClick={() => onPatch({ paperTexture: opt.value })}
                    className={`rounded-xl border py-2 text-center text-xs font-medium transition-all ${
                      active
                        ? "border-[var(--rd-accent)] bg-[rgb(var(--rd-accent-rgb)_/_0.12)] text-[var(--rd-accent)]"
                        : "border-[var(--rd-line)] hover:border-[var(--rd-accent)]"
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
            <p className="mt-1.5 text-[10px] leading-relaxed text-[var(--rd-muted)]">
              {paperTextureOptions.find((o) => o.value === settings.paperTexture)?.hint}
            </p>
          </div>

          <button
            type="button"
            onClick={() => onPatch({ bookEdges: !settings.bookEdges })}
            className={`flex w-full items-center justify-between rounded-xl border px-3.5 py-2.5 text-left transition-all ${
              settings.bookEdges
                ? "border-[var(--rd-accent)] bg-[rgb(var(--rd-accent-rgb)_/_0.12)]"
                : "border-[var(--rd-line)] hover:border-[var(--rd-accent)]"
            }`}
          >
            <span>
              <span className="block text-xs font-medium">书边页叠</span>
              <span className="mt-0.5 block text-[10px] text-[var(--rd-muted)]">
                左右书口显示六层纸页叠放，双页中间带书脊阴影
              </span>
            </span>
            <span
              className={`relative h-5 w-9 shrink-0 rounded-full transition-colors ${
                settings.bookEdges ? "bg-[var(--rd-accent)]" : "bg-[rgb(var(--rd-ink-rgb)_/_0.18)]"
              }`}
            >
              <span
                className={`absolute top-0.5 h-4 w-4 rounded-full bg-white shadow-sm transition-all ${
                  settings.bookEdges ? "left-[18px]" : "left-0.5"
                }`}
              />
            </span>
          </button>
        </section>

        {/* 翻页动画 */}
        <section>
          <p className="mb-3 text-xs font-semibold tracking-wide text-[var(--rd-muted)]">翻页动画</p>
          <div className="grid grid-cols-2 gap-2">
            {pageTurnOptions.map((opt) => {
              const active = settings.pageTurn === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => onPatch({ pageTurn: opt.value })}
                  title={opt.hint}
                  className={`rounded-xl border px-3 py-2 text-left transition-all ${
                    active
                      ? "border-[var(--rd-accent)] bg-[rgb(var(--rd-accent-rgb)_/_0.12)] text-[var(--rd-accent)]"
                      : "border-[var(--rd-line)] hover:border-[var(--rd-accent)]"
                  }`}
                >
                  <span className="block text-xs font-medium">{opt.label}</span>
                  <span className="mt-0.5 block text-[10px] leading-tight opacity-70">
                    {opt.hint}
                  </span>
                </button>
              );
            })}
          </div>
          <p className="mt-2 text-[11px] leading-relaxed text-[var(--rd-muted)]">
            滑动 / 仿真 / 无动画为分页模式，滚动为连续纵向阅读。点击屏幕正中切换工具栏，点击其余八格向后翻一页；左滑翻下一页，右滑翻上一页（滚动模式下为滚动一屏）；键盘 ← / → 同理。
          </p>
        </section>

        {/* 版心宽度：只在各档位真能拉开差距的屏幕上显示（手机竖屏全部被裁到同一值，隐藏） */}
        {pageWidthMatters && (
          <section>
            <p className="mb-3 text-xs font-semibold tracking-wide text-[var(--rd-muted)]">版心宽度</p>
            <div className="grid grid-cols-2 gap-2">
              {PAGE_WIDTH_OPTIONS.map((opt) => {
                const active = settings.pageWidth === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => onPatch({ pageWidth: opt.value })}
                    className={`rounded-xl border px-3 py-2 text-xs font-medium transition-all ${
                      active
                        ? "border-[var(--rd-accent)] bg-[rgb(var(--rd-accent-rgb)_/_0.12)] text-[var(--rd-accent)]"
                        : "border-[var(--rd-line)] hover:border-[var(--rd-accent)]"
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </section>
        )}

        {/* Android 状态栏 */}
        {android && (
          <section>
            <p className="mb-3 text-xs font-semibold tracking-wide text-[var(--rd-muted)]">系统状态栏</p>
            <button
              type="button"
              onClick={() => onPatch({ hideStatusBar: !settings.hideStatusBar })}
              className={`flex w-full items-center justify-between rounded-xl border px-3.5 py-2.5 text-left transition-all ${
                settings.hideStatusBar
                  ? "border-[var(--rd-accent)] bg-[rgb(var(--rd-accent-rgb)_/_0.12)]"
                  : "border-[var(--rd-line)] hover:border-[var(--rd-accent)]"
              }`}
            >
              <span>
                <span className="block text-xs font-medium">阅读时隐藏状态栏</span>
                <span className="mt-0.5 block text-[10px] text-[var(--rd-muted)]">
                  只在阅读页生效，退出后自动恢复；隐藏后下拉仍可临时唤出
                </span>
              </span>
              <span
                className={`relative h-5 w-9 shrink-0 rounded-full transition-colors ${
                  settings.hideStatusBar
                    ? "bg-[var(--rd-accent)]"
                    : "bg-[rgb(var(--rd-ink-rgb)_/_0.18)]"
                }`}
              >
                <span
                  className={`absolute top-0.5 h-4 w-4 rounded-full bg-white shadow-sm transition-all ${
                    settings.hideStatusBar ? "left-[18px]" : "left-0.5"
                  }`}
                />
              </span>
            </button>
          </section>
        )}

        <section className="border-t border-[var(--rd-line)] pt-5">
          <button
            type="button"
            onClick={() => {
              onClose();
              onReload();
            }}
            className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-[var(--rd-line)] px-4 py-2.5 text-xs font-medium transition-colors hover:border-[var(--rd-accent)]"
          >
            <RotateCw className="h-3.5 w-3.5" />
            重新解析当前章节（忽略缓存）
          </button>
          <p className="mt-3 text-center text-[11px] leading-relaxed text-[var(--rd-muted)]">
            设置会自动保存 · 键盘 ← / → 翻章 · Esc 返回阅读
          </p>
        </section>
            </div>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
    <FontPickerDialog
      open={fontOpen && open}
      settings={settings}
      themeClass={themeClass}
      onClose={() => setFontOpen(false)}
      onApply={(fontFamily) => onPatch({ fontFamily })}
      onFontsChange={(fonts) => {
        onPatch({ customFonts: fonts });
      }}
    />
    </>
  );
}