import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { listen } from "@tauri-apps/api/event";
import {
  BookOpen,
  Check,
  ChevronRight,
  FolderPlus,
  Headphones,
  LayoutGrid,
  List,
  Moon,
  RefreshCw,
  Search,
  Sun,
  Trash2,
} from "lucide-react";
import { BookCover } from "@/components/BookCover";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { Sheet } from "@/components/ui/sheet";
import { api } from "@/lib/api";
import { cleanError, cn, formatRelativeTime, unreadBadgeText } from "@/lib/utils";
import { useAppStore } from "@/store/app";
import { toast } from "@/store/toast";
import type { Book, ShelfRefreshEvent } from "@/lib/types";

const ALL = "全部";
const UNGROUPED = "未分组";

function progressPct(b: Book): number {
  if (b.totalChapters <= 0 || b.currentChapterIdx < 0) return 0;
  return Math.min(100, Math.round(((b.currentChapterIdx + 1) / b.totalChapters) * 100));
}

function usePullToRefresh(onRefresh: () => Promise<void>) {
  const [pull, setPull] = useState(0);
  const startY = useRef<number | null>(null);
  const busyRef = useRef(false);
  const handlers = {
    onTouchStart: (e: React.TouchEvent) => {
      const main = document.querySelector("main");
      if (main && main.scrollTop > 2) return;
      startY.current = e.touches[0].clientY;
    },
    onTouchMove: (e: React.TouchEvent) => {
      if (startY.current === null) return;
      const dy = e.touches[0].clientY - startY.current;
      if (dy > 0) setPull(Math.min(86, dy * 0.5));
    },
    onTouchEnd: () => {
      const y = pull;
      startY.current = null;
      setPull(0);
      if (y > 56 && !busyRef.current) {
        busyRef.current = true;
        void onRefresh().finally(() => {
          busyRef.current = false;
        });
      }
    },
  };
  return { pull, handlers };
}

export function BookshelfPage() {
  const navigate = useNavigate();
  const books = useAppStore((s) => s.books);
  const booksLoaded = useAppStore((s) => s.booksLoaded);
  const sources = useAppStore((s) => s.sources);
  const settings = useAppStore((s) => s.settings);
  const refreshBookshelf = useAppStore((s) => s.refreshBookshelf);
  const persistSettings = useAppStore((s) => s.persistSettings);

  const [group, setGroup] = useState<string>(ALL);
  const [view, setView] = useState<"grid" | "list">("grid");
  const [refreshing, setRefreshing] = useState(false);
  const [progressText, setProgressText] = useState("");
  const [newGroup, setNewGroup] = useState("");
  const [manageOpen, setManageOpen] = useState(false);
  const [actionBook, setActionBook] = useState<Book | null>(null);
  const [groupPickFor, setGroupPickFor] = useState<Book | null>(null);
  const [sourcePickFor, setSourcePickFor] = useState<Book | null>(null);
  const [removeTarget, setRemoveTarget] = useState<Book | null>(null);
  const [removing, setRemoving] = useState(false);
  const longPress = useRef<number | null>(null);

  const customGroups = settings.shelfGroups ?? [];
  const groups = useMemo(() => {
    const list: string[] = [ALL, ...customGroups];
    if (books.some((b) => !b.group)) list.push(UNGROUPED);
    return list;
  }, [books, customGroups]);

  // 分组被删除后回退到「全部」
  useEffect(() => {
    if (group !== ALL && group !== UNGROUPED && !customGroups.includes(group)) setGroup(ALL);
  }, [group, customGroups]);

  const visible = useMemo(() => {
    if (group === ALL) return books;
    if (group === UNGROUPED) return books.filter((b) => !b.group);
    return books.filter((b) => b.group === group);
  }, [books, group]);

  const hero = useMemo(() => books.find((b) => b.currentChapterIdx >= 0) ?? books[0], [books]);

  useEffect(() => {
    let un: (() => void) | undefined;
    void listen<ShelfRefreshEvent>("shelf-refresh", (ev) => {
      const p = ev.payload;
      if (p.phase === "start") {
        setRefreshing(true);
        setProgressText(`正在刷新 ${p.total} 本…`);
      } else if (p.phase === "progress") {
        setProgressText(`刷新中 ${p.done}/${p.total}${p.bookName ? ` · ${p.bookName}` : ""}`);
      } else if (p.phase === "done") {
        setProgressText("");
      }
    })
      .then((fn) => (un = fn))
      .catch(() => {});
    return () => un?.();
  }, []);

  const doRefresh = useCallback(
    async (force = false) => {
      if (books.length === 0) {
        toast.info("书架是空的", "先添加几本书再刷新");
        return;
      }
      if (refreshing) return;
      setRefreshing(true);
      setProgressText("正在连接书源…");
      try {
        const res = await api.refreshShelf(force);
        if (res.failed.length > 0) {
          toast.error(
            `有 ${res.failed.length} 本刷新失败`,
            res.failed
              .slice(0, 2)
              .map((f) => `${f.name}：${f.error}`)
              .join("；"),
          );
        } else if (res.refreshed === 0 && res.skipped > 0) {
          toast.info("目录已是最新", `最近 10 分钟内已同步 ${res.skipped} 本，已跳过`);
        } else {
          toast.success(`已刷新 ${res.refreshed} 本`, `共 ${res.total} 本 · ${(res.ms / 1000).toFixed(1)}s`);
        }
        await refreshBookshelf();
      } catch (e) {
        toast.error("刷新书架失败", cleanError(e));
      } finally {
        setRefreshing(false);
        setProgressText("");
      }
    },
    [books.length, refreshing, refreshBookshelf],
  );

  const { pull, handlers } = usePullToRefresh(() => doRefresh(false));

  const toggleTheme = () => {
    const resolved =
      settings.theme === "system"
        ? window.matchMedia("(prefers-color-scheme: dark)").matches
          ? "dark"
          : "light"
        : settings.theme;
    void persistSettings({ theme: resolved === "dark" ? "light" : "dark" }).catch((e) =>
      toast.error("切换主题失败", cleanError(e)),
    );
  };

  const createGroup = async () => {
    const name = newGroup.trim();
    if (!name) return;
    if (name === ALL || name === UNGROUPED) {
      toast.error("分组名不可用", `「${name}」为保留名称`);
      return;
    }
    if (customGroups.includes(name)) {
      toast.error("分组已存在", name);
      return;
    }
    try {
      await persistSettings({ shelfGroups: [...customGroups, name] });
      setNewGroup("");
      setGroup(name);
      toast.success("已新建分组", name);
    } catch (e) {
      toast.error("新建分组失败", cleanError(e));
    }
  };

  const deleteGroup = async (name: string) => {
    try {
      await persistSettings({ shelfGroups: customGroups.filter((x) => x !== name) });
      for (const b of books.filter((x) => x.group === name)) {
        await api.setBookGroup(b.id, "").catch(() => {});
      }
      await refreshBookshelf();
      toast.success("已删除分组", `「${name}」内的书籍已移至未分组`);
    } catch (e) {
      toast.error("删除分组失败", cleanError(e));
    }
  };

  const setBookGroup = async (book: Book, target: string) => {
    try {
      await api.setBookGroup(book.id, target === UNGROUPED ? "" : target);
      await refreshBookshelf();
      setGroupPickFor(null);
      setActionBook(null);
      toast.success(target === UNGROUPED ? "已移出分组" : `已加入「${target}」`, book.name);
    } catch (e) {
      toast.error("修改分组失败", cleanError(e));
    }
  };

  const changeSource = async (book: Book, sourceId: string) => {
    try {
      await api.batchChangeBookSource([book.id], sourceId);
      await refreshBookshelf();
      setSourcePickFor(null);
      setActionBook(null);
      toast.success("已更换书源", sourceId === book.sourceId ? "归属未变化" : "只更改归属，不刷新目录");
    } catch (e) {
      toast.error("更换书源失败", cleanError(e));
    }
  };

  const refreshOne = async (book: Book) => {
    setActionBook(null);
    setRefreshing(true);
    setProgressText(`刷新《${book.name}》…`);
    try {
      const res = await api.refreshBook(book.id);
      await refreshBookshelf();
      toast.success("目录已更新", `共 ${res.total} 章`);
    } catch (e) {
      toast.error("刷新目录失败", cleanError(e));
    } finally {
      setRefreshing(false);
      setProgressText("");
    }
  };

  const confirmRemove = async () => {
    if (!removeTarget) return;
    setRemoving(true);
    try {
      await api.removeBook(removeTarget.id);
      await refreshBookshelf();
      toast.success("已移出书架", removeTarget.name);
      setRemoveTarget(null);
    } catch (e) {
      toast.error("移除失败", cleanError(e));
    } finally {
      setRemoving(false);
    }
  };

  const themeIsDark =
    settings.theme === "dark" ||
    (settings.theme === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);

  const started = books.filter((b) => b.currentChapterIdx >= 0).length;
  const enabledSources = sources.filter((s) => s.enabled).length;

  return (
    <div className="page-enter" {...handlers}>
      {/* 下拉刷新指示 */}
      <div
        className="pointer-events-none flex items-center justify-center overflow-hidden text-xs font-medium text-[var(--ux-accent)] transition-[height,opacity] md:hidden"
        style={{ height: pull > 4 || refreshing ? Math.max(28, pull) : 0, opacity: pull > 4 ? 1 : 0 }}
      >
        <RefreshCw className={cn("mr-1.5 h-3.5 w-3.5", refreshing && "animate-spin")} />
        {refreshing ? "正在刷新目录…" : pull > 56 ? "松开刷新" : "下拉刷新"}
      </div>

      {/* 顶栏 */}
      <header className="mb-5 flex items-start justify-between gap-3 md:mb-8">
        <div className="min-w-0">
          <p className="mb-1 text-[11px] font-medium tracking-[0.18em] text-[var(--ux-ink-3)] md:hidden">
            书巢 · BooBox
          </p>
          <h1 className="text-[26px] font-semibold leading-tight tracking-tight text-[var(--ux-ink)] md:text-[32px]">
            书架
          </h1>
          <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--ux-ink-2)]">
            {books.length === 0
              ? "书架还空着，去搜索一本想读的书吧"
              : `${books.length} 本藏书 · ${started} 本在读 · ${enabledSources} 个书源可用`}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            aria-label="切换主题"
            onClick={toggleTheme}
            className="grid h-10 w-10 place-items-center rounded-full border border-[var(--ux-line)] bg-[var(--ux-surface)] text-[var(--ux-ink-2)] transition-colors hover:text-[var(--ux-ink)]"
          >
            {themeIsDark ? <Sun className="h-[17px] w-[17px]" /> : <Moon className="h-[17px] w-[17px]" />}
          </button>
          <button
            type="button"
            aria-label="刷新全部目录"
            title="刷新全部目录"
            onClick={() => void doRefresh(true)}
            disabled={refreshing}
            className="grid h-10 w-10 place-items-center rounded-full border border-[var(--ux-line)] bg-[var(--ux-surface)] text-[var(--ux-ink-2)] transition-colors hover:text-[var(--ux-ink)] disabled:opacity-50"
          >
            <RefreshCw className={cn("h-[17px] w-[17px]", refreshing && "animate-spin")} />
          </button>
          <button
            type="button"
            aria-label="切换网格/列表视图"
            title={view === "grid" ? "切换为列表视图" : "切换为网格视图"}
            onClick={() => setView((v) => (v === "grid" ? "list" : "grid"))}
            className="grid h-10 w-10 place-items-center rounded-full border border-[var(--ux-line)] bg-[var(--ux-surface)] text-[var(--ux-ink-2)] transition-colors hover:text-[var(--ux-ink)]"
          >
            {view === "grid" ? <List className="h-[17px] w-[17px]" /> : <LayoutGrid className="h-[17px] w-[17px]" />}
          </button>
          <button
            type="button"
            onClick={() => navigate("/search")}
            className="hidden h-10 items-center gap-2 rounded-full bg-[var(--ux-accent)] px-4 text-sm font-medium text-[var(--ux-on-accent)] transition-opacity hover:opacity-90 md:inline-flex"
          >
            <Search className="h-4 w-4" />
            找一本书
          </button>
        </div>
      </header>

      {progressText && (
        <div className="mb-4 flex items-center gap-2 rounded-full bg-[var(--ux-accent-soft)] px-4 py-2 text-xs text-[var(--ux-accent)]">
          <RefreshCw className="h-3.5 w-3.5 animate-spin" />
          <span className="truncate">{progressText}</span>
        </div>
      )}

      {/* 正在阅读 Hero */}
      {booksLoaded && hero && (
        <section className="mb-6 md:mb-8">
          <div
            role="button"
            tabIndex={0}
            onClick={() => navigate(`/read/${hero.id}`)}
            onKeyDown={(e) => {
              if (e.key === "Enter") navigate(`/read/${hero.id}`);
            }}
            className="group relative flex w-full cursor-pointer items-center gap-4 overflow-hidden rounded-[26px] bg-[var(--ux-ink)] p-4 text-left text-[var(--ux-page)] shadow-[var(--ux-shadow)] transition-transform active:scale-[0.99] md:gap-6 md:p-6"
          >
            <div className="relative h-[118px] w-[86px] shrink-0 md:h-[148px] md:w-[108px]">
              <BookCover cover={hero.cover} name={hero.name} className="cover-frame h-full w-full" />
            </div>
            <div className="min-w-0 flex-1">
              <p className="text-[11px] font-semibold uppercase tracking-[0.18em] opacity-55">
                {hero.currentChapterIdx >= 0 ? "正在阅读" : "开始阅读"} · {hero.sourceName || "未知书源"}
              </p>
              <h2 className="mt-1.5 line-clamp-2 text-[18px] font-semibold leading-snug tracking-tight md:text-[22px]">
                {hero.name}
              </h2>
              <p className="mt-1 line-clamp-1 text-xs opacity-60">
                {hero.currentChapterIdx >= 0
                  ? hero.currentChapterTitle || hero.lastChapter || `第 ${hero.currentChapterIdx + 1} 章`
                  : hero.author || "尚未开始"}
              </p>
              <div className="mt-3 h-1 overflow-hidden rounded-full bg-[rgb(var(--ux-page-rgb)/0.18)]">
                <div
                  className="h-full rounded-full bg-[var(--ux-accent)]"
                  style={{ width: `${Math.max(3, progressPct(hero))}%` }}
                />
              </div>
              <div className="mt-3.5 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    navigate(`/read/${hero.id}`);
                  }}
                  className="inline-flex h-9 items-center gap-1.5 rounded-full bg-[var(--ux-accent)] px-4 text-[13px] font-medium text-[var(--ux-on-accent)] transition-transform active:scale-95"
                >
                  {hero.currentChapterIdx >= 0 ? "继续阅读" : "开始阅读"}
                  <ChevronRight className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    navigate(`/read/${hero.id}?tts=1`);
                  }}
                  className="inline-flex h-9 items-center gap-1.5 rounded-full bg-[rgb(var(--ux-page-rgb)/0.12)] px-4 text-[13px] font-medium text-[var(--ux-page)] transition-colors hover:bg-[rgb(var(--ux-page-rgb)/0.2)]"
                >
                  <Headphones className="h-3.5 w-3.5" />
                  听书
                </button>
              </div>
            </div>
          </div>
        </section>
      )}

      {/* 自定义分组：单行横向滚动 + 右侧管理按钮 */}
      <div className="mb-4 flex items-center gap-2 md:mb-5">
        <div
          className="no-scrollbar flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto py-0.5 pl-0.5 pr-8"
          style={{
            maskImage: "linear-gradient(to right, black 86%, transparent 100%)",
            WebkitMaskImage: "linear-gradient(to right, black 86%, transparent 100%)",
          }}
        >
          {groups.map((g) => {
            const active = group === g;
            const count =
              g === ALL
                ? books.length
                : g === UNGROUPED
                  ? books.filter((b) => !b.group).length
                  : books.filter((b) => b.group === g).length;
            return (
              <button
                key={g}
                type="button"
                onClick={() => setGroup(g)}
                className={cn(
                  "inline-flex h-9 shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-3.5 text-[13px] font-medium transition-colors",
                  active
                    ? "bg-[var(--ux-accent)] text-[var(--ux-on-accent)]"
                    : "border border-[var(--ux-line)] bg-[var(--ux-surface)] text-[var(--ux-ink-2)] hover:text-[var(--ux-ink)]",
                )}
              >
                {g}
                <span className={cn("text-[11px] tabular-nums", active ? "opacity-75" : "text-[var(--ux-ink-3)]")}>
                  {count}
                </span>
              </button>
            );
          })}
        </div>
        <button
          type="button"
          aria-label="管理分组"
          title="新建 / 管理分组"
          onClick={() => setManageOpen(true)}
          className="grid h-[34px] w-[34px] shrink-0 place-items-center rounded-[10px] border border-[var(--ux-line)] bg-[var(--ux-surface)] text-[var(--ux-ink-2)] transition-colors hover:border-[var(--ux-accent)] hover:text-[var(--ux-accent)]"
        >
          <LayoutGrid className="h-[15px] w-[15px]" />
        </button>
      </div>

      {/* 书籍区域 */}
      {!booksLoaded ? (
        <div className="grid grid-cols-3 gap-x-3 gap-y-6 sm:grid-cols-4 md:grid-cols-6 lg:grid-cols-7">
          {Array.from({ length: 6 }).map((_, i) => (
            <div key={i} className="animate-pulse">
              <div className="aspect-[3/4] rounded-[10px] bg-[var(--ux-surface-3)]" />
              <div className="mt-2 h-3 w-3/4 rounded bg-[var(--ux-surface-3)]" />
            </div>
          ))}
        </div>
      ) : books.length === 0 ? (
        <div className="paper-card flex flex-col items-center px-6 py-14 text-center">
          <div className="grid h-16 w-16 place-items-center rounded-[22px] bg-[var(--ux-accent-soft)] text-[var(--ux-accent)]">
            <BookOpen className="h-7 w-7" />
          </div>
          <h3 className="mt-4 text-base font-semibold text-[var(--ux-ink)]">书架还是空的</h3>
          <p className="mt-2 max-w-xs text-sm leading-relaxed text-[var(--ux-ink-2)]">
            导入书源后，在搜索页找一个想读的故事，加入书架就会出现在这里。
          </p>
          <div className="mt-5 flex gap-2">
            <button
              type="button"
              onClick={() => navigate("/sources")}
              className="h-10 rounded-full border border-[var(--ux-line)] px-5 text-sm font-medium text-[var(--ux-ink)] hover:bg-[var(--ux-surface-2)]"
            >
              去管理书源
            </button>
            <button
              type="button"
              onClick={() => navigate("/search")}
              className="h-10 rounded-full bg-[var(--ux-accent)] px-5 text-sm font-medium text-[var(--ux-on-accent)]"
            >
              开始搜索
            </button>
          </div>
        </div>
      ) : visible.length === 0 ? (
        <div className="paper-card px-6 py-12 text-center">
          <p className="text-sm text-[var(--ux-ink-2)]">「{group}」里还没有书</p>
          <p className="mt-1 text-xs text-[var(--ux-ink-3)]">长按或右键任意一本书，把它加入这个分组。</p>
        </div>
      ) : view === "grid" ? (
        <div className="grid grid-cols-3 gap-x-3 gap-y-6 sm:grid-cols-4 md:grid-cols-6 md:gap-x-5 md:gap-y-8 lg:grid-cols-7">
          {visible.map((b) => {
            const badge = unreadBadgeText(b.unread);
            return (
              <button
                key={b.id}
                type="button"
                onClick={() => navigate(`/book/${b.id}`)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setActionBook(b);
                }}
                onPointerDown={() => {
                  longPress.current = window.setTimeout(() => setActionBook(b), 480);
                }}
                onPointerUp={() => {
                  if (longPress.current) window.clearTimeout(longPress.current);
                }}
                onPointerLeave={() => {
                  if (longPress.current) window.clearTimeout(longPress.current);
                }}
                onPointerCancel={() => {
                  if (longPress.current) window.clearTimeout(longPress.current);
                }}
                className="group relative text-left transition-transform active:scale-[0.98]"
              >
                <div className="relative aspect-[3/4] w-full">
                  <BookCover cover={b.cover} name={b.name} className="cover-frame h-full w-full" />
                  {badge && (
                    <span className="absolute -right-1.5 -top-1.5 z-10 grid min-w-[22px] place-items-center rounded-full bg-[var(--ux-accent)] px-1.5 py-0.5 text-[10px] font-semibold leading-none text-[var(--ux-on-accent)] shadow-md">
                      {badge}
                    </span>
                  )}
                </div>
                <p className="mt-2 line-clamp-1 text-[13px] font-medium leading-snug text-[var(--ux-ink)]">
                  {b.name || "未命名"}
                </p>
                <p className="mt-0.5 line-clamp-1 text-[11px] text-[var(--ux-ink-3)]">
                  {b.author || b.sourceName || "未知作者"}
                </p>
              </button>
            );
          })}
        </div>
      ) : (
        <div className="divide-y divide-[var(--ux-line)] overflow-hidden rounded-[22px] border border-[var(--ux-line)] bg-[var(--ux-surface)]">
          {visible.map((b) => {
            const badge = unreadBadgeText(b.unread);
            return (
              <button
                key={b.id}
                type="button"
                onClick={() => navigate(`/book/${b.id}`)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setActionBook(b);
                }}
                className="flex w-full items-center gap-4 px-4 py-3.5 text-left transition-colors hover:bg-[var(--ux-surface-2)]"
              >
                <BookCover cover={b.cover} name={b.name} className="cover-frame h-[64px] w-[48px] shrink-0" />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-[var(--ux-ink)]">{b.name || "未命名"}</p>
                  <p className="mt-0.5 truncate text-xs text-[var(--ux-ink-2)]">
                    {b.author || "未知作者"} · {b.sourceName || "未知书源"}
                    {b.group ? ` · ${b.group}` : ""}
                  </p>
                  <p className="mt-1 truncate text-[11px] text-[var(--ux-ink-3)]">
                    {b.currentChapterIdx >= 0
                      ? `读到 第 ${b.currentChapterIdx + 1}/${b.totalChapters} 章 · ${progressPct(b)}%`
                      : `未开始 · ${b.totalChapters || 0} 章`}
                  </p>
                </div>
                {badge && (
                  <span className="shrink-0 rounded-full bg-[var(--ux-accent-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--ux-accent)]">
                    {badge} 章未读
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}

      {/* ---- 弹层：分组管理 ---- */}
      <Sheet
        open={manageOpen}
        onClose={() => setManageOpen(false)}
        title="管理分组"
        description="点击分组即可切换；删除分组不会删除书籍，书会回到「未分组」。"
      >
        <div className="mb-4 flex items-center gap-2">
          <input
            value={newGroup}
            onChange={(e) => setNewGroup(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void createGroup();
            }}
            maxLength={20}
            placeholder="新建分组，如：追更中、慢读"
            className="h-11 min-w-0 flex-1 rounded-[14px] border border-[var(--ux-line)] bg-[var(--ux-surface-2)] px-3.5 text-sm outline-none placeholder:text-[var(--ux-ink-3)] focus:border-[var(--ux-accent)]"
          />
          <button
            type="button"
            disabled={!newGroup.trim()}
            onClick={() => void createGroup()}
            className="inline-flex h-11 shrink-0 items-center gap-1.5 rounded-full bg-[var(--ux-accent)] px-4 text-xs font-medium text-[var(--ux-on-accent)] disabled:opacity-40"
          >
            <FolderPlus className="h-3.5 w-3.5" />
            新建
          </button>
        </div>
        {customGroups.length === 0 ? (
          <p className="py-6 text-center text-sm text-[var(--ux-ink-2)]">还没有自定义分组</p>
        ) : (
          <div className="flex flex-col gap-1.5">
            {customGroups.map((g) => (
              <div
                key={g}
                className="flex items-center gap-2 rounded-[16px] bg-[var(--ux-surface-2)] px-4 py-2.5"
              >
                <button
                  type="button"
                  onClick={() => {
                    setGroup(g);
                    setManageOpen(false);
                  }}
                  className="flex min-w-0 flex-1 items-center gap-2 text-left"
                >
                  {group === g && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--ux-accent)]" />}
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium text-[var(--ux-ink)]">{g}</span>
                    <span className="mt-0.5 block text-[11px] text-[var(--ux-ink-3)]">
                      {books.filter((b) => b.group === g).length} 本书
                    </span>
                  </span>
                </button>
                <button
                  type="button"
                  aria-label={`删除分组 ${g}`}
                  onClick={() => void deleteGroup(g)}
                  className="grid h-8 w-8 shrink-0 place-items-center rounded-full text-[var(--ux-ink-3)] hover:bg-[rgb(var(--ux-danger-rgb)/0.1)] hover:text-[var(--ux-danger)]"
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>
            ))}
          </div>
        )}
      </Sheet>

      {/* ---- 弹层：长按操作 ---- */}
      <Sheet
        open={actionBook !== null}
        onClose={() => setActionBook(null)}
        title={actionBook?.name || "书籍操作"}
        description={actionBook ? `${actionBook.author || "未知作者"} · ${actionBook.sourceName || "未知书源"} · 更新于 ${formatRelativeTime(actionBook.updatedAt)}` : undefined}
      >
        {actionBook && (
          <div className="flex flex-col gap-1.5 pb-1">
            <ActionRow icon={<BookOpen className="h-4 w-4" />} label="阅读" onClick={() => navigate(`/read/${actionBook.id}`)} />
            <ActionRow icon={<RefreshCw className="h-4 w-4" />} label="刷新目录" onClick={() => void refreshOne(actionBook)} />
            <ActionRow
              icon={<FolderPlus className="h-4 w-4" />}
              label={`分组：${actionBook.group || "未分组"}`}
              onClick={() => setGroupPickFor(actionBook)}
            />
            <ActionRow
              icon={<List className="h-4 w-4" />}
              label={`书源：${actionBook.sourceName || "未知"}`}
              onClick={() => setSourcePickFor(actionBook)}
            />
            <ActionRow
              icon={<Trash2 className="h-4 w-4" />}
              label="移出书架"
              danger
              onClick={() => {
                setRemoveTarget(actionBook);
                setActionBook(null);
              }}
            />
          </div>
        )}
      </Sheet>

      <Sheet
        open={groupPickFor !== null}
        onClose={() => setGroupPickFor(null)}
        title="加入分组"
        description={groupPickFor ? `为《${groupPickFor.name}》选择分组` : undefined}
      >
        {groupPickFor && (
          <div className="flex flex-col gap-2">
            {[...customGroups, UNGROUPED].map((g) => {
              const cur = groupPickFor.group || UNGROUPED;
              const active = cur === g;
              return (
                <button
                  key={g}
                  type="button"
                  onClick={() => void setBookGroup(groupPickFor, g)}
                  className={cn(
                    "flex items-center justify-between rounded-[16px] px-4 py-3 text-left text-sm transition-colors",
                    active
                      ? "bg-[var(--ux-accent-soft)] font-medium text-[var(--ux-accent)]"
                      : "bg-[var(--ux-surface-2)] text-[var(--ux-ink)]",
                  )}
                >
                  <span>{g}</span>
                  {active && <Check className="h-4 w-4" />}
                </button>
              );
            })}
            <div className="mt-1 flex items-center gap-2">
              <input
                value={newGroup}
                onChange={(e) => setNewGroup(e.target.value)}
                maxLength={20}
                placeholder="新建分组并加入"
                className="h-11 min-w-0 flex-1 rounded-[14px] border border-[var(--ux-line)] bg-[var(--ux-surface-2)] px-3.5 text-sm outline-none placeholder:text-[var(--ux-ink-3)] focus:border-[var(--ux-accent)]"
              />
              <button
                type="button"
                disabled={!newGroup.trim()}
                onClick={async () => {
                  const name = newGroup.trim();
                  if (!name) return;
                  if (name === ALL || name === UNGROUPED) {
                    toast.error("分组名不可用", `「${name}」为保留名称`);
                    return;
                  }
                  if (customGroups.includes(name)) {
                    toast.error("分组已存在", name);
                    return;
                  }
                  try {
                    await persistSettings({ shelfGroups: [...customGroups, name] });
                    setNewGroup("");
                    await setBookGroup(groupPickFor, name);
                  } catch (e) {
                    toast.error("新建分组失败", cleanError(e));
                  }
                }}
                className="h-11 shrink-0 rounded-full bg-[var(--ux-ink)] px-4 text-xs font-medium text-[var(--ux-page)] disabled:opacity-40"
              >
                新建并加入
              </button>
            </div>
          </div>
        )}
      </Sheet>

      <Sheet
        open={sourcePickFor !== null}
        onClose={() => setSourcePickFor(null)}
        title="更换书源"
        description="只更改书籍归属的书源，不会重新搜索或刷新目录。"
      >
        {sourcePickFor && (
          <div className="flex flex-col gap-2">
            {sources.length === 0 && (
              <p className="py-4 text-center text-sm text-[var(--ux-ink-2)]">还没有书源</p>
            )}
            {sources.map((s) => {
              const active = s.id === sourcePickFor.sourceId;
              return (
                <button
                  key={s.id}
                  type="button"
                  disabled={!s.enabled}
                  onClick={() => void changeSource(sourcePickFor, s.id)}
                  className={cn(
                    "flex items-center justify-between gap-3 rounded-[16px] px-4 py-3 text-left transition-colors disabled:opacity-40",
                    active ? "bg-[var(--ux-accent-soft)]" : "bg-[var(--ux-surface-2)]",
                  )}
                >
                  <span className="min-w-0">
                    <span className={cn("block truncate text-sm", active ? "font-medium text-[var(--ux-accent)]" : "text-[var(--ux-ink)]")}>
                      {s.name}
                    </span>
                    {!s.enabled && <span className="text-[11px] text-[var(--ux-ink-3)]">已停用</span>}
                  </span>
                  {active && <Check className="h-4 w-4 shrink-0 text-[var(--ux-accent)]" />}
                </button>
              );
            })}
          </div>
        )}
      </Sheet>

      <ConfirmDialog
        open={removeTarget !== null}
        onOpenChange={(v) => !v && setRemoveTarget(null)}
        title="移出书架？"
        description={`将《${removeTarget?.name ?? ""}》移出书架，已缓存的目录、正文与阅读进度会一并删除。`}
        confirmLabel="移出书架"
        danger
        loading={removing}
        onConfirm={confirmRemove}
      />

      {/* 移动端悬浮搜索按钮 */}
      <button
        type="button"
        aria-label="搜索"
        onClick={() => navigate("/search")}
        className="fixed bottom-[92px] right-5 z-30 grid h-12 w-12 place-items-center rounded-full bg-[var(--ux-accent)] text-[var(--ux-on-accent)] shadow-[0_14px_30px_-10px_rgb(var(--ux-accent-rgb)/0.8)] md:hidden"
      >
        <Search className="h-5 w-5" />
      </button>
    </div>
  );
}

function ActionRow({
  icon,
  label,
  onClick,
  danger,
}: {
  icon: React.ReactNode;
  label: string;
  onClick: () => void;
  danger?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "flex w-full items-center gap-3 rounded-[16px] bg-[var(--ux-surface-2)] px-4 py-3 text-left text-sm font-medium transition-colors hover:brightness-[0.98]",
        danger ? "text-[var(--ux-danger)]" : "text-[var(--ux-ink)]",
      )}
    >
      <span className={danger ? "text-[var(--ux-danger)]" : "text-[var(--ux-ink-2)]"}>{icon}</span>
      {label}
    </button>
  );
}
