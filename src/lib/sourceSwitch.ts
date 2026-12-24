import { savedSearchItems } from "./searchCache.ts";
import type { SearchItem, SourcePreview } from "./types";

export const SWITCH_CACHE_KEY = "bb_switch_cache_v1";
export const BOOKMARK_KEY = "bb_bookmarks_v1";

export interface Bookmark {
  bookId: string;
  chapterIdx: number;
  chapterTitle: string;
  origin?: string;
  at: number;
}

type SwitchCache = Record<string, Record<string, SearchItem>>;

function readJson<T>(key: string, fallback: T): T {
  if (typeof localStorage === "undefined") return fallback;
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key: string, value: unknown) {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // ignore
  }
}

export function readBookmarks(): Bookmark[] {
  const value = readJson<Bookmark[]>(BOOKMARK_KEY, []);
  return Array.isArray(value) ? value : [];
}

export function writeBookmarks(bookmarks: Bookmark[]) {
  writeJson(BOOKMARK_KEY, bookmarks);
}

function switchCache(bookId: string): Record<string, SearchItem> {
  const cache = readJson<SwitchCache>(SWITCH_CACHE_KEY, {});
  return cache && typeof cache === "object" ? cache[bookId] ?? {} : {};
}

/** 当前书名可用的换源候选：最新完成的搜索优先，已确认过的书源结果兜底。 */
export function cachedSwitchCandidates(
  bookId: string,
  bookName: string,
  enabledSourceIds: string[],
  currentSourceId: string,
): SearchItem[] {
  const bySource = new Map<string, SearchItem>();
  for (const item of Object.values(switchCache(bookId))) bySource.set(item.sourceId, item);
  for (const item of savedSearchItems(bookName)) bySource.set(item.sourceId, item);
  const allowed = new Set(enabledSourceIds);
  return [...bySource.values()].filter(
    (item) => item.sourceId !== currentSourceId && allowed.has(item.sourceId),
  );
}

export function rememberSwitchCandidate(bookId: string, item: SearchItem) {
  const cache = readJson<SwitchCache>(SWITCH_CACHE_KEY, {});
  const next = cache && typeof cache === "object" ? cache : {};
  next[bookId] = { ...(next[bookId] ?? {}), [item.sourceId]: item };
  writeJson(SWITCH_CACHE_KEY, next);
}

/**
 * 换源后迁移书签：新源目录里能按规范化章名匹配的改到新章号，
 * 匹配不上的暂存为原书源书签，等换回原书源时再尝试恢复。
 */
export function remapBookmarksForSwitch(
  bookId: string,
  oldSourceId: string,
  currentBookBookmarks: { chapterIdx: number; at: number }[],
  item: SearchItem,
  result: SourcePreview,
): Bookmark[] {
  const mapped = readBookmarks().map((mark) => {
    if (mark.bookId !== bookId) return mark;
    const original = currentBookBookmarks.findIndex((m) => m.at === mark.at);
    // 之前暂存的旧书签只在换回它原来的书源时按唯一同名章恢复，
    // 避免同名/卷名章节恢复错位。
    const parkedMatches =
      mark.origin && mark.origin === item.sourceId
        ? result.titles.flatMap((title, i) => (title === mark.chapterTitle ? [i] : []))
        : [];
    const newIdx = mark.origin
      ? parkedMatches.length === 1
        ? parkedMatches[0]
        : null
      : result.bookmarks[original];
    return newIdx == null || newIdx < 0
      ? { ...mark, origin: mark.origin ?? oldSourceId }
      : {
          ...mark,
          chapterIdx: newIdx,
          chapterTitle: result.titles[newIdx],
          origin: undefined,
        };
  });
  writeBookmarks(mapped);
  return mapped.filter((mark) => mark.bookId === bookId);
}
