import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { AnimatePresence, motion } from "motion/react";
import { listen } from "@tauri-apps/api/event";
import { BookOpen, LayoutGrid, List, Loader2, Plus, RefreshCw, Search, Upload } from "lucide-react";
import { PageHeader, EmptyState, IconButton } from "@/components/PageHeader";
import { BookCover } from "@/components/BookCover";
import { Skeleton } from "@/components/ui/misc";
import { Button } from "@/components/ui/button";
import { useAppStore } from "@/store/app";
import { api } from "@/lib/api";
import { cleanError, cn, formatMs, unreadBadgeText } from "@/lib/utils";
import { prefetchCovers } from "@/lib/coverCache";
import { ImportSourceDialog } from "@/components/ImportSourceDialog";
import { toast } from "@/store/toast";
import type { Book, ShelfRefreshEvent } from "@/lib/types";

type ViewMode = "grid" | "list";
type ShelfColumns = "auto" | 3 | 4 | 5;

const COLUMN_OPTIONS: Array<{ value: ShelfColumns; label: string; title: string }> = [
  { value: "auto", label: "自动", title: "按屏幕宽度自动排列（手机 3 列，桌面 4~5 列）" },
  { value: 3, label: "3", title: "每行 3 本" },
  { value: 4, label: "4", title: "每行 4 本" },
  { value: 5, label: "5", title: "每行 5 本" },
];

const GRID_CLASS: Record<string, string> = {
  auto: "grid-cols-3 sm:grid-cols-4 lg:grid-cols-4 xl:grid-cols-5",
  "3": "grid-cols-3",
  "4": "grid-cols-4",
  "5": "grid-cols-5",
};

function readColumns(): ShelfColumns {
  const saved = localStorage.getItem("bookbox:columns");
  if (saved === "3" || saved === "4" || saved === "5") return Number(saved) as 3 | 4 | 5;
  return "auto";
}

export function BookshelfPage() {
  const navigate = useNavigate();
  const books = useAppStore((s) => s.books);
  const booksLoaded = useAppStore((s) => s.booksLoaded);
  const refreshBookshelf = useAppStore((s) => s.refreshBookshelf);
  const refreshSources = useAppStore((s) => s.refreshSources);
  const sources = useAppStore((s) => s.sources);
  const [view, setView] = useState<ViewMode>(() => {
    const saved = localStorage.getItem("bookbox:view");
    return saved === "list" ? "list" : "grid";
  });
  const [columns, setColumns] = useState<ShelfColumns>(readColumns);
  const [importOpen, setImportOpen] = useState(false);
  const refreshOverview = useAppStore((s) => s.refreshOverview);

  // ---------- 下拉刷新全部书籍目录 ----------
  const rootRef = useRef<HTMLDivElement>(null);
  const refreshingRef = useRef(false);
  const pullDistanceRef = useRef(0);
  const [refreshing, setRefreshing] = useState(false);
  const [pullDistance, setPullDistance] = useState(0);
  const [refreshEvent, setRefreshEvent] = useState<ShelfRefreshEvent | null>(null);

  const doRefreshShelf = useCallback(
    async (force = true) => {
      if (refreshingRef.current) return;
      refreshingRef.current = true;
      setRefreshing(true);
      setRefreshEvent(null);
      try {
        const res = await api.refreshShelf(force);
        await Promise.all([refreshBookshelf(), refreshOverview()]);
        if (res.total === 0) {
          toast.info("书架是空的", "先添加几本书再刷新");
        } else if (res.failed.length > 0) {
          const first = res.failed[0];
          toast.error(
            `刷新完成，${res.failed.length} 本失败`,
            `刷新 ${res.refreshed} 本 · 跳过 ${res.skipped} 本 · 失败 ${res.failed.length} 本：${first.name || "书籍"} — ${first.error}`,
          );
        } else if (res.refreshed === 0 && res.skipped > 0) {
          toast.info("目录已是最新", `最近 10 分钟内已同步 ${res.skipped} 本，已跳过`);
        } else {
          toast.success(
            "已刷新书架目录",
            `刷新 ${res.refreshed} 本${res.skipped > 0 ? ` · 跳过 ${res.skipped} 本` : ""} · 用时 ${formatMs(res.ms)}`,
          );
        }
      } catch (e) {
        toast.error("刷新书架失败", cleanError(e));
      } finally {
        refreshingRef.current = false;
        setRefreshing(false);
        setRefreshEvent(null);
        pullDistanceRef.current = 0;
        setPullDistance(0);
      }
    },
    [refreshBookshelf, refreshOverview],
  );
  const doRefreshRef = useRef(doRefreshShelf);
  doRefreshRef.current = doRefreshShelf;

  // 监听后端逐本刷新进度（同时刷新本地书架，已完成的书籍立即更新）
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listen<ShelfRefreshEvent>("shelf-refresh", (event) => {
      const p = event.payload;
      if (!p) return;
      if (p.phase === "start" || p.phase === "progress") setRefreshEvent(p);
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [refreshBookshelf]);

  // 触摸下拉：仅在滚动到顶部且单指下滑时触发，松手超过阈值刷新
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    let touch = { startY: 0, active: false };
    const atTop = () => {
      const main = el.closest("main");
      return (main ? main.scrollTop : window.scrollY) <= 0;
    };
    const onStart = (e: TouchEvent) => {
      if (refreshingRef.current || e.touches.length !== 1 || !atTop()) {
        touch.active = false;
        return;
      }
      touch = { startY: e.touches[0].clientY, active: true };
    };
    const onMove = (e: TouchEvent) => {
      if (!touch.active) return;
      const dy = e.touches[0].clientY - touch.startY;
      if (dy > 0 && atTop()) {
        const dist = Math.min(104, dy * 0.48);
        pullDistanceRef.current = dist;
        setPullDistance(dist);
        if (e.cancelable) e.preventDefault();
      } else if (dy <= 0) {
        touch.active = false;
        pullDistanceRef.current = 0;
        setPullDistance(0);
      }
    };
    const onEnd = () => {
      if (!touch.active) return;
      touch.active = false;
      const dist = pullDistanceRef.current;
      pullDistanceRef.current = 0;
      setPullDistance(0);
      if (dist >= 56) void doRefreshRef.current();
    };
    el.addEventListener("touchstart", onStart, { passive: true });
    el.addEventListener("touchmove", onMove, { passive: false });
    el.addEventListener("touchend", onEnd);
    el.addEventListener("touchcancel", onEnd);
    return () => {
      el.removeEventListener("touchstart", onStart);
      el.removeEventListener("touchmove", onMove);
      el.removeEventListener("touchend", onEnd);
      el.removeEventListener("touchcancel", onEnd);
    };
  }, []);

  const dense = columns === 3 || columns === 4 || columns === 5 ? Number(columns) >= 4 : false;

  useEffect(() => {
    void refreshBookshelf();
  }, [refreshBookshelf]);

  // 拿到书架后批量把封面缓存到本地，之后的打开/返回都不再依赖网络
  useEffect(() => {
    if (books.length > 0) prefetchCovers(books.map((b) => b.cover));
  }, [books]);

  const toggleView = () => {
    const next: ViewMode = view === "grid" ? "list" : "grid";
    setView(next);
    localStorage.setItem("bookbox:view", next);
  };

  const changeColumns = (value: ShelfColumns) => {
    setColumns(value);
    localStorage.setItem("bookbox:columns", String(value));
  };

  const hasSources = sources.length > 0;

  return (
    <div className="page-enter" ref={rootRef}>
      <div
        className="flex items-center justify-center overflow-hidden text-xs text-[var(--ux-ink-2)] transition-[height,opacity] duration-200"
        style={{
          height: refreshing ? 36 : pullDistance,
          opacity: refreshing || pullDistance > 2 ? 1 : 0,
        }}
      >
        <span className="inline-flex items-center gap-2">
          {refreshing ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--ux-accent)]" />
          ) : (
            <RefreshCw
              className="h-3.5 w-3.5"
              style={{ transform: `rotate(${Math.min(180, (pullDistance / 56) * 180)}deg)` }}
            />
          )}
          {refreshing
            ? refreshEvent && refreshEvent.phase === "progress"
              ? `正在刷新 ${refreshEvent.done}/${refreshEvent.total}${
                  refreshEvent.bookName ? ` · 《${refreshEvent.bookName}》` : ""
                }`
              : "正在刷新全部书籍目录…"
            : pullDistance >= 56
              ? "松开刷新全部目录"
              : "下拉刷新全部书籍目录"}
        </span>
      </div>
      <PageHeader
        eyebrow="Library"
        title="书架"
        subtitle={
          booksLoaded && books.length > 0
            ? `共 ${books.length} 本书 · 点击封面继续阅读`
            : "把想读的书放进一个安静的地方"
        }
        actions={
          <>
            <IconButton
              label={refreshing ? "正在刷新全部书籍目录" : "刷新全部书籍目录"}
              onClick={() => void doRefreshShelf()}
              disabled={refreshing}
              className="h-8 w-8 rounded-lg"
            >
              <RefreshCw className={cn("h-4 w-4", refreshing && "animate-spin")} />
            </IconButton>
            <Button variant="glass" size="sm" onClick={() => navigate("/search")}>
              <Search className="h-3.5 w-3.5" />
              搜索书籍
            </Button>
            {view === "grid" && (
              <div
                className="flex items-center gap-0.5 rounded-lg border border-[var(--ux-line)] bg-[rgb(var(--ux-surface-2-rgb)_/_0.70)] p-0.5"
                role="group"
                aria-label="书架列数"
              >
                {COLUMN_OPTIONS.map((option) => {
                  const active = columns === option.value;
                  return (
                    <button
                      key={option.label}
                      type="button"
                      title={option.title}
                      aria-pressed={active}
                      onClick={() => changeColumns(option.value)}
                      className={cn(
                        "h-7 min-w-[26px] rounded-md px-1.5 text-[11px] font-semibold transition-colors",
                        active
                          ? "bg-[var(--ux-surface)] text-[var(--ux-ink)] shadow-sm"
                          : "text-[var(--ux-ink-3)] hover:text-[var(--ux-ink)]",
                      )}
                    >
                      {option.label}
                    </button>
                  );
                })}
              </div>
            )}
            <IconButton label={view === "grid" ? "切换为列表视图" : "切换为网格视图"} onClick={toggleView} className="h-8 w-8 rounded-lg">
              {view === "grid" ? <List className="h-4 w-4" /> : <LayoutGrid className="h-4 w-4" />}
            </IconButton>
          </>
        }
      />

      {!booksLoaded ? (
        <div className={cn("grid gap-x-3 gap-y-6 sm:gap-x-4 md:gap-y-8", GRID_CLASS[String(columns)])}>
          {Array.from({ length: 10 }).map((_, i) => (
            <div key={i} className="space-y-2.5">
              <Skeleton className={cn("aspect-[3/4] w-full", dense ? "rounded-xl" : "rounded-2xl")} />
              <Skeleton className="h-3.5 w-4/5 rounded-md" />
            </div>
          ))}
        </div>
      ) : books.length === 0 ? (
        <EmptyState
          icon={<BookOpen className="h-7 w-7" />}
          title="书架还是空的"
          description={
            hasSources
              ? "去搜索一本书，进入详情页后加入书架；也可以先导入更多 Legado 书源。"
              : "还没有书源。导入 Legado 书源并完成转换后，就可以搜索并添加书籍了。"
          }
          action={
            <>
              <Button onClick={() => navigate("/search")}>
                <Search className="h-4 w-4" />
                搜索书籍
              </Button>
              <Button
                variant="glass"
                onClick={() => {
                  void refreshSources();
                  setImportOpen(true);
                }}
              >
                <Upload className="h-4 w-4" />
                导入 Legado 书源
              </Button>
            </>
          }
        />
      ) : view === "grid" ? (
        <motion.div
          layout
          className={cn("grid gap-x-3 gap-y-6 sm:gap-x-4 md:gap-y-8", GRID_CLASS[String(columns)])}
        >
          <AnimatePresence initial={false}>
            {books.map((book, index) => (
              <BookGridCard
                key={book.id}
                book={book}
                index={index}
                dense={dense}
                onOpen={() => navigate(`/book/${book.id}`)}
              />
            ))}
          </AnimatePresence>
        </motion.div>
      ) : (
        <div className="flex flex-col gap-2.5">
          {books.map((book) => (
            <BookListRow key={book.id} book={book} onOpen={() => navigate(`/book/${book.id}`)} />
          ))}
        </div>
      )}

      {/* 移动端悬浮搜索按钮 */}
      {books.length > 0 && (
        <button
          type="button"
          onClick={() => navigate("/search")}
          aria-label="搜索书籍"
          className="fixed bottom-24 right-5 z-30 grid h-12 w-12 place-items-center rounded-2xl grad-bg text-[var(--ux-on-accent)] shadow-[0_14px_36px_-10px_var(--ux-accent)] transition-transform active:scale-95 md:hidden"
        >
          <Plus className="h-5 w-5" />
        </button>
      )}

      <ImportSourceDialog open={importOpen} onOpenChange={setImportOpen} />
    </div>
  );
}

function UnreadBadge({
  unread,
  compact,
  className,
}: {
  unread: number;
  compact?: boolean;
  className?: string;
}) {
  const text = unreadBadgeText(unread);
  if (!text) return null;
  return (
    <span
      className={cn(
        "absolute z-10 inline-flex items-center justify-center rounded-full grad-bg font-bold leading-none text-[var(--ux-on-accent)] shadow-[0_6px_16px_-4px_var(--ux-accent)] ring-2 ring-[var(--ux-page)]",
        compact
          ? "-right-1 -top-1 h-[20px] min-w-[20px] px-1 text-[10px]"
          : "-right-1.5 -top-1.5 h-[26px] min-w-[26px] px-1.5 text-[11px]",
        className,
      )}
      title={`未读 ${unread} 章`}
    >
      {text}
    </span>
  );
}

function BookGridCard({
  book,
  index,
  dense,
  onOpen,
}: {
  book: Book;
  index: number;
  dense?: boolean;
  onOpen: () => void;
}) {
  return (
    <motion.button
      type="button"
      layout
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, scale: 0.96 }}
      transition={{ duration: 0.32, delay: Math.min(index * 0.03, 0.24), ease: [0.2, 0.8, 0.2, 1] }}
      whileHover={{ y: -5 }}
      whileTap={{ scale: 0.985 }}
      onClick={onOpen}
      className="group relative flex flex-col text-left focus-visible:outline-none"
    >
      <div className="relative">
        <div
          className={cn(
            "overflow-hidden border border-[var(--ux-line)] shadow-[0_18px_42px_-24px_rgba(0,0,0,0.85)] transition-shadow duration-300 group-hover:shadow-[0_24px_54px_-22px_rgba(0,0,0,0.9)]",
            dense ? "rounded-xl" : "rounded-2xl",
          )}
        >
          <BookCover
            cover={book.cover}
            name={book.name}
            className="aspect-[3/4] w-full transition-transform duration-500 group-hover:scale-[1.03]"
          />
          <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/35 via-transparent to-white/5 opacity-80 transition-opacity duration-300 group-hover:opacity-95" />
        </div>
        <UnreadBadge unread={book.unread} compact={dense} />
      </div>
      <p
        className={cn(
          "line-clamp-2 min-h-[2.4em] px-0.5 font-medium leading-snug tracking-tight text-[var(--ux-ink)] transition-colors group-hover:text-[var(--ux-accent)]",
          dense ? "mt-1.5 text-[11px]" : "mt-2.5 text-[13px] md:text-sm",
        )}
      >
        {book.name || "未命名"}
      </p>
    </motion.button>
  );
}

function BookListRow({ book, onOpen }: { book: Book; onOpen: () => void }) {
  const text = unreadBadgeText(book.unread);
  return (
    <motion.button
      type="button"
      layout
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      whileTap={{ scale: 0.995 }}
      onClick={onOpen}
      className="glass group flex w-full items-center gap-3.5 rounded-2xl p-3 text-left transition-colors hover:border-[var(--ux-line-2)] hover:bg-[var(--ux-surface-2)] focus-visible:outline-none"
    >
      <BookCover
        cover={book.cover}
        name={book.name}
        showTitleInFallback={false}
        className="h-[68px] w-[50px] shrink-0 rounded-xl border border-[var(--ux-line)]"
      />
      <span className="line-clamp-2 min-w-0 flex-1 text-sm font-medium leading-snug text-[var(--ux-ink)] group-hover:text-[var(--ux-accent)]">
        {book.name || "未命名"}
      </span>
      {text ? (
        <span className="shrink-0 rounded-full bg-[var(--ux-accent-soft)] px-2.5 py-1 text-[11px] font-semibold text-[var(--ux-accent)]">
          {text} 章未读
        </span>
      ) : (
        <span className="shrink-0 text-[11px] text-[var(--ux-ink-3)]">已读完</span>
      )}
    </motion.button>
  );
}