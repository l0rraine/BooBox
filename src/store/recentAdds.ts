import { create } from "zustand";

// 从搜索页加入书架的书：在当前所选分组里排最前。
// 只在本次运行内保留（应用重启即失效）——不再「取走一次就清空」：
// 去详情页刷新目录再返回、或切换分组回来，刚加入的书仍然要排第一位。
interface RecentAddsState {
  ids: string[];
  record: (ids: string[]) => void;
}

export const useRecentAdds = create<RecentAddsState>((set, get) => ({
  ids: [],
  record: (ids) => {
    const next = ids.filter((id) => id && !get().ids.includes(id));
    if (next.length) set((s) => ({ ids: [...s.ids, ...next] }));
  },
}));
