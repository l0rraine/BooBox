import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { BookmarkCheck, BookmarkPlus, BookOpen, ChevronRight, Clock, Loader2, Plus, Search as SearchIcon, Trash2, X } from "lucide-react";
import { BookCover } from "@/components/BookCover";
import { Sheet } from "@/components/ui/sheet";
import { api } from "@/lib/api";
import { cleanError } from "@/lib/utils";
import { cancelSearch, editSearch, retrySource, searchAll, setDraftSearchKeyword, useSearchSession } from "@/store/search";
import { useAppStore } from "@/store/app";
import { useRecentAdds } from "@/store/recentAdds";
import { toast } from "@/store/toast";
import type { Book, SearchItem } from "@/lib/types";

const HISTORY_KEY = "bb_search_history_v1";
const HISTORY_LIMIT = 30;
const HISTORY_FOLD = 8;
const UNGROUPED = "未分组";

function loadHistory(): string[] {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    const list = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(list)
      ? list.filter((x): x is string => typeof x === "string" && x.trim().length > 0).slice(0, HISTORY_LIMIT)
      : [];
  } catch {
    return [];
  }
}

function saveHistory(list: string[]) {
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(list.slice(0, HISTORY_LIMIT)));
  } catch {
    // 忽略存储失败
  }
}

function HighlightMatch({ text, query }: { text: string; query: string }) {
  const needle = query.trim();
  const at = needle ? text.toLowerCase().indexOf(needle.toLowerCase()) : -1;
  if (at < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, at)}
      <mark className="bg-transparent font-semibold text-[var(--ux-accent)]">
        {text.slice(at, at + needle.length)}
      </mark>
      {text.slice(at + needle.length)}
    </>
  );
}

export function SearchPage() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const books = useAppStore((s) => s.books);
  const sources = useAppStore((s) => s.sources);
  const settings = useAppStore((s) => s.settings);
  const refreshBookshelf = useAppStore((s) => s.refreshBookshelf);
  const persistSettings = useAppStore((s) => s.persistSettings);

  const inputRef = useRef<HTMLInputElement>(null);
  const searchBoxRef = useRef<HTMLDivElement>(null);
  const { keyword, lastQuery, loading, items, timings, completed, total, retrying, error } = useSearchSession();
  const forced = !!lastQuery;
  const pendingVerification = timings.filter(t => t.needsVerification);
  const [history, setHistory] = useState<string[]>(() => loadHistory());
  const [historyExpanded, setHistoryExpanded] = useState(false);
  const [historyManaging, setHistoryManaging] = useState(false);
  const [inputFocused, setInputFocused] = useState(false);
  const [dismissedQuery, setDismissedQuery] = useState<string | null>(null);
  const [adding, setAdding] = useState<string | null>(null);
  const [addTarget, setAddTarget] = useState<SearchItem | null>(null);
  const [newGroup, setNewGroup] = useState("");

  const enabledSources = useMemo(() => sources.filter((s) => s.enabled), [sources]);
  const [removeTarget, setRemoveTarget] = useState<Book | null>(null);
  const [removing, setRemoving] = useState(false);
  const shelfByUrl = useMemo(() => {
    const m = new Map<string, Book>();
    for (const b of books) m.set(`${b.sourceId}|${b.url}`, b);
    return m;
  }, [books]);

  // 搜索会话是保活的（结果不因切页丢失），但「已在书架」必须和最新书架对齐：
  // 回到搜索页 / 应用回到前台时重新拉一次书架，不依赖别的页面有没有刷新过。
  useEffect(() => {
    void refreshBookshelf();
    const onVisible = () => { if (!document.hidden) void refreshBookshelf(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [refreshBookshelf]);

  const pushHistory = useCallback((q: string) => {
    setHistory((prev) => {
      const next = [q, ...prev.filter((x) => x !== q)].slice(0, HISTORY_LIMIT);
      saveHistory(next);
      return next;
    });
  }, []);

  const forceSearch = useCallback((raw?: string) => {
    const q = (raw ?? keyword).trim();
    if (!q) return;
    const active = useSearchSession.getState();
    if (active.loading && active.lastQuery === q) return;
    pushHistory(q);
    setInputFocused(false);
    inputRef.current?.blur();
    inputRef.current?.closest("main")?.scrollTo({ top: 0 });
    void searchAll(q, enabledSources.length);
  }, [keyword, enabledSources.length, pushHistory]);

  // 消费一次详情页带来的查询，返回搜索页时不重复发起请求。
  const initialQ = searchParams.get("q")?.trim() ?? "";
  const initialRun = searchParams.get("run") === "1";
  const consumed = useRef(false);
  useEffect(() => {
    if (!initialQ) { consumed.current = false; return; }
    if (consumed.current) return;
    consumed.current = true;
    if (initialRun) forceSearch(initialQ);
    else editSearch(initialQ);
    navigate("/search", { replace: true });
  }, [initialQ, initialRun, forceSearch, navigate]);

  const q = keyword.trim().toLowerCase();

  const matchedHistory = useMemo(() => {
    if (!q) return [];
    return history.filter((h) => h.toLowerCase().includes(q)).slice(0, 6);
  }, [history, q]);

  const shelfMatches = useMemo(() => {
    if (!q) return [];
    return books.filter((b) =>
      b.name.toLowerCase().includes(q) || b.author.toLowerCase().includes(q)
    );
  }, [books, q]);

  const lookupOpen =
    inputFocused &&
    q.length > 0 &&
    !forced &&
    dismissedQuery !== keyword.trim() &&
    (shelfMatches.length > 0 || matchedHistory.length > 0);

  useEffect(() => {
    if (!lookupOpen) return;
    const closeOutside = (event: PointerEvent) => {
      if (!searchBoxRef.current?.contains(event.target as Node)) {
        setInputFocused(false);
      }
    };
    document.addEventListener("pointerdown", closeOutside, true);
    return () => document.removeEventListener("pointerdown", closeOutside, true);
  }, [lookupOpen]);

  const keyOf = (item: SearchItem) => `${item.sourceId}|${item.bookUrl}`;
  const createdGroups = settings.shelfGroups ?? [];

  // 加入书架立即生效，默认进入「未分组」；分组选择弹层只是可选项
  const addToShelf = async (item: SearchItem) => {
    const key = keyOf(item);
    if (adding) return;
    setAdding(key);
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
      void useAppStore.getState().refreshSources();
      // 记录这次加入的书：回书架时把它排到当前分组第一位。
      if (book.id) useRecentAdds.getState().record([book.id]);
      // 弹层本身已明确提示「已加入书架」，不再重复叠加顶部成功 toast。
      setNewGroup("");
      setAddTarget(item);
    } catch (e) {
      toast.error("加入书架失败", cleanError(e));
    } finally {
      setAdding(null);
    }
  };

  const assignGroup = async (item: SearchItem, group: string) => {
    if (group === UNGROUPED) {
      setAddTarget(null);
      setNewGroup("");
      return;
    }
    const key = keyOf(item);
    const book = shelfByUrl.get(key);
    if (!book || adding) return;
    setAdding(key);
    try {
      await api.setBookGroup(book.id, group);
      await refreshBookshelf();
      toast.success(`已放入「${group}」`, item.name);
      setAddTarget(null);
      setNewGroup("");
    } catch (e) {
      toast.error("修改分组失败", cleanError(e));
    } finally {
      setAdding(null);
    }
  };

  const assignNewGroup = async (item: SearchItem) => {
    const name = newGroup.trim();
    const key = keyOf(item);
    const book = shelfByUrl.get(key);
    if (!name || !book || adding) return;
    if (name === "全部" || name === UNGROUPED || createdGroups.includes(name)) {
      toast.error("分组名不可用", name === "全部" || name === UNGROUPED ? "保留名称" : "分组已存在");
      return;
    }
    setAdding(key);
    try {
      await persistSettings({ shelfGroups: [...createdGroups, name] });
      await api.setBookGroup(book.id, name);
      await refreshBookshelf();
      toast.success(`已放入「${name}」`, item.name);
      setAddTarget(null);
      setNewGroup("");
    } catch (e) {
      toast.error("新建分组失败", cleanError(e));
    } finally {
      setAdding(null);
    }
  };

  const removeHistory = (name: string) => {
    setHistory((prev) => {
      const next = prev.filter((x) => x !== name);
      saveHistory(next);
      return next;
    });
  };

  const clearHistory = () => {
    setHistory([]);
    saveHistory([]);
    setHistoryManaging(false);
    setHistoryExpanded(false);
    toast.info("搜索历史已清空");
  };

  const clearInput = () => {
    setDismissedQuery(null);
    if (forced) setDraftSearchKeyword("");
    else editSearch("");
    inputRef.current?.focus();
  };

  const shownHistory = historyExpanded ? history : history.slice(0, HISTORY_FOLD);

  return (
    <div className="page-enter">
      {/* 标题 + 搜索框 */}
      <header className="mb-4 md:mb-5">
        <h1 className="text-[26px] font-semibold leading-tight tracking-tight text-[var(--ux-ink)] md:text-[32px]">搜索</h1>
        <p className="mt-1.5 text-[13px] text-[var(--ux-ink-2)]">先查书架，点放大镜检索已启用书源</p>
      </header>
      <div className="sticky top-0 z-20 -mx-4 mb-4 bg-[var(--ux-page)] px-4 pb-3 pt-1 sm:-mx-6 sm:px-6 md:static md:mx-0 md:mb-5 md:bg-transparent md:p-0">
        <div
          ref={searchBoxRef}
          className="relative"
          onBlur={(e) => {
            const next = e.relatedTarget as Node | null;
            if (next && !e.currentTarget.contains(next)) setInputFocused(false);
          }}
        >
          <div className="flex h-12 items-center gap-1.5 rounded-full border border-[var(--ux-line)] bg-[var(--ux-surface)] pl-4 pr-1.5 transition-colors focus-within:border-[var(--ux-accent)]">
            <input
              ref={inputRef}
              value={keyword}
              autoComplete="off"
              aria-expanded={lookupOpen}
              aria-controls={lookupOpen ? "search-lookup" : undefined}
              onFocus={() => {
                setInputFocused(true);
                setDismissedQuery(null);
              }}
              onChange={(e) => {
                setDismissedQuery(null);
                if (forced) setDraftSearchKeyword(e.target.value);
                else editSearch(e.target.value);
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape" && lookupOpen) {
                  e.preventDefault();
                  setDismissedQuery(keyword.trim());
                  setInputFocused(false);
                  e.currentTarget.blur();
                  return;
                }
                if (e.key === "Enter" && !e.nativeEvent.isComposing) forceSearch();
              }}
              placeholder="输入完整书名搜索书源…"
              className="h-full min-w-0 flex-1 bg-transparent text-[15px] text-[var(--ux-ink)] outline-none placeholder:text-[var(--ux-ink-3)]"
            />
            {keyword && (
              <button
                type="button"
                aria-label="清空输入"
                onClick={clearInput}
                className="grid h-7 w-7 shrink-0 place-items-center rounded-full text-[var(--ux-ink-3)] transition-colors hover:bg-[var(--ux-surface-2)] hover:text-[var(--ux-ink)]"
              >
                <X className="h-4 w-4" />
              </button>
            )}
            <button
              type="button"
              aria-label="在已启用书源中强制搜索"
              title="在已启用书源中强制搜索"
              onClick={() => void forceSearch()}
              disabled={loading || !keyword.trim()}
              className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-[var(--ux-accent)] text-[var(--ux-on-accent)] transition-transform active:scale-95 disabled:opacity-40"
            >
              {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <SearchIcon className="h-[17px] w-[17px]" />}
            </button>
          </div>

          {lookupOpen && (
            <div
              id="search-lookup"
              role="region"
              aria-label="书架与搜索历史匹配"
              className="absolute inset-x-0 top-[calc(100%+8px)] z-30 max-h-[min(60dvh,460px)] overflow-y-auto overscroll-contain rounded-[22px] border border-[var(--ux-line)] bg-[var(--ux-surface)] p-2 shadow-[var(--ux-shadow-float)]"
            >
              {shelfMatches.length > 0 && (
                <section aria-label="书架匹配">
                  <div className="flex items-center justify-between px-2 pb-1 pt-1">
                    <p className="flex items-center gap-1.5 text-[11px] font-semibold tracking-[0.08em] text-[var(--ux-ink-2)]">
                      <BookOpen className="h-3.5 w-3.5 text-[var(--ux-accent)]" />
                      书架
                    </p>
                    <span className="text-[10px] tabular-nums text-[var(--ux-ink-3)]">{shelfMatches.length} 本</span>
                  </div>
                  <div className="flex flex-col">
                    {shelfMatches.slice(0, 6).map((b) => (
                      <button
                        key={b.id}
                        type="button"
                        onClick={() => navigate(`/book/${b.id}`)}
                        className="group flex w-full items-center gap-2.5 rounded-[14px] px-2 py-2 text-left transition-colors hover:bg-[var(--ux-surface-2)] focus-visible:bg-[var(--ux-surface-2)]"
                      >
                        <BookCover
                          cover={b.cover}
                          name={b.name}
                          showTitleInFallback={false}
                          className="cover-frame h-10 w-[30px] shrink-0"
                        />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-[13px] font-medium leading-snug text-[var(--ux-ink)]">
                            <HighlightMatch text={b.name} query={keyword} />
                          </span>
                          <span className="mt-0.5 block truncate text-[11px] text-[var(--ux-ink-3)]">
                            {[b.author || "未知作者", b.sourceName].filter(Boolean).join(" · ")}
                          </span>
                        </span>
                        <span className="inline-flex shrink-0 items-center gap-0.5 text-[11px] text-[var(--ux-ink-3)] transition-colors group-hover:text-[var(--ux-accent)]">
                          详情
                          <ChevronRight className="h-3.5 w-3.5" />
                        </span>
                      </button>
                    ))}
                  </div>
                </section>
              )}

              {matchedHistory.length > 0 && (
                <section
                  aria-label="搜索历史匹配"
                  className={shelfMatches.length > 0 ? "mt-1 border-t border-[var(--ux-line)] pt-1" : ""}
                >
                  <div className="flex items-center justify-between px-2 pb-1 pt-1">
                    <p className="flex items-center gap-1.5 text-[11px] font-semibold tracking-[0.08em] text-[var(--ux-ink-2)]">
                      <Clock className="h-3.5 w-3.5 text-[var(--ux-accent)]" />
                      搜索历史
                    </p>
                    <button
                      type="button"
                      onClick={clearHistory}
                      className="rounded-full px-2 py-1 text-[11px] font-medium text-[var(--ux-ink-2)] transition-colors hover:bg-[rgb(var(--ux-danger-rgb)/0.08)] hover:text-[var(--ux-danger)]"
                    >
                      清除
                    </button>
                  </div>
                  <div className="flex flex-col">
                    {matchedHistory.map((h) => (
                      <button
                        key={h}
                        type="button"
                        onClick={() => void forceSearch(h)}
                        className="group flex w-full items-center gap-2.5 rounded-[14px] px-2 py-2 text-left transition-colors hover:bg-[var(--ux-surface-2)] focus-visible:bg-[var(--ux-surface-2)]"
                      >
                        <span className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-[var(--ux-surface-2)] text-[var(--ux-ink-3)] transition-colors group-hover:bg-[var(--ux-accent-soft)] group-hover:text-[var(--ux-accent)]">
                          <Clock className="h-3.5 w-3.5" />
                        </span>
                        <span className="min-w-0 flex-1 truncate text-[13px] text-[var(--ux-ink)]">
                          <HighlightMatch text={h} query={keyword} />
                        </span>
                        <span className="shrink-0 text-[11px] text-[var(--ux-ink-3)] transition-colors group-hover:text-[var(--ux-accent)]">
                          搜索书源
                        </span>
                      </button>
                    ))}
                  </div>
                </section>
              )}
            </div>
          )}
        </div>
      </div>

      {/* 输入为空：搜索历史默认展开 */}
      {!q && !forced && (
        <div>
          {history.length === 0 ? (
            <div className="paper-card flex flex-col items-center px-6 py-12 text-center">
              <div className="grid h-14 w-14 place-items-center rounded-[20px] bg-[var(--ux-accent-soft)] text-[var(--ux-accent)]">
                <SearchIcon className="h-6 w-6" />
              </div>
              <h3 className="mt-4 text-[15px] font-semibold text-[var(--ux-ink)]">想看点什么？</h3>
              <p className="mt-1.5 max-w-xs text-[13px] leading-relaxed text-[var(--ux-ink-2)]">
                输入书名或作者可筛选书架。搜索书源只显示完整同名结果；番茄书源会同时检索网页版与 App 版，同名书籍最多显示 3 部。
              </p>
            </div>
          ) : (
            <section>
              <div className="mb-2.5 flex items-center justify-between">
                <p className="text-xs font-semibold text-[var(--ux-ink-2)]">搜索历史（{history.length}）</p>
                <div className="flex items-center gap-3">
                  {historyManaging && (
                    <button
                      type="button"
                      onClick={clearHistory}
                      className="inline-flex items-center gap-1 text-xs font-medium text-[var(--ux-danger)]"
                    >
                      <Trash2 className="h-3 w-3" />
                      清空
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setHistoryManaging((v) => !v);
                      if (historyManaging) setHistoryExpanded(false);
                    }}
                    className="text-xs font-medium text-[var(--ux-accent)]"
                  >
                    {historyManaging ? "完成" : "管理"}
                  </button>
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                {shownHistory.map((h) =>
                  historyManaging ? (
                    <div
                      key={h}
                      className="inline-flex h-9 max-w-[220px] items-center gap-1 rounded-full border border-[var(--ux-line)] bg-[var(--ux-surface)] pl-3.5 pr-1.5 text-[13px] text-[var(--ux-ink)]"
                    >
                      <span className="truncate">{h}</span>
                      <button
                        type="button"
                        aria-label={`删除历史 ${h}`}
                        onClick={() => removeHistory(h)}
                        className="grid h-6 w-6 shrink-0 place-items-center rounded-full text-[var(--ux-danger)] transition-colors hover:bg-[rgb(var(--ux-danger-rgb)/0.1)]"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ) : (
                    <button
                      key={h}
                      type="button"
                      onClick={() => void forceSearch(h)}
                      className="inline-flex h-9 max-w-[220px] items-center gap-1.5 rounded-full border border-[var(--ux-line)] bg-[var(--ux-surface)] px-3.5 text-[13px] text-[var(--ux-ink)]"
                    >
                      <Clock className="h-3.5 w-3.5 shrink-0 text-[var(--ux-ink-3)]" />
                      <span className="truncate">{h}</span>
                    </button>
                  ),
                )}
              </div>
              {history.length > HISTORY_FOLD && (
                <button
                  type="button"
                  onClick={() => setHistoryExpanded((v) => !v)}
                  className="mt-3 inline-flex items-center text-xs font-medium text-[var(--ux-accent)]"
                >
                  {historyExpanded ? "收起历史" : `展开全部（还有 ${history.length - HISTORY_FOLD} 条）`}
                </button>
              )}
            </section>
          )}
        </div>
      )}

      {/* 输入中：实时过滤书架 + 匹配历史 */}
      {q && !forced && !lookupOpen && (
        <div>
          {matchedHistory.length > 0 && (
            <div className="mb-5">
              <p className="mb-2.5 text-xs font-semibold text-[var(--ux-ink-2)]">匹配的历史记录</p>
              <div className="flex flex-wrap gap-2">
                {matchedHistory.map((h) => (
                  <button
                    key={h}
                    type="button"
                    onClick={() => void forceSearch(h)}
                    className="inline-flex h-9 max-w-[220px] items-center rounded-full border border-[var(--ux-line)] bg-[var(--ux-surface)] px-3.5 text-[13px] text-[var(--ux-ink)]"
                  >
                    <Clock className="mr-1.5 h-3.5 w-3.5 shrink-0 text-[var(--ux-ink-3)]" />
                    <span className="truncate">{h}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="mb-2.5 flex items-baseline gap-2">
            <p className="text-xs font-semibold text-[var(--ux-ink-2)]">书架中匹配 · {shelfMatches.length} 本</p>
            <span className="text-[11px] text-[var(--ux-ink-3)]">（点右侧放大镜查书源）</span>
          </div>

          {shelfMatches.length === 0 ? (
            <div className="paper-card px-6 py-10 text-center">
              <p className="text-sm text-[var(--ux-ink)]">书架中未找到《{keyword.trim()}》</p>
              <button
                type="button"
                onClick={() => void forceSearch()}
                className="mt-2.5 inline-flex items-center gap-1 text-[13px] font-medium text-[var(--ux-accent)]"
              >
                前往书源强制搜索 ›
              </button>
            </div>
          ) : (
            <div className="flex flex-col gap-2.5">
              {shelfMatches.map((b) => (
                <button
                  key={b.id}
                  type="button"
                  onClick={() => navigate(`/book/${b.id}`)}
                  className="flex items-center gap-3.5 rounded-[20px] border border-[var(--ux-line)] bg-[var(--ux-surface)] p-3 text-left transition-colors hover:border-[rgb(var(--ux-accent-rgb)/0.4)]"
                >
                  <BookCover cover={b.cover} name={b.name} className="cover-frame h-[76px] w-[57px] shrink-0" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[15px] font-semibold leading-snug text-[var(--ux-ink)]">{b.name}</p>
                    <p className="mt-1 truncate text-xs text-[var(--ux-ink-2)]">
                      {b.author || "未知作者"}
                    </p>
                    <div className="mt-1.5 flex min-w-0 items-center gap-1.5">
                      <span className="min-w-0 truncate rounded-full bg-[var(--ux-accent-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--ux-accent)]">
                        {b.sourceName || "未知书源"}
                      </span>
                    </div>
                  </div>
                  <span className="shrink-0 text-xs text-[var(--ux-ink-3)]">详情 ›</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* 强制书源检索 */}
      {forced && (
        <div>
          {loading && (
            <div className="mb-4 flex items-center gap-3 rounded-[20px] border border-[var(--ux-line)] bg-[var(--ux-surface)] px-4 py-3.5">
              <Loader2 className="h-4 w-4 shrink-0 animate-spin text-[var(--ux-accent)]" />
              <p role="status" className="text-[13px] font-medium text-[var(--ux-ink)]">
                正在搜索书源 · 已完成 <span className="tabular-nums">{completed}/{total || "…"}</span>
              </p>
              <button
                type="button"
                onClick={cancelSearch}
                className="ml-auto shrink-0 rounded-full px-2.5 py-1 text-xs font-medium text-[var(--ux-danger)]"
              >
                停止
              </button>
            </div>
          )}

          {error && (
            <p role="alert" className="paper-card break-words p-4 text-sm">
              {error === "已停止搜索" ? error : `搜索失败，${error}`}
            </p>
          )}
          {!error && (
            <>
              {!loading && pendingVerification.length > 0 && (
                <details className="paper-card mb-3 px-3 py-2 text-xs">
                  <summary className="cursor-pointer py-1">有 {pendingVerification.length} 个书源需要验证</summary>
                  {pendingVerification.map(t => (
                    <div key={t.sourceId} className="flex items-center justify-between gap-3 py-2">
                      <span className="min-w-0 break-all">{t.sourceName}</span>
                      <button type="button" className="shrink-0 rounded-xl bg-[var(--ux-surface-2)] px-3 py-2 disabled:opacity-60"
                        disabled={!!retrying} onClick={() => void retrySource(t.sourceId)}>
                        {retrying === t.sourceId ? "正在重试…" : "验证并重试"}
                      </button>
                    </div>
                  ))}
                </details>
              )}
              {timings.length > 0 && (
                <div className="no-scrollbar mb-3.5 flex gap-1.5 overflow-x-auto pb-0.5">
                  {timings.map((t) => (
                    <span
                      key={t.sourceId}
                      title={t.error ? `失败：${t.error}` : `返回 ${t.count} 条`}
                      className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-[var(--ux-surface-2)] px-2.5 py-1 text-[11.5px] text-[var(--ux-ink-2)]"
                    >
                      <span
                        className="h-1.5 w-1.5 shrink-0 rounded-full"
                        style={{ background: t.error ? "var(--ux-danger)" : "var(--ux-mint)" }}
                      />
                      <span>{t.sourceName}</span>
                      <span className="tabular-nums opacity-75">{t.ms}ms</span>
                    </span>
                  ))}
                </div>
              )}
              <p className="mb-2.5 text-xs font-semibold text-[var(--ux-ink-2)]">
                {loading
                  ? `已返回 ${timings.length}/${total || "…"} 个书源 · ${items.length} 条结果`
                  : items.length > 0
                    ? `已完成 ${timings.length}/${total || timings.length} 个书源 · ${items.length} 条结果`
                    : `已完成 ${timings.length}/${total || timings.length} 个书源 · 暂无结果`}
              </p>

              {items.length === 0 ? (
                !loading && (
                  <div className="paper-card px-6 py-10 text-center">
                    <p className="text-sm text-[var(--ux-ink)]">没有找到「{lastQuery}」</p>
                    <p className="mt-1.5 text-xs leading-relaxed text-[var(--ux-ink-2)]">
                      请核对完整书名和标点，或到「书源」页检查书源是否启用。
                    </p>
                  </div>
                )
              ) : (
                <div className="flex flex-col gap-2.5">
                  {items.map((it) => {
                    const key = `${it.sourceId}|${it.bookUrl}`;
                    const existing = shelfByUrl.get(key);
                    const openBook = () => existing ? navigate(`/book/${existing.id}`) : navigate("/preview", { state: { item: it } });
                    return (
                      <div
                        key={key}
                        role="button"
                        tabIndex={0}
                        onClick={openBook}
                        onKeyDown={(e) => {
                          if (e.target === e.currentTarget && e.key === "Enter") openBook();
                        }}
                        className="relative flex cursor-pointer items-center gap-3.5 rounded-[20px] border border-[var(--ux-line)] bg-[var(--ux-surface)] p-3 text-left transition-colors hover:border-[rgb(var(--ux-accent-rgb)/0.4)]"
                      >
                        <BookCover cover={it.cover} name={it.name} className="cover-frame h-[76px] w-[57px] shrink-0" />
                        <div className="min-w-0 flex-1">
                          <p className="pr-11 truncate text-[15px] font-semibold leading-snug text-[var(--ux-ink)]">{it.name}</p>
                          <p className="mt-1 pr-11 truncate text-xs text-[var(--ux-ink-2)]">
                            {it.author || "未知作者"}
                            {it.wordCount ? ` · ${it.wordCount}` : ""}
                          </p>
                          <div className="mt-1.5 flex min-w-0 items-center gap-1.5">
                            <span className="min-w-0 truncate rounded-full bg-[var(--ux-accent-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--ux-accent)]">
                              {it.sourceName}
                            </span>
                            {it.kind && (
                              <span className="max-w-[38%] shrink-0 truncate rounded-full bg-[var(--ux-surface-2)] px-2 py-0.5 text-[10px] text-[var(--ux-ink-2)]">
                                {it.kind}
                              </span>
                            )}
                          </div>
                          <p className="mt-1 truncate text-[11px] text-[var(--ux-ink-3)]">{it.lastChapter || "—"}</p>
                        </div>
                        <button
                          type="button"
                          disabled={adding === key}
                          aria-label={existing ? "已在书架，点击移出" : "加入书架"}
                          title={existing ? "已在书架 · 点击移出" : "加入书架"}
                          onClick={(e) => {
                            e.stopPropagation();
                            if (existing) setRemoveTarget(existing);
                            else void addToShelf(it);
                          }}
                          className={`absolute right-2 top-2 grid h-10 w-10 place-items-center rounded-full border transition-transform active:scale-95 disabled:opacity-50 ${
                            existing
                              ? "border-[rgb(var(--ux-mint-rgb)/0.45)] bg-[rgb(var(--ux-mint-rgb)/0.1)] text-[var(--ux-mint)] hover:border-[var(--ux-danger)] hover:text-[var(--ux-danger)]"
                              : "border-[var(--ux-line-2)] bg-[var(--ux-surface)] text-[var(--ux-ink-2)] hover:border-[var(--ux-accent)] hover:text-[var(--ux-accent)]"
                          }`}
                        >
                          {adding === key ? <Loader2 size={18} className="animate-spin" /> :
                            existing ? <BookmarkCheck size={18} /> : <BookmarkPlus size={18} />}
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>
      )}

      <ConfirmDialog
        open={!!removeTarget}
        onOpenChange={(open) => { if (!open && !removing) setRemoveTarget(null); }}
        title="移出书架"
        description={`移出《${removeTarget?.name}》将同时删除目录、正文缓存和阅读进度。`}
        danger
        loading={removing}
        confirmLabel="移出"
        onConfirm={async () => {
          if (!removeTarget || removing) return;
          setRemoving(true);
          try {
            await api.removeBook(removeTarget.id);
            setRemoveTarget(null);
            await refreshBookshelf();
          } catch (e) {
            toast.error("移出书架失败", cleanError(e));
          } finally {
            setRemoving(false);
          }
        }}
      />

      {/* 加入书架后的可选分组（直接关闭则留在未分组） */}
      <Sheet
        open={addTarget !== null}
        onClose={() => {
          if (adding === null) {
            setAddTarget(null);
            setNewGroup("");
          }
        }}
        title="已加入书架"
        description={addTarget ? `《${addTarget.name}》已放入「${UNGROUPED}」；分组可选，直接关闭即可` : undefined}
      >
        {addTarget && (
          <div className="flex flex-col gap-2">
            <button
              type="button"
              disabled={adding !== null}
              onClick={() => void assignGroup(addTarget, UNGROUPED)}
              className="flex items-center justify-between rounded-[16px] bg-[var(--ux-surface-2)] px-4 py-3 text-left text-sm font-medium text-[var(--ux-ink)] disabled:opacity-50"
            >
              {UNGROUPED}
              <span className="text-xs text-[var(--ux-ink-3)]">默认</span>
            </button>
            {createdGroups.filter((gr) => gr !== "全部" && gr !== UNGROUPED).map((gr) => (
              <button
                key={gr}
                type="button"
                disabled={adding !== null}
                onClick={() => void assignGroup(addTarget, gr)}
                className="flex items-center justify-between rounded-[16px] bg-[var(--ux-surface-2)] px-4 py-3 text-left text-sm font-medium text-[var(--ux-ink)] disabled:opacity-50"
              >
                {gr}
                <Plus className="h-4 w-4 text-[var(--ux-ink-3)]" />
              </button>
            ))}
            <div className="mt-1 flex items-center gap-2">
              <input
                value={newGroup}
                onChange={(e) => setNewGroup(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) void assignNewGroup(addTarget);
                }}
                maxLength={20}
                placeholder="新建分组并加入"
                className="h-11 min-w-0 flex-1 rounded-[14px] border border-[var(--ux-line)] bg-[var(--ux-surface)] px-3.5 text-sm outline-none placeholder:text-[var(--ux-ink-3)] focus:border-[var(--ux-accent)]"
              />
              <button
                type="button"
                disabled={!newGroup.trim() || adding !== null}
                onClick={() => void assignNewGroup(addTarget)}
                className="h-11 shrink-0 rounded-full bg-[var(--ux-ink)] px-4 text-xs font-medium text-[var(--ux-page)] disabled:opacity-40"
              >
                新建并加入
              </button>
            </div>
          </div>
        )}
      </Sheet>
    </div>
  );
}
