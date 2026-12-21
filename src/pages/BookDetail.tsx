import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { listen } from "@tauri-apps/api/event";
import {
  AlertCircle,
  ArrowLeft,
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
import { BookCover } from "@/components/BookCover";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { Sheet } from "@/components/ui/sheet";
import { api } from "@/lib/api";
import { cleanError, cn, formatRelativeTime } from "@/lib/utils";
import { useAppStore } from "@/store/app";
import { toast } from "@/store/toast";
import type { Book, CacheJob, Chapter, SearchItem } from "@/lib/types";

const UNGROUPED = "未分组";
const BOOKMARK_KEY = "bb_bookmarks_v1";
const SWITCH_CACHE_KEY = "bb_switch_cache_v1";

interface Bookmark {
  bookId: string;
  chapterIdx: number;
  chapterTitle: string;
  at: number;
}
type SwitchCache = Record<string, Record<string, SearchItem>>;

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}
function writeJson(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // ignore
  }
}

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

  const [groupOpen, setGroupOpen] = useState(false);
  const [sourceOpen, setSourceOpen] = useState(false);
  const [sourceResults, setSourceResults] = useState<{ sourceId: string; sourceName: string; items: SearchItem[] } | null>(null);
  const [sourceSearching, setSourceSearching] = useState<string | null>(null);
  const [switching, setSwitching] = useState(false);
  const [removeOpen, setRemoveOpen] = useState(false);
  const [removing, setRemoving] = useState(false);

  const [addOpen, setAddOpen] = useState(false);
  const [newGroup, setNewGroup] = useState("");
  const [adding, setAdding] = useState(false);

  const [bookmark, setBookmark] = useState<Bookmark | null>(null);
  const [bookmarks, setBookmarks] = useState<Bookmark[]>(() =>
    readJson<Bookmark[]>(BOOKMARK_KEY, []).filter((b) => b.bookId === id),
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

  useEffect(() => {
    setBookmarks(readJson<Bookmark[]>(BOOKMARK_KEY, []).filter((b) => b.bookId === id));
  }, [id]);

  useEffect(() => {
    let un: (() => void) | undefined;
    void listen<CacheJob>("cache-progress", (ev) => {
      if (ev.payload.bookId === id) setJob(ev.payload);
    })
      .then((fn) => (un = fn))
      .catch(() => {});
    return () => un?.();
  }, [id]);

  const currentBookmark = useMemo(
    () => (book && book.currentChapterIdx >= 0 ? bookmarks.find((b) => b.chapterIdx === book.currentChapterIdx) ?? null : null),
    [book, bookmarks],
  );
  useEffect(() => setBookmark(currentBookmark), [currentBookmark]);

  const toggleBookmark = () => {
    if (!book || book.currentChapterIdx < 0) {
      toast.info("还没有开始阅读", "读到某一章后再加书签");
      return;
    }
    const all = readJson<Bookmark[]>(BOOKMARK_KEY, []);
    const cur = all.find((b) => b.bookId === book.id && b.chapterIdx === book.currentChapterIdx);
    let next: Bookmark[];
    if (cur) {
      next = all.filter((b) => !(b.bookId === book.id && b.chapterIdx === book.currentChapterIdx));
      toast.success("已移除书签");
    } else {
      const bm: Bookmark = {
        bookId: book.id,
        chapterIdx: book.currentChapterIdx,
        chapterTitle: book.currentChapterTitle || chapters[book.currentChapterIdx]?.title || "",
        at: Date.now(),
      };
      next = [bm, ...all.filter((b) => !(b.bookId === book.id && b.chapterIdx === book.currentChapterIdx))];
      toast.success("已加入书签", bm.chapterTitle || `第 ${bm.chapterIdx + 1} 章`);
    }
    writeJson(BOOKMARK_KEY, next);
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
      const res = await api.refreshBook(book.id);
      const [b, chs] = await Promise.all([api.getBook(book.id), api.getChapters(book.id)]);
      setBook(b);
      setChapters(chs);
      await Promise.all([refreshBookshelf(), refreshOverview()]);
      toast.success("目录已更新", `共 ${res.total} 章 · ${(res.ms / 1000).toFixed(1)}s`);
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

  const doSwitch = async (sourceId: string, bookUrl: string, label: string) => {
    if (!book) return;
    setSwitching(true);
    try {
      await api.switchBookSource(book.id, sourceId, bookUrl);
      setSourceOpen(false);
      setSourceResults(null);
      toast.success("已切换到新书源", `正在从「${label}」重新拉取目录…`);
      await load();
      try {
        await api.refreshBook(book.id);
        await load();
        toast.success("新书源目录已就绪");
      } catch (e) {
        toast.error("新书源拉取目录失败", cleanError(e));
      }
      await refreshBookshelf();
    } catch (e) {
      toast.error("换源失败", cleanError(e));
    } finally {
      setSwitching(false);
    }
  };

  const pickSource = async (s: { id: string; name: string }) => {
    if (!book) return;
    const cache = readJson<SwitchCache>(SWITCH_CACHE_KEY, {});
    const cached = cache[book.id]?.[s.id];
    if (cached) {
      void doSwitch(s.id, cached.bookUrl, s.name);
      return;
    }
    setSourceSearching(s.id);
    setSourceResults({ sourceId: s.id, sourceName: s.name, items: [] });
    try {
      const res = await api.searchBooks(book.name, s.id, { interactive: true });
      if (res.timings?.[0]?.error) throw new Error(res.timings[0].error);
      const items = res.items.filter((it) => it.name === book.name || it.name.includes(book.name) || book.name.includes(it.name));
      setSourceResults({ sourceId: s.id, sourceName: s.name, items: items.length > 0 ? items : res.items.slice(0, 10) });
    } catch (e) {
      toast.error("搜索失败", cleanError(e));
      setSourceResults(null);
    } finally {
      setSourceSearching(null);
    }
  };

  const chooseSwitchResult = async (it: SearchItem) => {
    if (!book) return;
    const cache = readJson<SwitchCache>(SWITCH_CACHE_KEY, {});
    cache[book.id] = { ...(cache[book.id] ?? {}), [it.sourceId]: it };
    writeJson(SWITCH_CACHE_KEY, cache);
    await doSwitch(it.sourceId, it.bookUrl, it.sourceName);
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

  const addExisting = async (group: string) => {
    if (!previewItem) return;
    setAdding(true);
    try {
      const created = existing
        ? existing
        : await api.addBook({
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
      if (group) await api.setBookGroup(created.id, group === UNGROUPED ? "" : group);
      await refreshBookshelf();
      void useAppStore.getState().refreshSources();
      toast.success("已加入书架", group && group !== UNGROUPED ? `已放入「${group}」` : created.name);
      setAddOpen(false);
      setNewGroup("");
      navigate(`/book/${created.id}`, { replace: true });
    } catch (e) {
      toast.error("加入书架失败", cleanError(e));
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
            aria-label={existing ? "移出书架" : "加入书架"}
            title={existing ? "已在书架 · 点击查看或移出" : "未在书架 · 点击加入书架"}
            onClick={() => {
              if (existing) navigate(`/book/${existing.id}`);
              else setAddOpen(true);
            }}
            className={cn(
              "grid h-9 w-9 place-items-center rounded-full border transition-all active:scale-95",
              existing
                ? "border-[var(--ux-accent)] bg-[var(--ux-accent)] text-[var(--ux-on-accent)]"
                : "border-[var(--ux-line-2)] bg-[var(--ux-surface)] text-[var(--ux-ink-2)] hover:border-[var(--ux-accent)] hover:text-[var(--ux-accent)]",
            )}
          >
            {existing ? <BookmarkCheck className="h-4 w-4" /> : <Bookmark className="h-4 w-4" />}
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
                onClick={() => setAddOpen(true)}
                className="h-12 flex-1 rounded-full bg-[var(--ux-accent)] text-sm font-medium text-[var(--ux-on-accent)]"
              >
                加入书架
              </button>
            )}
          </div>
        </div>

        <Sheet open={addOpen} onClose={() => setAddOpen(false)} title="加入书架" description={`《${it.name}》`}>
          <div className="flex flex-col gap-2">
            <button
              type="button"
              disabled={adding}
              onClick={() => void addExisting(UNGROUPED)}
              className="flex items-center justify-between rounded-[16px] bg-[var(--ux-surface-2)] px-4 py-3 text-left text-sm font-medium text-[var(--ux-ink)]"
            >
              {UNGROUPED}
              <span className="text-xs text-[var(--ux-ink-3)]">默认</span>
            </button>
            {(settings.shelfGroups ?? []).map((g) => (
              <button
                key={g}
                type="button"
                disabled={adding}
                onClick={() => void addExisting(g)}
                className="flex items-center justify-between rounded-[16px] bg-[var(--ux-surface-2)] px-4 py-3 text-left text-sm font-medium text-[var(--ux-ink)]"
              >
                {g}
              </button>
            ))}
            <div className="mt-1 flex gap-2">
              <input
                value={newGroup}
                onChange={(e) => setNewGroup(e.target.value)}
                maxLength={20}
                placeholder="新建分组并加入"
                className="h-11 min-w-0 flex-1 rounded-[14px] border border-[var(--ux-line)] bg-[var(--ux-surface)] px-3.5 text-sm outline-none placeholder:text-[var(--ux-ink-3)] focus:border-[var(--ux-accent)]"
              />
              <button
                type="button"
                disabled={!newGroup.trim() || adding}
                onClick={async () => {
                  const name = newGroup.trim();
                  if (!name) return;
                  if (name === "全部" || name === "未分组" || (settings.shelfGroups ?? []).includes(name)) {
                    toast.error("分组名不可用", name === "全部" || name === "未分组" ? "保留名称" : "分组已存在");
                    return;
                  }
                  await persistSettings({ shelfGroups: [...(settings.shelfGroups ?? []), name] });
                  await addExisting(name);
                }}
                className="h-11 shrink-0 rounded-full bg-[var(--ux-ink)] px-4 text-xs font-medium text-[var(--ux-page)] disabled:opacity-40"
              >
                新建并加入
              </button>
            </div>
          </div>
        </Sheet>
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
  const shownChapters = chapters.slice(0, chapterLimit);
  const otherSources = sources.filter((s) => s.enabled && s.id !== book.sourceId);
  const switchCache = readJson<SwitchCache>(SWITCH_CACHE_KEY, {})[book.id] ?? {};
  const cachedCandidates = Object.values(switchCache).filter(
    (it) => it.sourceId !== book.sourceId && otherSources.some((s) => s.id === it.sourceId),
  );
  const groups = settings.shelfGroups ?? [];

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
        <BookCover
          cover={book.cover}
          name={book.name}
          className="h-[190px] w-[142px] shrink-0 rounded-[14px] shadow-[0_16px_36px_rgba(0,0,0,0.18)] md:h-[180px] md:w-[135px]"
        />
        <div className="mt-4 w-full min-w-0 flex-1 md:mt-0">
          <div className="flex items-center justify-center gap-1.5 md:justify-start">
            <h1 className="min-w-0 text-[22px] font-bold leading-snug tracking-tight text-[var(--ux-ink)] md:text-[26px]">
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
              className="transition-colors hover:text-[var(--ux-accent)]"
            >
              {book.sourceName || "未知书源"}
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
          onClick={() => navigate(`/read/${book.id}?toc=1`)}
          className="flex flex-col items-center gap-1.5 rounded-[14px] border border-[var(--ux-line)] bg-[var(--ux-surface)] px-2 py-3 text-[12px] font-medium text-[var(--ux-ink)] transition-transform active:scale-[0.96]"
        >
          <List className="h-[17px] w-[17px]" />
          全部章节
        </button>
      </section>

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
                key={bm.chapterIdx}
                type="button"
                onClick={() => navigate(`/read/${book.id}?chapter=${bm.chapterIdx}`)}
                className="flex items-center justify-between rounded-[14px] bg-[var(--ux-surface-2)] px-3.5 py-2.5 text-left"
              >
                <span className="min-w-0 truncate text-[13px] text-[var(--ux-ink)]">
                  第 {bm.chapterIdx + 1} 章 · {bm.chapterTitle}
                </span>
                <span className="ml-3 shrink-0 text-[11px] text-[var(--ux-ink-3)]">{formatRelativeTime(bm.at)}</span>
              </button>
            ))}
          </div>
        </section>
      )}

      {/* 目录预览 */}
      <section className="paper-card mt-3.5 overflow-hidden rounded-[18px]">
        <div className="flex items-center justify-between px-4 pb-2 pt-4 md:px-5">
          <p className="text-[13.5px] font-semibold text-[var(--ux-ink)]">目录预览</p>
          <span className="text-xs text-[var(--ux-ink-3)]">{chapters.length > 0 ? `共 ${chapters.length} 章` : "暂无目录"}</span>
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
                    onClick={() => navigate(`/read/${book.id}?chapter=${ch.idx}`)}
                    className={cn(
                      "flex w-full items-center justify-between gap-3 border-b border-[var(--ux-line)] py-3 text-left text-[13.5px] last:border-0",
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
                  onClick={() => navigate(`/read/${book.id}?toc=1`)}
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

      <Sheet
        open={sourceOpen}
        onClose={() => {
          setSourceOpen(false);
          setSourceResults(null);
        }}
        title="换源"
        description={sourceResults ? `在「${sourceResults.sourceName}」中查找《${book.name}》` : "优先使用已缓存过的书源；选择新书源会先搜索同名书籍"}
      >
        {switching ? (
          <div className="flex flex-col items-center py-10 text-center">
            <Loader2 className="h-6 w-6 animate-spin text-[var(--ux-accent)]" />
            <p className="mt-3 text-sm text-[var(--ux-ink-2)]">正在迁移到新书源并拉取目录…</p>
          </div>
        ) : sourceResults ? (
          <div className="flex flex-col gap-2">
            <button
              type="button"
              onClick={() => setSourceResults(null)}
              className="self-start text-xs font-medium text-[var(--ux-accent)]"
            >
              ← 返回书源列表
            </button>
            {sourceSearching ? (
              <div className="flex items-center gap-2 py-8 text-sm text-[var(--ux-ink-2)]">
                <Loader2 className="h-4 w-4 animate-spin" />
                正在搜索…
              </div>
            ) : sourceResults.items.length === 0 ? (
              <p className="py-8 text-center text-sm text-[var(--ux-ink-2)]">没有搜到同名书籍</p>
            ) : (
              sourceResults.items.map((it) => (
                <button
                  key={`${it.sourceId}|${it.bookUrl}`}
                  type="button"
                  onClick={() => void chooseSwitchResult(it)}
                  className="flex items-center gap-3 rounded-[16px] bg-[var(--ux-surface-2)] p-2.5 text-left"
                >
                  <BookCover cover={it.cover} name={it.name} className="cover-frame h-[62px] w-[46px] shrink-0" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium text-[var(--ux-ink)]">{it.name}</span>
                    <span className="mt-0.5 block truncate text-xs text-[var(--ux-ink-2)]">{it.author || "未知作者"}</span>
                    <span className="mt-0.5 block truncate text-[11px] text-[var(--ux-ink-3)]">{it.lastChapter || "—"}</span>
                  </span>
                </button>
              ))
            )}
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            {otherSources.length === 0 && (
              <p className="py-6 text-center text-sm text-[var(--ux-ink-2)]">
                没有其他已启用的书源可选，请先到「书源」页导入并启用更多书源。
              </p>
            )}
            {otherSources.length > 0 && (
              <>
                {cachedCandidates.length > 0 && (
                  <div className="mb-1">
                    <p className="mb-1.5 px-1 text-[11px] font-semibold text-[var(--ux-ink-2)]">上次搜索结果</p>
                    <div className="flex flex-col gap-1.5">
                      {cachedCandidates.map((it) => (
                        <button
                          key={`${it.sourceId}|${it.bookUrl}`}
                          type="button"
                          onClick={() => void chooseSwitchResult(it)}
                          className="flex items-center gap-3 rounded-[16px] bg-[var(--ux-accent-soft)] p-2.5 text-left"
                        >
                          <BookCover cover={it.cover} name={it.name} className="cover-frame h-[56px] w-[42px] shrink-0" />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-sm font-medium text-[var(--ux-ink)]">{it.name}</span>
                            <span className="mt-0.5 block truncate text-xs text-[var(--ux-ink-2)]">
                              {it.sourceName} · {it.author || "未知作者"}
                            </span>
                            <span className="mt-0.5 block truncate text-[11px] text-[var(--ux-ink-3)]">{it.lastChapter || "—"}</span>
                          </span>
                          <span className="shrink-0 rounded-full bg-[var(--ux-accent)] px-2.5 py-1 text-[10px] font-medium text-[var(--ux-on-accent)]">切换</span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}
                <p className="px-1 text-[11px] font-semibold text-[var(--ux-ink-2)]">
                  {cachedCandidates.length > 0 ? "其他书源（点击搜索同名书）" : "选择书源搜索同名书"}
                </p>
                {otherSources
                  .filter((s) => !switchCache[s.id])
                  .map((s) => (
                    <button
                      key={s.id}
                      type="button"
                      onClick={() => void pickSource({ id: s.id, name: s.name })}
                      className="flex items-center justify-between gap-3 rounded-[16px] bg-[var(--ux-surface-2)] px-4 py-3 text-left"
                    >
                      <span className="min-w-0">
                        <span className="block truncate text-sm font-medium text-[var(--ux-ink)]">{s.name}</span>
                        <span className="mt-0.5 block truncate text-[11px] text-[var(--ux-ink-3)]">尚未缓存结果 · 点击搜索</span>
                      </span>
                      <ChevronDown className="h-4 w-4 shrink-0 -rotate-90 text-[var(--ux-ink-3)]" />
                    </button>
                  ))}
              </>
            )}
            <button
              type="button"
              onClick={() => {
                setSourceOpen(false);
                navigate(`/search?q=${encodeURIComponent(book.name)}&run=1`);
              }}
              className="mt-2 inline-flex h-11 w-full items-center justify-center gap-1.5 rounded-full border border-[var(--ux-accent)] bg-[var(--ux-surface)] text-sm font-medium text-[var(--ux-accent)]"
            >
              <RefreshCw className="h-4 w-4" />
              重新搜索
            </button>
          </div>
        )}
      </Sheet>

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