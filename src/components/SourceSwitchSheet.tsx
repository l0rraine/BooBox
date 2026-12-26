import { useEffect, useState } from "react";
import { Loader2, Search as SearchIcon, X } from "lucide-react";
import { BookCover } from "@/components/BookCover";
import { SourcePreviewSheet } from "@/components/SourcePreviewSheet";
import { Sheet } from "@/components/ui/sheet";
import { createSearchSession } from "@/store/search";

// 换源搜索使用独立会话，避免覆盖「搜索」页当前的关键词与结果。
const switchSearch = createSearchSession("switch-search");
import { useAppStore } from "@/store/app";
import { cachedSwitchCandidates } from "@/lib/sourceSwitch";
import { cn } from "@/lib/utils";
import { registerBackInterceptor } from "@/lib/backNavigation";
import type { Book, SearchItem, SourcePreview } from "@/lib/types";

type Props = {
  book: Book;
  bookmarks: { chapterIdx: number }[];
  onClose: () => void;
  onSwitched: (item: SearchItem, result: SourcePreview, idx: number) => Promise<void>;
  /** 阅读页主题类，弹层使用当前纸张/夜间配色。 */
  themeClass?: string;
};

/**
 * 搜索、挑选目标书源并进入换源预览。书籍详情与阅读页共用同一套流程，
 * 确认换源后的书架/进度刷新由调用方处理。
 */
export function SourceSwitchSheet({ book, bookmarks, onClose, onSwitched, themeClass }: Props) {
  const sources = useAppStore((s) => s.sources);
  const [searchMode, setSearchMode] = useState(false);
  const [candidate, setCandidate] = useState<SearchItem | null>(null);
  const {
    keyword: sourceKeyword, lastQuery: searchedQuery, loading: searchingSources,
    items: sourceItems, timings: sourceTimings, completed: searchCompleted,
    total: searchTotal, retrying: retryingSource, error: sourceSearchError,
  } = switchSearch.useSession();

  const enabledSources = sources.filter((s) => s.enabled);
  const otherSources = enabledSources.filter((s) => s.id !== book.sourceId);
  const switchItems = sourceItems.filter((it) => it.sourceId !== book.sourceId);
  const switchTimings = sourceTimings.filter((t) => t.sourceId !== book.sourceId);
  const switchPendingVerification = switchTimings.filter((t) => t.needsVerification);
  const cachedCandidates = cachedSwitchCandidates(
    book.id,
    book.name,
    enabledSources.map((s) => s.id),
    book.sourceId,
  );

  const startSwitchSearch = (raw?: string) => {
    const q = (raw ?? sourceKeyword).trim();
    if (!q) return;
    setSearchMode(true);
    // 同一个关键字可能上一次从搜索页发起、仍在进行中：直接进入实时结果视图，不重复发起。
    if (searchingSources && searchedQuery === q) return;
    switchSearch.editSearch(q);
    void switchSearch.searchAll(q, enabledSources.length);
  };

  const handleConfirmed = async (item: SearchItem, result: SourcePreview, idx: number) => {
    switchSearch.editSearch("");
    await onSwitched(item, result, idx);
  };

  useEffect(() => {
    // 预览自己注册返回拦截；只有停留在候选列表/搜索界面时由本弹层消费返回。
    if (candidate) return;
    return registerBackInterceptor(() => {
      onClose();
      return true;
    });
  }, [candidate, onClose]);

  return (
    <>
      <Sheet
        open
        onClose={onClose}
        className={cn(themeClass && `${themeClass} reader-speech`)}
        title="换源"
        description={
          searchMode && searchedQuery
            ? `在已启用书源中搜索《${searchedQuery}》`
            : cachedCandidates.length > 0
              ? "上次搜索结果 · 点击预览目录并阅读"
              : "先查看目录并阅读，确认后再换源"
        }
      >
        {searchMode ? (
          <div className="flex flex-col gap-2.5">
            <div className="flex items-center justify-between gap-3">
              <button
                type="button"
                onClick={() => setSearchMode(false)}
                className="self-start text-xs font-medium text-[var(--ux-accent)]"
              >
                ← 返回
              </button>
              <span className="text-[11px] text-[var(--ux-ink-3)]">与搜索页相同的全部已启用书源检索</span>
            </div>
            <div className="flex h-11 items-center gap-1.5 rounded-full border border-[var(--ux-line)] bg-[var(--ux-surface-2)] pl-3.5 pr-1.5 focus-within:border-[var(--ux-accent)]">
              <input
                aria-label="换源搜索书名"
                value={sourceKeyword}
                onChange={(e) => switchSearch.setDraftKeyword(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) startSwitchSearch();
                }}
                placeholder="输入完整书名或作者"
                className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-[var(--ux-ink-3)]"
              />
              {sourceKeyword && (
                <button type="button" aria-label="清空换源搜索" onClick={() => switchSearch.setDraftKeyword("")} className="grid h-7 w-7 shrink-0 place-items-center rounded-full text-[var(--ux-ink-3)]">
                  <X className="h-4 w-4" />
                </button>
              )}
              <button
                type="button"
                aria-label="搜索换源"
                onClick={() => startSwitchSearch()}
                disabled={searchingSources || !sourceKeyword.trim()}
                className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-[var(--ux-accent)] text-[var(--ux-on-accent)] disabled:opacity-40"
              >
                {searchingSources ? <Loader2 className="h-4 w-4 animate-spin" /> : <SearchIcon className="h-4 w-4" />}
              </button>
            </div>
            {searchingSources && (
              <div className="flex items-center gap-3 rounded-[18px] border border-[var(--ux-line)] px-4 py-3">
                <Loader2 className="h-4 w-4 shrink-0 animate-spin text-[var(--ux-accent)]" />
                <p role="status" className="text-[13px] text-[var(--ux-ink-2)]">正在搜索书源 · 已完成 <span className="tabular-nums">{searchCompleted}/{searchTotal || "…"}</span></p>
                <button
                  type="button"
                  onClick={switchSearch.cancelSearch}
                  className="ml-auto shrink-0 rounded-full px-2.5 py-1 text-xs font-medium text-[var(--ux-danger)]"
                >
                  停止
                </button>
              </div>
            )}
            {sourceSearchError && <p role="alert" className="p-4 text-sm text-[var(--ux-danger)]">搜索失败，{sourceSearchError}</p>}
            {!sourceSearchError && searchedQuery && (
              <>
                {!searchingSources && switchPendingVerification.length > 0 && (
                  <details className="rounded-xl bg-[var(--ux-surface-2)] px-3 py-2 text-xs">
                    <summary className="cursor-pointer py-1">有 {switchPendingVerification.length} 个书源需要验证</summary>
                    {switchPendingVerification.map((t) => (
                      <div key={t.sourceId} className="flex items-center justify-between gap-3 py-2">
                        <span className="min-w-0 break-all">{t.sourceName}</span>
                        <button type="button" className="shrink-0 rounded-xl bg-[var(--ux-surface)] px-3 py-2 disabled:opacity-60"
                          disabled={!!retryingSource} onClick={() => void switchSearch.retrySource(t.sourceId)}>
                          {retryingSource === t.sourceId ? "正在重试…" : "验证并重试"}
                        </button>
                      </div>
                    ))}
                  </details>
                )}
                {sourceTimings.length > 0 && (
                  <div className="no-scrollbar flex gap-1.5 overflow-x-auto pb-0.5">
                    {switchTimings.map((t) => (
                      <span key={t.sourceId} title={t.error ? `失败：${t.error}` : `返回 ${t.count} 条`}
                        className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-[var(--ux-surface-2)] px-2.5 py-1 text-[11px] text-[var(--ux-ink-2)]">
                        <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: t.error ? "var(--ux-danger)" : "var(--ux-mint)" }} />
                        <span>{t.sourceName}</span>
                        <span className="tabular-nums opacity-75">{t.error ? "失败" : `${t.ms}ms`}</span>
                      </span>
                    ))}
                  </div>
                )}
                <p className="px-1 text-xs font-semibold text-[var(--ux-ink-2)]">
                  {searchingSources ? "已返回" : "已完成"} {switchTimings.length}/{Math.max(switchTimings.length, otherSources.length)} 个其他书源 · {switchItems.length} 条结果
                </p>
                {switchItems.length === 0 ? (
                  !searchingSources && (
                    <div className="py-8 text-center">
                      <p className="text-sm text-[var(--ux-ink)]">没有找到可换源的「{searchedQuery}」</p>
                      <p className="mt-1.5 text-xs text-[var(--ux-ink-2)]">可尝试修改书名，或返回检查书源是否启用。</p>
                    </div>
                  )
                ) : (
                  <div className="flex flex-col gap-2">
                    {switchItems.map((it) => (
                      <button
                        key={`${it.sourceId}|${it.bookUrl}`}
                        type="button"
                        onClick={() => setCandidate(it)}
                        className="flex items-center gap-3 rounded-[16px] bg-[var(--ux-surface-2)] p-2.5 text-left transition-colors hover:bg-[var(--ux-accent-soft)]"
                      >
                        <BookCover cover={it.cover} name={it.name} className="cover-frame h-[62px] w-[46px] shrink-0" />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm font-medium text-[var(--ux-ink)]">{it.name}</span>
                          <span className="mt-0.5 block truncate text-xs text-[var(--ux-ink-2)]">{it.author || "未知作者"} · {it.sourceName}</span>
                          <span className="mt-0.5 block truncate text-[11px] text-[var(--ux-ink-3)]">{it.lastChapter || "—"}</span>
                        </span>
                        <span className="shrink-0 text-xs font-medium text-[var(--ux-accent)]">预览换源 ›</span>
                      </button>
                    ))}
                  </div>
                )}
              </>
            )}
          </div>
        ) : (
          <div className="flex flex-col gap-2.5">
            {otherSources.length === 0 ? (
              <p className="py-6 text-center text-sm text-[var(--ux-ink-2)]">
                没有其他已启用的书源可选，请先到「书源」页导入并启用更多书源。
              </p>
            ) : (
              <>
                {cachedCandidates.length > 0 && (
                  <div>
                    <p className="mb-1.5 px-1 text-[11px] font-semibold text-[var(--ux-ink-2)]">上次搜索结果</p>
                    <div className="flex flex-col gap-1.5">
                      {cachedCandidates.map((it) => (
                        <button
                          key={`${it.sourceId}|${it.bookUrl}`}
                          type="button"
                          onClick={() => setCandidate(it)}
                          className="flex items-center gap-3 rounded-[16px] bg-[var(--ux-accent-soft)] p-2.5 text-left"
                        >
                          <BookCover cover={it.cover} name={it.name} className="cover-frame h-[56px] w-[42px] shrink-0" />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-sm font-medium text-[var(--ux-ink)]">{it.name}</span>
                            <span className="mt-0.5 block truncate text-xs text-[var(--ux-ink-2)]">{it.sourceName} · {it.author || "未知作者"}</span>
                            <span className="mt-0.5 block truncate text-[11px] text-[var(--ux-ink-3)]">{it.lastChapter || "—"}</span>
                          </span>
                          <span className="shrink-0 rounded-full bg-[var(--ux-accent)] px-2.5 py-1 text-[10px] font-medium text-[var(--ux-on-accent)]">预览切换</span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}
                <button
                  type="button"
                  onClick={() => startSwitchSearch(book.name)}
                  className="inline-flex h-12 w-full items-center justify-center gap-2 rounded-full border border-[var(--ux-accent)] bg-[var(--ux-surface)] text-sm font-semibold text-[var(--ux-accent)] transition-transform active:scale-[0.98]"
                >
                  <SearchIcon className="h-4 w-4" />
                  重新搜索
                </button>
                <p className="px-3 text-center text-[11px] leading-relaxed text-[var(--ux-ink-3)]">
                  直接搜索全部已启用书源，可修改书名，结果先查看目录并阅读，再确认换源。
                </p>
              </>
            )}
          </div>
        )}
      </Sheet>
      {candidate && (
        <SourcePreviewSheet
          key={candidate.sourceId + candidate.bookUrl}
          book={book}
          item={candidate}
          bookmarks={bookmarks}
          onConfirmed={handleConfirmed}
          backLabel={searchMode && searchedQuery ? "返回搜索结果" : "返回书源列表"}
          onClose={() => setCandidate(null)}
          themeClass={themeClass}
        />
      )}
    </>
  );
}
