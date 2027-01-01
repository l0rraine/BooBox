import { useCallback, useEffect, useRef, useState } from "react";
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
  RefreshCw,
  BookmarkPlus,
  BookOpen,
  ChevronRight,
  CircleCheck,
  Folder,
  Globe,
  Trash2,
} from "lucide-react";
import { SourceSwitchSheet } from "@/components/SourceSwitchSheet";
import { CatalogPreviewSheet } from "@/components/CatalogPreviewSheet";
import { BookCover } from "@/components/BookCover";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { SourceStatusIcon, UnverifiedCoverMark } from "@/components/SourceStatus";
import { Sheet } from "@/components/ui/sheet";
import { api } from "@/lib/api";
import { copyText } from "@/lib/copyText";
import { cleanError, cn, formatRelativeTime } from "@/lib/utils";
import { useAppStore } from "@/store/app";
import { useRecentAdds } from "@/store/recentAdds";
import { observeCacheJob } from "@/store/cacheTasks";
import { notifyBackgroundTaskStarted, showBackgroundTaskPanel } from "@/store/backgroundTasks";
import {
  readBookmarks,
  rememberSwitchCandidate,
  remapBookmarksForSwitch,
  writeBookmarks,
  type Bookmark as BookmarkRecord,
} from "@/lib/sourceSwitch";
import { toast } from "@/store/toast";
import { goBack, readerFrom } from "@/lib/backNavigation";
import type { Book, CacheJob, Chapter, SearchItem, SourcePreview } from "@/lib/types";

import "./BookDetail.css";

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
  const [refreshNotice, setRefreshNotice] = useState<{ delta: number; error?: never } | { error: string; delta?: never } | null>(null);
  const refreshVersion = useRef(0);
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

  const [bookmarks, setBookmarks] = useState<BookmarkRecord[]>(() =>
    readBookmarks().filter((b) => b.bookId === id),
  );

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
    refreshVersion.current++;
    setRefreshing(false);
    setRefreshNotice(null);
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

  const removeBookmark = (bm: BookmarkRecord) => {
    const all = readBookmarks();
    const next = all.filter((b) => !(b.bookId === bm.bookId && b.at === bm.at));
    writeBookmarks(next);
    setBookmarks(next.filter((b) => b.bookId === id));
    toast.success("已移除书签");
  };

  const copyTitle = async () => {
    const title = book?.name || previewItem?.name || "";
    if (!title) return;
    try {
      await copyText(title);
      toast.success("已复制书名", title);
    } catch {
      toast.error("复制失败", "请手动长按选择文字");
    }
  };

  const refresh = async () => {
    if (!book || refreshing) return;
    const version = ++refreshVersion.current;
    setRefreshing(true);
    setRefreshNotice(null);
    try {
      const previousCount = chapters.length || book.totalChapters;
      const res = await api.refreshBook(book.id);
      if (version !== refreshVersion.current) return;
      setBook(res.book);
      setChapters(res.chapters);
      setRefreshNotice({ delta: res.total - previousCount });
      // 目录已保存，书架或统计刷新失败不影响本次同步结果。
      void Promise.all([refreshBookshelf(), refreshOverview()]).catch((e) =>
        toast.error("书架信息更新失败", cleanError(e)),
      );
    } catch (e) {
      if (version === refreshVersion.current) setRefreshNotice({ error: cleanError(e) });
    } finally {
      if (version === refreshVersion.current) setRefreshing(false);
    }
  };

  const startCache = async () => {
    if (!book) return;
    setCacheBusy(true);
    try {
      // 不传范围：后端只下载这本书还没缓存的章节，已下载的一章都不会重下。
      const j = await api.startBulkCache(book.id, null, null);
      setJob(j);
      observeCacheJob(j);
      // 进度只在底部动作条里，按钮下方不再显示，所以必须告诉用户怎么找回来。
      notifyBackgroundTaskStarted("已加入后台缓存队列");
      void refreshOverview();
    } catch (e) {
      const message = cleanError(e);
      if (message.includes("都已缓存")) toast.info("无需缓存", message);
      else toast.error("缓存操作失败", message);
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
    const targetId = preview ? existing?.id : book?.id;
    if (!targetId) return;
    setRemoving(true);
    try {
      await api.removeBook(targetId);
      await Promise.all([refreshBookshelf(), refreshOverview()]);
      toast.success("已移出书架", previewItem?.name ?? book?.name);
      if (preview) {
        setRemoveOpen(false);
        setAddOpen(false);
        return;
      }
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
    if (existing) return;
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
      // 记录这次加入的书：回书架时把它排到当前分组第一位（与搜索页直加一致）。
      if (created.id) useRecentAdds.getState().record([created.id]);
      // 弹层本身就是「已加入书架」的反馈，不再叠一条顶部成功提示。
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
      <div className="mx-auto max-w-2xl pb-24">
        <div className="mb-3 grid grid-cols-[1fr_auto_1fr] items-center gap-2">
          <BackBar onBack={() => navigate(-1)} label="返回搜索" bare />
          <span className="font-semibold">书籍详情</span>
          <button
            type="button"
            disabled={adding || removing}
            aria-label={existing ? "移出书架" : "加入书架"}
            title={existing ? "点击移出书架" : "点击立即加入书架"}
            onClick={() => {
              if (existing) setRemoveOpen(true);
              else void addToShelf();
            }}
            className={cn(
              "grid h-9 w-9 justify-self-end place-items-center rounded-full border transition-all active:scale-95 disabled:opacity-60",
              existing
                ? "border-[var(--ux-line-2)] bg-[var(--ux-surface)] text-[var(--ux-danger)] hover:border-[var(--ux-danger)]"
                : "border-[var(--ux-line-2)] bg-[var(--ux-surface)] text-[var(--ux-ink-2)] hover:border-[var(--ux-accent)] hover:text-[var(--ux-accent)]",
            )}
          >
            {adding || removing
              ? <Loader2 className="h-4 w-4 animate-spin" />
              : existing ? <Trash2 className="h-4 w-4" /> : <Bookmark className="h-4 w-4" />}
          </button>
        </div>
        <DetailHero item={it}>
          <div className="mb-2 flex items-center gap-2 rounded-xl bg-[var(--ux-accent-soft)] px-3 py-3 text-left text-[13px] text-[var(--ux-accent)]">
            <Globe size={18} className="shrink-0" />
            <span className="shrink-0">当前书源</span>
            <strong className="ml-1 border-l border-current/30 pl-3 text-sm [overflow-wrap:anywhere]">{it.sourceName || "未知书源"}</strong>
          </div>
        </DetailHero>

        {(it.intro || it.lastChapter) && (
          <section className="paper-card mt-3 px-4 md:px-6">
            {it.intro && (
              <div className="py-4">
                <h2 className="mb-2 font-semibold">书籍简介</h2>
                <p className="whitespace-pre-wrap text-[15px] leading-[1.85] text-[var(--ux-ink-2)] [overflow-wrap:anywhere]">{it.intro}</p>
              </div>
            )}
            {it.lastChapter && (
              <button type="button" onClick={() => setCatalogOpen(true)}
                className="flex w-full items-center gap-2 border-t border-[var(--ux-line)] py-4 text-left text-[13px] first:border-0">
                <BookOpen size={16} className="shrink-0" />
                <span className="shrink-0 font-semibold text-[var(--ux-accent)]">最新</span>
                <span className="flex-1 truncate">{it.lastChapter}</span>
                <ChevronRight size={16} className="shrink-0 text-[var(--ux-ink-2)]" />
              </button>
            )}
          </section>
        )}

        <DetailActions>
          <button type="button" className={secondaryAction} onClick={() => setCatalogOpen(true)}>
            <List size={17} /> 目录
          </button>
          {existing ? (
            <button type="button" className={primaryAction} onClick={() => navigate(`/read/${existing.id}`)}>
              <BookOpen size={17} /> 去阅读
            </button>
          ) : (
            <button type="button" disabled={adding} onClick={() => void addToShelf()} className={primaryAction}>
              {adding ? <Loader2 size={17} className="animate-spin" /> : <BookmarkPlus size={17} />}
              {adding ? "正在加入…" : "加入书架"}
            </button>
          )}
        </DetailActions>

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
          shelfId={existing?.id}
          sourceId={it.sourceId}
          bookUrl={it.bookUrl}
          currentIdx={existing?.currentChapterIdx}
          closeLabel="返回书籍预览"
        />
        <ConfirmDialog
          open={removeOpen}
          onOpenChange={setRemoveOpen}
          title="移出书架？"
          description={`将《${it.name}》移出书架，已缓存的目录、正文与阅读进度会一并删除。`}
          confirmLabel="移出书架"
          danger
          loading={removing}
          onConfirm={removeBook}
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
  const total = chapters.length || book.totalChapters;
  const progress = total > 0 ? Math.min(100, Math.round((book.currentChapterIdx + 1) * 1000 / total) / 10) : null;
  const latest = chapters[chapters.length - 1]?.title || book.lastChapter;
  const syncedAt = book.tocSyncedAt > 0 ? new Date(book.tocSyncedAt).toLocaleString("zh-CN", { hour12: false }) : "";
  const failed = !!refreshNotice?.error;
  const delta = refreshNotice?.delta;
  const cacheActive = job && (job.status === "running" || job.status === "paused");
  const orderedChapters = chapterReverse ? [...chapters].reverse() : chapters;
  const shownChapters = orderedChapters.slice(0, chapterLimit);
  const sourcePassed = sources.find((s) => s.id === book.sourceId)?.testOk === true;
  const groups = (settings.shelfGroups ?? []).filter((g) => g !== "全部" && g !== UNGROUPED);

  return (
    <div className="mx-auto max-w-3xl pb-24">
      <div className="mb-3 flex items-center justify-between gap-2">
        <BackBar onBack={() => goBack(navigate, "/")} label="返回" bare />
        <span className="font-semibold">书籍详情</span>
        <button
          type="button"
          aria-label="移出书架"
          title="已在书架 · 点击移出"
          onClick={() => setRemoveOpen(true)}
          className="grid h-10 w-10 place-items-center rounded-full border border-[var(--ux-line-2)] bg-[var(--ux-surface)] text-[var(--ux-danger)] transition-all hover:border-[var(--ux-danger)] active:scale-95"
        >
          <Trash2 className="h-[18px] w-[18px]" />
        </button>
      </div>

      <DetailHero item={book} onCopy={copyTitle} unverified={!sourcePassed}>
        <div className="detail-row">
          <span><Globe size={16} />书源</span>
          <button type="button" onClick={() => navigate(`/sources/${book.sourceId}`)}
            title={sourcePassed ? "书源校验通过" : "书源未检测通过"}
            className="flex min-w-0 flex-1 items-center gap-1 py-2">
            <span className="truncate">{book.sourceName || "未知书源"}</span>
            <SourceStatusIcon passed={sourcePassed} className={cn("size-4 shrink-0", sourcePassed ? "text-[var(--ux-mint)]" : "text-[var(--ux-danger)]")} />
          </button>
          <button type="button" onClick={() => setSourceOpen(true)}>切换书源<ChevronRight size={15} /></button>
        </div>
        <div className="detail-row">
          <span><Folder size={16} />分组</span>
          <span className="flex-1 truncate text-left">{book.group || UNGROUPED}</span>
          <button type="button" onClick={() => setGroupOpen(true)}>调整分组<ChevronRight size={15} /></button>
        </div>
      </DetailHero>

      <section className="paper-card mt-3 px-3 pt-4 sm:px-5">
        {hasStarted && (
          <div className="mb-3.5">
            <div className="flex items-center justify-between gap-2">
              <h2 className="truncate text-[15px] font-semibold" title={book.currentChapterTitle}>读到第 {book.currentChapterIdx + 1} 章</h2>
              {progress !== null && <span className="text-[13px] font-semibold text-[var(--ux-accent)]">{progress}%</span>}
            </div>
            {progress !== null && (
              <div className="mt-2.5 h-1 overflow-hidden rounded-full bg-[var(--ux-surface-2)]">
                <div className="h-full bg-[var(--ux-accent)]" style={{ width: progress + "%" }} />
              </div>
            )}
          </div>
        )}
        <div className={cn("flex items-center justify-between gap-2 rounded-xl px-2.5 py-3 sm:px-4",
          refreshing || !refreshNotice ? "bg-[var(--ux-surface-2)] text-[var(--ux-ink-2)]"
            : failed ? "bg-[rgb(var(--ux-danger-rgb)/0.1)] text-[var(--ux-danger)]"
            : "bg-[rgb(var(--ux-mint-rgb)/0.1)] text-[var(--ux-mint)]")}>
          <div role="status" aria-atomic="true" className="min-w-0">
            <div className="flex items-center gap-1 text-[13px] font-semibold">
              {!refreshing && refreshNotice && (failed ? <AlertCircle size={16} /> : <CircleCheck size={16} />)}
              {refreshing ? "正在刷新目录…" : failed ? "刷新失败" : delta === undefined ? "书籍目录"
                : "刷新成功 · " + (delta > 0 ? `新增 ${delta} 章` : delta < 0 ? `减少 ${-delta} 章` : "章节数未变")}
            </div>
            {failed && <p className="mt-1 line-clamp-2 text-xs [overflow-wrap:anywhere]" title={refreshNotice?.error}>{refreshNotice?.error}</p>}
            <p className="mt-1 text-[11.5px] text-[var(--ux-ink-2)]">
              {syncedAt ? (refreshing || delta === undefined ? "上次成功 " : "") + syncedAt : "尚未同步目录"} · 共 {total} 章
            </p>
          </div>
          <button type="button" disabled={refreshing} onClick={() => void refresh()}
            className="inline-flex min-h-10 shrink-0 items-center gap-1 rounded-full border border-current px-2.5 text-[13px] font-semibold active:scale-95">
            <RefreshCw size={16} className={cn(refreshing && "animate-spin")} />
            {refreshing ? "刷新中" : failed ? "重试" : "刷新目录"}
          </button>
        </div>
        {latest && (
          <p className="mt-3 flex items-center gap-2 text-[13px]">
            <span className="shrink-0 text-[var(--ux-ink-2)]">最新</span>
            <span className="truncate" title={latest}>{latest}</span>
          </p>
        )}
        <div className="mt-3 flex divide-x divide-[var(--ux-line)] border-t border-[var(--ux-line)] py-1.5">
          <button type="button" className={catalogAction}
            onClick={() => { setCatalogStart(hasStarted ? book.currentChapterIdx : 0); setCatalogOpen(true); }}>
            <List size={17} /> 全部章节
          </button>
          <button type="button" disabled={cacheBusy || !chapters.length}
            onClick={() => cacheActive ? showBackgroundTaskPanel() : void startCache()}
            className={catalogAction}>
            {cacheActive ? <Loader2 size={17} className={cn(job?.status === "running" && "animate-spin")} /> : <HardDriveDownload size={17} />}
            {cacheActive ? "缓存中" : "补齐缓存"}
          </button>
        </div>
      </section>

      {/* 简介 */}
      {book.intro && (
        <section className="paper-card mt-3.5 rounded-[18px] p-4">
          <h2 className="mb-2 font-semibold">书籍简介</h2>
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

      {/* 书签 */}
      {bookmarks.length > 0 && (
        <section className="paper-card mt-4 p-5 md:p-6">
          <p className="mb-3 flex items-center gap-2 text-[15px] font-semibold text-[var(--ux-ink)]">
            <BookmarkCheck className="h-4 w-4 text-[var(--ux-accent)]" />
            书签
          </p>
          <div className="flex flex-col gap-1.5">
            {bookmarks.map((bm) => (
              <div
                key={bm.at}
                className="flex items-center gap-1 rounded-[14px] bg-[var(--ux-surface-2)] pl-3.5 pr-1.5 py-1.5"
              >
                <button
                  disabled={!!bm.origin}
                  type="button"
                  onClick={() => navigate(`/read/${book.id}?chapter=${bm.chapterIdx}`, readerFrom(location.pathname))}
                  className="flex min-w-0 flex-1 items-center justify-between gap-2 py-1 text-left disabled:opacity-65"
                >
                  <span className="min-w-0 truncate text-[13px] text-[var(--ux-ink)]">
                    {bm.origin ? "原书源书签 · " : ""}{bm.chapterTitle}
                  </span>
                  <span className="shrink-0 text-[11px] text-[var(--ux-ink-3)]">{formatRelativeTime(bm.at)}</span>
                </button>
                <button
                  type="button"
                  aria-label={`移除书签 ${bm.chapterTitle}`}
                  title="移除书签"
                  onClick={() => removeBookmark(bm)}
                  className="grid h-7 w-7 shrink-0 place-items-center rounded-full text-[var(--ux-ink-3)] transition-colors hover:bg-[rgb(var(--ux-danger-rgb)/0.1)] hover:text-[var(--ux-danger)]"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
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
            <button type="button" disabled={refreshing} onClick={() => void refresh()} className="ml-1 font-medium text-[var(--ux-accent)]">
              {refreshing ? "同步中…" : "立即同步"}
            </button>
            {failed && <p className="mt-1 text-xs text-[var(--ux-danger)] [overflow-wrap:anywhere]">刷新失败 · {refreshNotice?.error}</p>}
          </div>
        ) : (
          <>
            <div className="px-4 pb-2 md:px-5">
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

      <DetailActions>
        <button type="button" onClick={() => navigate(`/read/${book.id}?tts=1`, readerFrom(location.pathname))} className={secondaryAction}>
          <Headphones size={17} /> 听书
        </button>
        <button type="button" onClick={() => navigate(`/read/${book.id}`, readerFrom(location.pathname))} className={primaryAction}>
          <BookOpen size={17} /> {hasStarted ? "继续阅读" : "开始阅读"}
        </button>
      </DetailActions>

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

function DetailHero({ item, onCopy, unverified, children }: {
  item: Book | SearchItem;
  onCopy?: () => void;
  unverified?: boolean;
  children: React.ReactNode;
}) {
  const tags = item.kind?.split(/[,，、|]+/).map(tag => tag.trim()).filter(Boolean);
  return (
    <section className={cn("paper-card detail-hero", !onCopy && "detail-search")}>
      <div className="detail-info">
        <div className="detail-cover">
          <BookCover cover={item.cover} name={item.name}
            className={cn("h-full w-full rounded-lg shadow-lg", unverified && "grayscale")} />
          {unverified && <UnverifiedCoverMark />}
        </div>
        <div className="detail-meta">
          <div className="detail-title">
            <h1 className="copyable" title={item.name}>{item.name}</h1>
            {onCopy && (
              <button type="button" aria-label="复制书名" title="复制书名" onClick={onCopy}
                className="grid size-9 shrink-0 place-items-center text-[var(--ux-ink-2)] hover:text-[var(--ux-accent)]">
                <Copy size={16} />
              </button>
            )}
          </div>
          <div className="detail-tags">
            {tags?.map((tag, i) => <span key={i}>{tag}</span>)}
            {item.wordCount && <div className="px-1">{item.wordCount}</div>}
          </div>
          <p className="mt-2 mb-3 truncate text-[13px] text-[var(--ux-ink-2)]">{item.author || "未知作者"} 著</p>
          {children}
        </div>
      </div>
    </section>
  );
}

function DetailActions({ children }: { children: React.ReactNode }) {
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-0 z-30 flex justify-center px-4 pb-[max(18px,env(safe-area-inset-bottom))] md:left-[236px]">
      <div className="pointer-events-auto flex w-full max-w-[380px] items-center gap-2 rounded-full border border-[var(--ux-line)] bg-[var(--ux-surface)] p-1.5 shadow-[var(--ux-shadow-float)]">
        {children}
      </div>
    </div>
  );
}

const secondaryAction = "inline-flex h-12 shrink-0 items-center justify-center gap-1.5 rounded-full bg-[var(--ux-surface-2)] px-5 text-sm font-semibold text-[var(--ux-ink)] active:scale-95";
const primaryAction = "inline-flex h-12 flex-1 items-center justify-center gap-1.5 rounded-full bg-[var(--ux-accent)] text-[15px] font-semibold text-[var(--ux-on-accent)] active:scale-95 disabled:opacity-60";

const catalogAction = "flex min-h-11 flex-1 items-center justify-center gap-1.5 text-[13px] font-semibold disabled:opacity-50 [&_svg]:text-[var(--ux-accent)]";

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
