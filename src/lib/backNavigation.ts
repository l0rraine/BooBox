/**
 * 没有可回退的站内历史时，按页面层级回到上一级；最终都回到书架。
 * 书架本身不在这里处理，由 Android 系统接手返回。
 */
export function fallbackBackPath(pathname: string): string {
  if (pathname.startsWith("/read/")) {
    const id = pathname.slice("/read/".length).split("/")[0];
    return id ? `/book/${id}` : "/";
  }
  if (pathname.startsWith("/preview")) return "/search";
  if (pathname.startsWith("/sources/")) return "/sources";
  if (pathname.startsWith("/settings/")) return "/settings";
  return "/";
}

type BackInterceptor = () => boolean;
const backInterceptors: BackInterceptor[] = [];

/**
 * 页面内弹层优先消费站内返回手势；返回 true 表示这次返回已被处理，
 * 不再继续走 history 或页面层级回退。后注册的处理器优先。
 */
export function registerBackInterceptor(handler: BackInterceptor): () => void {
  backInterceptors.push(handler);
  return () => {
    const index = backInterceptors.lastIndexOf(handler);
    if (index >= 0) backInterceptors.splice(index, 1);
  };
}

/**
 * 统一的站内返回逻辑：优先检查 React Router 写入的 `history.state.idx`；
 * 无站内历史时退回到指定兜底路径，避免 `history.length > 1` 导致的误跳。
 */
export function goBack(navigate: Navigate, fallback: string): void {
  const idx = Number(window.history.state?.idx ?? 0);
  if (idx > 0) navigate(-1);
  else navigate(fallback, { replace: true });
}

type Navigate = {
  (delta: number): void;
  (to: string, options?: { replace?: boolean }): void;
};

export function readerFrom(pathname: string) {
  return { state: { readerFrom: pathname } };
}

/** 从本书详情进来时退回原条目，其他入口则用详情替换阅读页。 */
export function backFromReader(navigate: Navigate, bookId: string | undefined, state: unknown) {
  const detail = bookId ? `/book/${bookId}` : "/";
  if (state && typeof state === "object" && "readerFrom" in state && state.readerFrom === detail) {
    goBack(navigate, detail);
  } else {
    navigate(detail, { replace: true });
  }
}

/** @returns 是否有弹层消费了这次返回 */
export function runBackInterceptors(): boolean {
  for (let index = backInterceptors.length - 1; index >= 0; index -= 1) {
    if (backInterceptors[index]()) return true;
  }
  return false;
}
