/** 网络质量变化也会触发 change，只在预读可用性改变时通知阅读页。 */
export function watchPrefetchAvailability(
  page: EventTarget,
  browser: EventTarget,
  connection: EventTarget | undefined,
  canPrefetch: () => boolean,
  onChange: (available: boolean) => void,
) {
  let active = false;
  const update = () => {
    const next = canPrefetch();
    if (next === active) return;
    active = next;
    onChange(active);
  };
  page.addEventListener("visibilitychange", update);
  browser.addEventListener("online", update);
  browser.addEventListener("offline", update);
  connection?.addEventListener?.("change", update);
  update();
  return () => {
    page.removeEventListener("visibilitychange", update);
    browser.removeEventListener("online", update);
    browser.removeEventListener("offline", update);
    connection?.removeEventListener?.("change", update);
    if (active) onChange(false);
  };
}
