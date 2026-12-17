import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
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
  Plus,
  RotateCw,
  Search,
  Settings2,
  X,
} from "lucide-react";
import { EmptyState } from "@/components/PageHeader";
import { Skeleton } from "@/components/ui/misc";
import { Slider } from "@/components/ui/controls";
import { api } from "@/lib/api";
import { cleanError, formatMs } from "@/lib/utils";
import { useAppStore } from "@/store/app";
import { toast } from "@/store/toast";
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

export function ReaderPage() {
  const { bookId } = useParams<{ bookId: string }>();
  const [searchParams] = useSearchParams();
  const chapterParam = searchParams.get("chapter");
  const openTocParam = searchParams.get("toc");
  const navigate = useNavigate();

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
  const [settingsOpen, setSettingsOpen] = useState(false);

  const scrollRef = useRef<HTMLDivElement>(null);
  const requestTokenRef = useRef(0);
  const chaptersRef = useRef<Chapter[]>([]);
  chaptersRef.current = chapters;
  const currentIdxRef = useRef(-1);
  currentIdxRef.current = currentIdx;
  const loadingRef = useRef(false);
  loadingRef.current = contentLoading;
  const prefetchTimerRef = useRef<number | null>(null);
  const persistTimerRef = useRef<number | null>(null);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const contentTopTimerRef = useRef<number | null>(null);

  const clearPrefetch = () => {
    if (prefetchTimerRef.current) {
      window.clearTimeout(prefetchTimerRef.current);
      prefetchTimerRef.current = null;
    }
  };

  // ---------- 正文加载 ----------
  const loadChapter = useCallback(
    async (target: number, force = false) => {
      if (!bookId) return;
      const list = chaptersRef.current;
      if (target < 0 || target >= list.length) return;
      const token = ++requestTokenRef.current;
      clearPrefetch();
      setCurrentIdx(target);
      setContent(null);
      setContentError(null);
      setContentLoading(true);
      setContentElapsed(0);
      scrollRef.current?.scrollTo({ top: 0 });
      try {
        const res = await api.getChapterContent(bookId, target, force);
        if (token !== requestTokenRef.current) return;
        setContent(res);
        setContentLoading(false);
        // 更新阅读进度（异步，不阻塞阅读）
        void api
          .updateReadingProgress(bookId, target, list[target]?.title ?? res.title)
          .then((updated) => {
            if (token !== requestTokenRef.current) return;
            setBook((prev) =>
              prev
                ? {
                    ...prev,
                    currentChapterIdx: updated.currentChapterIdx,
                    currentChapterTitle: updated.currentChapterTitle,
                  }
                : prev,
            );
            void refreshBookshelf();
            void refreshOverview();
          })
          .catch(() => {});
        // 静默预取下一章
        if (target + 1 < list.length) {
          prefetchTimerRef.current = window.setTimeout(() => {
            void api.getChapterContent(bookId, target + 1, false).catch(() => {});
          }, 1200);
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
        void loadChapter(initial, false);
      } catch (e) {
        if (cancelled) return;
        setFatal(cleanError(e));
        setBooted(true);
      }
    })();

    return () => {
      cancelled = true;
      requestTokenRef.current++;
      clearPrefetch();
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

  // ---------- 章节切换 ----------
  const goRelative = useCallback(
    (delta: number) => {
      if (contentLoading) return;
      const list = chaptersRef.current;
      const target = currentIdxRef.current + delta;
      if (target < 0 || target >= list.length) return;
      setTocOpen(false);
      setSettingsOpen(false);
      void loadChapter(target, false);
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
      void loadChapter(currentIdxRef.current, force);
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
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        goRelative(-1);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        goRelative(1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [goRelative, tocOpen, settingsOpen]);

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

  const readerThemeClass =
    settings.readerTheme === "paper"
      ? "reader-paper"
      : settings.readerTheme === "sepia"
        ? "reader-sepia"
        : settings.readerTheme === "green"
          ? "reader-green"
          : "reader-night";

  const fontClass =
    settings.fontFamily === "serif"
      ? "font-reading-serif"
      : settings.fontFamily === "sans"
        ? "font-reading-sans"
        : "font-reading-kai";

  if (!booted) {
    return (
      <div className={`reader-shell ${readerThemeClass} flex h-[100dvh] flex-col`}>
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
      <div className={`reader-shell ${readerThemeClass} flex h-[100dvh] flex-col overflow-hidden`}>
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
    <div className={`reader-shell ${readerThemeClass} flex h-[100dvh] flex-col overflow-hidden`}>
      <ReaderTopBar
        bookName={book?.name ?? "阅读"}
        chapterTitle={currentChapter?.title ?? ""}
        onBack={() => navigate(bookId ? `/book/${bookId}` : "/")}
        onOpenToc={() => setTocOpen(true)}
        onOpenSettings={() => setSettingsOpen(true)}
        onReload={() => reloadChapter(true)}
        loading={contentLoading}
      />

      <main
        ref={scrollRef}
        className="scroll-area relative flex-1 overflow-y-auto"
        onTouchStart={(e) => {
          const t = e.touches[0];
          if (t) touchStartRef.current = { x: t.clientX, y: t.clientY };
        }}
        onTouchEnd={(e) => {
          const start = touchStartRef.current;
          touchStartRef.current = null;
          if (!start || contentLoading) return;
          const t = e.changedTouches[0];
          if (!t) return;
          const dx = t.clientX - start.x;
          const dy = t.clientY - start.y;
          if (Math.abs(dx) > 76 && Math.abs(dx) > Math.abs(dy) * 1.8) {
            goRelative(dx < 0 ? 1 : -1);
          }
        }}
      >
        <article
          className={`${fontClass} mx-auto w-full px-5 py-8 md:px-8 md:py-12`}
          style={{
            maxWidth: `${settings.pageWidth}px`,
            fontSize: `${settings.fontSize}px`,
            lineHeight: settings.lineHeight,
            ["--reader-line-height" as string]: String(settings.lineHeight),
            ["--reader-paragraph-gap" as string]: String(settings.paragraphGap),
          }}
        >
          {contentLoading || !content ? (
            contentLoading ? (
              <div>
                <div className="mb-3 flex items-center gap-3">
                  <div className="grid h-10 w-10 place-items-center rounded-xl bg-[color-mix(in_srgb,var(--rd-accent)_14%,transparent)] text-[var(--rd-accent)]">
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
            ) : (
              <div className="py-6">
                <h1 className="text-[1.5em] font-semibold leading-snug">
                  {currentChapter?.title ?? "章节"}
                </h1>
              </div>
            )
          ) : contentError ? (
            <div className="mx-auto max-w-xl py-6">
              <div className="rounded-2xl border border-[color-mix(in_srgb,var(--rd-accent)_35%,var(--rd-line))] bg-[var(--rd-surface)] p-5 md:p-6">
                <div className="flex items-start gap-3">
                  <div className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-[color-mix(in_srgb,var(--rd-accent)_14%,transparent)] text-[var(--rd-accent)]">
                    <AlertCircle className="h-5 w-5" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <h2 className="text-base font-semibold">本章正文加载失败</h2>
                    <p className="mt-1 text-xs text-[var(--rd-muted)]">
                      {currentChapter?.title}
                    </p>
                    <p className="mt-3 whitespace-pre-wrap break-words rounded-xl bg-[color-mix(in_srgb,var(--rd-ink)_5%,transparent)] p-3 text-xs leading-relaxed opacity-85">
                      {contentError}
                    </p>
                    <div className="mt-4 flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() => reloadChapter(false)}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--rd-accent)] px-3.5 py-2 text-xs font-medium text-white transition-opacity hover:opacity-90"
                      >
                        <RotateCw className="h-3.5 w-3.5" />
                        重新加载
                      </button>
                      <button
                        type="button"
                        onClick={() => reloadChapter(true)}
                        className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--rd-line)] px-3.5 py-2 text-xs font-medium transition-colors hover:bg-[color-mix(in_srgb,var(--rd-ink)_6%,transparent)]"
                      >
                        忽略缓存重试
                      </button>
                      {hasPrev && (
                        <button
                          type="button"
                          onClick={() => goRelative(-1)}
                          className="inline-flex items-center gap-1 rounded-xl px-3 py-2 text-xs font-medium opacity-75 hover:opacity-100"
                        >
                          <ChevronLeft className="h-3.5 w-3.5" />
                          上一章
                        </button>
                      )}
                      {hasNext && (
                        <button
                          type="button"
                          onClick={() => goRelative(1)}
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
                  paragraphs.map((p, i) => <p key={i}>{p}</p>)
                ) : (
                  <p className="text-[var(--rd-muted)]">本章没有可显示的正文内容。</p>
                )}
              </div>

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
                  {hasNext ? "右上角目录可跳转任意章节 · 左右滑动或方向键翻章" : "已是最后一章"}
                </p>
              </footer>
            </motion.div>
          )}
        </article>
      </main>

      <footer className="z-30 flex shrink-0 items-center justify-between gap-2 border-t border-[var(--rd-line)] bg-[var(--rd-surface)] px-3 py-2.5 backdrop-blur-xl">
        <button
          type="button"
          disabled={!hasPrev || contentLoading}
          onClick={() => goRelative(-1)}
          className="inline-flex h-10 flex-1 items-center justify-center gap-1 rounded-xl text-xs font-medium transition-colors hover:bg-[color-mix(in_srgb,var(--rd-ink)_8%,transparent)] disabled:pointer-events-none disabled:opacity-35"
        >
          <ChevronLeft className="h-4 w-4" />
          上一章
        </button>
        <button
          type="button"
          onClick={() => setTocOpen(true)}
          className="inline-flex h-10 shrink-0 items-center gap-1.5 rounded-xl px-3.5 text-xs font-medium text-[var(--rd-muted)] transition-colors hover:bg-[color-mix(in_srgb,var(--rd-ink)_8%,transparent)] hover:text-[var(--rd-ink)]"
        >
          <List className="h-4 w-4" />
          <span className="tabular-nums">
            {currentIdx >= 0 ? `${currentIdx + 1} / ${chapters.length}` : "目录"}
          </span>
        </button>
        <button
          type="button"
          disabled={!hasNext || contentLoading}
          onClick={() => goRelative(1)}
          className="inline-flex h-10 flex-1 items-center justify-center gap-1 rounded-xl text-xs font-medium transition-colors hover:bg-[color-mix(in_srgb,var(--rd-ink)_8%,transparent)] disabled:pointer-events-none disabled:opacity-35"
        >
          下一章
          <ChevronRight className="h-4 w-4" />
        </button>
      </footer>

      <TocDrawer
        open={tocOpen}
        onClose={() => setTocOpen(false)}
        bookName={book?.name ?? ""}
        chapters={chapters}
        currentIdx={currentIdx}
        onSelect={selectChapter}
      />

      <SettingsDrawer
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        settings={settings}
        onPatch={patchSettings}
        onReload={() => reloadChapter(true)}
      />
    </div>
  );
}

function iconButtonClass(disabled?: boolean) {
  return `grid h-9 w-9 shrink-0 place-items-center rounded-xl text-[var(--rd-ink)] transition-colors hover:bg-[color-mix(in_srgb,var(--rd-ink)_8%,transparent)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--rd-accent)] ${
    disabled ? "pointer-events-none opacity-35" : ""
  }`;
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
    <header className="z-30 flex h-14 shrink-0 items-center gap-1.5 border-b border-[var(--rd-line)] bg-[var(--rd-surface)] px-2.5 backdrop-blur-xl md:px-4">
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
            className="h-10 w-full rounded-xl border border-[var(--rd-line)] bg-[color-mix(in_srgb,var(--rd-ink)_4%,transparent)] pl-9 pr-8 text-sm outline-none transition-colors placeholder:text-[var(--rd-muted)] focus:border-[var(--rd-accent)]"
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
                    ? "bg-[color-mix(in_srgb,var(--rd-accent)_14%,transparent)]"
                    : "hover:bg-[color-mix(in_srgb,var(--rd-ink)_5%,transparent)]"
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

function SettingsDrawer({
  open,
  onClose,
  settings,
  onPatch,
  onReload,
}: {
  open: boolean;
  onClose: () => void;
  settings: AppSettings;
  onPatch: (patch: Partial<AppSettings>) => void;
  onReload: () => void;
}) {
  return (
    <ReaderDrawer
      open={open}
      onClose={onClose}
      title="阅读设置"
      subtitle="字体、版心与主题"
      widthClass="w-[min(90vw,380px)]"
    >
      <div className="scroll-area flex-1 space-y-7 overflow-y-auto p-5">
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
                      ? "border-[var(--rd-accent)] bg-[color-mix(in_srgb,var(--rd-accent)_12%,transparent)]"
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
                      ? "border-[var(--rd-accent)] bg-[color-mix(in_srgb,var(--rd-accent)_12%,transparent)] text-[var(--rd-accent)]"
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

        {/* 版心宽度 */}
        <section>
          <p className="mb-3 text-xs font-semibold tracking-wide text-[var(--rd-muted)]">版心宽度</p>
          <div className="grid grid-cols-2 gap-2">
            {[
              { value: 640, label: "窄版 · 舒适" },
              { value: 760, label: "标准" },
              { value: 920, label: "宽版" },
              { value: 1200, label: "铺满 · 大屏" },
            ].map((opt) => {
              const active = settings.pageWidth === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => onPatch({ pageWidth: opt.value })}
                  className={`rounded-xl border px-3 py-2 text-xs font-medium transition-all ${
                    active
                      ? "border-[var(--rd-accent)] bg-[color-mix(in_srgb,var(--rd-accent)_12%,transparent)] text-[var(--rd-accent)]"
                      : "border-[var(--rd-line)] hover:border-[var(--rd-accent)]"
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </section>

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
            设置会自动保存 · 键盘 ← / → 翻章 · Esc 关闭抽屉
          </p>
        </section>
      </div>
    </ReaderDrawer>
  );
}