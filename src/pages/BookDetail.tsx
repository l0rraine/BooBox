import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { listen } from "@tauri-apps/api/event";
import {
  AlertCircle,
  ArrowLeft,
  ArrowUpDown,
  Bookmark,
  BookmarkCheck,
  Check,
  ChevronDown,
  Copy,
  HardDriveDownload,
  Headphones,
  List,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  Repeat2,
} from "lucide-react";
import { SourceSwitchSheet } from "@/components/SourceSwitchSheet";
import { CatalogPreviewSheet } from "@/components/CatalogPreviewSheet";
import { BookCover } from "@/components/BookCover";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { SourceStatusIcon, UnverifiedCoverMark } from "@/components/SourceStatus";
import { Sheet } from "@/components/ui/sheet";
import { api } from "@/lib/api";
import { cleanError, cn, formatRelativeTime } from "@/lib/utils";
import { useAppStore } from "@/store/app";
import { observeCacheJob } from "@/store/cacheTasks";
import {
  readBookmarks,
  rememberSwitchCandidate,
  remapBookmarksForSwitch,
  writeBookmarks,
  type Bookmark as BookmarkRecord,
} from "@/lib/sourceSwitch";
import { toast } from "@/store/toast";
import type { Book, CacheJob, Chapter, SearchItem, SourcePreview } from "@/lib/types";

const UNGROUPED = "未分组";
export function BookDetailPage({ preview = false }: { preview?: boolean }) {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  const previewItem = (location.state as { item?: SearchItem } | null)?.item ?? null;

  const books = useAppStore((s) => s.books);
  const sources = useAppStore((s) => s.sources);
  const settings = useAppStore((s) => s.settings);
  const refreshBookshelf = useAppStore((s) => s.refreshBookshelf);
  const refreshOverview = useAppStore((s) => s.refreshOverview);
  const persistSettings = useAppStore((s) => s.persistSettings);

  const [book, setBook] = useState<Book | null>(null);
  const [chapters, setChapters] = useState<Chapter[]>([]);
  const [job, setJob] = useState<CacheJob | null>(null);
  const [loading, setLoading] = useState(!preview);
  const [error, setError] = useState<string | null>(null);
  const [introOpen, setIntroOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [cacheBusy, setCacheBusy] = useState(false);
  const [chapterLimit, setChapterLimit] = useState(4);
  const [chapterReverse, setChapterReverse] = useState(true);
  const [refreshNotice, setRefreshNotice] = useState<{ id: number; delta: number } | null>(null);
  const refreshNoticeTimer = useRef<number | null>(null);
  const [catalogOpen, setCatalogOpen] = useState(false);
  const [catalogStart, setCatalogStart] = useState<number | undefined>(undefined);

  const [groupOpen, setGroupOpen] = useState(false);
  const [sourceOpen, setSourceOpen] = useState(false);
  const [removeOpen, setRemoveOpen] = useState(false);
  const [removing, setRemoving] = useState(false);

  const [addOpen, setAddOpen] = useState(false);
  const [addedId, setAddedId] = useState<string | null>(null);
  const [newGroup, setNewGroup] = useState("");
  const [adding, setAdding] = useState(false);

  const [bookmark, setBookmark] = useState<BookmarkRecord | null>(null);
  const [bookmarks, setBookmarks] = useState<BookmarkRecord[]>(() =>
    readBookmarks().filter((b) => b.bookId === id),
  );
  const touchRef = useRef(false);

  const existing =
    preview
      ? books.find(
          (b) =>
            previewItem &&
            b.sourceId === previewItem.sourceId &&
            b.url === previewItem.bookUrl,
        ) ?? null
      : null;

  const load = useCallback(async () => {
    if (preview || !id) return;
    setLoading(true);
    setError(null);
    try {
      const [b, chs, j] = await Promise.all([
        api.getBook(id),
        api.getChapters(id).catch(() => [] as Chapter[]),
        api.getCacheStatus(id).catch(() => null),
      ]);
      setBook(b);
      setChapters(chs);
      setJob(j);
    } catch (e) {
      setError(cleanError(e));
    } finally {
      setLoading(false);
    }
  }, [id, preview]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => () => {
    if (refreshNoticeTimer.current !== null) window.clearTimeout(refreshNoticeTimer.current);
  }, []);

  useEffect(() => {
    setBookmarks(readBookmarks().filter((b) => b.bookId === id));
  }, [id]);

  useEffect(() => {
    let un: (() => void) | undefined;
    void listen<CacheJob>("cache-progress", (ev) => {
      observeCacheJob(ev.payload);
      if (ev.payload.bookId === id) setJob(ev.payload);
    })
      .then((fn) => (un = fn))
      .catch(() => {});
    return () => un?.();
  }, [id]);

  const currentBookmark = useMemo(
    () => (book && book.currentChapterIdx >= 0 ? bookmarks.find((b) => !b.origin && b.chapterIdx === book.currentChapterIdx) ?? null : null),
    [book, bookmarks],
  );
  useEffect(() => setBookmark(currentBookmark), [currentBookmark]);

  const toggleBookmark = () => {
    if (!book || book.currentChapterIdx < 0) {
      toast.info("还没有开始阅读", "读到某一章后再加书签");
      return;
    }
    const all = readBookmarks();
    const cur = all.find((b) => b.bookId === book.id && !b.origin && b.chapterIdx === book.currentChapterIdx);
    let next: BookmarkRecord[];
    if (cur) {
      next = all.filter((b) => !(b.bookId === book.id && !b.origin && b.chapterIdx === book.currentChapterIdx));
      toast.success("已移除书签");
    } else {
      const bm: BookmarkRecord = {
        bookId: book.id,
        chapterIdx: book.currentChapterIdx,
        chapterTitle: book.currentChapterTitle || chapters[book.currentChapterIdx]?.title || "",
        at: Date.now(),
      };
      next = [bm, ...all.filter((b) => !(b.bookId === book.id && !b.origin && b.chapterIdx === book.currentChapterIdx))];
      toast.success("已加入书签", bm.chapterTitle || `第 ${bm.chapterIdx + 1} 章`);
    }
    writeBookmarks(next);
    setBookmarks(next.filter((b) => b.bookId === book.id));
  };

  const copyTitle = async () => {
    const title = book?.name || previewItem?.name || "";
    if (!title) return;
    try {
      await navigator.clipboard.writeText(title);
      toast.success("已复制书名", title);
    } catch {
      toast.error("复制失败", "请手动长按选择文字");
    }
  };

  const refresh = async () => {
    if (!book) return;
    setRefreshing(true);
    try {
      const previousCount = Math.max(book.totalChapters, chapters.length);
      const res = await api.refreshBook(book.id);
      const [b, chs] = await Promise.all([api.getBook(book.id), api.getChapters(book.id)]);
      const nextCount = chs.length || res.total;
      const delta = nextCount - previousCount;
      setBook(b);
      setChapters(chs);
      setRefreshNotice({ id: Date.now(), delta });
      if (refreshNoticeTimer.current !== null) window.clearTimeout(refreshNoticeTimer.current);
      refreshNoticeTimer.current = window.setTimeout(() => setRefreshNotice(null), 6000);
      await Promise.all([refreshBookshelf(), refreshOverview()]);
      toast.success(
        "目录已更新",
        `${delta > 0 ? `新增 ${delta} 章 · ` : delta === 0 ? "已是最新 · " : ""}共 ${res.total} 章 · ${(res.ms / 1000).toFixed(1)}s`,
      );
    } catch (e) {
      toast.error("刷新目录失败", cleanError(e));
    } finally {
      setRefreshing(false);
    }
  };

  const cacheAction = async (fn: () => Promise<CacheJob>, okMsg: string) => {
    if (!book) return;
    setCacheBusy(true);
    try {
      const j = await fn();
      setJob(j);
      observeCacheJob(j);
      toast.success(okMsg);
      void refreshOverview();
    } catch (e) {
      toast.error("缓存操作失败", cleanError(e));
    } finally {
      setCacheBusy(false);
    }
  };

  const changeGroup = async (g: string) => {
    if (!book) return;
    try {
      const next = await api.setBookGroup(book.id, g === UNGROUPED ? "" : g);
      setBook(next);
      await refreshBookshelf();
      setGroupOpen(false);
      toast.success(g === UNGROUPED ? "已移出分组" : `已加入「${g}」`, book.name);
    } catch (e) {
      toast.error("修改分组失败", cleanError(e));
    }
  };

  const switched = async (item: SearchItem, result: SourcePreview, idx: number) => {
    if (!book) return;
    rememberSwitchCandidate(book.id, item);
    const mapped = remapBookmarksForSwitch(book.id, book.sourceId, bookmarks, item, result);
    setBookmarks(mapped);
    setSourceOpen(false);
    toast.success("已切换"+item.sourceName,result.titles[idx]);
    await Promise.all([load(),refreshBookshelf(),refreshOverview()]);
  };

  const removeBook = async () => {
    if (!book) return;
    setRemoving(true);
    try {
      await api.removeBook(book.id);
      await Promise.all([refreshBookshelf(), refreshOverview()]);
      toast.success("已移出书架", book.name);
      navigate("/", { replace: true });
    } catch (e) {
      toast.error("移出失败", cleanError(e));
    } finally {
      setRemoving(false);
    }
  };

  // 加入书架立即生效，默认进入「未分组」；分组选择弹层只是可选项
  const addToShelf = async () => {
    if (!previewItem || adding) return;
    if (existing) {
      navigate(`/book/${existing.id}`);
      return;
    }
    setAdding(true);
    try {
      const created = await api.addBook({
        sourceId: previewItem.sourceId,
        bookUrl: previewItem.bookUrl,
        name: previewItem.name,
        author: previewItem.author,
        cover: previewItem.cover,
        intro: previewItem.intro,
        kind: previewItem.kind,
        wordCount: previewItem.wordCount,
        lastChapter: previewItem.lastChapter,
      });
      setAddedId(created.id);
      await refreshBookshelf();
      void useAppStore.getState().refreshSources();
      toast.success("已加入书架", created.name);
      setNewGroup("");
      setAddOpen(true);
    } catch (e) {
      toast.error("加入书架失败", cleanError(e));
    } finally {
      setAdding(false);
    }
  };

  const closeAddSheet = () => {
    if (adding) return;
    setAddOpen(false);
    setNewGroup("");
  };

  const assignAddedGroup = async (group: string) => {
    const bookId = addedId ?? existing?.id;
    if (!bookId) return;
    if (group === UNGROUPED) {
      closeAddSheet();
      return;
    }
    setAdding(true);
    try {
      await api.setBookGroup(bookId, group);
      await refreshBookshelf();
      setAddOpen(false);
      setNewGroup("");
      toast.success(`已加入「${group}」`, previewItem?.name);
    } catch (e) {
      toast.error("修改分组失败", cleanError(e));
    } finally {
      setAdding(false);
    }
  };

  const assignNewGroup = async () => {
    const name = newGroup.trim();
    const bookId = addedId ?? existing?.id;
    if (!name || !bookId || adding) return;
    if (name === "全部" || name === UNGROUPED || (settings.shelfGroups ?? []).includes(name)) {
      toast.error("分组名不可用", name === "全部" || name === UNGROUPED ? "保留名称" : "分组已存在");
      return;
    }
    setAdding(true);
    try {
      await persistSettings({ shelfGroups: [...(settings.shelfGroups ?? []), name] });
      await api.setBookGroup(bookId, name);
      await refreshBookshelf();
      setAddOpen(false);
      setNewGroup("");
      toast.success(`已加入「${name}」`, previewItem?.name);
    } catch (e) {
      toast.error("新建分组失败", cleanError(e));
    } finally {
      setAdding(false);
    }
  };

  // ---------- 渲染：预览模式 ----------
  if (preview || (!id && preview)) {
    if (!previewItem) {
      return (
        <div className="paper-card px-6 py-12 text-center">
          <p className="text-sm text-[var(--ux-ink-2)]">缺少书籍信息，请返回搜索页重新选择。</p>
          <button
            type="button"
            onClick={() => navigate("/search")}
            className="mt-4 h-10 rounded-full bg-[var(--ux-accent)] px-5 text-sm font-medium text-[var(--ux-on-accent)]"
          >
            去搜索
          </button>
        </div>
      );
    }
    const it = previewItem;
    return (
      <div className="page-enter mx-auto max-w-2xl">
        <div className="mb-4 flex items-center justify-between gap-2">
          <BackBar onBack={() => navigate(-1)} label="返回搜索" bare />
          <button
            type="button"
            disabled={adding}
            aria-label={existing ? "已在书架" : "加入书架"}
            title={existing ? "已在书架 · 点击查看详情" : "点击立即加入书架"}
            onClick={() => {
              if (existing) navigate(`/book/${existing.id}`);
              else void addToShelf();
            }}
            className={cn(
              "grid h-9 w-9 place-items-center rounded-full border transition-all active:scale-95 disabled:opacity-60",
              existing
                ? "border-[var(--ux-accent)] bg-[var(--ux-accent)] text-[var(--ux-on-accent)]"
                : "border-[var(--ux-line-2)] bg-[var(--ux-surface)] text-[var(--ux-ink-2)] hover:border-[var(--ux-accent)] hover:text-[var(--ux-accent)]",
            )}
          >
            {adding
              ? <Loader2 className="h-4 w-4 animate-spin" />
              : existing ? <BookmarkCheck className="h-4 w-4" /> : <Bookmark className="h-4 w-4" />}
          </button>
        </div>
        <div className="paper-card overflow-hidden p-5 md:p-7">
          <div className="flex gap-5">
            <BookCover cover={it.cover} name={it.name} className="cover-frame h-[144px] w-[108px] shrink-0" />
            <div className="min-w-0 flex-1">
              <div className="flex items-start gap-1.5">
                <h1 className="min-w-0 text-[22px] font-semibold leading-snug tracking-tight text-[var(--ux-ink)]">{it.name}</h1>
                <button
                  type="button"
                  aria-label="复制书名"
                  title="复制书名"
                  onClick={async () => {
                    try {
                      if (navigator.clipboard?.writeText) {
                        await navigator.clipboard.writeText(it.name);
                      } else {
                        const ta = document.createElement("textarea");
                        ta.value = it.name;
                        ta.style.position = "fixed";
                        ta.style.opacity = "0";
                        document.body.appendChild(ta);
                        ta.select();
                        document.execCommand("copy");
                        document.body.removeChild(ta);
                      }
                      toast.success("已复制书名", it.name);
                    } catch {
                      toast.error("复制失败", "请手动长按选择文字");
                    }
                  }}
                  className="mt-1 grid h-8 w-8 shrink-0 place-items-center rounded-full text-[var(--ux-ink-3)] hover:bg-[var(--ux-surface-2)] hover:text-[var(--ux-ink)]"
                >
                  <Copy className="h-4 w-4" />
                </button>
              </div>
              <p className="mt-1.5 text-sm text-[var(--ux-ink-2)]">{it.author || "未知作者"}</p>
              <div className="mt-3 flex flex-wrap gap-1.5">
                <span className="rounded-full bg-[var(--ux-accent-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--ux-accent)]">{it.sourceName}</span>
                {it.kind && <span className="rounded-full bg-[var(--ux-surface-2)] px-2.5 py-1 text-[11px] text-[var(--ux-ink-2)]">{it.kind}</span>}
                {it.wordCount && <span className="rounded-full bg-[var(--ux-surface-2)] px-2.5 py-1 text-[11px] text-[var(--ux-ink-2)]">{it.wordCount}</span>}
              </div>
              {it.lastChapter && <p className="mt-3 truncate text-xs text-[var(--ux-ink-3)]">最新：{it.lastChapter}</p>}
            </div>
          </div>
          {it.intro && (
            <div className="mt-5 rounded-[18px] bg-[var(--ux-surface-2)] p-4">
              <p className="mb-1.5 text-xs font-semibold text-[var(--ux-ink-2)]">简介</p>
              <p className="whitespace-pre-wrap text-[13px] leading-6 text-[var(--ux-ink)]">{it.intro}</p>
            </div>
          )}
          <div className="mt-6 flex gap-2.5">
            {existing ? (
              <button
                type="button"
                onClick={() => navigate(`/book/${existing.id}`)}
                className="h-12 flex-1 rounded-full bg-[var(--ux-accent)] text-sm font-medium text-[var(--ux-on-accent)]"
              >
                已在书架 · 查看详情
              </button>
            ) : (
              <button
                type="button"
                disabled={adding}
                onClick={() => void addToShelf()}
                className="h-12 flex-1 rounded-full bg-[var(--ux-accent)] text-sm font-medium text-[var(--ux-on-accent)] disabled:opacity-60"
              >
                {adding ? "正在加入…" : "加入书架"}
              </button>
            )}
            <button
              type="button"
              onClick={() => setCatalogOpen(true)}
              className="inline-flex h-12 shrink-0 items-center justify-center gap-1.5 rounded-full border border-[var(--ux-accent)] bg-[var(--ux-surface)] px-5 text-sm font-medium text-[var(--ux-accent)] transition-transform active:scale-95"
            >
              <List className="h-4 w-4" />
              目录
            </button>
          </div>
        </div>

        <Sheet
          open={addOpen}
          onClose={closeAddSheet}
          title="已加入书架"
          description={`《${it.name}》已放入「${UNGROUPED}」；分组可选，直接关闭即可`}
        >
          <div className="flex flex-col gap-2">
            <button
              type="button"
              disabled={adding}
              onClick={() => void assignAddedGroup(UNGROUPED)}
              className="flex items-center justify-between rounded-[16px] bg-[var(--ux-surface-2)] px-4 py-3 text-left text-sm font-medium text-[var(--ux-ink)] disabled:opacity-50"
            >
              {UNGROUPED}
              <span className="text-xs text-[var(--ux-ink-3)]">默认</span>
            </button>
            {(settings.shelfGroups ?? [])
              .filter((g) => g !== "全部" && g !== UNGROUPED)
              .map((g) => (
                <button
                  key={g}
                  type="button"
                  disabled={adding}
                  onClick={() => void assignAddedGroup(g)}
                  className="flex items-center justify-between rounded-[16px] bg-[var(--ux-surface-2)] px-4 py-3 text-left text-sm font-medium text-[var(--ux-ink)] disabled:opacity-50"
                >
                  {g}
                </button>
              ))}
            <div className="mt-1 flex gap-2">
              <input
                value={newGroup}
                onChange={(e) => setNewGroup(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) void assignNewGroup();
                }}
                maxLength={20}
                placeholder="新建分组并加入"
                className="h-11 min-w-0 flex-1 rounded-[14px] border border-[var(--ux-line)] bg-[var(--ux-surface)] px-3.5 text-sm outline-none placeholder:text-[var(--ux-ink-3)] focus:border-[var(--ux-accent)]"
              />
              <button
                type="button"
                disabled={!newGroup.trim() || adding}
                onClick={() => void assignNewGroup()}
                className="h-11 shrink-0 rounded-full bg-[var(--ux-ink)] px-4 text-xs font-medium text-[var(--ux-page)] disabled:opacity-40"
              >
                新建并加入
              </button>
            </div>
          </div>
        </Sheet>
        <CatalogPreviewSheet
          open={catalogOpen}
          onClose={() => setCatalogOpen(false)}
          bookName={it.name}
          sourceName={it.sourceName}
          author={it.author}
          bookId={existing?.id}
          sourceId={existing ? undefined : it.sourceId}
          bookUrl={existing ? undefined : it.bookUrl}
          currentIdx={existing?.currentChapterIdx}
          closeLabel="返回书籍预览"
        />
      </div>
    );
  }

  if (loading) {
    return (
      <div className="page-enter mx-auto max-w-3xl">
        <div className="h-8 w-28 animate-pulse rounded-full bg-[var(--ux-surface-3)]" />
        <div className="mt-4 h-56 animate-pulse rounded-[26px] bg-[var(--ux-surface-3)]" />
        <div className="mt-4 h-40 animate-pulse rounded-[26px] bg-[var(--ux-surface-3)]" />
      </div>
    );
  }

  if (error || !book) {
    return (
      <div className="page-enter mx-auto max-w-xl">
        <BackBar onBack={() => navigate("/")} label="返回书架" />
        <div className="paper-card flex flex-col items-center px-6 py-12 text-center">
          <div className="grid h-14 w-14 place-items-center rounded-[20px] bg-[rgb(var(--ux-danger-rgb)/0.12)] text-[var(--ux-danger)]">
            <AlertCircle className="h-6 w-6" />
          </div>
          <h2 className="mt-4 text-base font-semibold text-[var(--ux-ink)]">无法打开这本书</h2>
          <p className="mt-2 max-w-sm break-words text-sm text-[var(--ux-ink-2)]">{error ?? "书籍不存在或已移出书架。"}</p>
          <div className="mt-5 flex gap-2">
            <button type="button" onClick={() => void load()} className="h-10 rounded-full border border-[var(--ux-line)] px-5 text-sm font-medium text-[var(--ux-ink)]">
              重试
            </button>
            <button type="button" onClick={() => navigate("/")} className="h-10 rounded-full bg-[var(--ux-accent)] px-5 text-sm font-medium text-[var(--ux-on-accent)]">
              返回书架
            </button>
          </div>
        </div>
      </div>
    );
  }

  const hasStarted = book.currentChapterIdx >= 0;
  const cachedChapters = job ? job.done : 0;
  const totalForCache = job?.total ?? chapters.length;
  const cacheActive = job && (job.status === "running" || job.status === "paused");
  const cachePct = job && job.total > 0 ? Math.min(100, Math.round((job.done / job.total) * 100)) : 0;
  const orderedChapters = chapterReverse ? [...chapters].reverse() : chapters;
  const shownChapters = orderedChapters.slice(0, chapterLimit);
  const sourcePassed = sources.find((s) => s.id === book.sourceId)?.testOk === true;
  const groups = (settings.shelfGroups ?? []).filter((g) => g !== "全部" && g !== UNGROUPED);

  return (
    <div className="mx-auto max-w-3xl pb-24">
      <div className="mb-3 flex items-center justify-between gap-2">
        <BackBar onBack={() => (window.history.length > 1 ? navigate(-1) : navigate("/"))} label="返回" bare />
        <button
          type="button"
          aria-label="移出书架"
          title="已在书架 · 点击移出"
          onClick={() => setRemoveOpen(true)}
          className="grid h-10 w-10 place-items-center rounded-full border border-[var(--ux-line)] bg-[var(--ux-surface)] text-[var(--ux-accent)] transition-transform active:scale-95"
        >
          <BookmarkCheck className="h-[18px] w-[18px]" />
        </button>
      </div>

      {/* 书籍信息 Hero（移动端居中，桌面端左右排） */}
      <section className="flex flex-col items-center py-3 text-center md:paper-card md:flex-row md:items-start md:gap-6 md:p-7 md:text-left">
        <div className="relative h-[190px] w-[142px] shrink-0 md:h-[180px] md:w-[135px]">
          <BookCover
            cover={book.cover}
            name={book.name}
            className={cn(
              "h-full w-full rounded-[14px] shadow-[0_16px_36px_rgba(0,0,0,0.18)]",
              !sourcePassed && "grayscale",
            )}
          />
          {!sourcePassed && <UnverifiedCoverMark />}
        </div>
        <div className="mt-4 w-full min-w-0 flex-1 md:mt-0">
          <div className="flex items-center justify-center gap-1.5 md:justify-start">
            <h1 className="min-w-0 text-[22px] font-bold leading-snug tracking-tight text-[var(--ux-ink-2)] md:text-[26px]">
              {book.name}
            </h1>
            <button
              type="button"
              aria-label="复制书名"
              title="复制书名"
              onClick={() => void copyTitle()}
              className="grid h-7 w-7 shrink-0 place-items-center rounded-full text-[var(--ux-ink-3)] hover:bg-[var(--ux-surface-2)] hover:text-[var(--ux-ink)]"
            >
              <Copy className="h-3.5 w-3.5" />
            </button>
          </div>
          <p className="mt-1.5 text-[13.5px] text-[var(--ux-ink-2)]">
            {book.author || "未知作者"}
            {" · "}
            <button
              type="button"
              onClick={() => navigate(`/sources/${book.sourceId}`)}
              title={sourcePassed ? "书源校验通过" : "书源未检测通过"}
              className="inline-flex items-center gap-1 align-middle transition-colors hover:text-[var(--ux-accent)]"
            >
              <span>{book.sourceName || "未知书源"}</span>
              <SourceStatusIcon
                passed={sourcePassed}
                className={sourcePassed ? "h-3.5 w-3.5 text-[var(--ux-mint)]" : "h-3.5 w-3.5 text-[var(--ux-danger)]"}
              />
            </button>
          </p>
          <div className="mt-3 flex items-center justify-center gap-1 md:justify-start">
            {book.kind && (
              <span className="min-w-0 truncate rounded-[6px] bg-[var(--ux-surface-2)] px-1.5 py-[5.5px] text-[11px] font-medium leading-none text-[var(--ux-ink-2)]">
                {book.kind}
              </span>
            )}
            {book.wordCount && (
              <span className="min-w-0 truncate rounded-[6px] bg-[var(--ux-surface-2)] px-1.5 py-[5.5px] text-[11px] font-medium leading-none text-[var(--ux-ink-2)]">
                {book.wordCount}
              </span>
            )}
            <button
              type="button"
              onClick={() => setGroupOpen(true)}
              className="inline-flex h-[22px] min-w-0 items-center whitespace-nowrap rounded-[6px] bg-[var(--ux-accent-soft)] px-2 text-[11px] font-medium leading-none text-[var(--ux-accent)] transition-opacity hover:opacity-85"
            >
              <span className="truncate">分组：{book.group || UNGROUPED}</span>▾
            </button>
            <button
              type="button"
              onClick={() => setSourceOpen(true)}
              className="inline-flex h-[22px] shrink-0 items-center gap-1 whitespace-nowrap rounded-[6px] border border-[var(--ux-line)] bg-[var(--ux-surface)] px-2 text-[11px] font-medium leading-none text-[var(--ux-accent)] transition-colors hover:border-[var(--ux-accent)]"
            >
              <Repeat2 className="h-3 w-3 shrink-0" />
              换源
            </button>
          </div>
          {hasStarted && (
            <p className="mt-2.5 text-[12px] text-[var(--ux-ink-3)]">
              读到 第 {book.currentChapterIdx + 1}/{book.totalChapters || "?"} 章
              {book.currentChapterTitle ? ` · ${book.currentChapterTitle}` : ""}
            </p>
          )}
        </div>
      </section>

      {/* 3 列快捷操作 */}
      <section className="mt-4 grid grid-cols-3 gap-2">
        <button
          type="button"
          disabled={refreshing}
          onClick={() => void refresh()}
          className="flex flex-col items-center gap-1.5 rounded-[14px] border border-[var(--ux-line)] bg-[var(--ux-surface)] px-2 py-3 text-[12px] font-medium text-[var(--ux-ink)] transition-transform active:scale-[0.96] disabled:opacity-50"
        >
          <RefreshCw className={cn("h-[17px] w-[17px]", refreshing && "animate-spin")} />
          {refreshing ? "同步中…" : "刷新目录"}
        </button>
        <button
          type="button"
          disabled={cacheBusy || chapters.length === 0 || Boolean(cacheActive)}
          onClick={() =>
            void cacheAction(
              () => api.startBulkCache(book.id, hasStarted ? book.currentChapterIdx + 1 : 0, null),
              "已加入后台缓存队列",
            )
          }
          className="flex flex-col items-center gap-1.5 rounded-[14px] border border-[var(--ux-line)] bg-[var(--ux-surface)] px-2 py-3 text-[12px] font-medium text-[var(--ux-ink)] transition-transform active:scale-[0.96] disabled:opacity-50"
        >
          <HardDriveDownload className="h-[17px] w-[17px]" />
          {cacheActive ? `缓存中 ${cachePct}%` : hasStarted ? "缓存后续" : "缓存整本"}
        </button>
        <button
          type="button"
          onClick={() => { setCatalogStart(hasStarted ? book.currentChapterIdx : 0); setCatalogOpen(true); }}
          className="flex flex-col items-center gap-1.5 rounded-[14px] border border-[var(--ux-line)] bg-[var(--ux-surface)] px-2 py-3 text-[12px] font-medium text-[var(--ux-ink)] transition-transform active:scale-[0.96]"
        >
          <List className="h-[17px] w-[17px]" />
          全部章节
        </button>
      </section>

      {/* 目录状态放在刷新按钮下方，避免被简介和离线缓存卡片推远 */}
      {(chapters.length > 0 || refreshNotice || book.tocSyncedAt > 0) && (
        <section
          className={cn(
            "mt-3 flex items-center justify-between gap-3 rounded-[16px] border px-3.5 py-2.5 transition-colors",
            refreshNotice
              ? "border-[var(--ux-accent)] bg-[var(--ux-accent-soft)] shadow-[0_6px_20px_rgb(var(--ux-accent-rgb)/0.14)]"
              : "border-[var(--ux-line)] bg-[var(--ux-surface)]",
          )}
        >
          <div className="min-w-0">
            <p className={cn("text-[12px] font-semibold leading-none", refreshNotice ? "text-[var(--ux-accent)]" : "text-[var(--ux-ink-2)]")}>
              {refreshNotice ? "目录已更新" : "书籍目录"}
            </p>
            <p
              className="mt-1.5 truncate text-[11px] leading-none text-[var(--ux-ink-3)]"
              title={book.tocSyncedAt > 0 ? new Date(book.tocSyncedAt).toLocaleString() : undefined}
            >
              {book.tocSyncedAt > 0 ? `上次更新：${formatRelativeTime(book.tocSyncedAt)}` : "尚未同步目录"}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <span
              key={`chapter-count-${refreshNotice?.id ?? 0}`}
              aria-live="polite"
              className={cn(
                "inline-block text-[14px] font-semibold tabular-nums",
                refreshNotice ? "chapter-count-pulse text-[var(--ux-accent)]" : "text-[var(--ux-ink)]",
              )}
            >
              {chapters.length > 0 ? `共 ${chapters.length} 章` : "暂无目录"}
            </span>
            {refreshNotice && (
              <span
                key={`chapter-delta-${refreshNotice.id}`}
                className={cn(
                  "chapter-delta-pop inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-bold leading-none",
                  refreshNotice.delta > 0
                    ? "bg-[var(--ux-accent)] text-[var(--ux-on-accent)] shadow-[0_4px_12px_rgb(var(--ux-accent-rgb)/0.35)]"
                    : "bg-[var(--ux-surface)] text-[var(--ux-accent)]",
                )}
              >
                {refreshNotice.delta > 0
                  ? `+${refreshNotice.delta} 章`
                  : refreshNotice.delta < 0
                    ? `${refreshNotice.delta} 章`
                    : "已是最新"}
              </span>
            )}
          </div>
        </section>
      )}

      {/* 简介 */}
      {book.intro && (
        <section className="paper-card mt-3.5 rounded-[18px] p-4">
          <p className={cn("whitespace-pre-wrap text-[13.5px] leading-[1.7] text-[var(--ux-ink-2)]", !introOpen && "line-clamp-3")}>
            {book.intro}
          </p>
          {book.intro.length > 80 && (
            <button
              type="button"
              onClick={() => setIntroOpen((v) => !v)}
              className="mt-1.5 inline-flex items-center gap-1 text-[12.5px] font-semibold text-[var(--ux-accent)]"
            >
              {introOpen ? "收起简介" : "展开简介"}
              <ChevronDown className={cn("h-3.5 w-3.5 transition-transform", introOpen && "rotate-180")} />
            </button>
          )}
        </section>
      )}

      {/* 离线缓存状态（仅当有缓存任务或需要精细控制时展示） */}
      {job && (
        <section className="paper-card mt-3.5 rounded-[18px] p-4">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="flex items-center gap-2 text-[14px] font-semibold text-[var(--ux-ink)]">
                <HardDriveDownload className="h-4 w-4 text-[var(--ux-accent)]" />
                离线缓存
              </p>
              <p className="mt-1 text-xs leading-relaxed text-[var(--ux-ink-2)]">
                {job.status === "running"
                  ? `正在缓存 ${job.done}/${job.total} 章${job.waitReason === "cooldown" ? " · 站点冷却中" : ""}`
                  : job.status === "paused"
                    ? `已暂停 · 完成 ${job.done}/${job.total} 章`
                    : job.status === "done"
                      ? `${job.failed ? "缓存结束，部分失败" : "全部缓存完成"} · ${job.done}/${job.total} 章`
                      : job.status === "error"
                        ? `缓存中断：${job.lastError || "未知错误"}`
                        : `已缓存 ${job.done}/${job.total} 章`}
              </p>
            </div>
            {(job.status === "running" || job.status === "paused") && (
              <span className="shrink-0 text-sm font-semibold tabular-nums text-[var(--ux-accent)]">{cachePct}%</span>
            )}
          </div>
          {totalForCache > 0 && (
            <div className="mt-2.5 h-1.5 overflow-hidden rounded-full bg-[var(--ux-surface-2)]">
              <div className="h-full rounded-full bg-[var(--ux-accent)] transition-[width]" style={{ width: `${cachePct}%` }} />
            </div>
          )}
          <div className="mt-3 flex flex-wrap gap-2">
            {job.status === "running" && (
              <button
                type="button"
                disabled={cacheBusy}
                onClick={() => void cacheAction(() => api.pauseBulkCache(book.id), "已暂停缓存")}
                className="inline-flex h-8 items-center gap-1.5 rounded-full border border-[var(--ux-line-2)] px-3.5 text-xs font-medium text-[var(--ux-ink)]"
              >
                <Pause className="h-3.5 w-3.5" />
                暂停
              </button>
            )}
            {job.status === "paused" && (
              <button
                type="button"
                disabled={cacheBusy}
                onClick={() => void cacheAction(() => api.resumeBulkCache(book.id), "继续缓存")}
                className="inline-flex h-8 items-center gap-1.5 rounded-full border border-[var(--ux-line-2)] px-3.5 text-xs font-medium text-[var(--ux-ink)]"
              >
                <Play className="h-3.5 w-3.5" />
                继续
              </button>
            )}
            {cacheActive && (
              <button
                type="button"
                disabled={cacheBusy}
                onClick={() => void cacheAction(() => api.cancelBulkCache(book.id), "已取消缓存任务")}
                className="inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-xs font-medium text-[var(--ux-danger)]"
              >
                取消任务
              </button>
            )}
          </div>
          {job.failed > 0 && (
            <details className="mt-2 text-xs">
              <summary className="cursor-pointer py-2">失败 {job.failed} 章 · 已缓存 {cachedChapters} 章</summary>
              <div className="max-h-52 overflow-y-auto break-all">
                {job.failures?.map(f => <div key={f.idx} className="py-1.5">
                  {f.title}{f.attempts > 0 && ` · 已尝试 ${f.attempts} 次`}
                  <p className="opacity-65">{f.error}</p>
                </div>)}
                {job.failed > (job.failures?.length ?? 0) && "旧任务没有记录章节明细，可重新缓存以补齐缺失章节。"}
              </div>
            </details>
          )}
        </section>
      )}

      {/* 书签 */}
      {bookmarks.length > 0 && (
        <section className="paper-card mt-4 p-5 md:p-6">
          <p className="mb-3 flex items-center gap-2 text-[15px] font-semibold text-[var(--ux-ink)]">
            <BookmarkCheck className="h-4 w-4 text-[var(--ux-accent)]" />
            书签
          </p>
          <div className="flex flex-col gap-1.5">
            {bookmarks.map((bm) => (
              <button
                key={bm.at}
                disabled={!!bm.origin}
                type="button"
                onClick={() => navigate(`/read/${book.id}?chapter=${bm.chapterIdx}`)}
                className="flex items-center justify-between rounded-[14px] bg-[var(--ux-surface-2)] px-3.5 py-2.5 text-left"
              >
                <span className="min-w-0 truncate text-[13px] text-[var(--ux-ink)]">
                  {bm.origin ? "原书源书签 · " : ""}{bm.chapterTitle}
                </span>
                <span className="ml-3 shrink-0 text-[11px] text-[var(--ux-ink-3)]">{formatRelativeTime(bm.at)}</span>
              </button>
            ))}
          </div>
        </section>
      )}

      {/* 目录预览 */}
      <section className="paper-card mt-3.5 overflow-hidden rounded-[18px]">
        <div className="flex items-center justify-between gap-2 px-4 pb-2 pt-4 md:px-5">
          <p className="text-[13.5px] font-semibold text-[var(--ux-ink)]">目录预览</p>
          <div className="flex shrink-0 items-center gap-2">
            {chapters.length > 1 && (
              <button
                type="button"
                aria-label={chapterReverse ? "切换为正序" : "切换为倒序"}
                onClick={() => setChapterReverse((v) => !v)}
                className="inline-flex h-7 items-center gap-1 rounded-full bg-[var(--ux-surface-2)] px-2.5 text-[11px] font-medium text-[var(--ux-accent)]"
              >
                <ArrowUpDown className="h-3.5 w-3.5" />
                {chapterReverse ? "倒序" : "正序"}
              </button>
            )}
          </div>
        </div>
        {chapters.length === 0 ? (
          <div className="px-4 pb-5 text-sm text-[var(--ux-ink-2)] md:px-5">
            这本书还没有目录。
            <button type="button" onClick={() => void refresh()} className="ml-1 font-medium text-[var(--ux-accent)]">
              立即同步
            </button>
          </div>
        ) : (
          <>
            <div className="max-h-[520px] overflow-y-auto px-4 pb-2 md:px-5">
              {shownChapters.map((ch) => {
                const active = ch.idx === book.currentChapterIdx;
                const read = hasStarted && ch.idx <= book.currentChapterIdx;
                return (
                  <button
                    key={ch.idx}
                    type="button"
                    onClick={() => { setCatalogStart(ch.idx); setCatalogOpen(true); }}
                    className={cn(
                      "copyable flex w-full items-center justify-between gap-3 border-b border-[var(--ux-line)] py-3 text-left text-[13.5px] last:border-0",
                      active ? "font-semibold text-[var(--ux-accent)]" : "text-[var(--ux-ink)] hover:text-[var(--ux-accent)]",
                    )}
                  >
                    <span className="min-w-0 flex-1 truncate">{ch.title}</span>
                    <span className={cn("shrink-0 text-[11.5px]", active ? "text-[var(--ux-accent)]" : "text-[var(--ux-ink-3)]")}>
                      {active ? "当前" : read ? "已读" : ""}
                    </span>
                  </button>
                );
              })}
            </div>
            {chapters.length > chapterLimit && (
              <div className="grid grid-cols-2 divide-x divide-[var(--ux-line)] border-t border-[var(--ux-line)]">
                <button
                  type="button"
                  onClick={() => setChapterLimit((n) => n + 50)}
                  className="py-3 text-xs font-medium text-[var(--ux-ink-2)] hover:bg-[var(--ux-surface-2)]"
                >
                  展开更多（余 {chapters.length - chapterLimit} 章）
                </button>
                <button
                  type="button"
                  onClick={() => { setCatalogStart(hasStarted ? book.currentChapterIdx : 0); setCatalogOpen(true); }}
                  className="py-3 text-xs font-semibold text-[var(--ux-accent)] hover:bg-[var(--ux-surface-2)]"
                >
                  打开完整目录
                </button>
              </div>
            )}
          </>
        )}
      </section>

      {/* 浮动操作按钮：听书 + 继续阅读 */}
      <div className="pointer-events-none fixed inset-x-0 bottom-0 z-30 flex justify-center px-4 pb-[max(18px,env(safe-area-inset-bottom))] md:left-[236px]">
        <div className="pointer-events-auto flex w-full max-w-[380px] items-center gap-2 rounded-full border border-[var(--ux-line)] bg-[rgb(var(--ux-surface-rgb)/0.94)] p-1.5 shadow-[var(--ux-shadow-float)] backdrop-blur-md">
          <button
            type="button"
            onClick={() => navigate(`/read/${book.id}?tts=1`)}
            className="inline-flex h-[46px] shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-full bg-[var(--ux-surface-2)] px-5 text-[14px] font-semibold text-[var(--ux-ink)] transition-transform active:scale-[0.97]"
          >
            <Headphones className="h-4 w-4" />
            听书
          </button>
          <button
            type="button"
            onClick={() => navigate(`/read/${book.id}`)}
            className="inline-flex h-[46px] flex-1 items-center justify-center whitespace-nowrap rounded-full bg-[var(--ux-accent)] text-[14.5px] font-semibold text-[var(--ux-on-accent)] transition-transform active:scale-[0.98]"
          >
            {hasStarted ? "继续阅读" : "开始阅读"}
          </button>
        </div>
      </div>

      {/* ---- 弹层：分组 / 换源 ---- */}

      <Sheet open={groupOpen} onClose={() => setGroupOpen(false)} title="修改分组" description={`为《${book.name}》选择分组`}>
        <div className="flex flex-col gap-2">
          {[...groups, UNGROUPED].map((g) => {
            const active = (book.group || UNGROUPED) === g;
            return (
              <button
                key={g}
                type="button"
                onClick={() => void changeGroup(g)}
                className={cn(
                  "flex items-center justify-between rounded-[16px] px-4 py-3 text-left text-sm",
                  active ? "bg-[var(--ux-accent-soft)] font-medium text-[var(--ux-accent)]" : "bg-[var(--ux-surface-2)] text-[var(--ux-ink)]",
                )}
              >
                {g}
                {active && <Check className="h-4 w-4" />}
              </button>
            );
          })}
        </div>
      </Sheet>

      {sourceOpen && book && (
        <SourceSwitchSheet
          book={book}
          bookmarks={bookmarks}
          onClose={() => setSourceOpen(false)}
          onSwitched={switched}
        />
      )}

      <CatalogPreviewSheet
        open={catalogOpen}
        onClose={() => setCatalogOpen(false)}
        bookName={book.name}
        sourceName={book.sourceName}
        author={book.author}
        bookId={book.id}
        currentIdx={book.currentChapterIdx}
        startIdx={catalogStart}
        defaultReverse
        closeLabel="返回书籍详情"
      />

      <ConfirmDialog
        open={removeOpen}
        onOpenChange={setRemoveOpen}
        title="移出书架？"
        description={`将《${book.name}》移出书架，已缓存的目录、正文与阅读进度会一并删除。`}
        confirmLabel="移出书架"
        danger
        loading={removing}
        onConfirm={removeBook}
      />
    </div>
  );
}

function BackBar({ onBack, label, bare }: { onBack: () => void; label: string; bare?: boolean }) {
  return (
    <button
      type="button"
      onClick={onBack}
      className={cn(
        "inline-flex items-center gap-1.5 text-sm font-medium text-[var(--ux-ink-2)] transition-colors hover:text-[var(--ux-ink)]",
        !bare && "mb-4",
      )}
    >
      <ArrowLeft className="h-4 w-4" />
      {label}
    </button>
  );
}
