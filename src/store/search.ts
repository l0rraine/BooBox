import { create } from "zustand";
import { api } from "@/lib/api";
import type { SearchItem, SourceTiming } from "@/lib/types";
import { saveSearchItems } from "@/lib/searchCache";
import { cleanError } from "@/lib/utils";
import { toast } from "@/store/toast";

interface SearchSession {
  keyword: string;
  lastQuery: string;
  items: SearchItem[];
  timings: SourceTiming[];
  loading: boolean;
  completed: number;
  total: number;
  retrying: string | null;
  error: string;
}

// 只保留当前启动内的一次检索。页面卸载不取消在途请求，也不持久化结果或书籍地址。
const empty: SearchSession = {
  keyword: "", lastQuery: "", items: [], timings: [], loading: false,
  completed: 0, total: 0, retrying: null, error: "",
};
export const useSearchSession = create<SearchSession>(() => empty);
export const searchScroll = { top: 0 };
let generation = 0;

export function editSearch(keyword: string) {
  ++generation;
  searchScroll.top = 0;
  useSearchSession.setState({ ...empty, keyword });
}

export async function searchAll(keyword: string, total: number) {
  const id = ++generation;
  searchScroll.top = 0;
  useSearchSession.setState({ ...empty, keyword, lastQuery: keyword, loading: true, total });
  try {
    const result = await api.searchBooks(keyword, null, {
      onProgress(completed, count) {
        if (id !== generation || !useSearchSession.getState().loading) return;
        useSearchSession.setState({ completed, total: count });
      },
    });
    if (id !== generation) return;
    const timings = result.timings ?? [];
    saveSearchItems(keyword, result.items);
    useSearchSession.setState({ items: result.items, timings, completed: timings.length, total: timings.length, loading: false });
  } catch (e) {
    if (id !== generation) return;
    useSearchSession.setState({ loading: false, error: cleanError(e) });
  }
}

export async function retrySource(sourceId: string) {
  const { lastQuery, retrying, loading } = useSearchSession.getState();
  if (!lastQuery || retrying || loading) return;
  const id = generation;
  useSearchSession.setState({ retrying: sourceId });
  try {
    const result = await api.searchBooks(lastQuery, sourceId, { interactive: true });
    if (generation !== id) return;
    const timing = result.timings.find(t => t.sourceId === sourceId);
    if (!timing) return;
    const current = useSearchSession.getState();
    const items = timing.error ? current.items : [
      ...current.items.filter(item => item.sourceId !== sourceId), ...result.items,
    ];
    useSearchSession.setState(state => ({
      timings: state.timings.map(t => t.sourceId === sourceId ? timing : t),
      items: timing.error ? state.items : items,
    }));
    if (timing.error) toast.error("此书源暂时不可用", timing.error);
    else saveSearchItems(useSearchSession.getState().lastQuery, items);
  } catch (e) {
    if (generation === id) toast.error("重试失败", cleanError(e));
  } finally {
    if (generation === id) useSearchSession.setState({ retrying: null });
  }
}
