import type { SearchItem } from "./types";

const KEY = "bb_source_search_results_v1";
const LIMIT = 24;
const MAX_ITEMS = 100;

type SavedSearch = { query: string; at: number; items: SearchItem[] };
type SavedSearches = Record<string, SavedSearch>;

function normalize(query: string) {
  return query.trim().replace(/\s+/g, " ").toLocaleLowerCase();
}

function read(): SavedSearches {
  if (typeof localStorage === "undefined") return {};
  try {
    const parsed = JSON.parse(localStorage.getItem(KEY) || "{}") as unknown;
    return parsed && typeof parsed === "object" ? parsed as SavedSearches : {};
  } catch {
    return {};
  }
}

/** Latest completed source-search results for this exact query. */
export function savedSearchItems(query: string): SearchItem[] {
  const entry = read()[normalize(query)];
  return entry && Array.isArray(entry.items) ? entry.items : [];
}

/** Search history stores only keywords. Cache a bounded copy of returned public metadata. */
export function saveSearchItems(query: string, items: SearchItem[]) {
  const key = normalize(query);
  if (!key || typeof localStorage === "undefined") return;
  try {
    const all = read();
    const unique = new Map<string, SearchItem>();
    for (const item of items.slice(0, MAX_ITEMS)) unique.set(`${item.sourceId}|${item.bookUrl}`, item);
    all[key] = { query: query.trim(), at: Date.now(), items: [...unique.values()] };
    const kept = Object.entries(all)
      .sort(([, a], [, b]) => (b.at || 0) - (a.at || 0))
      .slice(0, LIMIT);
    localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(kept)));
  } catch {
    // A full or unavailable localStorage must not break the visible search result.
  }
}
