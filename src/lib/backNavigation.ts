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
