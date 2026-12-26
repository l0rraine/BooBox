import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import { Loader2, Pause, Play, Settings2, X } from "lucide-react";
import { statusBarHeightCss } from "@/lib/android";
import { BookCover } from "./BookCover";
import { useAudioSpectrum, SPECTRUM_BARS } from "@/lib/useAudioSpectrum";
import type { PlayerState } from "@/lib/tts";
import {
  BALL_MARGIN, BALL_SIZE,
  ballSide, clamp, clampBallPosition, loadBallPosition, saveBallPosition, snapBallToEdge,
  type BallPosition, type ToolbarViewport,
} from "@/lib/readerToolbar";
import { cn } from "@/lib/utils";

type DragSession = {
  pointerId: number;
  startX: number;
  startY: number;
  originLeft: number;
  originTop: number;
  moved: boolean;
};

/** 非阅读页点击 mini 后，待回到阅读页再展开完整形态 */
let pendingExpand = false;

/** 完整形态要容纳封面、状态文案、频谱与三个按钮；窄屏用满可用宽度 */
const FULL_WIDTH = 360;
const FULL_HEIGHT = 72;
/** 完整形态自动缩回 mini 球的时长 */
const AUTO_COLLAPSE_MS = 3000;

export type FloatingTtsBallProps = {
  visible: boolean;
  hidden: boolean;
  hostPathname: string;
  themeClass: string;
  bookName: string;
  cover?: string;
  chapterPct: number;
  ttsPhase: PlayerState;
  audioElement: HTMLAudioElement | null;
  engineLabel: string;
  speedLabel: string;
  onToggleSpeak: () => void;
  onStopSpeak: () => void;
  onOpenTtsSetup: () => void;
  onBackToReader: () => void;
};

/**
 * 朗读悬浮球：以迷你球为唯一定位点，贴左/右边缘，完整形态从锚点向内侧展开；
 * 拖动时先收成迷你球跟手，松手吸附到最近边缘，展开/缩回为同一容器的连续形变。
 */
export function FloatingTtsBall({
  visible, hidden, hostPathname, themeClass, bookName, cover, chapterPct,
  ttsPhase, audioElement, engineLabel, speedLabel,
  onToggleSpeak, onStopSpeak, onOpenTtsSetup, onBackToReader,
}: FloatingTtsBallProps) {
  const [mode, setMode] = useState<"mini" | "full">("full");
  const [pos, setPos] = useState<BallPosition | null>(null);
  const [drag, setDrag] = useState<BallPosition | null>(null);
  const [busySec, setBusySec] = useState(0);
  const dragRef = useRef<DragSession | null>(null);
  const suppressClickUntil = useRef(0);
  const timerRef = useRef<number | null>(null);
  const prevVisible = useRef(visible);
  const barsRef = useRef<(HTMLSpanElement | null)[]>([]);
  const spectrumEnabled = useAudioSpectrum(audioElement, ttsPhase, barsRef);

  const viewport = (): ToolbarViewport => {
    let bottomInset = 26;
    if (!visible) {
      const hideMobileNav =
        hostPathname.startsWith("/book/") ||
        hostPathname.startsWith("/preview") ||
        /^\/sources\/.+/.test(hostPathname) ||
        (hostPathname.startsWith("/settings") && hostPathname !== "/settings");
      const onBookDetail = hostPathname.startsWith("/book/");
      bottomInset = onBookDetail ? 96 : hideMobileNav ? 24 : 92;
    }
    return {
      width: window.innerWidth,
      height: window.innerHeight,
      topMargin: Math.max(10, statusBarHeightCss() + 8),
      bottomInset,
    };
  };

  const effectivePos = pos ?? loadBallPosition(viewport(), BALL_SIZE, BALL_SIZE);

  function collapse() {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = null;
    setMode("mini");
  }
  function expand() {
    setMode("full");
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setMode("mini");
    }, AUTO_COLLAPSE_MS);
  }

  // 首次挂载（点击朗读）即展开完整形态并启动 2s 倒计时
  useEffect(() => {
    expand();
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = null;
    };
  }, []);

  // 切页：离开阅读页强制 mini；回到阅读页若带展开标记则展开，否则 mini
  useEffect(() => {
    if (prevVisible.current === visible) return;
    prevVisible.current = visible;
    if (!visible) { collapse(); return; }
    if (pendingExpand) { pendingExpand = false; expand(); }
    else collapse();
  }, [visible]);

  // 加载等待秒数（组件内自计，非阅读页也能显示）
  useEffect(() => {
    if (ttsPhase !== "buffering") { setBusySec(0); return; }
    const t0 = Date.now();
    setBusySec(0);
    const id = window.setInterval(() => setBusySec(Math.floor((Date.now() - t0) / 1000)), 1000);
    return () => window.clearInterval(id);
  }, [ttsPhase]);

  useEffect(() => {
    const onResize = () => {
      const vp = viewport();
      setPos(current => current ? snapBallToEdge(current, vp, BALL_SIZE, BALL_SIZE) : current);
    };
    window.addEventListener("resize", onResize);
    window.visualViewport?.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      window.visualViewport?.removeEventListener("resize", onResize);
    };
  }, [visible, hostPathname]);

  function beginDrag(e: ReactPointerEvent<HTMLElement>) {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    // 不在 pointerdown 抢指针：保证内部按钮 click 与系统返回手势可用
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      originLeft: effectivePos.left,
      originTop: effectivePos.top,
      moved: false,
    };
  }

  function dragPoint(e: { clientX: number; clientY: number }, session: DragSession) {
    const vp = viewport();
    // 拖动以迷你球为定位点，整屏水平自由，不受完整形态宽度限制
    return clampBallPosition(
      { left: session.originLeft + e.clientX - session.startX, top: session.originTop + e.clientY - session.startY },
      vp, BALL_SIZE, BALL_SIZE,
    );
  }

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const session = dragRef.current;
      if (!session || session.pointerId !== e.pointerId) return;
      if (!session.moved && Math.hypot(e.clientX - session.startX, e.clientY - session.startY) < 6) return;
      if (!session.moved) {
        session.moved = true;
        if (e.cancelable) e.preventDefault();
      }
      setDrag(dragPoint(e, session));
    };
    const onUp = (e: PointerEvent) => {
      const session = dragRef.current;
      if (!session || session.pointerId !== e.pointerId) return;
      dragRef.current = null;
      setDrag(null);
      if (!session.moved) return;
      suppressClickUntil.current = performance.now() + 300;
      const next = snapBallToEdge(dragPoint(e, session), viewport(), BALL_SIZE, BALL_SIZE);
      saveBallPosition(next);
      setPos(next);
      // 拖动前是完整形态，则在新边缘重新展开并重启 2s 计时；否则停在迷你
      if (mode === "full") expand(); else collapse();
    };
    const onCancel = (e: PointerEvent) => {
      if (dragRef.current?.pointerId !== e.pointerId) return;
      dragRef.current = null;
      setDrag(null);
    };
    window.addEventListener("pointermove", onMove, { passive: false });
    window.addEventListener("pointerup", onUp, { passive: false });
    window.addEventListener("pointercancel", onCancel);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
    };
  }, [mode, visible, hostPathname]);

  function guardClick(fn: () => void) {
    return () => { if (performance.now() >= suppressClickUntil.current) fn(); };
  }

  function onMiniClick() {
    if (performance.now() < suppressClickUntil.current) return;
    if (visible) expand();
    else { pendingExpand = true; onBackToReader(); }
  }

  const statusTitle = ttsPhase === "paused"
    ? "已暂停"
    : ttsPhase === "buffering"
      ? busySec > 0 ? `正在准备语音 ${busySec}s` : "正在准备语音"
      : "正在朗读";
  const toggleLabel = ttsPhase === "paused" || ttsPhase === "idle" ? "继续朗读" : "暂停朗读";
  const ringR = 20;
  const ringC = 2 * Math.PI * ringR;
  const ringPct = Math.max(0, Math.min(100, chapterPct));
  const ringOffset = ringC * (1 - ringPct / 100);
  const miniR = 26;
  const miniC = 2 * Math.PI * miniR;
  const headAngle = (ringPct / 100) * 2 * Math.PI;
  const headX = 36 + miniR * Math.cos(headAngle);
  const headY = 36 + miniR * Math.sin(headAngle);

  // 只挂在当前可见形态中：同一 barsRef 不能同时被迷你层和完整控件行占用
  const spectrum = () => spectrumEnabled ? <div className="tts-spectrum" aria-hidden="true">
    {Array.from({ length: SPECTRUM_BARS }, (_, i) => (
      <span key={i} ref={el => { barsRef.current[i] = el; }} className="tts-spectrum-bar" />
    ))}
  </div> : null;

  const vp = viewport();
  const showFull = mode === "full" && !drag;
  const side = ballSide(effectivePos, vp);
  const isRight = side === "left";
  const fullWidth = Math.min(FULL_WIDTH, vp.width - BALL_MARGIN * 2);
  const fullLeft = isRight ? effectivePos.left + BALL_SIZE - fullWidth : effectivePos.left;
  const fullTop = clamp(
    effectivePos.top + (BALL_SIZE - FULL_HEIGHT) / 2,
    vp.topMargin, vp.height - FULL_HEIGHT - BALL_MARGIN,
  );
  const box = drag
    ? { left: drag.left, top: drag.top, width: BALL_SIZE, height: BALL_SIZE }
    : showFull
      ? { left: fullLeft, top: fullTop, width: fullWidth, height: FULL_HEIGHT }
      : { left: effectivePos.left, top: effectivePos.top, width: BALL_SIZE, height: BALL_SIZE };

  if (hidden) return createPortal(null, document.body);

  return createPortal(<div
    role={showFull ? "region" : "button"}
    tabIndex={showFull ? -1 : 0}
    aria-label={showFull ? `正在朗读 ${bookName}` : `朗读工具条 · ${bookName}`}
    title={showFull ? "拖动移动位置" : visible ? "点击展开完整形态 · 拖动移动" : "点击回到阅读并展开 · 拖动移动"}
    onPointerDown={beginDrag}
    onClick={showFull ? undefined : guardClick(onMiniClick)}
    onKeyDown={e => { if (!showFull && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); onMiniClick(); } }}
    style={{
      ...box,
      transition: drag ? "none" : "left 180ms ease, top 180ms ease, width 180ms ease, height 180ms ease",
    }}
    className={cn(
      "fixed z-50 flex touch-none select-none items-center overflow-hidden rounded-full border border-[var(--ux-line)] bg-[var(--ux-surface)] text-[var(--ux-ink)] shadow-[var(--ux-shadow-float)] cursor-grab active:cursor-grabbing",
      isRight && "flex-row-reverse",
      visible ? themeClass : "",
    )}
  >
    {/* 封面始终位于锚点那一端：展开/缩回时位置不变 */}
    <div className="relative m-[14px] h-11 w-11 shrink-0">
      <div className="h-full w-full overflow-hidden rounded-full border border-[var(--ux-line)] bg-[var(--ux-surface)]">
        <BookCover cover={cover} name={bookName || "阅读"} showTitleInFallback={false} className="h-full w-full rounded-full" />
        {!showFull && ttsPhase === "buffering" && <div className="absolute inset-0 flex items-center justify-center bg-black/60">
          <div className="relative grid h-8 w-8 place-items-center">
            <Loader2 className="absolute inset-0 h-8 w-8 animate-spin text-white/90" strokeWidth={1.5} />
            <span className="text-[10px] font-semibold tabular-nums text-white">{busySec}s</span>
          </div>
        </div>}
        {!showFull && ttsPhase === "paused" && <div className="absolute inset-0 grid place-items-center bg-black/40">
          <Pause className="h-4 w-4 text-white" />
        </div>}
        {!showFull && ttsPhase === "playing" && spectrumEnabled && <div className="tts-spectrum-dark absolute inset-0 flex items-center justify-center bg-black/45">
          {spectrum()}
        </div>}
      </div>
      {/* 封面外圈章节进度弧（不被 overflow-hidden 裁切） */}
      <svg aria-hidden="true" viewBox="0 0 72 72"
        className="pointer-events-none absolute -inset-[14px] h-[72px] w-[72px] -rotate-90">
        <circle cx="36" cy="36" r={miniR} fill="none" stroke="var(--ux-line-2)" strokeWidth="2.5" />
        <circle cx="36" cy="36" r={miniR} fill="none" stroke="var(--ux-accent)" strokeWidth="2.5"
          strokeLinecap="round" strokeDasharray={miniC} strokeDashoffset={miniC * (1 - ringPct / 100)} />
        {ringPct > 0 && ringPct < 100 && <circle cx={headX} cy={headY} r="2" fill="var(--ux-accent)" />}
      </svg>
    </div>
    {/* 完整形态控件：同一容器内淡入淡出，缩回时向迷你球收拢 */}
    <div className={cn(
      "flex min-w-0 flex-1 items-center gap-1.5 pr-1 transition-opacity duration-150",
      isRight && "flex-row-reverse",
      showFull ? "pointer-events-auto opacity-100" : "pointer-events-none opacity-0",
    )} aria-hidden={!showFull} inert={!showFull}>
      <div className="min-w-0 flex-1">
        <p className="truncate text-[12px] font-semibold leading-tight text-[var(--ux-ink)]">{statusTitle}</p>
        <p className="mt-0.5 truncate text-[10.5px] text-[var(--ux-ink-2)]">{engineLabel} · {speedLabel}</p>
      </div>
      <button type="button" onClick={guardClick(onOpenTtsSetup)} aria-label="朗读设置" title="朗读设置"
        className="grid h-8 w-8 shrink-0 place-items-center rounded-full text-[var(--ux-ink-2)] hover:bg-[var(--ux-surface-2)] hover:text-[var(--ux-ink)] active:scale-95">
        <Settings2 className="h-[17px] w-[17px]" />
      </button>
      <button type="button" onClick={guardClick(onToggleSpeak)} aria-label={toggleLabel} title={toggleLabel}
        className="relative grid h-11 w-11 shrink-0 place-items-center rounded-full transition-colors hover:bg-[var(--ux-surface-2)] active:scale-95">
        <svg aria-hidden="true" viewBox="0 0 46 46"
          className={cn("pointer-events-none absolute inset-0 h-full w-full -rotate-90", ttsPhase === "buffering" && "animate-spin")}>
          <circle cx="23" cy="23" r={ringR} fill="none" stroke="var(--ux-line-2)" strokeWidth="2.5" />
          <circle cx="23" cy="23" r={ringR} fill="none" stroke="var(--ux-accent)" strokeWidth="2.5"
            strokeLinecap="round" strokeDasharray={ringC}
            strokeDashoffset={ttsPhase === "buffering" ? ringC * 0.72 : ringOffset} />
        </svg>
        {ttsPhase === "paused" || ttsPhase === "idle" ? (
          <Play className="relative h-[18px] w-[18px] translate-x-[1px] text-[var(--ux-accent)]" />
        ) : (
          <Pause className="relative h-[18px] w-[18px] text-[var(--ux-accent)]" />
        )}
      </button>
      <button type="button" onClick={guardClick(onStopSpeak)} aria-label="停止朗读" title="停止朗读"
        className="grid h-9 w-9 shrink-0 place-items-center rounded-full text-[var(--ux-ink-2)] transition-colors hover:bg-[var(--ux-surface-2)] hover:text-[var(--ux-ink)] active:scale-95">
        <X className="h-[18px] w-[18px]" />
      </button>
    </div>
  </div>, document.body);
}
