import { isAndroid } from "@/lib/android";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { create } from "zustand";
import {
  Minus, Plus, BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  FolderPlus,
  Headphones,
  LayoutGrid,
  List,
  SlidersHorizontal,
  RefreshCw,
  Search,
  Trash2,
} from "lucide-react";
import { BookCover } from "@/components/BookCover";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { InlineTaskTip } from "@/components/InlineTaskTip";
import { UnverifiedCoverMark } from "@/components/SourceStatus";
import { Switch } from "@/components/ui/controls";
import { Sheet } from "@/components/ui/sheet";
import { api } from "@/lib/api";
import { cleanError, cn, formatRelativeTime, unreadBadgeText } from "@/lib/utils";
import { useAppStore } from "@/store/app";
import { enqueueBackgroundTask, isActiveBackgroundTask, useBackgroundTasks } from "@/store/backgroundTasks";
import { revealIntro, toggleProgress } from "@/store/backgroundTips";
import { useRecentAdds } from "@/store/recentAdds";
import { FAILURE_TOAST_DURATION_MS, toast } from "@/store/toast";
import type { Book, ShelfRefreshEvent, ShelfRefreshResult } from "@/lib/types";

const ALL = "全部";
const UNGROUPED = "未分组";

// 返回书架时恢复离开前的分组与滚动位置（详情、阅读等站内返回共用）。
// positions 按分组分别记住各自的纵向滚动位置，切换分组互不覆盖。
const shelfMemory: { group: string; positions: Record<string, number>; restoreScroll: boolean } = {
  group: ALL,
  positions: {},
  restoreScroll: false,
};

function progressPct(b: Book): number {
  if (b.totalChapters <= 0 || b.currentChapterIdx < 0) return 0;
  return Math.min(100, Math.round(((b.currentChapterIdx + 1) / b.totalChapters) * 100));
}

const SHELF_REFRESH_KEY = "catalog:shelf";

type ShelfUpdateScope = "category" | "all";

interface ShelfRefreshState {
  /** 长按单本书“刷新目录”时的忙碌状态 */
  busy: boolean;
  /** 书架批量更新的范围，null 表示当前没有批量更新 */
  scope: ShelfUpdateScope | null;
  label: string;
  done: number;
  total: number;
  /** 正在更新的书（可能来自不同站点同时进行），书卡据此显示“更新中” */
  updatingBooks: { id: string; name: string }[];
}

const SHELF_REFRESH_IDLE = { scope: null, label: "", done: 0, total: 0, updatingBooks: [] as { id: string; name: string }[] };

const useShelfRefresh = create<ShelfRefreshState>(() => ({ busy: false, ...SHELF_REFRESH_IDLE }));
function beginRefresh() {
  const state = useShelfRefresh.getState();
  if (state.busy || state.scope !== null) return false;
  useShelfRefresh.setState({ busy: true });
  return true;
}
function beginShelfUpdate(scope: ShelfUpdateScope, label: string, total: number) {
  useShelfRefresh.setState({ scope, label, done: 0, total, updatingBooks: [] });
}
function finishShelfUpdate() {
  useShelfRefresh.setState({ ...SHELF_REFRESH_IDLE });
}

export function BookshelfPage() {
  const navigate = useNavigate();
  const books = useAppStore((s) => s.books);
  const booksLoaded = useAppStore((s) => s.booksLoaded);
  const sources = useAppStore((s) => s.sources);
  const settings = useAppStore((s) => s.settings);
  const settingsLoaded = useAppStore((s) => s.settingsLoaded);
  const refreshBookshelf = useAppStore((s) => s.refreshBookshelf);
  const persistSettings = useAppStore((s) => s.persistSettings);

  const shelfRef = useRef<HTMLDivElement>(null);
  const groupBarRef = useRef<HTMLDivElement>(null);
  const pendingScrollRef = useRef<number | null>(null);
  const restoredRef = useRef(false);
  const [group, setGroup] = useState<string>(() => shelfMemory.group || ALL);
  const [displayOpen, setDisplayOpen] = useState(false);
  const view = settings.shelfListView ? "list" : "grid";
  const columns = settings.shelfColumns ?? 0;
  const setColumns = (n:number) => void persistSettings({shelfColumns:n}).catch(err=>toast.error("保存失败",cleanError(err)));
  const [autoColumns, setAutoColumns] = useState(3);
  useEffect(()=>{
    if(!displayOpen) return;
    const update = () => setAutoColumns(matchMedia("(min-width:64rem)").matches ? 7
      : matchMedia("(min-width:48rem)").matches ? 6 : matchMedia("(min-width:40rem)").matches ? 4 : 3);
    update();
    window.addEventListener("resize",update);
    return ()=>window.removeEventListener("resize",update);
  },[displayOpen]);
  const effectiveColumns = columns || autoColumns;
  const gridStyle = columns >= 2 && columns <= 8
    ? {gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`} : undefined;
  const localRefreshing = useShelfRefresh(s => s.busy);
  const updateScope = useShelfRefresh((s) => s.scope);
  const updateLabel = useShelfRefresh((s) => s.label);
  const updateDone = useShelfRefresh((s) => s.done);
  const updateTotal = useShelfRefresh((s) => s.total);
  const updatingBooks = useShelfRefresh((s) => s.updatingBooks);
  const refreshing = localRefreshing || updateScope !== null;
  const shelfTask = useBackgroundTasks((s) =>
    [...s.tasks].reverse().find((task) => task.key === SHELF_REFRESH_KEY && isActiveBackgroundTask(task)));
  const [newGroup, setNewGroup] = useState("");
  const [manageOpen, setManageOpen] = useState(false);
  const [actionBook, setActionBook] = useState<Book | null>(null);
  const [groupPickFor, setGroupPickFor] = useState<Book | null>(null);
  const [sourcePickFor, setSourcePickFor] = useState<Book | null>(null);
  const [removeTarget, setRemoveTarget] = useState<Book | null>(null);
  const [removing, setRemoving] = useState(false);
  const [deleteGroupTarget, setDeleteGroupTarget] = useState<string | null>(null);
  const [refreshMenuOpen, setRefreshMenuOpen] = useState(false);
  const refreshMenuRef = useRef<HTMLDivElement>(null);
  const longPress = useRef<number | null>(null);
  const pressOrigin = useRef({ x: 0, y: 0 });
  const cancelPress = useCallback(() => {
    if (longPress.current !== null) window.clearTimeout(longPress.current);
    longPress.current = null;
  }, []);
  useEffect(() => cancelPress, [cancelPress]);
  const longPressHandlers = useCallback((b: Book) => ({
    onContextMenu: (e: React.MouseEvent) => {
      e.preventDefault();
      setActionBook(b);
    },
    onPointerDown: (e: React.PointerEvent) => {
      cancelPress();
      pressOrigin.current = { x: e.clientX, y: e.clientY };
      longPress.current = window.setTimeout(() => setActionBook(b), 480);
    },
    onPointerMove: (e: React.PointerEvent) => {
      if (longPress.current === null) return;
      const { x, y } = pressOrigin.current;
      if (Math.hypot(e.clientX - x, e.clientY - y) > 8) cancelPress();
    },
    onPointerUp: cancelPress,
    onPointerLeave: cancelPress,
    onPointerCancel: cancelPress,
  }), [cancelPress]);

  useEffect(() => {
    if (!refreshMenuOpen) return;
    const closeOutside = (event: PointerEvent) => {
      if (!refreshMenuRef.current?.contains(event.target as Node)) setRefreshMenuOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setRefreshMenuOpen(false);
    };
    document.addEventListener("pointerdown", closeOutside, true);
    window.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOutside, true);
      window.removeEventListener("keydown", closeOnEscape);
    };
  }, [refreshMenuOpen]);

  // 「全部」「未分组」是系统内置项，不进入自定义分组列表，也不能删除
  const customGroups = useMemo(
    () => (settings.shelfGroups ?? []).filter((g) => g !== ALL && g !== UNGROUPED),
    [settings.shelfGroups],
  );
  const sourcePassedById = useMemo(
    () => new Map(sources.map((s) => [s.id, s.testOk === true])),
    [sources],
  );
  const groups = useMemo(() => {
    const list: string[] = settings.hideAllGroup ? [...customGroups] : [ALL, ...customGroups];
    if (books.some((b) => !b.group)) list.push(UNGROUPED);
    return list.length ? list : [ALL];
  }, [books, customGroups, settings.hideAllGroup]);

  useEffect(() => {
    if (!groups.includes(group)) {
      const fallback = groups[0];
      shelfMemory.group = fallback;
      shelfMemory.positions[fallback] = 0;
      pendingScrollRef.current = 0;
      setGroup(fallback);
    }
  }, [group, groups]);

  useEffect(() => {
    shelfMemory.group = group;
  }, [group]);

  useLayoutEffect(() => {
    if (restoredRef.current || !booksLoaded || !settingsLoaded || !groups.includes(group)) return;
    const main = shelfRef.current?.closest("main");
    if (!main) return;
    restoredRef.current = true;
    if (shelfMemory.restoreScroll) {
      main.scrollTop = shelfMemory.positions[group] ?? 0;
      shelfMemory.restoreScroll = false;
    } else {
      main.scrollTop = 0;
    }
  }, [booksLoaded, settingsLoaded, group, groups]);

  // 切换分组后，在新分组的书籍列表完成渲染再恢复它的滚动位置。
  useLayoutEffect(() => {
    const pending = pendingScrollRef.current;
    if (pending === null) return;
    const main = shelfRef.current?.closest("main");
    if (!main) return;
    pendingScrollRef.current = null;
    main.scrollTop = pending;
    shelfMemory.positions[group] = main.scrollTop;
  }, [group]);

  useEffect(() => {
    const main = shelfRef.current?.closest("main");
    if (!main) return;
    const saveScroll = () => {
      // 进入详情等子页时会先把主滚动区归零；返回前的这次归零不能覆盖书架原位置。
      if (shelfMemory.restoreScroll) return;
      shelfMemory.positions[group] = main.scrollTop;
    };
    main.addEventListener("scroll", saveScroll, { passive: true });
    return () => main.removeEventListener("scroll", saveScroll);
  }, [group]);

  // 搜索页刚加入书架的书：进入当前分组时排最前。记录在 store 里（会话内有效），
  // 去详情页刷新目录再回来 etc. 不会丢；刷新时也不能被默认排序挤到最后。
  const recentIds = useRecentAdds((s) => s.ids);

  const visible = useMemo(() => {
    const filtered = books.filter((b) =>
      group === ALL || (group === UNGROUPED ? !b.group : b.group === group)
    );
    const base = settings.shelfByAdded
      ? [...filtered].sort((a, b) => b.createdAt - a.createdAt)
      : filtered;
    if (!recentIds.length) return base;
    const fresh = base.filter((b) => recentIds.includes(b.id));
    const rest = base.filter((b) => !recentIds.includes(b.id));
    // 刚加入的书排最前（按加入时间倒序），其余保持原有排序。
    return [...fresh.sort((a, b) => b.createdAt - a.createdAt), ...rest];
  }, [books, group, settings.shelfByAdded, recentIds]);

  const hero = useMemo(() => books.find((b) => b.currentChapterIdx >= 0) ?? books[0], [books]);
  const heroSourceOk = hero ? sourcePassedById.get(hero.sourceId) === true : true;


  const doRefresh = useCallback(
    async (scope: ShelfUpdateScope) => {
      const current = useShelfRefresh.getState();
      if (current.busy || current.scope !== null) {
        toggleProgress("shelf-refresh");
        return;
      }
      const scopeText = scope === "all" ? "全部" : `分类「${group}」`;
      const candidates = scope === "all" ? books : visible;
      if (candidates.length === 0) {
        toast.info(scope === "all" ? "书架是空的" : `${scopeText}里还没有书`, "先添加几本书再更新");
        return;
      }
      // 未通过校验的书源不参与批量更新
      const targetBooks = candidates.filter((book) => sourcePassedById.get(book.sourceId) === true);
      const unverifiedCount = candidates.length - targetBooks.length;
      if (targetBooks.length === 0) {
        toast.info(
          scope === "all" ? "没有可更新的书" : `${scopeText}没有可更新的书`,
          "书源尚未通过校验，请先在书源页完成校验",
        );
        return;
      }
      const targetIds = targetBooks.map((book) => book.id);
      beginShelfUpdate(scope, group, targetIds.length);
      const handle = enqueueBackgroundTask<ShelfRefreshResult>({
        kind: "catalog",
        key: SHELF_REFRESH_KEY,
        presentation: "inline",
        title: scope === "all" ? "更新全部书籍" : `更新${scopeText}`,
        detail: "正在准备更新目录",
        total: targetIds.length,
        cancel: () => api.cancelCatalogRefresh(),
        run: async (ctx) => {
          const reportProgress = (total?: number) => {
            const state = useShelfRefresh.getState();
            const names = state.updatingBooks.map((book) => book.name);
            const detail = names.length === 0
              ? "正在更新目录"
              : names.length <= 2
                ? `正在更新：${names.join("、")}`
                : `正在更新：${names[0]}、${names[1]} 等 ${names.length} 本`;
            ctx.progress(state.done, total || state.total, detail);
          };
          const onProgress = (event: ShelfRefreshEvent) => {
            if (event.phase === "book") {
              const bookId = event.bookId;
              if (!bookId) return;
              useShelfRefresh.setState((state) => (
                state.updatingBooks.some((book) => book.id === bookId)
                  ? state
                  : { updatingBooks: [...state.updatingBooks, { id: bookId, name: event.bookName || "未命名" }] }
              ));
              reportProgress(event.total);
              return;
            }
            if (event.phase === "done") {
              useShelfRefresh.setState((state) => ({
                done: event.done,
                total: event.total || state.total,
                updatingBooks: [],
              }));
              return;
            }
            if (event.phase !== "start" && event.phase !== "progress") return;
            const bookId = event.bookId;
            useShelfRefresh.setState((state) => ({
              done: event.done,
              total: event.total || state.total,
              updatingBooks: event.phase === "progress" && bookId
                ? state.updatingBooks.filter((book) => book.id !== bookId)
                : state.updatingBooks,
            }));
            reportProgress(event.total);
          };
          const res = await api.refreshBooks(targetIds, true, onProgress);
          if (ctx.cancelled) return res;
          if (res.failed.length > 0) {
            toast.error(
              scope === "all"
                ? `全部有 ${res.failed.length} 本更新失败`
                : `${scopeText}有 ${res.failed.length} 本更新失败`,
              res.failed
                .slice(0, 2)
                .map((f) => `${f.name}：${f.error}`)
                .join("；"),
              {
                durationMs: FAILURE_TOAST_DURATION_MS,
                details: res.failed.map((f) => ({ label: f.name, description: f.error })),
              },
            );
          } else if (res.refreshed === 0 && res.skipped > 0) {
            toast.info(
              scope === "all" ? "全部书籍目录已是最新" : `${scopeText}目录已是最新`,
              `最近 10 分钟内已同步 ${res.skipped} 本，已跳过`,
            );
          } else {
            toast.success(
              scope === "all" ? `已更新全部 ${res.refreshed} 本` : `已更新${scopeText} ${res.refreshed} 本`,
              `共 ${res.total} 本${unverifiedCount > 0 ? ` · 跳过 ${unverifiedCount} 本未通过校验书源` : ""} · ${(res.ms / 1000).toFixed(1)}s`,
            );
          }
          await refreshBookshelf();
          return res;
        },
      });
      if (!handle) {
        finishShelfUpdate();
        toggleProgress("shelf-refresh");
        return;
      }
      revealIntro("shelf-refresh");
      await handle.done;
      finishShelfUpdate();
    },
    [books, visible, group, refreshBookshelf, sourcePassedById],
  );

  const modalOpen = !!(displayOpen || manageOpen || actionBook || groupPickFor || sourcePickFor || removeTarget || deleteGroupTarget);

  const rememberShelfPosition = useCallback(() => {
    const main = shelfRef.current?.closest("main");
    shelfMemory.group = group;
    shelfMemory.positions[group] = main?.scrollTop ?? 0;
    shelfMemory.restoreScroll = true;
  }, [group]);

  const selectGroup = useCallback((next: string) => {
    if (next === group) return;
    const main = shelfRef.current?.closest("main");
    const current = main?.scrollTop ?? 0;
    shelfMemory.positions[group] = current;
    // 分组栏已经吸顶（书架滚动过首页推荐区）时，未访问过的新分组沿用当前滚动位置，
    // 不把页面拉回顶部露出「正在阅读」卡片；访问过的分组恢复它自己记住的位置。
    const bar = groupBarRef.current;
    const sticky = !!main && current > 0 && !!bar
      && bar.getBoundingClientRect().top <= main.getBoundingClientRect().top + 1;
    const target = shelfMemory.positions[next] ?? (sticky ? current : 0);
    shelfMemory.positions[next] = target;
    shelfMemory.group = next;
    shelfMemory.restoreScroll = false;
    pendingScrollRef.current = target;
    setGroup(next);
  }, [group]);

  const openBookDetail = useCallback((book: Book) => {
    rememberShelfPosition();
    navigate(`/book/${book.id}`);
  }, [navigate, rememberShelfPosition]);

  const openReader = useCallback((book: Book, tts = false) => {
    rememberShelfPosition();
    navigate(`/read/${book.id}${tts ? "?tts=1" : ""}`);
  }, [navigate, rememberShelfPosition]);

  useEffect(() => {
    if (!modalOpen) return;
    const main = shelfRef.current?.closest("main");
    if (!main) return;
    const overflow = main.style.overflowY;
    const padding = main.style.paddingRight;
    const width = main.clientWidth;
    main.style.overflowY = "hidden";
    const delta = main.clientWidth - width;
    if (delta > 0) main.style.paddingRight = (parseFloat(getComputedStyle(main).paddingRight) + delta) + "px";
    return () => { main.style.overflowY = overflow; main.style.paddingRight = padding; };
  }, [modalOpen]);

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
      selectGroup(name);
      toast.success("已新建分组", name);
    } catch (e) {
      toast.error("新建分组失败", cleanError(e));
    }
  };

  const deleteGroup = async (name: string) => {
    if (name === ALL || name === UNGROUPED) return;
    try {
      await persistSettings({ shelfGroups: customGroups.filter((x) => x !== name) });
      delete shelfMemory.positions[name];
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
    if (!beginRefresh()) return;
    toast.info(`刷新《${book.name}》…`);
    try {
      const res = await api.refreshBook(book.id);
      await refreshBookshelf();
      toast.success("目录已更新", `共 ${res.total} 章`);
    } catch (e) {
      toast.error("刷新目录失败", cleanError(e));
    } finally {
      useShelfRefresh.setState({ busy: false });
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

  const started = books.filter((b) => b.currentChapterIdx >= 0).length;
  const unreadBooksCount = books.filter((b) => b.unread > 0).length;
  const updateScopeText = updateScope === "all"
    ? "全部"
    : updateScope === "category"
      ? `分类「${updateLabel}」`
      : null;
  const refreshLabel = refreshing
    ? updateScope
      ? `正在更新${updateScopeText} ${updateDone}/${updateTotal}`
      : "正在更新目录"
    : `更新当前分类「${group}」`;

  return (
    <>
      <div ref={shelfRef} className="page-enter relative">

      {/* 顶栏 */}
      <header className="mb-4 flex items-start justify-between gap-3 md:mb-8">
        <div className="min-w-0">
          <h1 className="text-[26px] font-semibold leading-tight tracking-tight text-[var(--ux-ink)] md:text-[32px]">
            书架
          </h1>
          <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--ux-ink-2)]">
            {books.length === 0
              ? "书架还空着，去搜索一本想读的书吧"
              : unreadBooksCount > 0
                ? `${books.length} 本藏书 · ${unreadBooksCount} 本有更新`
                : `${books.length} 本藏书 · ${started} 本在读`}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <InlineTaskTip anchor="shelf-refresh" task={shelfTask} align="right">
          <div ref={refreshMenuRef} className="relative">
            <div
              className={cn(
                "flex h-10 items-center overflow-hidden rounded-full border bg-[var(--ux-surface)] transition-colors",
                refreshing
                  ? "border-[rgb(var(--ux-accent-rgb)/0.45)] text-[var(--ux-accent)]"
                  : "border-[var(--ux-line)] text-[var(--ux-ink-2)]",
              )}
            >
              <button
                type="button"
                aria-label={refreshing ? "查看后台更新进度" : refreshLabel}
                title={refreshing ? "点击查看后台更新进度" : refreshLabel}
                onClick={() => {
                  setRefreshMenuOpen(false);
                  if (shelfTask) {
                    toggleProgress("shelf-refresh");
                    return;
                  }
                  void doRefresh("category");
                }}
                className={cn(
                  "inline-flex h-10 items-center gap-1.5 pl-3 transition-colors",
                  refreshing || group === ALL ? "pr-3" : "pr-2.5",
                  !refreshing && "hover:text-[var(--ux-ink)]",
                )}
              >
                <RefreshCw className={cn("h-[17px] w-[17px] shrink-0", refreshing && "animate-spin")} />
                {refreshing && updateScope && (
                  <span className="whitespace-nowrap text-[11.5px] font-medium leading-none tabular-nums">
                    {updateScope === "all" ? "更新全部" : "更新分类"} {updateDone}/{updateTotal}
                  </span>
                )}
              </button>
              {group !== ALL && (
                <button
                  type="button"
                  aria-label="选择更新范围"
                  title="选择更新范围"
                  aria-haspopup="menu"
                  aria-expanded={refreshMenuOpen}
                  disabled={refreshing}
                  onClick={() => setRefreshMenuOpen((open) => !open)}
                  className={cn(
                    "grid h-10 w-7 shrink-0 place-items-center border-l transition-colors",
                    refreshing
                      ? "cursor-default border-[rgb(var(--ux-accent-rgb)/0.25)]"
                      : "border-[var(--ux-line)] hover:bg-[var(--ux-surface-2)] hover:text-[var(--ux-ink)]",
                  )}
                >
                  <ChevronDown className={cn("h-3.5 w-3.5 transition-transform", refreshMenuOpen && "rotate-180")} />
                </button>
              )}
            </div>
            {refreshMenuOpen && !refreshing && group !== ALL && (
              <div
                role="menu"
                aria-label="选择更新范围"
                className="absolute right-0 top-full z-50 mt-2 w-56 overflow-hidden rounded-[18px] border border-[var(--ux-line)] bg-[var(--ux-surface)] p-1.5 shadow-[var(--ux-shadow-float)]"
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setRefreshMenuOpen(false);
                    void doRefresh("category");
                  }}
                  className="flex w-full items-center gap-2.5 rounded-[13px] px-3 py-2.5 text-left transition-colors hover:bg-[var(--ux-surface-2)]"
                >
                  <RefreshCw className="h-4 w-4 shrink-0 text-[var(--ux-accent)]" />
                  <span className="min-w-0 flex-1">
                    <span className="block text-[13px] font-medium text-[var(--ux-ink)]">更新分类</span>
                    <span className="mt-0.5 block truncate text-[11px] text-[var(--ux-ink-3)]">
                      {group} · {visible.length} 本
                    </span>
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setRefreshMenuOpen(false);
                    void doRefresh("all");
                  }}
                  className="flex w-full items-center gap-2.5 rounded-[13px] px-3 py-2.5 text-left transition-colors hover:bg-[var(--ux-surface-2)]"
                >
                  <RefreshCw className="h-4 w-4 shrink-0 text-[var(--ux-accent)]" />
                  <span className="min-w-0 flex-1">
                    <span className="block text-[13px] font-medium text-[var(--ux-ink)]">更新全部</span>
                    <span className="mt-0.5 block truncate text-[11px] text-[var(--ux-ink-3)]">
                      全部书籍 · {books.length} 本
                    </span>
                  </span>
                </button>
              </div>
            )}
          </div>
          </InlineTaskTip>
          <button
            type="button"
            aria-label="书架显示设置"
            title="排序与视图"
            aria-expanded={displayOpen}
            onClick={() => setDisplayOpen(true)}
            className="grid h-10 w-10 place-items-center rounded-full border border-[var(--ux-line)] bg-[var(--ux-surface)] text-[var(--ux-ink-2)] transition-colors hover:text-[var(--ux-ink)]"
          >
            <SlidersHorizontal className="h-[17px] w-[17px]" />
          </button>
          <button
            type="button"
            onClick={() => navigate("/search", { replace: isAndroid() })}
            className="hidden h-10 items-center gap-2 rounded-full bg-[var(--ux-accent)] px-4 text-sm font-medium text-[var(--ux-on-accent)] transition-opacity hover:opacity-90 md:inline-flex"
          >
            <Search className="h-4 w-4" />
            找一本书
          </button>
        </div>
      </header>


      {/* 正在阅读 Hero */}
      {booksLoaded && hero && (
        <section className="mb-6 md:mb-8">
          <div
            role="button"
            tabIndex={0}
            onClick={() => openReader(hero)}
            onKeyDown={(e) => {
              if (e.key === "Enter") openReader(hero);
            }}
            className="paper-card group relative flex w-full cursor-pointer items-center gap-3.5 overflow-hidden rounded-[22px] p-3.5 text-left transition-transform active:scale-[0.99] sm:gap-4 sm:p-4 md:gap-6 md:p-6"
          >
            <div className="relative h-[104px] w-[78px] shrink-0 md:h-[144px] md:w-[108px]">
              <BookCover
                cover={hero.cover}
                name={hero.name}
                className={cn(
                  "cover-frame h-full w-full shadow-[0_10px_24px_-12px_rgb(var(--ux-ink-rgb)/0.4)]",
                  !heroSourceOk && "grayscale",
                )}
              />
              {!heroSourceOk && <UnverifiedCoverMark compact />}
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span className="inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--ux-accent)]" />
                <p className="truncate text-[11px] font-semibold tracking-[0.04em] text-[var(--ux-accent)]">
                  {hero.currentChapterIdx >= 0 ? "正在阅读" : "开始阅读"}
                  {hero.sourceName ? ` · ${hero.sourceName}` : ""}
                </p>
              </div>
              <h2 className="mt-1 line-clamp-2 text-[17px] font-semibold leading-snug tracking-tight text-[var(--ux-ink)] md:text-[22px]">
                {hero.name}
              </h2>
              <p className="mt-0.5 truncate text-[12px] text-[var(--ux-ink-2)]">
                {hero.currentChapterIdx >= 0
                  ? hero.currentChapterTitle || hero.lastChapter || `第 ${hero.currentChapterIdx + 1} 章`
                  : "尚未开始"}
              </p>
              <div className="mt-2.5 h-1 overflow-hidden rounded-full bg-[var(--ux-surface-2)]">
                <div
                  className="h-full rounded-full bg-[var(--ux-accent)] transition-[width]"
                  style={{ width: `${Math.max(hero.currentChapterIdx >= 0 ? 4 : 0, progressPct(hero))}%` }}
                />
              </div>
              <div className="mt-2.5 flex flex-nowrap items-center gap-2">
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    openReader(hero);
                  }}
                  className="inline-flex h-[34px] shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-[var(--ux-accent)] px-3.5 text-[12.5px] font-medium text-[var(--ux-on-accent)] transition-transform active:scale-95"
                >
                  {hero.currentChapterIdx >= 0 ? "继续阅读" : "开始阅读"}
                  <ChevronRight className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    openReader(hero, true);
                  }}
                  className="inline-flex h-[34px] shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-[var(--ux-line)] bg-[var(--ux-surface-2)] px-3.5 text-[12.5px] font-medium text-[var(--ux-ink)] transition-colors hover:border-[var(--ux-accent)] hover:text-[var(--ux-accent)]"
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
      <div ref={groupBarRef} className="sticky top-0 z-30 mb-4 flex items-center gap-2 border-b border-[var(--ux-line)] bg-[var(--ux-page)] py-2 md:mb-5">
        <div
          className={cn(
            "no-scrollbar flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto py-0.5 pl-0.5",
            groups.length > 4 && "pr-6",
          )}
          style={
            groups.length > 4
              ? {
                  maskImage: "linear-gradient(to right, black 88%, transparent 100%)",
                  WebkitMaskImage: "linear-gradient(to right, black 88%, transparent 100%)",
                }
              : undefined
          }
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
                aria-pressed={active}
                onClick={() => selectGroup(g)}
                className={cn(
                  "inline-flex h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-3 text-[13px] transition-colors",
                  active
                    ? "bg-[var(--ux-ink)] font-semibold text-[var(--ux-page)]"
                    : "bg-transparent font-medium text-[var(--ux-ink-2)] hover:bg-[var(--ux-surface-2)] hover:text-[var(--ux-ink)]",
                )}
              >
                {g}
                <span className={cn("text-[11px] tabular-nums", active ? "opacity-65" : "opacity-55")}>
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
          className="inline-flex h-8 shrink-0 items-center whitespace-nowrap rounded-full bg-[var(--ux-surface-2)] px-2.5 text-[12px] font-semibold text-[var(--ux-ink)] transition-colors hover:bg-[var(--ux-surface-3)]"
        >
          + 分组
        </button>
      </div>

      {/* 书籍区域 */}
      {!booksLoaded ? (
        <div style={gridStyle} className="grid grid-cols-3 gap-x-3 gap-y-6 sm:grid-cols-4 md:grid-cols-6 lg:grid-cols-7">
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
              onClick={() => navigate("/sources", { replace: isAndroid() })}
              className="h-10 rounded-full border border-[var(--ux-line)] px-5 text-sm font-medium text-[var(--ux-ink)] hover:bg-[var(--ux-surface-2)]"
            >
              去管理书源
            </button>
            <button
              type="button"
              onClick={() => navigate("/search", { replace: isAndroid() })}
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
        <div style={gridStyle} className="grid grid-cols-3 gap-x-3.5 gap-y-[18px] sm:grid-cols-4 md:grid-cols-6 md:gap-x-5 md:gap-y-8 lg:grid-cols-7">
          {visible.map((b) => {
            const badge = unreadBadgeText(b.unread);
            const updating = updatingBooks.some((book) => book.id === b.id);
            const sourceOk = sourcePassedById.get(b.sourceId) === true;
            return (
              <button
                key={b.id}
                type="button"
                data-book-id={b.id}
                onClick={() => openBookDetail(b)}
                {...longPressHandlers(b)}
                className="group relative flex w-full flex-col items-stretch self-start text-left transition-transform active:scale-[0.98]"
              >
                <div className="relative aspect-[3/4] w-full overflow-hidden rounded-[11px] shadow-[0_6px_18px_rgba(26,25,23,0.14),0_1px_3px_rgba(26,25,23,0.08)]">
                  <BookCover
                    cover={b.cover}
                    name={b.name}
                    className={cn("h-full w-full rounded-[11px]", !sourceOk && "grayscale")}
                  />
                  {!sourceOk && <UnverifiedCoverMark />}
                  {updating ? (
                    <span data-updating-badge className="absolute right-1.5 top-1.5 z-10 grid place-items-center rounded-full bg-[var(--ux-accent)] px-1.5 py-[2px] text-[10.5px] font-bold leading-[1.2] text-[var(--ux-on-accent)] shadow-sm">
                      更新中
                    </span>
                  ) : badge ? (
                    <span data-unread-badge className="absolute right-1.5 top-1.5 z-10 grid min-w-[20px] place-items-center rounded-full bg-[var(--ux-accent)] px-1.5 py-[2px] text-[10.5px] font-bold leading-[1.2] text-[var(--ux-on-accent)] shadow-sm">
                      {badge}
                    </span>
                  ) : null}
                </div>
                <p className="mt-2 line-clamp-2 min-h-[2.75em] text-[13px] font-medium leading-snug text-[var(--ux-ink-2)] transition-colors group-hover:text-[var(--ux-ink)]">
                  {b.name || "未命名"}
                </p>
              </button>
            );
          })}
        </div>
      ) : (
        <div className="flex flex-col gap-2.5">
          {visible.map((b) => {
            const badge = unreadBadgeText(b.unread);
            const updating = updatingBooks.some((book) => book.id === b.id);
            const sourceOk = sourcePassedById.get(b.sourceId) === true;
            const pct = progressPct(b);
            return (
              <button
                key={b.id}
                type="button"
                data-book-id={b.id}
                onClick={() => openBookDetail(b)}
                {...longPressHandlers(b)}
                className="flex w-full items-center gap-3.5 rounded-[16px] border border-[var(--ux-line)] bg-[var(--ux-surface)] p-3 text-left transition-transform active:scale-[0.985]"
              >
                <div className="relative h-[70px] w-[52px] shrink-0">
                  <BookCover
                    cover={b.cover}
                    name={b.name}
                    className={cn(
                      "h-full w-full rounded-[8px] shadow-[var(--ux-shadow)]",
                      !sourceOk && "grayscale",
                    )}
                  />
                  {!sourceOk && <UnverifiedCoverMark compact />}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <p className="line-clamp-2 min-w-0 text-[15px] font-semibold text-[var(--ux-ink)]">{b.name || "未命名"}</p>
                    {updating ? (
                      <span data-updating-badge className="shrink-0 rounded-full bg-[var(--ux-accent)] px-2 py-[2px] text-[11px] font-semibold text-[var(--ux-on-accent)]">
                        更新中
                      </span>
                    ) : badge ? (
                      <span className="shrink-0 rounded-full bg-[var(--ux-accent-soft)] px-2 py-[2px] text-[11px] font-semibold text-[var(--ux-accent)]">
                        +{badge} 章
                      </span>
                    ) : null}
                  </div>
                  <p className="mb-2 mt-1 truncate text-[12px] text-[var(--ux-ink-2)]">
                    {b.lastChapter || b.sourceName || "未知书源"}
                  </p>
                  <div className="h-1 overflow-hidden rounded-full bg-[var(--ux-surface-2)]">
                    <div
                      className="h-full rounded-full bg-[var(--ux-accent)] transition-[width]"
                      style={{ width: `${Math.max(b.currentChapterIdx >= 0 ? 4 : 0, pct)}%` }}
                    />
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      )}
      </div>

      {/* 弹层独立于书架手势区和入场动画，固定到视口。 */}
      <Sheet open={displayOpen} onClose={() => setDisplayOpen(false)} title="书架显示设置">
        <div className="space-y-5 pb-3">
          {([
            ["排序方式", "shelfByAdded", ["最近阅读优先", "最新入库优先"]],
            ["书架视图", "shelfListView", ["网格", "列表"]],
          ] as const).map(([title, key, options]) => (
            <fieldset key={key}>
              <legend className="mb-2 text-sm text-[var(--ux-ink-2)]">{title}</legend>
              <div className="grid grid-cols-2 gap-1 rounded-2xl bg-[var(--ux-surface-2)] p-1">
                {options.map((name, i) => {
                  const selected = !!settings[key] === (i === 1);
                  const Icon = key === "shelfListView" ? (i ? List : LayoutGrid) : selected ? Check : null;
                  return (
                    <button key={name} type="button" aria-pressed={selected}
                      onClick={() => !selected && void persistSettings({ [key]: i === 1 })
                        .catch(e => toast.error("保存失败", cleanError(e)))}
                      className={cn("flex h-11 items-center justify-center gap-1 rounded-xl text-sm",
                        selected ? "bg-[var(--ux-surface)] font-medium text-[var(--ux-accent)] shadow-sm" : "text-[var(--ux-ink-2)]")}>
                      {Icon && <Icon className="h-4 w-4" />}
                      {name}
                    </button>
                  );
                })}
              </div>
            </fieldset>
          ))}
          {view === "grid" && <div className="flex items-center justify-between gap-2 text-sm">
            每行列数
            <div className="flex items-center gap-2">
              <button aria-pressed={!columns} onClick={()=>setColumns(0)} className="h-11 px-3 text-[var(--ux-ink-2)] aria-pressed:text-[var(--ux-accent)]">自动</button>
              <div className="flex items-center rounded-2xl bg-[var(--ux-surface-2)]">
                <button aria-label="减少列数" disabled={effectiveColumns<=2} onClick={()=>setColumns(effectiveColumns-1)} className="grid size-11 place-items-center disabled:opacity-30"><Minus size={17}/></button>
                <output className="w-10 text-center tabular-nums">{effectiveColumns} 列</output>
                <button aria-label="增加列数" disabled={effectiveColumns>=8} onClick={()=>setColumns(effectiveColumns+1)} className="grid size-11 place-items-center disabled:opacity-30"><Plus size={17}/></button>
              </div>
            </div>
          </div>}
        </div>
      </Sheet>
      <Sheet
        open={manageOpen}
        onClose={() => { setManageOpen(false); setNewGroup(""); }}
        title="管理分组"
        className="h-[min(62dvh,480px)]"
        description="点击分组即可切换；删除分组不会删除书籍，书会回到「未分组」。"
      >
        <div className="sticky top-0 z-10 flex items-center gap-2 bg-[var(--ux-surface)] pb-4">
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
        <div className="mb-2 flex items-center justify-between gap-2 rounded-2xl bg-[var(--ux-surface-2)] px-4 py-3 text-sm">
          <span>全部 · {books.length} 本</span>
          <span className="flex items-center gap-2 text-xs text-[var(--ux-ink-2)]">
            在书架显示
            <Switch
              checked={!settings.hideAllGroup}
              onCheckedChange={checked => void persistSettings({ hideAllGroup: !checked }).catch(e => toast.error("保存失败", cleanError(e)))}
            />
          </span>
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
                    selectGroup(g);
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
                  onClick={() => setDeleteGroupTarget(g)}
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
            <ActionRow icon={<BookOpen className="h-4 w-4" />} label="阅读" onClick={() => { rememberShelfPosition(); navigate(`/read/${actionBook.id}`); }} />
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
        onClose={() => { setGroupPickFor(null); setNewGroup(""); }}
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

      <ConfirmDialog
        open={deleteGroupTarget !== null}
        onOpenChange={(v) => !v && setDeleteGroupTarget(null)}
        title="删除分组？"
        description={`将删除分组「${deleteGroupTarget ?? ""}」，其中的 ${deleteGroupTarget ? books.filter((b) => b.group === deleteGroupTarget).length : 0} 本书会移至「未分组」，不会删除书籍本身。`}
        confirmLabel="删除分组"
        danger
        onConfirm={async () => {
          if (!deleteGroupTarget) return;
          const target = deleteGroupTarget;
          setDeleteGroupTarget(null);
          await deleteGroup(target);
        }}
      />
    </>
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
