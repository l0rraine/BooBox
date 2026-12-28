/** 频谱只需要 30 Hz。滑动、后台期间不向 WebView 申请逐帧回调。 */
export function startSpectrumClock(turning: () => boolean, paint: (now: number) => void) {
  let timer: number | undefined;
  let settling = false;
  const schedule = (ms: number) => { timer = window.setTimeout(tick, ms); };
  function tick() {
    if (document.hidden) return;
    if (turning()) {
      settling = true;
      schedule(150);
      return;
    }
    if (settling) {
      settling = false;
      schedule(600);
      return;
    }
    schedule(1000 / 30);
    paint(performance.now());
  }
  const visibility = () => {
    window.clearTimeout(timer);
    if (!document.hidden) schedule(0);
  };
  document.addEventListener("visibilitychange", visibility);
  visibility();
  return () => {
    window.clearTimeout(timer);
    document.removeEventListener("visibilitychange", visibility);
  };
}
