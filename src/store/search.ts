import { create } from "zustand";
import { api } from "@/lib/api";
import { setBackgroundActivity, updateBackgroundActivity } from "@/lib/backgroundActivity";
import type { SearchItem, SearchProgress, SourceTiming } from "@/lib/types";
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

/** 创建相互独立的搜索会话，避免换源弹层覆盖搜索页的结果与关键词。 */
export function createSearchSession(prefix = "search") {
  const useSession = create<SearchSession>(() => empty);
  let generation = 0;
  let requestSeq = 0;
  let activeRequest: number | null = null;

  function requestOwner(requestId: number): string {
    return `${prefix}:${requestId}`;
  }

  function cancelActiveRequest(): void {
    const requestId = activeRequest;
    if (!requestId) return;
    activeRequest = null;
    setBackgroundActivity(requestOwner(requestId), false);
    void api.cancelSearchBooks(requestId).catch(() => {});
  }

  /** 仅更新输入框草稿，不中断正在进行的搜索、也不清空已有结果。 */
  function setDraftKeyword(keyword: string) {
    useSession.setState({ keyword });
  }

  function editSearch(keyword: string) {
    const { lastQuery } = useSession.getState();
    if (lastQuery && keyword.trim() === lastQuery) {
      setDraftKeyword(keyword);
      return;
    }
    ++generation;
    cancelActiveRequest();
    if (prefix === "search") searchScroll.top = 0;
    useSession.setState({ ...empty, keyword });
  }

  async function searchAll(keyword: string, total: number) {
    const id = ++generation;
    if (prefix === "search") searchScroll.top = 0;
    useSession.setState({ ...empty, keyword, lastQuery: keyword, loading: true, total });
    const previous = activeRequest;
    const requestId = ++requestSeq;
    const owner = requestOwner(requestId);
    activeRequest = requestId;
    if (previous) {
      setBackgroundActivity(requestOwner(previous), false);
      void api.cancelSearchBooks(previous).catch(() => {});
    }
    setBackgroundActivity(owner, true);
    updateBackgroundActivity(owner, {
      title: `搜索《${keyword}》`,
      detail: "正在搜索全部书源",
      done: 0,
      total,
    });
    try {
      const result = await api.searchBooks(keyword, null, {
        requestId,
        onProgress(progress: SearchProgress) {
          if (id !== generation || !useSession.getState().loading) return;
          const { done, total: count } = progress;
          useSession.setState((state) => {
            const completed = Math.max(state.completed, done);
            const total = count || state.total;
            const timing = progress.timing;
            if (!timing) return { completed, total };
            return {
              completed,
              total,
              timings: [...state.timings.filter((item) => item.sourceId !== timing.sourceId), timing],
              items: [
                ...state.items.filter((item) => item.sourceId !== timing.sourceId),
                ...progress.items,
              ],
            };
          });
          updateBackgroundActivity(owner, {
            title: `搜索《${keyword}》`,
            detail: "正在搜索全部书源",
            done,
            total: count,
          });
        },
      });
      if (id !== generation) return;
      const timings = result.timings ?? [];
      saveSearchItems(keyword, result.items);
      useSession.setState({ items: result.items, timings, completed: timings.length, total: timings.length, loading: false });
    } catch (e) {
      if (id !== generation) return;
      useSession.setState({ loading: false, error: cleanError(e) });
    } finally {
      setBackgroundActivity(owner, false);
      if (activeRequest === requestId) activeRequest = null;
    }
  }

  async function retrySource(sourceId: string) {
    const { lastQuery, retrying, loading } = useSession.getState();
    if (!lastQuery || retrying || loading) return;
    const id = generation;
    const requestId = ++requestSeq;
    const owner = requestOwner(requestId);
    activeRequest = requestId;
    setBackgroundActivity(owner, true);
    const sourceName = useSession.getState().timings.find((item) => item.sourceId === sourceId)?.sourceName;
    updateBackgroundActivity(owner, {
      title: `重试搜索：${sourceName ?? "书源"}`,
      detail: `正在检索《${lastQuery}》`,
      done: 0,
      total: 1,
    });
    useSession.setState({ retrying: sourceId });
    try {
      const result = await api.searchBooks(lastQuery, sourceId, { interactive: true, requestId });
      if (generation !== id) return;
      const timing = result.timings.find(t => t.sourceId === sourceId);
      if (!timing) return;
      const current = useSession.getState();
      const items = timing.error ? current.items : [
        ...current.items.filter(item => item.sourceId !== sourceId), ...result.items,
      ];
      useSession.setState(state => ({
        timings: state.timings.map(t => t.sourceId === sourceId ? timing : t),
        items: timing.error ? state.items : items,
      }));
      if (timing.error) toast.error("此书源暂时不可用", timing.error);
      else saveSearchItems(useSession.getState().lastQuery, items);
    } catch (e) {
      if (generation === id) toast.error("重试失败", cleanError(e));
    } finally {
      setBackgroundActivity(owner, false);
      if (activeRequest === requestId) activeRequest = null;
      if (generation === id) useSession.setState({ retrying: null });
    }
  }

  /** 手动停止当前的全量搜索或单源重试（锁屏/离开页面时不会自动停止）。 */
  function cancelSearch(): void {
    ++generation;
    const state = useSession.getState();
    const hadActive = state.loading || Boolean(state.retrying);
    cancelActiveRequest();
    if (!hadActive) return;
    useSession.setState({
      loading: false,
      retrying: null,
      error: state.loading ? "已停止搜索" : state.error,
    });
    toast.info("已停止搜索");
  }

  return { useSession, setDraftKeyword, editSearch, searchAll, retrySource, cancelSearch };
}

export const searchScroll = { top: 0 };
const mainSearch = createSearchSession("search");
export const useSearchSession = mainSearch.useSession;
export const editSearch = mainSearch.editSearch;
export const searchAll = mainSearch.searchAll;
export const retrySource = mainSearch.retrySource;
export const cancelSearch = mainSearch.cancelSearch;
