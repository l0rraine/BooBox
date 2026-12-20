import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { AnimatePresence, motion } from "motion/react";
import {
  AlertCircle,
  ChevronDown,
  History,
  Loader2,
  Search as SearchIcon,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { PageHeader } from "@/components/PageHeader";
import { BookCover } from "@/components/BookCover";
import { Badge, Skeleton } from "@/components/ui/misc";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api } from "@/lib/api";
import { cleanError, formatMs } from "@/lib/utils";
import { useAppStore } from "@/store/app";
import type { SearchItem, SearchResponse } from "@/lib/types";

const suggestions = ["灵植", "诡秘之主", "赤心巡天", "斗破苍穹"];
const PENDING_SEARCH_KEY = "bb_pending_search";
const SESSION_KEY = "bb_search_session_v2";
const HISTORY_KEY = "bb_search_history_v2";
const HISTORY_LIMIT = 12;

type SearchSession = {
  keyword: string;
  sourceId: string;
  response: SearchResponse | null;
  error: string | null;
  scrollTop: number;
};

// 模块级缓存：Search -> 详情 -> 后退时组件会卸载重挂，内存缓存保证结果零延迟恢复；
// sessionStorage 再兜一层页面重载。
let sessionCache: SearchSession | null = null;

function loadSearchSession(): SearchSession | null {
  if (sessionCache) return sessionCache;
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const obj = JSON.parse(raw) as Partial<SearchSession> | null;
    if (!obj || typeof obj !== "object") return null;
    const response =
      obj.response && typeof obj.response === "object" && Array.isArray(obj.response.items)
        ? obj.response
        : null;
    sessionCache = {
      keyword: typeof obj.keyword === "string" ? obj.keyword : "",
      sourceId: typeof obj.sourceId === "string" ? obj.sourceId : "",
      response,
      error: typeof obj.error === "string" ? obj.error : null,
      scrollTop: typeof obj.scrollTop === "number" && Number.isFinite(obj.scrollTop) ? obj.scrollTop : 0,
    };
    return sessionCache;
  } catch {
    return null;
  }
}

function persistSearchSession(patch: Partial<SearchSession>) {
  const base: SearchSession =
    sessionCache ?? { keyword: "", sourceId: "", response: null, error: null, scrollTop: 0 };
  sessionCache = { ...base, ...patch };
  try {
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(sessionCache));
  } catch {
    // 忽略存储失败（超大结果仅保留内存缓存）
  }
}

function loadSearchHistory(): string[] {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr.filter((x): x is string => typeof x === "string" && x.trim().length > 0).slice(0, HISTORY_LIMIT);
  } catch {
    return [];
  }
}

function persistSearchHistory(history: string[]) {
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(history));
  } catch {
    // 忽略存储失败
  }
}

export function SearchPage() {
  const navigate = useNavigate();
  const sources = useAppStore((s) => s.sources);
  const refreshSources = useAppStore((s) => s.refreshSources);

  const [initialSession] = useState<SearchSession | null>(() => loadSearchSession());
  const [keyword, setKeyword] = useState(initialSession?.keyword ?? "");
  const [sourceId, setSourceId] = useState(initialSession?.sourceId ?? "");
  const [response, setResponse] = useState<SearchResponse | null>(initialSession?.response ?? null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(initialSession?.error ?? null);
  const [elapsed, setElapsed] = useState(0);
  const [history, setHistory] = useState<string[]>(() => loadSearchHistory());
  const inputRef = useRef<HTMLInputElement>(null);
  const timerRef = useRef<number | null>(null);
  const restoredScrollRef = useRef(false);

  // 每次状态变化后落盘，卸载时兜底再保存一次
  const stateRef = useRef({ keyword, sourceId, response, error });
  stateRef.current = { keyword, sourceId, response, error };
  useEffect(() => {
    const t = window.setTimeout(() => persistSearchSession(stateRef.current), 120);
    return () => window.clearTimeout(t);
  }, [keyword, sourceId, response, error]);
  useEffect(
    () => () => {
      persistSearchSession(stateRef.current);
    },
    [],
  );

  // 从详情页返回/切换标签回来时恢复之前滚动到的位置
  useEffect(() => {
    if (restoredScrollRef.current) return;
    restoredScrollRef.current = true;
    const top = initialSession?.scrollTop ?? 0;
    if (top <= 0 || !initialSession?.response) return;
    let raf1 = 0;
    let raf2 = 0;
    raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        const el = document.querySelector<HTMLElement>(".scroll-area");
        if (el) el.scrollTo({ top, behavior: "auto" });
      });
    });
    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
    };
  }, [initialSession]);

  const rememberSearch = (query: string) => {
    const q = query.trim();
    if (!q) return;
    setHistory((prev) => {
      const next = [q, ...prev.filter((item) => item !== q)].slice(0, HISTORY_LIMIT);
      persistSearchHistory(next);
      return next;
    });
  };

  const clearHistory = () => {
    setHistory([]);
    persistSearchHistory([]);
  };

  useEffect(() => {
    void refreshSources();
  }, [refreshSources]);

  useEffect(() => {
    if (!loading) {
      if (timerRef.current) window.clearInterval(timerRef.current);
      timerRef.current = null;
      return;
    }
    const start = Date.now();
    setElapsed(0);
    timerRef.current = window.setInterval(() => {
      setElapsed((Date.now() - start) / 1000);
    }, 100);
    return () => {
      if (timerRef.current) window.clearInterval(timerRef.current);
    };
  }, [loading]);

  const enabledSources = useMemo(() => sources.filter((s) => s.enabled), [sources]);

  const runSearch = async (kw?: string, srcOverride?: string) => {
    const query = (kw ?? keyword).trim();
    const chosenSource = srcOverride !== undefined ? srcOverride : sourceId;
    if (!query) {
      setError("请输入要搜索的书名或作者");
      inputRef.current?.focus();
      return;
    }
    if (kw !== undefined) setKeyword(kw);
    if (srcOverride !== undefined) setSourceId(srcOverride);
    rememberSearch(query);
    setLoading(true);
    setError(null);
    setResponse(null);
    // Android 端遇到 Cloudflare 验证时会临时跳转到验证页再返回，应用会重新加载；
    // 记下待搜索关键词，返回后自动续跑这次搜索（此时放行 Cookie 已保存，可直接成功）。
    try {
      sessionStorage.setItem(
        PENDING_SEARCH_KEY,
        JSON.stringify({ kw: query, sourceId: chosenSource, at: Date.now() }),
      );
    } catch {
      // 忽略存储失败
    }
    try {
      const res = await api.searchBooks(query, chosenSource || null);
      setResponse(res);
      if (res.items.length === 0) {
        const failed = res.timings.filter((t) => t.error);
        if (failed.length > 0 && failed.length === res.timings.length) {
          setError(failed[0].error ?? "所有书源请求失败");
        }
      }
    } catch (e) {
      const msg = cleanError(e);
      setError(msg);
      setResponse(null);
    } finally {
      setLoading(false);
      try {
        sessionStorage.removeItem(PENDING_SEARCH_KEY);
      } catch {
        // 忽略
      }
    }
  };

  // 应用重新加载后（如 Android 端完成 Cloudflare 验证返回）自动续跑上次被打断的搜索
  const resumedRef = useRef(false);
  useEffect(() => {
    if (resumedRef.current) return;
    resumedRef.current = true;
    try {
      const raw = sessionStorage.getItem(PENDING_SEARCH_KEY);
      if (!raw) return;
      const pending = JSON.parse(raw) as { kw?: string; sourceId?: string; at?: number };
      if (!pending.kw || !pending.at) return;
      if (Date.now() - pending.at > 5 * 60 * 1000) {
        sessionStorage.removeItem(PENDING_SEARCH_KEY);
        return;
      }
      void runSearch(pending.kw, pending.sourceId ?? "");
    } catch {
      // 忽略
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const previewItem = (item: SearchItem) => {
    const scrollEl = document.querySelector<HTMLElement>(".scroll-area");
    persistSearchSession({
      keyword,
      sourceId,
      response,
      error,
      scrollTop: scrollEl?.scrollTop ?? 0,
    });
    navigate("/preview", { state: { item } });
  };

  return (
    <div className="page-enter">
      <PageHeader
        eyebrow="Discover"
        title="搜索"
        subtitle="输入书名或作者，在已启用的书源中查找书籍"
      />

      <div className="glass rounded-3xl p-3 shadow-[0_18px_50px_-30px_rgba(0,0,0,0.6)] md:p-3.5">
        <div className="flex flex-col gap-2.5 md:flex-row md:items-center">
          <div className="relative flex-1">
            <SearchIcon className="pointer-events-none absolute left-4 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--ux-ink-3)]" />
            <Input
              ref={inputRef}
              value={keyword}
              onChange={(e) => {
                setKeyword(e.target.value);
                setError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") void runSearch();
              }}
              placeholder="搜索书名、作者，例如：灵植"
              className="h-12 rounded-2xl border-transparent bg-[rgb(var(--ux-surface-2-rgb)_/_0.80)] pl-11 pr-10 text-[15px]"
            />
            {keyword && (
              <button
                type="button"
                aria-label="清空关键词"
                onClick={() => {
                  setKeyword("");
                  setResponse(null);
                  setError(null);
                  inputRef.current?.focus();
                }}
                className="absolute right-3 top-1/2 grid h-6 w-6 -translate-y-1/2 place-items-center rounded-full bg-[var(--ux-surface-3)] text-[var(--ux-ink-2)] transition-colors hover:text-[var(--ux-ink)]"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            <div className="relative min-w-0 flex-1 md:w-[190px] md:flex-none">
              <select
                aria-label="选择书源"
                value={sourceId}
                onChange={(e) => setSourceId(e.target.value)}
                className="h-12 w-full appearance-none truncate rounded-2xl border border-[var(--ux-line)] bg-[rgb(var(--ux-surface-2-rgb)_/_0.80)] pl-3.5 pr-9 text-sm text-[var(--ux-ink)] outline-none transition-colors focus:border-[var(--ux-accent)]"
              >
                <option value="">全部启用书源（{enabledSources.length}）</option>
                {sources.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                    {s.enabled ? "" : "（已停用）"}
                  </option>
                ))}
              </select>
              <ChevronDown className="pointer-events-none absolute right-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--ux-ink-3)]" />
            </div>
            <Button
              size="lg"
              className="h-12 shrink-0 rounded-2xl px-5"
              onClick={() => void runSearch()}
              disabled={loading}
            >
              {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <SearchIcon className="h-4 w-4" />}
              搜索
            </Button>
          </div>
        </div>

        {response && response.timings.length > 0 && (
          <div className="mt-3 flex flex-wrap items-center gap-1.5 border-t border-[var(--ux-line)] px-1 pt-3">
            {response.timings.map((t) => (
              <span
                key={t.sourceId}
                className={
                  t.error
                    ? "inline-flex items-center gap-1.5 rounded-full bg-[rgb(var(--ux-danger-rgb)_/_0.12)] px-2.5 py-1 text-[11px] text-[var(--ux-danger)]"
                    : "inline-flex items-center gap-1.5 rounded-full bg-[var(--ux-surface-2)] px-2.5 py-1 text-[11px] text-[var(--ux-ink-2)]"
                }
                title={t.error ?? undefined}
              >
                {t.error ? <AlertCircle className="h-3 w-3" /> : <span className="h-1.5 w-1.5 rounded-full bg-[var(--ux-mint)]" />}
                {t.sourceName} · {formatMs(t.ms)} · {t.error ? "请求失败" : `${t.count} 条`}
              </span>
            ))}
          </div>
        )}
      </div>

      <div className="mt-6">
        {loading ? (
          <div className="glass flex flex-col items-center rounded-3xl px-6 py-12 text-center">
            <div className="relative mb-4 grid h-14 w-14 place-items-center">
              <div className="absolute inset-0 animate-ping rounded-2xl bg-[var(--ux-accent)] opacity-15" />
              <div className="relative grid h-14 w-14 place-items-center rounded-2xl bg-[var(--ux-accent-soft)] text-[var(--ux-accent)]">
                <Sparkles className="h-6 w-6" />
              </div>
            </div>
            <p className="text-sm font-medium text-[var(--ux-ink)]">正在搜索书源…</p>
            <p className="mt-1 tabular-nums text-xs text-[var(--ux-ink-3)]">
              已用时 {elapsed.toFixed(1)} s
            </p>
            <div className="mt-6 w-full max-w-md space-y-2.5">
              {Array.from({ length: 3 }).map((_, i) => (
                <div key={i} className="flex gap-3 rounded-2xl border border-[var(--ux-line)] p-3">
                  <Skeleton className="h-[78px] w-14 shrink-0 rounded-lg" />
                  <div className="flex-1 space-y-2 py-1">
                    <Skeleton className="h-4 w-2/3 rounded-md" />
                    <Skeleton className="h-3 w-1/3 rounded-md" />
                    <Skeleton className="h-3 w-full rounded-md" />
                  </div>
                </div>
              ))}
            </div>
          </div>
        ) : error ? (
          <div className="glass flex flex-col items-center rounded-3xl px-6 py-12 text-center">
            <div className="mb-4 grid h-14 w-14 place-items-center rounded-2xl bg-[rgb(var(--ux-danger-rgb)_/_0.14)] text-[var(--ux-danger)]">
              <AlertCircle className="h-6 w-6" />
            </div>
            <p className="text-sm font-medium text-[var(--ux-ink)]">搜索没有完成</p>
            <p className="mt-2 max-w-lg break-words text-xs leading-relaxed text-[var(--ux-ink-2)]">
              {error}
            </p>
            <div className="mt-5 flex gap-2">
              <Button variant="glass" onClick={() => void runSearch()}>
                重试
              </Button>
              <Button variant="ghost" onClick={() => navigate("/sources")}>
                检查书源
              </Button>
            </div>
          </div>
        ) : !response ? (
          <div className="space-y-6">
            {history.length > 0 && (
              <div>
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-xs text-[var(--ux-ink-3)]">
                    <History className="h-3.5 w-3.5" />
                    最近搜索
                  </span>
                  <button
                    type="button"
                    onClick={clearHistory}
                    className="inline-flex items-center gap-1 rounded-full px-2 py-1 text-[11px] text-[var(--ux-ink-3)] transition-colors hover:text-[var(--ux-danger)]"
                  >
                    <Trash2 className="h-3 w-3" />
                    清空
                  </button>
                </div>
                <div className="mt-2 flex flex-wrap gap-2">
                  {history.map((h) => (
                    <button
                      key={h}
                      type="button"
                      onClick={() => void runSearch(h)}
                      className="max-w-full truncate rounded-full border border-[var(--ux-line)] bg-[rgb(var(--ux-surface-2-rgb)_/_0.65)] px-3 py-1.5 text-xs text-[var(--ux-ink-2)] transition-all hover:border-[var(--ux-line-2)] hover:text-[var(--ux-ink)]"
                    >
                      {h}
                    </button>
                  ))}
                </div>
              </div>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs text-[var(--ux-ink-3)]">试试搜索：</span>
              {suggestions.map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => void runSearch(s)}
                  className="rounded-full border border-[var(--ux-line)] bg-[rgb(var(--ux-surface-2-rgb)_/_0.65)] px-3 py-1.5 text-xs text-[var(--ux-ink-2)] transition-all hover:border-[var(--ux-line-2)] hover:text-[var(--ux-ink)]"
                >
                  {s}
                </button>
              ))}
            </div>
            {sources.length === 0 && (
              <div className="glass rounded-3xl p-6 text-center">
                <p className="text-sm text-[var(--ux-ink-2)]">
                  还没有书源。先导入 Legado 书源，转换后即可搜索。
                </p>
                <Button className="mt-4" onClick={() => navigate("/sources")}>
                  去导入书源
                </Button>
              </div>
            )}
            {sources.length > 0 && enabledSources.length === 0 && (
              <div className="glass rounded-3xl p-6 text-center">
                <p className="text-sm text-[var(--ux-warn)]">
                  所有书源都已停用，请到书源页启用至少一个书源。
                </p>
              </div>
            )}
          </div>
        ) : response.items.length === 0 ? (
          <div className="glass flex flex-col items-center rounded-3xl px-6 py-12 text-center">
            <div className="mb-4 grid h-14 w-14 place-items-center rounded-2xl bg-[var(--ux-surface-2)] text-[var(--ux-ink-2)]">
              <SearchIcon className="h-6 w-6" />
            </div>
            <p className="text-sm font-medium text-[var(--ux-ink)]">
              未找到「{keyword}」相关的书籍
            </p>
            <p className="mt-2 max-w-md text-xs leading-relaxed text-[var(--ux-ink-2)]">
              书源请求已完成，但没有解析到结果。可以尝试更换关键词、切换书源，或检查书源规则是否匹配当前页面。
            </p>
            <div className="mt-5 flex gap-2">
              <Button variant="glass" onClick={() => navigate("/sources")}>
                查看书源
              </Button>
              <Button variant="ghost" onClick={() => inputRef.current?.focus()}>
                换个关键词
              </Button>
            </div>
          </div>
        ) : (
          <div>
            <div className="mb-3 flex items-center justify-between px-1">
              <p className="text-xs text-[var(--ux-ink-2)]">
                找到 <span className="font-semibold text-[var(--ux-ink)]">{response.items.length}</span> 条结果
              </p>
              <p className="text-[11px] text-[var(--ux-ink-3)]">点击结果查看详情</p>
            </div>
            <motion.div layout className="flex flex-col gap-3">
              <AnimatePresence initial={false}>
                {response.items.map((item, index) => {
                  const key = `${item.sourceId}|${item.bookUrl}`;
                  return (
                    <motion.div
                      key={key}
                      layout
                      role="button"
                      tabIndex={0}
                      aria-label={`查看《${item.name}》详情`}
                      initial={{ opacity: 0, y: 12 }}
                      animate={{ opacity: 1, y: 0 }}
                      transition={{ duration: 0.3, delay: Math.min(index * 0.04, 0.25) }}
                      onClick={() => previewItem(item)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          previewItem(item);
                        }
                      }}
                      className="glass group flex cursor-pointer items-stretch gap-3.5 rounded-3xl p-3.5 text-left transition-colors hover:border-[var(--ux-line-2)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ux-accent)] md:gap-4 md:p-4"
                    >
                      {/* 封面列不设固定高度，由右侧文字区决定整行高度，封面自动铺满同高 */}
                      <div className="relative w-[78px] shrink-0 overflow-hidden rounded-xl border border-[var(--ux-line)] shadow-lg md:w-[88px]">
                        <BookCover
                          cover={item.cover}
                          name={item.name}
                          className="absolute inset-0 transition-transform duration-500 group-hover:scale-[1.03]"
                        />
                      </div>
                      <div className="flex min-h-[104px] min-w-0 flex-1 flex-col justify-center md:min-h-[118px]">
                        <h3 className="line-clamp-2 text-[15px] font-semibold leading-snug tracking-tight text-[var(--ux-ink)] transition-colors group-hover:text-[var(--ux-accent)] md:text-base">
                          {item.name}
                        </h3>
                        <div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-[var(--ux-ink-2)]">
                          <span>{item.author || "未知作者"}</span>
                          {item.kind && <Badge tone="accent">{item.kind}</Badge>}
                          {item.wordCount && <span>{item.wordCount}</span>}
                          <Badge tone="neutral">{item.sourceName}</Badge>
                        </div>
                        {item.lastChapter && (
                          <p className="mt-1.5 truncate text-[11px] text-[var(--ux-ink-3)]">
                            最新：{item.lastChapter}
                          </p>
                        )}
                      </div>
                    </motion.div>
                  );
                })}
              </AnimatePresence>
            </motion.div>
          </div>
        )}
      </div>
    </div>
  );
}