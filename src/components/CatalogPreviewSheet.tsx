import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useLocation, useNavigate } from "react-router-dom";
import { ArrowDownToLine, ArrowLeft, ArrowUpToLine, BookOpen, Circle, CircleCheck, ChevronRight, Crosshair, Loader2, Search, X } from "lucide-react";
import { motion } from "motion/react";
import { api } from "@/lib/api";
import { readerFrom, registerBackInterceptor } from "@/lib/backNavigation";
import { readingParagraphs } from "@/lib/cleanParagraphs";
import { cleanError, cn } from "@/lib/utils";
import { useAppStore } from "@/store/app";
import { toast } from "@/store/toast";
import type { SourcePreview } from "@/lib/types";

type Props = {
  open: boolean;
  onClose: () => void;
  bookName: string;
  sourceName: string;
  author?: string;
  /** Existing shelf book: preview its saved catalog without another network request. */
  bookId?: string;
  /** Search preview of a book already on the shelf. */
  shelfId?: string;
  /** Search candidate: load its remote catalog into a temporary memory preview. */
  sourceId?: string;
  bookUrl?: string;
  currentIdx?: number;
  /** Where to scroll when opened from a clicked chapter row. */
  startIdx?: number;
  closeLabel?: string;
  /** Book detail catalogs put the newest chapter first; search previews keep source order. */
  defaultReverse?: boolean;
};

const ROW = 52;
const muted = "text-[var(--ux-ink-3)]";
const accent = "text-[var(--ux-accent)]";
const pill = "inline-flex shrink-0 items-center justify-center gap-1 rounded-full px-3 py-2 text-xs font-medium disabled:opacity-40";
const primary = "inline-flex min-h-11 shrink-0 items-center justify-center gap-1 rounded-full bg-[var(--ux-accent)] px-5 text-sm font-semibold text-[var(--ux-on-accent)] disabled:opacity-40";

/**
 * Catalog browser shared by search preview and bookshelf details. Rows are
 * ordered for display only. A saved book's catalog jumps into the reader;
 * a search candidate's catalog previews text from the temporary PreviewStore
 * and only an explicit selection changes the starting chapter.
 */
export function CatalogPreviewSheet({
  open, onClose, bookName, sourceName, author, bookId, shelfId, sourceId, bookUrl,
  currentIdx, startIdx, closeLabel = "返回", defaultReverse = false,
}: Props) {
  const navigate = useNavigate();
  const location = useLocation();
  const [catalog, setCatalog] = useState<SourcePreview | null>(null);
  const [issue, setIssue] = useState("");
  const [attempt, retry] = useState(0);
  const [query, setQuery] = useState("");
  const [chosen, setChosen] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [active, setActive] = useState(0);
  const [trial, setTrial] = useState<number | null>(null);
  const [read, setRead] = useState<{ idx: number; lines?: string[]; error?: string } | null>(null);
  const [failed, setFailed] = useState<Set<number>>(new Set());
  const [refresh, again] = useState(0);
  const [scroll, setScroll] = useState(0);
  const token = useRef("");
  const list = useRef<HTMLDivElement>(null);
  const textCache = useRef(new Map<number, string[]>());
  const current = read?.idx === trial ? read : null;

  useEffect(() => {
    if (!open) { setTrial(null); retry(0); return; }
    const id = crypto.randomUUID();
    token.current = id;
    let live = true;
    setCatalog(null);
    setIssue("");
    setQuery("");
    setActive(0);
    setTrial(null);
    setRead(null);
    setFailed(new Set());
    textCache.current.clear();
    const request = bookId
      ? api.previewLocalCatalog(id, bookId)
        : api.previewCatalog(id, sourceId ?? "", bookUrl ?? "", attempt > 0, bookName, author);
    request.then((data) => {
      if (!live) return;
      const selected = currentIdx != null && currentIdx >= 0 ? currentIdx : data.previous;
      setChosen(selected);
      const preferred = startIdx ?? selected;
      const start = preferred != null && preferred >= 0 && preferred < data.titles.length ? preferred : 0;
      setActive(start);
      setCatalog(data);
    }).catch((err) => { if (live) setIssue(cleanError(err)); });
    return () => { live = false; void api.discardPreview(id).catch(() => {}); };
  }, [open, attempt, bookId, sourceId, bookUrl]);

  useEffect(() => {
    if (!open || trial === null || !catalog) return;
    const cached = textCache.current.get(trial);
    if (cached) { setRead({ idx: trial, lines: cached }); return; }
    let live = true;
    setRead(null);
    const mark = (bad: boolean) => setFailed((old) => {
      const next = new Set(old);
      if (bad) next.add(trial); else next.delete(trial);
      return next;
    });
    api.previewContent(token.current, trial).then((paragraphs) => {
      if (!live) return;
      const lines = readingParagraphs({ title: catalog.titles[trial], content: "", paragraphs });
      if (!lines.length) throw new Error("本章没有可读正文");
      textCache.current.set(trial, lines);
      setRead({ idx: trial, lines });
      mark(false);
    }).catch((err) => {
      if (live) { mark(true); setRead({ idx: trial, error: cleanError(err) }); }
    });
    return () => { live = false; };
  }, [trial, catalog, refresh]);

  useEffect(() => {
    if (!open) return;
    const handler = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      if (trial !== null) setTrial(null); else onClose();
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [open, trial, onClose]);

  useEffect(() => {
    if (!open) return;
    return registerBackInterceptor(() => {
      if (trial !== null) setTrial(null);
      else onClose();
      return true;
    });
  }, [open, trial, onClose]);

  const ordered = useMemo(() => {
    const base = (catalog?.titles ?? []).map((_, i) => i);
    return defaultReverse ? base.reverse() : base;
  }, [catalog, defaultReverse]);
  const filtered = useMemo(() => {
    const term = query.trim().toLowerCase();
    if (!term) return ordered;
    return ordered.filter((i) => catalog!.titles[i].toLowerCase().includes(term) || String(i + 1) === term);
  }, [ordered, query, catalog]);

  function jumpTo(logicalIndex: number) {
    if (!list.current) return;
    const position = ordered.indexOf(logicalIndex);
    list.current.scrollTop = Math.max(0, position * ROW - (list.current.clientHeight - ROW) / 2);
    setScroll(list.current.scrollTop);
  }
  useLayoutEffect(() => {
    if (!open || !catalog || !list.current) return;
    if (query.trim()) {
      list.current.scrollTop = 0;
      setScroll(0);
    } else {
      jumpTo(active);
    }
  }, [catalog, defaultReverse, query, open]);

  const locate = () => {
    if (query.trim()) {
      const first = filtered[0];
      if (first === undefined) { toast.info("没有匹配的章节"); return; }
      setActive(first);
      if (list.current) { list.current.scrollTop = 0; setScroll(0); }
      return;
    }
    const target = chosen != null && chosen < (catalog?.titles.length ?? 0) ? chosen : active;
    setActive(target);
    requestAnimationFrame(() => jumpTo(target));
  };
  const openChapter = (idx: number) => {
    if (bookId) {
      onClose();
      navigate(`/read/${bookId}?chapter=${idx}`, readerFrom(location.pathname));
      return;
    }
    setTrial(idx);
  };
  const choose = async (idx: number) => {
    if (saving || bookId) return;
    const id = token.current;
    setSaving(true);
    try {
      await api.selectPreviewStart(id, idx, shelfId);
      if (shelfId) void useAppStore.getState().refreshBookshelf();
      if (id !== token.current) return;
      setChosen(idx);
      setActive(idx);
      setQuery("");
      setTrial(null);
      requestAnimationFrame(() => jumpTo(idx));
    } catch (err) {
      toast.error("设置起读章失败", cleanError(err));
    } finally {
      setSaving(false);
    }
  };
  const jumpToEdge = (edge: "top" | "bottom") => {
    if (!list.current) return;
    list.current.scrollTop = edge === "top" ? 0 : list.current.scrollHeight - list.current.clientHeight;
    setScroll(list.current.scrollTop);
  };
  const busy = (label: string) => <div className="flex h-full items-center justify-center gap-3 text-lg font-semibold"><Loader2 className="size-6 animate-spin" />{label}</div>;
  const errorBox = (text: string, cb: () => void) => <div className="grid h-full place-content-center gap-3 px-6 text-center text-sm"><p className="break-words">{text}</p><button className={cn(accent, pill)} onClick={cb}>重新加载</button></div>;
  const count = catalog?.titles.length ?? 0;
  const first = Math.max(0, Math.floor(scroll / ROW) - 5);

  if (!open) return null;
  return createPortal(<div className="fixed inset-0 z-[78] flex items-end justify-center bg-black/40 md:items-center" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
    <motion.section initial={{ opacity: 0, y: 26 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.18 }} role="dialog" aria-modal="true" aria-label="目录预览"
      className={cn(
        "flex w-full max-w-[600px] flex-col overflow-hidden rounded-t-[28px] border border-[var(--ux-line)] bg-[var(--ux-surface)] text-[var(--ux-ink)] shadow-2xl transition-[height] duration-200 md:rounded-[26px]",
        trial !== null ? "h-[90dvh] max-h-[850px]" : "h-[66.6667dvh]",
      )}>
      <div className="mx-auto mt-2.5 h-1 w-9 shrink-0 rounded-full bg-[var(--ux-line-2)] md:hidden" />
      <header className="shrink-0 border-b border-[var(--ux-line)] px-5 pb-3 pt-3 md:pt-4">
        <div className="flex items-center justify-between text-xs">
          <button className={cn(accent, "flex min-h-8 items-center gap-1 font-semibold")} onClick={() => trial === null ? onClose() : setTrial(null)}>
            <ArrowLeft className="size-4" />{trial === null ? closeLabel : "返回目录"}
          </button>
        </div>
        <div className="mt-2 flex items-baseline justify-between gap-2">
          <h2 className={cn("truncate text-lg font-semibold", trial !== null && "copyable")}>{trial !== null && catalog ? catalog.titles[trial] : catalog?.name || bookName}</h2>
          {!!count && <span className={cn("shrink-0 text-xs tabular-nums", muted)}>{trial !== null ? `${trial + 1} / ${count}` : `共 ${count} 条`}</span>}
        </div>
        <p className={cn("mt-1 truncate text-xs", muted)}>{sourceName} · {catalog?.author || author || "未知作者"}</p>
      </header>
      {!catalog ? <div className="min-h-0 flex-1">{issue ? errorBox(issue, () => retry((x) => x + 1)) : busy(bookId ? "正在读取已保存目录" : "正在读取目录")}</div> : <>
        <div className={cn("min-h-0 flex-1 flex-col", trial === null ? "flex" : "hidden")}>
          <div className="mx-4 my-3 flex items-center gap-2">
            <label className="flex min-w-0 flex-1 items-center gap-2 rounded-full bg-[var(--ux-surface-2)] px-3 py-2">
              <Search className={cn("size-4 shrink-0", muted)} />
              <input aria-label="搜索目录章节" className="min-w-0 flex-1 bg-transparent text-sm outline-none" placeholder="搜索章节名或序号" value={query} onChange={(e) => setQuery(e.target.value)} />
              {query && <button type="button" aria-label="清空搜索" onClick={() => setQuery("")}><X className="size-4" /></button>}
            </label>
            <button type="button" className="grid size-8 shrink-0 place-items-center rounded-full bg-[var(--ux-surface-2)] text-[var(--ux-accent)]" aria-label="到顶" title="到顶" onClick={() => jumpToEdge("top")}><ArrowUpToLine className="size-4" /></button>
            <button type="button" className="grid size-8 shrink-0 place-items-center rounded-full bg-[var(--ux-surface-2)] text-[var(--ux-accent)]" aria-label="到底" title="到底" onClick={() => jumpToEdge("bottom")}><ArrowDownToLine className="size-4" /></button>
            <button type="button" className={cn(accent, pill)} onClick={locate}><Crosshair className="size-4" />定位</button>
          </div>
          {query.trim() && <p className={cn("mb-1 px-5 text-[11px]", muted)}>匹配 {filtered.length} 条</p>}
          <div ref={list} className="scroll-area min-h-0 flex-1 overflow-y-auto overscroll-contain px-3" onScroll={(e) => setScroll(e.currentTarget.scrollTop)}>
            <div className="relative" style={{ height: filtered.length * ROW }}>
              {filtered.slice(first, first + 36).map((i, offset) => <div key={i} style={{ top: (first + offset) * ROW, height: ROW - 2 }} className={cn("absolute inset-x-0 flex items-center rounded-xl", i === active && "bg-[var(--ux-accent-soft)]")}>
                <button type="button" onClick={() => openChapter(i)} aria-label={"阅读章节 " + catalog.titles[i]} className="copyable flex h-full min-w-0 flex-1 items-center gap-3 px-3 text-left">
                  <span className={cn("w-10 shrink-0 text-right text-[11px] tabular-nums", i === chosen ? accent : muted)}>{i + 1}</span>
                  <span className={cn("min-w-0 flex-1 truncate text-sm", i === active && "font-semibold", i === active && accent)}>{catalog.titles[i]}</span>
                  {bookId && i === currentIdx && <span className="shrink-0 text-[11px] text-[var(--ux-accent)]">当前</span>}
                  {failed.has(i) && <span className="shrink-0 text-[11px] text-[var(--ux-danger)]">阅读失败</span>}
                  {bookId && <ChevronRight className={cn("size-4 shrink-0", muted)} />}
                </button>
                {!bookId && <button type="button" aria-label={"选为起读章 " + catalog.titles[i]} aria-pressed={chosen === i}
                  disabled={saving || failed.has(i)} onClick={() => void choose(i)}
                  className={cn("grid size-11 shrink-0 place-items-center disabled:opacity-40", chosen === i ? accent : muted)}>
                  {chosen === i ? <CircleCheck className="size-5" /> : <Circle className="size-5" />}
                </button>}
              </div>)}
              {!filtered.length && <p className="py-8 text-center text-sm opacity-60">没有匹配的章节</p>}
            </div>
          </div>
        </div>
        {trial !== null && <div key={trial} className="scroll-area min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 py-5">
          {!current ? busy("正在加载正文…") : current.error ? errorBox(current.error, () => again((x) => x + 1)) :
            <article className="copyable break-words text-[17px] leading-[1.95]">{current.lines?.map((line, i) => <p className="mb-3 indent-[2em]" key={i}>{line}</p>)}
              <p className={cn("my-6 text-center text-xs", muted)}>本章结束 · 共 {current.lines?.length} 段</p></article>}
        </div>}
        <footer className="shrink-0 border-t border-[var(--ux-line)] px-4 pb-[max(18px,env(safe-area-inset-bottom))] pt-3">
          {trial === null ? <div className="flex items-center gap-3">
            <button type="button" className="min-w-0 flex-1 text-left" onClick={() => openChapter(active)}>
              <span className={cn("block text-[11px]", failed.has(active) ? "text-[var(--ux-danger)]" : muted)}>点击章节即可阅读</span>
              <span className="mt-1 block truncate text-sm font-semibold">{catalog.titles[active]}</span>
            </button>
            <button type="button" className={primary} disabled={failed.has(active)} onClick={() => openChapter(active)}><BookOpen className="size-4" />阅读</button>
          </div> : <div className="flex items-center justify-between gap-1">
            <button type="button" className={cn(accent, pill, "min-h-11 text-sm")} onClick={() => setTrial(null)}>返回目录</button>
            <button type="button" className={primary} disabled={saving || !current?.lines?.length} onClick={() => void choose(trial)}>
              {saving ? "设置中…" : "选为起读章"}
            </button>
          </div>}
        </footer>
      </>}
    </motion.section>
  </div>, document.body);
}
