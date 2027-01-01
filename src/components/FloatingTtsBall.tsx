import { memo, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import { Loader2, Pause, Play, Settings2, X } from "lucide-react";
import { statusBarHeightCss } from "@/lib/android";
import { BookCover } from "./BookCover";
import { WaveCanvas } from "./WaveStylePicker";
import { styles } from "@/lib/wavePainter";
import { useAppStore } from "@/store/app";
import { useNativeListeningBall, useSpectrumVisible } from "@/lib/nativeListeningBall";
import { useAudioSpectrum } from "@/lib/useAudioSpectrum";
import type { PlayerState } from "@/lib/tts";
import {
  BALL_MARGIN, BALL_SIZE, BALL_PADDING, TTS_RING_RADIUS, TTS_RING_STROKE_WIDTH,
  ballSide, clamp, clampBallPosition, expandedBallWidth, loadBallPosition, saveBallPosition, snapBallToEdge,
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

const FULL_HEIGHT = 72;
/** 注释字形、字号与段间距：仍在控制区底部整块居中，保持低优先级。 */
const LABEL_TEXT_CLASS = "flex items-center gap-1 whitespace-nowrap text-[10px] leading-[12px]";
/** 完整形态自动缩回 mini 球的时长 */
const AUTO_COLLAPSE_MS = 3000;

// 首次手动翻页时悬浮球要给底部操作让位，平移动画不触发逐帧布局。
function translateBox(left: number, top: number) {
  return { left: 0, top: 0, transform: `translate3d(${left}px, ${top}px, 0)` };
}

export type FloatingTtsBallProps = {
  system: boolean;
  visible: boolean;
  isPageTurning: () => boolean;
  hidden: boolean;
  hostPathname: string;
  themeClass: string;
  bookName: string;
  cover?: string;
  chapterPct: number;
  ttsPhase: PlayerState;
  loadingModel: boolean;
  reserveBottom: boolean;
  audioElement: HTMLAudioElement | null;
  engineLabel: string;
  speedLabel: string;
  onToggleSpeak: () => void;
  onStopSpeak: () => void;
  onOpenTtsSetup: () => void;
};

/**
 * 朗读悬浮球：以迷你球为唯一定位点，贴左/右边缘，完整形态从锚点向内侧展开；
 * 拖动时先收成迷你球跟手，松手吸附到最近边缘，展开/缩回为同一容器的连续形变。
 */
export const FloatingTtsBall = memo(function FloatingTtsBall(props: FloatingTtsBallProps) {
  const { reserveBottom, isPageTurning } = props;
  const [reserved, setReserved] = useState(reserveBottom);
  useEffect(() => {
    if (reserved === reserveBottom) return;
    let timer: number;
    const settle = () => {
      if (isPageTurning()) timer = window.setTimeout(settle, 150);
      else setReserved(reserveBottom);
    };
    settle();
    return () => window.clearTimeout(timer);
  }, [reserveBottom, reserved, isPageTurning]);
  return <BallSurface {...props} reserveBottom={reserved} />;
});

const BallSurface = memo(function BallSurface({
  system, visible, isPageTurning, hidden, hostPathname, themeClass, bookName, cover, chapterPct,
  ttsPhase, loadingModel, reserveBottom, audioElement, engineLabel, speedLabel,
  onToggleSpeak, onStopSpeak, onOpenTtsSetup,
}: FloatingTtsBallProps) {
  const [mode, setMode] = useState<"mini" | "full">("full");
  const [pos, setPos] = useState<BallPosition | null>(null);
  const [drag, setDrag] = useState<BallPosition | null>(null);
  const dragRef = useRef<DragSession | null>(null);
  const suppressClickUntil = useRef(0);
  const timerRef = useRef<number | null>(null);
  const prevVisible = useRef(visible);
  const prevPhase = useRef(ttsPhase);
  const choice = useAppStore(s => s.settings.ttsWaveStyle ?? "wave");
  // 悬浮球在一次朗读中持续挂载，切章、拖动、暂停不会重新抽取。
  const [randomStyle] = useState(() => styles[Math.floor(Math.random() * styles.length)]);
  const style = choice === "random" ? randomStyle : choice;
  const painter = useRef<((levels: Float32Array) => void) | null>(null);

  // Android 的状态栏高度要同步跨桥读取，只在挂载和视口变化时查询。
  const [statusHeight, setStatusHeight] = useState(statusBarHeightCss);
  const viewport = (inset = statusHeight): ToolbarViewport => {
    let bottomInset = 26;
    if (!visible) {
      const hideMobileNav =
        hostPathname.startsWith("/book/") ||
        hostPathname.startsWith("/preview") ||
        /^\/sources\/.+/.test(hostPathname) ||
        (hostPathname.startsWith("/settings") && hostPathname !== "/settings");
      const onBookDetail = hostPathname.startsWith("/book/") || hostPathname.startsWith("/preview");
      bottomInset = onBookDetail ? 96 : hideMobileNav ? 24 : 92;
    }
    return {
      width: window.innerWidth,
      height: window.innerHeight,
      topMargin: Math.max(10, inset + 8),
      bottomInset,
    };
  };

  const vp = viewport();
  const savedPos = useMemo(() => pos ?? loadBallPosition(vp, BALL_SIZE, BALL_SIZE),
    [pos, vp.width, vp.height, vp.topMargin, vp.bottomInset]);
  // 临时让出底部的回到朗读操作，收起后恢复用户的悬浮位置。
  const effectivePos = reserveBottom
    ? clampBallPosition(savedPos, { ...vp, height:vp.height - 84 })
    : savedPos;

  // 停在自由区时完整形态也要留在视口内：优先从空间更足的一侧展开，窄屏放不下才水平平移。
  const showFull = mode === "full" && !drag;
  const side = ballSide(effectivePos, vp);
  const isRight = side === "left";
  const fullWidth = expandedBallWidth(vp.width);
  const fullLeft = clamp(
    isRight ? effectivePos.left + BALL_SIZE - fullWidth : effectivePos.left,
    BALL_MARGIN, vp.width - fullWidth - BALL_MARGIN,
  );
  const fullTop = clamp(
    effectivePos.top,
    vp.topMargin, vp.height - FULL_HEIGHT - BALL_MARGIN,
  );
  const box = drag
    ? { left: drag.left, top: drag.top, width: BALL_SIZE, height: BALL_SIZE }
    : showFull
      ? { left: fullLeft, top: fullTop, width: fullWidth, height: FULL_HEIGHT }
      : { left: effectivePos.left, top: effectivePos.top, width: BALL_SIZE, height: BALL_SIZE };
  const boxTransition = drag ? "none" : "transform 180ms ease, width 180ms ease, height 180ms ease";

  const foreground = useSpectrumVisible();
  const native = useNativeListeningBall({
    left: box.left, top: box.top, width: box.width, right: isRight, dragging: !!drag,
    phase: ttsPhase, style, label: engineLabel + " · " + speedLabel, progress: chapterPct, system,
  }, hidden, themeClass, cover, audioElement, foreground);
  const spectrumEnabled = useAudioSpectrum(audioElement, ttsPhase, painter,
    foreground && !native.supported && !hidden && !showFull && style !== "off" && ttsPhase !== "paused", isPageTurning);

  function clearTimer() {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = null;
  }
  function collapse() {
    clearTimer();
    setMode("mini");
  }
  /** autoCollapse=true 时 3 秒后自动缩回 mini；false 时常驻完整形态（暂停态） */
  function openFull(autoCollapse: boolean) {
    clearTimer();
    setMode("full");
    if (autoCollapse) {
      timerRef.current = window.setTimeout(function shrink() {
        if (!native.supported && isPageTurning()) {
          timerRef.current = window.setTimeout(shrink, 180);
          return;
        }
        timerRef.current = null;
        setMode("mini");
      }, AUTO_COLLAPSE_MS);
    }
  }

  // 首次挂载（点击朗读）即展开完整形态，3 秒后自动缩回 mini
  useEffect(() => {
    openFull(true);
    return clearTimer;
  }, []);

  // 暂停时常驻完整形态；从暂停恢复播放后直接回到 mini 频谱
  useEffect(() => {
    const prev = prevPhase.current;
    prevPhase.current = ttsPhase;
    if (ttsPhase === "paused") {
      openFull(false);
      return;
    }
    if (prev === "paused") collapse();
  }, [ttsPhase]);

  // 切页：暂停中的完整面板继续保留；其余状态回到 mini
  useEffect(() => {
    if (prevVisible.current === visible) return;
    prevVisible.current = visible;
    if (ttsPhase === "paused") openFull(false);
    else collapse();
  }, [visible, ttsPhase]);

  useEffect(() => {
    const onResize = () => {
      const height = statusBarHeightCss();
      setStatusHeight(height);
      const vp = viewport(height);
      // 初始还没有 state 时也要把实际位置读入，否则自由区位置不会随视口变化重算。
      setPos(current => snapBallToEdge(
        current ?? loadBallPosition(vp, BALL_SIZE, BALL_SIZE),
        vp, BALL_SIZE, BALL_SIZE,
      ));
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
    // 以当前实际画出的封面位置为起点（窄屏展开被钳制时可能偏离保存的迷你锚点）。
    // 不在 pointerdown 抢指针：保证内部按钮 click 与系统返回手势可用
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      originLeft: showFull && isRight ? box.left + box.width - BALL_SIZE : box.left,
      originTop: box.top,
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
      // 拖动前是完整形态：暂停态保持常驻，播放态重启 3s 计时；否则停在迷你
      if (mode === "full") openFull(ttsPhase !== "paused");
      else collapse();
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
  }, [mode, ttsPhase, visible, hostPathname, statusHeight]);

  function guardClick(fn: () => void) {
    return () => { if (performance.now() >= suppressClickUntil.current) fn(); };
  }

  const toggleLabel = ttsPhase === "paused" || ttsPhase === "idle" ? "继续朗读" : "暂停朗读";
  const ringPct = Math.max(0, Math.min(100, chapterPct));
  const miniR = TTS_RING_RADIUS;
  const miniC = 2 * Math.PI * miniR;
  const headAngle = (ringPct / 100) * 2 * Math.PI;
  const headX = 36 + miniR * Math.cos(headAngle);
  const headY = 36 + miniR * Math.sin(headAngle);

  if (hidden) return createPortal(loadingModel ? <div role="status"
    className="pointer-events-none fixed left-1/2 top-[20%] z-[200] -translate-x-1/2 rounded-2xl bg-[var(--ux-ink)] px-4 py-2 text-sm text-[var(--ux-surface)]">正在加载模型</div> : null, document.body);

  const above = box.top >= vp.topMargin + 54;
  const anchor = box.left + (showFull && isRight ? box.width - BALL_SIZE / 2 : BALL_SIZE / 2);
  const tipLeft = clamp(anchor - 74, 8, vp.width - 156);
  return createPortal(<>
    {loadingModel && <div role="status"
      style={{ ...translateBox(tipLeft, above ? box.top - 48 : box.top + box.height + 10), transition: boxTransition }}
      className={cn("pointer-events-none fixed z-50 flex h-[38px] w-[148px] items-center justify-center gap-2 rounded-2xl bg-[var(--ux-ink)] text-[13px] font-medium text-[var(--ux-surface)] shadow-lg", visible && themeClass)}>
      <span aria-hidden="true" className="absolute size-2.5 rotate-45 rounded-sm bg-[var(--ux-ink)]"
        style={{left: clamp(anchor - tipLeft - 5, 16, 122), top: above ? 33 : -5}}/>
      <Loader2 size={15} className="animate-spin"/>正在加载模型
    </div>}
    <div
    ref={native.root}
    role={showFull ? "region" : "button"}
    tabIndex={showFull ? -1 : 0}
    aria-label={showFull ? `朗读控制 · ${bookName}` : `展开朗读控制 · ${bookName}`}
    title={showFull ? "拖动移动位置" : "点击展开朗读控制 · 拖动移动"}
    onPointerDown={beginDrag}
    onClick={showFull ? undefined : guardClick(() => openFull(true))}
    onKeyDown={e => { if (!showFull && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); guardClick(() => openFull(true))(); } }}
    style={{
      ...translateBox(box.left, box.top),
      width: box.width,
      height: box.height,
      paddingInline: BALL_PADDING,
      contain: "layout paint",
      willChange: "transform",
      opacity: native.active ? 0 : 1,
      transition: native.active ? "none" : boxTransition,
    }}
    className={cn(
      "fixed z-50 flex touch-none select-none items-center overflow-hidden rounded-full border border-[var(--ux-line)] bg-[var(--ux-surface)] text-[var(--ux-ink)] shadow-[var(--ux-shadow-float)] cursor-grab active:cursor-grabbing",
      isRight && "flex-row-reverse",
      visible ? themeClass : "",
    )}
  >
    {/* 封面始终位于锚点那一端：展开/缩回时位置不变 */}
    <div
      className="relative mx-[4px] h-[50px] w-[50px] shrink-0"
      onClick={showFull ? guardClick(onToggleSpeak) : undefined}
      role={showFull ? "button" : undefined}
      tabIndex={showFull ? 0 : undefined}
      aria-label={showFull ? toggleLabel : undefined}
      title={showFull ? toggleLabel : undefined}
      onKeyDown={showFull ? e => {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); guardClick(onToggleSpeak)(); }
      } : undefined}
    >
      {/* 50px 圆封面自己必须是定位容器：暂停/频谱叠层是 absolute inset-0，少了 relative 会按外层 72px 框铺成方块，盖住圆角。 */}
      <div className="relative h-full w-full overflow-hidden rounded-[25px] bg-[var(--ux-surface)]">
        <BookCover cover={cover} name={bookName || "阅读"} showTitleInFallback={false} className="h-full w-full rounded-[25px]" />
        {(style !== "off" || showFull || ttsPhase === "paused" || ttsPhase === "buffering") &&
          <div aria-hidden="true" className="pointer-events-none absolute inset-0 bg-black/50" />}
        {ttsPhase === "buffering" && <div className="absolute inset-0 flex items-center justify-center">
          <Loader2 className="h-7 w-7 animate-spin text-white/90" strokeWidth={1.8} />
        </div>}
        {ttsPhase === "paused" && <div className="absolute inset-0 grid place-items-center">
          <span className="grid h-8 w-8 place-items-center rounded-full bg-[var(--ux-accent)] text-white shadow-sm">
            <Play className="h-4 w-4 translate-x-[1px]" />
          </span>
        </div>}
        {showFull && ttsPhase === "playing" && <div className="absolute inset-0 grid place-items-center">
          <Pause aria-hidden="true" className="size-5 fill-white text-white" />
        </div>}
        {!showFull && ttsPhase === "playing" && spectrumEnabled && style !== "off" && (
          <WaveCanvas style={style} painter={painter} />
        )}
      </div>
      {/* 封面外圈章节进度弧（不被 overflow-hidden 裁切） */}
      <svg aria-hidden="true" viewBox="0 0 72 72"
        className="pointer-events-none absolute -inset-[11px] h-[72px] w-[72px] -rotate-90">
        <circle cx="36" cy="36" r={miniR} fill="none" stroke="var(--ux-line-2)" strokeWidth={TTS_RING_STROKE_WIDTH} />
        <circle cx="36" cy="36" r={miniR} fill="none" stroke="var(--ux-accent)" strokeWidth={TTS_RING_STROKE_WIDTH}
          strokeLinecap="round" strokeDasharray={miniC} strokeDashoffset={miniC * (1 - ringPct / 100)} />
        {ringPct > 0 && ringPct < 100 && <circle cx={headX} cy={headY} r="2" fill="var(--ux-accent)" />}
      </svg>
    </div>
    {/* 功能区两列等宽，整行文字与两键共用中轴。 */}
    <div className={cn(
      "relative flex h-full min-w-0 flex-1 items-center transition-opacity duration-150",
      showFull ? "pointer-events-auto opacity-100" : "pointer-events-none opacity-0",
    )}
      aria-hidden={!showFull} inert={!showFull}>
      <div className={cn("flex w-full items-center justify-around", isRight && "flex-row-reverse")}>
        <button type="button" onClick={guardClick(onOpenTtsSetup)} aria-label="听书控制" title="听书控制"
          className="grid h-[44px] w-[44px] min-w-0 place-items-center rounded-full text-[var(--ux-ink-2)] transition-colors hover:bg-[var(--ux-surface-2)] hover:text-[var(--ux-ink)] active:scale-95">
          <Settings2 className="h-[18px] w-[18px]" />
        </button>
        <button type="button" onClick={guardClick(onStopSpeak)} aria-label="停止朗读" title="停止朗读"
          className="grid h-[44px] w-[44px] min-w-0 place-items-center rounded-full text-[var(--ux-danger)] transition-colors hover:bg-[rgb(var(--ux-danger-rgb)/0.12)] active:scale-95">
          <X className="h-[18px] w-[18px]" />
        </button>
      </div>
      <p
        title={`${engineLabel} · ${speedLabel}`}
        className={cn(
          "absolute inset-x-0 bottom-[6px] min-w-0 overflow-hidden px-1 text-[var(--ux-ink-3)]",
          LABEL_TEXT_CLASS,
          "justify-center",
        )}
      >
        <span className="min-w-0 truncate">{engineLabel}</span>
        <span className="shrink-0 tabular-nums">· {speedLabel}</span>
      </p>
    </div>
  </div></>, document.body);
});
