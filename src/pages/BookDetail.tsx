import { useCallback, useEffect, useMemo, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { motion } from "motion/react";
import { listen } from "@tauri-apps/api/event";
import {
  AlertCircle,
  ArrowLeft,
  BookOpen,
  BookPlus,
  CheckCircle2,
  ChevronRight,
  Download,
  Hash,
  Layers,
  Library,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  Trash2,
  User,
  X,
} from "lucide-react";
import { BookCover } from "@/components/BookCover";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { EmptyState } from "@/components/PageHeader";
import { Badge, Skeleton } from "@/components/ui/misc";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";
import { cleanError, cn, formatMs, formatRelativeTime } from "@/lib/utils";
import { useAppStore } from "@/store/app";
import { toast } from "@/store/toast";
import type { Book, CacheJob, Chapter, SearchItem } from "@/lib/types";

export function BookDetailPage({ preview = false }: { preview?: boolean }) {
  if (preview) return <PreviewDetail />;
  return <ShelfDetail />;
}

function useShelfActions() {
  const refreshBookshelf = useAppStore((s) => s.refreshBookshelf);
  const refreshOverview = useAppStore((s) => s.refreshOverview);
  return { refreshBookshelf, refreshOverview };
}

function PreviewDetail() {
  const navigate = useNavigate();
  const location = useLocation();
  const item = (location.state as { item?: SearchItem } | null)?.item;
  const books = useAppStore((s) => s.books);
  const refreshBookshelf = useAppStore((s) => s.refreshBookshelf);
  const refreshOverview = useAppStore((s) => s.refreshOverview);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const existing = useMemo(
    () =>
      item
        ? books.find((b) => b.sourceId === item.sourceId && b.url === item.bookUrl)
        : undefined,
    [books, item],
  );

  if (!item) {
    return (
      <div className="page-enter">
        <EmptyState
          icon={<BookOpen className="h-7 w-7" />}
          title="没有可预览的书籍"
          description="请先搜索书籍，然后点击结果进入详情。"
          action={<Button onClick={() => navigate("/search")}>去搜索</Button>}
        />
      </div>
    );
  }

  const addToShelf = async () => {
    setAdding(true);
    setError(null);
    try {
      const book = await api.addBook({
        sourceId: item.sourceId,
        bookUrl: item.bookUrl,
        name: item.name,
        author: item.author,
        cover: item.cover,
        intro: item.intro,
        kind: item.kind,
        wordCount: item.wordCount,
        lastChapter: item.lastChapter,
      });
      await refreshBookshelf();
      toast.success("已加入书架", "正在同步详情与目录…");
      navigate(`/book/${book.id}`, { replace: true });
    } catch (e) {
      const msg = cleanError(e);
      setError(msg);
      toast.error("加入书架失败", msg);
    } finally {
      setAdding(false);
    }
  };

  return (
    <div className="page-enter">
      <button
        type="button"
        onClick={() => navigate(-1)}
        className="mb-4 inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-xs font-medium text-[var(--ux-ink-2)] transition-colors hover:text-[var(--ux-ink)]"
      >
        <ArrowLeft className="h-3.5 w-3.5" />
        返回搜索
      </button>

      <div className="glass rounded-[32px] p-5 md:p-8">
        <div className="flex flex-col gap-6 sm:flex-row sm:gap-8">
          <div className="mx-auto w-[148px] shrink-0 sm:mx-0 md:w-[200px]">
            <div className="overflow-hidden rounded-2xl border border-[var(--ux-line)] shadow-[0_28px_60px_-28px_rgba(0,0,0,0.9)]">
              <BookCover cover={item.cover} name={item.name} className="aspect-[3/4] w-full" />
            </div>
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              {item.kind && <Badge tone="accent">{item.kind}</Badge>}
              <Badge tone="neutral">
                <Library className="h-3 w-3" />
                {item.sourceName}
              </Badge>
            </div>
            <h1 className="mt-3 text-2xl font-semibold leading-tight tracking-tight text-[var(--ux-ink)] md:text-[30px]">
              {item.name}
            </h1>
            <div className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-2 text-sm text-[var(--ux-ink-2)]">
              <span className="inline-flex items-center gap-1.5">
                <User className="h-3.5 w-3.5" />
                {item.author || "未知作者"}
              </span>
              {item.wordCount && (
                <span className="inline-flex items-center gap-1.5">
                  <Hash className="h-3.5 w-3.5" />
                  {item.wordCount}
                </span>
              )}
            </div>
            {item.lastChapter && (
              <p className="mt-3 line-clamp-1 text-xs text-[var(--ux-ink-3)]">
                最新章节：{item.lastChapter}
              </p>
            )}
            {item.intro && (
              <div className="mt-5 rounded-2xl border border-[var(--ux-line)] bg-[rgb(var(--ux-surface-2-rgb)_/_0.55)] p-4">
                <p className="mb-2 text-[11px] font-semibold uppercase tracking-[0.16em] text-[var(--ux-ink-3)]">
                  简介
                </p>
                <p className="whitespace-pre-line text-sm leading-7 text-[var(--ux-ink-2)]">
                  {item.intro}
                </p>
              </div>
            )}
            {error && (
              <div className="mt-4 flex items-start gap-2 rounded-xl border border-[rgb(var(--ux-danger-rgb)_/_0.35)] bg-[rgb(var(--ux-danger-rgb)_/_0.10)] px-3.5 py-2.5 text-xs text-[var(--ux-danger)]">
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span className="break-words">{error}</span>
              </div>
            )}
            <div className="mt-6 flex flex-wrap items-center gap-2.5">
              {existing ? (
                <>
                  <Button size="lg" onClick={() => navigate(`/book/${existing.id}`)}>
                    <BookOpen className="h-4 w-4" />
                    已在书架 · 查看详情
                  </Button>
                  <Badge tone="mint">
                    <CheckCircle2 className="h-3 w-3" />
                    已收藏
                  </Badge>
                </>
              ) : (
                <Button size="lg" onClick={() => void addToShelf()} disabled={adding}>
                  {adding ? <Loader2 className="h-4 w-4 animate-spin" /> : <BookPlus className="h-4 w-4" />}
                  {adding ? "正在加入书架…" : "加入书架"}
                </Button>
              )}
              <p className="text-xs text-[var(--ux-ink-3)]">
                加入书架时会自动解析详情与完整目录
              </p>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function ShelfDetail() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { refreshBookshelf, refreshOverview } = useShelfActions();
  const [book, setBook] = useState<Book | null>(null);
  const [chapters, setChapters] = useState<Chapter[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [removeOpen, setRemoveOpen] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [expandedIntro, setExpandedIntro] = useState(false);
  const [cacheJob, setCacheJob] = useState<CacheJob | null>(null);
  const [cacheActionBusy, setCacheActionBusy] = useState(false);

  useEffect(() => {
    if (!id) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void api
      .getCacheStatus(id)
      .then((job) => {
        if (!disposed) setCacheJob(job);
      })
      .catch(() => {});
    void listen<CacheJob>("cache-progress", (event) => {
      const p = event.payload;
      if (p && p.bookId === id) setCacheJob(p);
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
  }, [id]);

  const doRefresh = useCallback(
    async (bookId: string, silent = false) => {
      setRefreshing(true);
      if (!silent) setRefreshError(null);
      try {
        const res = await api.refreshBook(bookId);
        setBook(res.book);
        setChapters(res.chapters);
        setRefreshError(null);
        void api
          .getCacheStatus(bookId)
          .then((job) => setCacheJob(job))
          .catch(() => {});
        await Promise.all([refreshBookshelf(), refreshOverview()]);
        if (!silent) {
          toast.success("目录已刷新", `共 ${res.total} 章，分 ${res.pages} 页 · ${formatMs(res.ms)}`);
        }
      } catch (e) {
        const msg = cleanError(e);
        setRefreshError(msg);
        if (!silent) toast.error("刷新失败", msg);
      } finally {
        setRefreshing(false);
      }
    },
    [refreshBookshelf, refreshOverview],
  );

  useEffect(() => {
    let cancelled = false;
    if (!id) return;
    (async () => {
      setLoading(true);
      setError(null);
      try {
        const [b, chs] = await Promise.all([api.getBook(id), api.getChapters(id)]);
        if (cancelled) return;
        setBook(b);
        setChapters(chs);
        setLoading(false);
        if (chs.length === 0 || b.totalChapters === 0) {
          void doRefresh(id, true);
        }
      } catch (e) {
        if (cancelled) return;
        setError(cleanError(e));
        setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [id, doRefresh]);

  const startReading = () => {
    if (!book) return;
    navigate(`/read/${book.id}`);
  };

  const removeBook = async () => {
    if (!book) return;
    setRemoving(true);
    try {
      await api.removeBook(book.id);
      await Promise.all([refreshBookshelf(), refreshOverview()]);
      toast.success("已移出书架", `《${book.name}》已从书架移除`);
      setRemoveOpen(false);
      navigate("/");
    } catch (e) {
      toast.error("移出书架失败", cleanError(e));
    } finally {
      setRemoving(false);
    }
  };

  if (loading) {
    return (
      <div className="page-enter">
        <Skeleton className="mb-4 h-6 w-20 rounded-lg" />
        <div className="glass rounded-[32px] p-5 md:p-8">
          <div className="flex flex-col gap-6 sm:flex-row sm:gap-8">
            <Skeleton className="aspect-[3/4] w-[148px] shrink-0 rounded-2xl md:w-[200px]" />
            <div className="flex-1 space-y-3">
              <Skeleton className="h-5 w-24 rounded-md" />
              <Skeleton className="h-9 w-3/4 rounded-xl" />
              <Skeleton className="h-4 w-40 rounded-md" />
              <Skeleton className="h-28 w-full rounded-2xl" />
              <div className="flex gap-2 pt-2">
                <Skeleton className="h-11 w-36 rounded-xl" />
                <Skeleton className="h-11 w-28 rounded-xl" />
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (error || !book) {
    return (
      <div className="page-enter">
        <EmptyState
          icon={<AlertCircle className="h-7 w-7" />}
          title="无法打开这本书"
          description={error ?? "书籍不存在或已被移除。"}
          action={
            <>
              <Button onClick={() => id && void loadAgain(id)}>重试</Button>
              <Button variant="glass" onClick={() => navigate("/")}>
                返回书架
              </Button>
            </>
          }
        />
      </div>
    );
  }

  function loadAgain(bookId: string) {
    setLoading(true);
    setError(null);
    void (async () => {
      try {
        const [b, chs] = await Promise.all([api.getBook(bookId), api.getChapters(bookId)]);
        setBook(b);
        setChapters(chs);
        if (chs.length === 0 || b.totalChapters === 0) void doRefresh(bookId, true);
      } catch (e) {
        setError(cleanError(e));
      } finally {
        setLoading(false);
      }
    })();
  }

  const readCount = book.currentChapterIdx >= 0 ? Math.min(book.totalChapters, book.currentChapterIdx + 1) : 0;
  const percent = book.totalChapters > 0 ? Math.round((readCount / book.totalChapters) * 100) : 0;
  const unread = Math.max(book.totalChapters - readCount, 0);
  const hasChapters = chapters.length > 0;
  const intro = book.intro.trim();
  const longIntro = intro.length > 150;

  const cacheAction = async (action: () => Promise<CacheJob>, message: string) => {
    setCacheActionBusy(true);
    try {
      const job = await action();
      setCacheJob(job);
      toast.success(message);
    } catch (e) {
      toast.error("缓存操作失败", cleanError(e));
    } finally {
      setCacheActionBusy(false);
    }
  };

  const startCache = async (mode: "unread" | "all") => {
    setCacheActionBusy(true);
    try {
      const job = await api.startBulkCache(book.id, mode === "all" ? 0 : null, null);
      setCacheJob(job);
      toast.info(
        mode === "all" ? "已开始缓存全书" : "已开始缓存未读章节",
        `共 ${job.total} 章，低优先级后台缓存；阅读时自动暂停，遇到站点限流会自动放慢 / 冷却`,
      );
    } catch (e) {
      toast.error("无法开始缓存", cleanError(e));
    } finally {
      setCacheActionBusy(false);
    }
  };

  const cacheStatus = cacheJob?.status ?? "";
  const cacheRunning = cacheStatus === "running";
  const cachePaused = cacheStatus === "paused" || cacheStatus === "error";
  const cacheDone = cacheStatus === "done";
  const cacheCancelled = cacheStatus === "cancelled";
  const cacheFinishedCount = cacheJob
    ? Math.min(cacheJob.total, cacheJob.done + cacheJob.failed)
    : 0;
  const cachePercent =
    cacheJob && cacheJob.total > 0
      ? Math.min(100, Math.round((cacheFinishedCount / cacheJob.total) * 100))
      : 0;
  const cacheBadge = !cacheJob
    ? null
    : cacheDone
      ? { label: "已完成", tone: "mint" as const }
      : cacheRunning
        ? { label: "缓存中", tone: "accent" as const }
        : cachePaused
          ? { label: "已暂停", tone: "warn" as const }
          : cacheCancelled
            ? { label: "已取消", tone: "neutral" as const }
            : null;
  const cacheDetail = !cacheJob
    ? ""
    : cacheRunning
      ? cacheJob.waitReason === "reading"
        ? "等待中：正在阅读，批量缓存自动让路"
        : cacheJob.waitReason === "cooldown"
          ? "站点冷却中，冷却结束后继续"
          : cacheJob.waitReason === "batch"
            ? "分批休息中（每 50 章休息 10–30 秒）"
            : `正在缓存第 ${Math.min(cacheJob.cursorIdx + 1, cacheJob.toIdx + 1)} 章`
      : cachePaused
        ? cacheJob.lastError
          ? `已暂停：${cacheJob.lastError}`
          : "已暂停，可随时继续"
        : cacheDone
          ? cacheJob.failed > 0
            ? `缓存结束，有 ${cacheJob.failed} 章失败并已跳过`
            : "全部章节已缓存，离线也能阅读"
          : cacheCancelled
            ? cacheJob.lastError || "任务已取消"
            : "准备中";

  return (
    <div className="page-enter">
      <div className="mb-4 flex items-center justify-between">
        <button
          type="button"
          onClick={() => navigate("/")}
          className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-xs font-medium text-[var(--ux-ink-2)] transition-colors hover:text-[var(--ux-ink)]"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          返回书架
        </button>
        <span className="text-[11px] text-[var(--ux-ink-3)]">
          最近同步：{formatRelativeTime(book.tocSyncedAt || book.updatedAt)}
        </span>
      </div>

      <motion.div
        initial={{ opacity: 0, y: 10 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.35, ease: [0.2, 0.8, 0.2, 1] }}
        className="glass rounded-[32px] p-5 md:p-8"
      >
        <div className="flex flex-col gap-6 sm:flex-row sm:gap-8">
          <div className="mx-auto w-[148px] shrink-0 sm:mx-0 md:w-[200px]">
            <div className="overflow-hidden rounded-2xl border border-[var(--ux-line)] shadow-[0_28px_60px_-28px_rgba(0,0,0,0.9)]">
              <BookCover cover={book.cover} name={book.name} className="aspect-[3/4] w-full" />
            </div>
            {book.sourceName && (
              <button
                type="button"
                onClick={() => navigate(`/sources/${book.sourceId}`)}
                className="mt-3 flex w-full items-center justify-center gap-1.5 rounded-xl border border-[var(--ux-line)] bg-[rgb(var(--ux-surface-2-rgb)_/_0.55)] px-3 py-2 text-[11px] text-[var(--ux-ink-2)] transition-colors hover:border-[var(--ux-line-2)] hover:text-[var(--ux-ink)]"
              >
                <Library className="h-3 w-3" />
                {book.sourceName}
              </button>
            )}
          </div>

          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              {book.kind && <Badge tone="accent">{book.kind}</Badge>}
              {book.totalChapters > 0 && (
                <Badge tone="neutral">
                  <Layers className="h-3 w-3" />
                  共 {book.totalChapters} 章
                </Badge>
              )}
              {unread > 0 ? (
                <Badge tone="warn">{unread > 99 ? "99+" : unread} 章未读</Badge>
              ) : book.totalChapters > 0 ? (
                <Badge tone="mint">已读完</Badge>
              ) : null}
            </div>
            <h1 className="mt-3 text-2xl font-semibold leading-tight tracking-tight text-[var(--ux-ink)] md:text-[30px]">
              {book.name || "未命名"}
            </h1>
            <div className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-2 text-sm text-[var(--ux-ink-2)]">
              <span className="inline-flex items-center gap-1.5">
                <User className="h-3.5 w-3.5" />
                {book.author || "未知作者"}
              </span>
              {book.wordCount && (
                <span className="inline-flex items-center gap-1.5">
                  <Hash className="h-3.5 w-3.5" />
                  {book.wordCount}
                </span>
              )}
            </div>
            {book.lastChapter && (
              <p className="mt-3 line-clamp-1 text-xs text-[var(--ux-ink-3)]">
                最新章节：{book.lastChapter}
              </p>
            )}

            {intro && (
              <div className="mt-5 rounded-2xl border border-[var(--ux-line)] bg-[rgb(var(--ux-surface-2-rgb)_/_0.55)] p-4">
                <p className="mb-2 text-[11px] font-semibold uppercase tracking-[0.16em] text-[var(--ux-ink-3)]">
                  简介
                </p>
                <p
                  className={`whitespace-pre-line text-sm leading-7 text-[var(--ux-ink-2)] ${
                    !expandedIntro && longIntro ? "line-clamp-3" : ""
                  }`}
                >
                  {intro}
                </p>
                {longIntro && (
                  <button
                    type="button"
                    onClick={() => setExpandedIntro((v) => !v)}
                    className="mt-2 text-xs font-medium text-[var(--ux-accent)]"
                  >
                    {expandedIntro ? "收起" : "展开全部"}
                  </button>
                )}
              </div>
            )}

            {/* 阅读进度 */}
            <div className="mt-5 rounded-2xl border border-[var(--ux-line)] bg-[rgb(var(--ux-surface-2-rgb)_/_0.55)] p-4">
              <div className="flex items-center justify-between">
                <p className="text-xs font-semibold text-[var(--ux-ink)]">阅读进度</p>
                <span className="text-xs font-medium tabular-nums text-[var(--ux-ink-2)]">
                  {book.totalChapters > 0 ? `${percent}%` : "—"}
                </span>
              </div>
              <div className="mt-3 h-2 overflow-hidden rounded-full bg-[var(--ux-surface-3)]">
                <motion.div
                  initial={{ width: 0 }}
                  animate={{ width: `${percent}%` }}
                  transition={{ duration: 0.7, ease: [0.2, 0.8, 0.2, 1] }}
                  className="h-full rounded-full grad-bg"
                />
              </div>
              <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--ux-ink-2)]">
                <span className="truncate">
                  {book.currentChapterIdx >= 0
                    ? `第 ${book.currentChapterIdx + 1} 章 · ${book.currentChapterTitle || "阅读中"}`
                    : book.totalChapters > 0
                      ? `尚未开始阅读 · 共 ${book.totalChapters} 章`
                      : "尚未同步目录"}
                </span>
                {book.totalChapters > 0 && (
                  <span className="shrink-0 text-[var(--ux-ink-3)]">
                    已读 {readCount} / {book.totalChapters} 章 · 剩余 {unread} 章
                  </span>
                )}
              </div>
            </div>

            {refreshError && (
              <div className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[rgb(var(--ux-warn-rgb)_/_0.35)] bg-[rgb(var(--ux-warn-rgb)_/_0.10)] px-3.5 py-2.5 text-xs leading-relaxed text-[var(--ux-warn)]">
                <span className="flex items-start gap-2 break-words">
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  目录同步失败：{refreshError}
                </span>
                <Button
                  variant="ghost"
                  size="xs"
                  className="text-[var(--ux-warn)]"
                  onClick={() => id && void doRefresh(id)}
                  disabled={refreshing}
                >
                  重试
                </Button>
              </div>
            )}

            <div className="mt-6 flex flex-wrap items-center gap-2.5">
              <Button
                size="lg"
                onClick={startReading}
                disabled={!hasChapters || refreshing}
              >
                {refreshing && !hasChapters ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <BookOpen className="h-4 w-4" />
                )}
                {refreshing && !hasChapters
                  ? "正在同步目录…"
                  : book.currentChapterIdx >= 0
                    ? "继续阅读"
                    : "开始阅读"}
              </Button>
              <Button
                variant="glass"
                size="lg"
                onClick={() => id && void doRefresh(id)}
                disabled={refreshing}
              >
                <RefreshCw className={`h-4 w-4 ${refreshing ? "animate-spin" : ""}`} />
                {refreshing ? "同步中…" : "刷新目录"}
              </Button>
              <Button
                variant="danger"
                size="lg"
                onClick={() => setRemoveOpen(true)}
                disabled={refreshing}
              >
                <Trash2 className="h-4 w-4" />
                移出书架
              </Button>
            </div>
            {!hasChapters && !refreshing && (
              <p className="mt-3 text-xs text-[var(--ux-warn)]">
                目录尚未就绪，请点击“刷新目录”重试。
              </p>
            )}
          </div>
        </div>

        {/* 离线批量缓存 */}
        <div className="mt-8 border-t border-[var(--ux-line)] pt-6">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex items-start gap-2.5">
              <div className="grid h-8 w-8 shrink-0 place-items-center rounded-xl bg-[var(--ux-accent-soft)] text-[var(--ux-accent)]">
                <Download className="h-4 w-4" />
              </div>
              <div>
                <h2 className="text-sm font-semibold text-[var(--ux-ink)]">离线批量缓存</h2>
                <p className="mt-1 max-w-3xl text-[11px] leading-relaxed text-[var(--ux-ink-2)]">
                  低优先级后台缓存：同一站点串行请求，约 1.3–1.7 秒一章，每 50 章额外休息 10–30
                  秒；阅读时自动暂停让路，遇到站点限流会自动放慢并进入冷却。支持断点续传。
                </p>
              </div>
            </div>
            {cacheBadge && (
              <Badge tone={cacheBadge.tone}>{cacheBadge.label}</Badge>
            )}
          </div>

          {cacheJob &&
            (cacheRunning ||
              cachePaused ||
              cacheDone ||
              (cacheCancelled && cacheFinishedCount > 0)) && (
              <div className="mt-4 rounded-2xl border border-[var(--ux-line)] bg-[rgb(var(--ux-surface-2-rgb)_/_0.55)] p-4">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-medium text-[var(--ux-ink)]">{cacheDetail}</span>
                  <span className="shrink-0 tabular-nums text-[var(--ux-ink-2)]">
                    {cacheFinishedCount} / {cacheJob.total} 章 · {cachePercent}%
                  </span>
                </div>
                <div className="mt-2.5 h-2 overflow-hidden rounded-full bg-[var(--ux-surface-3)]">
                  <motion.div
                    initial={{ width: 0 }}
                    animate={{ width: `${cachePercent}%` }}
                    transition={{ duration: 0.3, ease: [0.2, 0.8, 0.2, 1] }}
                    className={cn(
                      "h-full rounded-full",
                      cachePaused
                        ? "bg-[var(--ux-warn)]"
                        : cacheCancelled
                          ? "bg-[var(--ux-ink-3)]"
                          : "grad-bg",
                    )}
                  />
                </div>
                <div className="mt-2.5 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-[11px] text-[var(--ux-ink-3)]">
                  <span>
                    范围：第 {cacheJob.fromIdx + 1}–{cacheJob.toIdx + 1} 章
                    {cacheJob.failed > 0 ? ` · 失败 ${cacheJob.failed} 章（已跳过）` : ""}
                  </span>
                  {cacheJob.lastError && !cachePaused && (
                    <span className="break-words text-[var(--ux-warn)]">
                      最近错误：{cacheJob.lastError}
                    </span>
                  )}
                </div>
              </div>
            )}

          {hasChapters ? (
            <div className="mt-4 flex flex-wrap items-center gap-2.5">
              {!cacheRunning && !cachePaused && (
                <>
                  {unread > 0 ? (
                    <Button
                      size="sm"
                      onClick={() => void startCache("unread")}
                      disabled={cacheActionBusy}
                    >
                      {cacheActionBusy ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Download className="h-3.5 w-3.5" />
                      )}
                      缓存未读章节（{unread} 章）
                    </Button>
                  ) : (
                    <Badge tone="mint">已读到最新章，没有未读章节</Badge>
                  )}
                  <Button
                    variant="glass"
                    size="sm"
                    onClick={() => void startCache("all")}
                    disabled={cacheActionBusy}
                  >
                    <Download className="h-3.5 w-3.5" />
                    缓存全书（{book.totalChapters} 章）
                  </Button>
                </>
              )}
              {cacheRunning && (
                <>
                  <Button
                    variant="glass"
                    size="sm"
                    onClick={() => void cacheAction(() => api.pauseBulkCache(book.id), "已暂停缓存")}
                    disabled={cacheActionBusy}
                  >
                    <Pause className="h-3.5 w-3.5" />
                    暂停
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => void cacheAction(() => api.cancelBulkCache(book.id), "已取消缓存任务")}
                    disabled={cacheActionBusy}
                  >
                    <X className="h-3.5 w-3.5" />
                    取消任务
                  </Button>
                </>
              )}
              {cachePaused && (
                <>
                  <Button
                    size="sm"
                    onClick={() => void cacheAction(() => api.resumeBulkCache(book.id), "继续缓存")}
                    disabled={cacheActionBusy}
                  >
                    <Play className="h-3.5 w-3.5" />
                    继续缓存
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => void cacheAction(() => api.cancelBulkCache(book.id), "已取消缓存任务")}
                    disabled={cacheActionBusy}
                  >
                    <X className="h-3.5 w-3.5" />
                    取消任务
                  </Button>
                </>
              )}
              {cacheDone && cacheJob && cacheJob.failed === 0 && (
                <span className="text-xs text-[var(--ux-mint)]">
                  本轮缓存已完成，阅读这些章节不再联网。
                </span>
              )}
            </div>
          ) : (
            <p className="mt-4 text-xs text-[var(--ux-ink-3)]">目录同步完成后即可开始离线缓存。</p>
          )}
        </div>

        {hasChapters && (
          <div className="mt-8 border-t border-[var(--ux-line)] pt-6">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="text-sm font-semibold text-[var(--ux-ink)]">
                章节预览
                <span className="ml-2 text-xs font-normal text-[var(--ux-ink-3)]">
                  共 {chapters.length} 章
                </span>
              </h2>
              <button
                type="button"
                onClick={() => navigate(`/read/${book.id}?toc=1`)}
                className="inline-flex items-center gap-1 text-xs font-medium text-[var(--ux-accent)] transition-opacity hover:opacity-80"
              >
                查看全部目录
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </div>
            <div className="grid gap-1.5 sm:grid-cols-2">
              {chapters.slice(0, 6).map((ch) => (
                <button
                  key={ch.idx}
                  type="button"
                  onClick={() => navigate(`/read/${book.id}?chapter=${ch.idx}`)}
                  className="flex items-center gap-3 rounded-xl px-3 py-2 text-left text-sm text-[var(--ux-ink-2)] transition-colors hover:bg-[var(--ux-surface-2)] hover:text-[var(--ux-ink)]"
                >
                  <span className="w-7 shrink-0 text-right text-[11px] tabular-nums text-[var(--ux-ink-3)]">
                    {ch.idx + 1}
                  </span>
                  <span className="truncate">{ch.title}</span>
                </button>
              ))}
            </div>
          </div>
        )}
      </motion.div>

      <ConfirmDialog
        open={removeOpen}
        onOpenChange={setRemoveOpen}
        title="移出书架？"
        description={`将《${book.name}》从书架移除，同时删除本地缓存的目录与正文（不会影响书源和站点上的书籍）。`}
        confirmLabel="移出书架"
        danger
        loading={removing}
        onConfirm={removeBook}
      />
    </div>
  );
}