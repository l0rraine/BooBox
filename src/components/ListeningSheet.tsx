import { useEffect, useState } from "react";
import { ChevronDown, ChevronLeft, ChevronRight, AudioLines, Crosshair, Loader2, Moon, Pause, Play, Settings2, SkipBack, SkipForward, TextCursorInput } from "lucide-react";
import { Sheet } from "./ui/sheet";
import { BookCover } from "./BookCover";
import { WaveStylePicker } from "./WaveStylePicker";
import { speedLabel } from "./SpeechControls";
import type { SleepTimer } from "@/lib/listening";
import type { PlayerState } from "@/lib/tts";

type Props = {
  theme: string; title: string; cover?: string; chapter: string; engine: string; voice: string;
  provider: string; speed: number; phase: PlayerState; timer: SleepTimer;
  percent: number; remainingChars: number; count: number; index: number;
  hasNext: boolean; hasPrev: boolean; following: boolean; visible: boolean; busy: boolean; pageReady: boolean;
  close(): void; toggle(): void; setup(): void;
  step(dir: number): void; move(dir: number): void; seek(pct: number): void;
  follow(): void; fromPage(): void; pick(): void; setTimer(value: SleepTimer): void;
};

const keyStyle = "grid size-11 place-items-center rounded-full active:bg-[var(--ux-surface-2)] disabled:opacity-30";
const quick = "flex min-h-16 min-w-0 flex-col items-center justify-center gap-1.5 rounded-2xl bg-[var(--ux-surface-2)] text-xs font-medium active:scale-95 disabled:opacity-40";
const choice = "min-h-11 rounded-xl bg-[var(--ux-surface-2)] text-sm aria-pressed:bg-[var(--ux-accent-soft)] aria-pressed:text-[var(--ux-accent)]";

function timerLabel(timer: SleepTimer, now: number) {
  if (!timer) return "定时";
  if ("chapters" in timer) return timer.chapters === 1 ? "本章结束" : "剩 " + timer.chapters + " 章";
  const s = Math.max(0, Math.ceil((timer.until - now) / 1000));
  return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
}

export function ListeningSheet(p: Props) {
  const [view, setView] = useState<"main" | "wave" | "timer">("main");
  const [byChapter, setByChapter] = useState(!!p.timer && "chapters" in p.timer);
  const [amount, setAmount] = useState("");
  const [now, setNow] = useState(Date.now);
  const [preview, setPreview] = useState<number | null>(null);
  const timed = !!p.timer && "until" in p.timer;
  useEffect(() => {
    if (!timed) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [timed]);
  useEffect(() => setPreview(null), [p.chapter]);
  const back = () => view === "main" ? p.close() : setView("main");
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") back(); };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });
  function apply(n: number) {
    p.setTimer(byChapter ? { chapters: n } : { until: Date.now() + n * 60000 });
    setView("main");
  }
  const commit = (value: string) => { setPreview(null); p.seek(Number(value)); };
  const paused = p.phase === "paused";
  const max = byChapter ? 999 : 1440;
  const minutes = Math.max(1, Math.ceil(p.remainingChars / (250 * p.speed)));
  return <Sheet open onClose={back} className={p.theme + " reader-speech"}>
    {view === "main" ? <div className="pt-2 md:pt-4">
      <div className="flex items-center gap-3">
        <BookCover cover={p.cover} name={p.title} showTitleInFallback={false} className="h-14 w-[42px] shrink-0 rounded-lg shadow-sm"/>
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-base font-semibold">{p.chapter}</h2>
          <p className="mt-1 truncate text-[13px] text-[var(--ux-ink-2)]">{p.title}</p>
        </div>
        <button aria-label="收起听书控制" className={keyStyle} onClick={p.close}><ChevronDown size={22}/></button>
      </div>
      <input type="range" aria-label="按朗读进度跳句" min={0} max={100} step={0.1}
        className="mt-2 block h-9 w-full touch-none accent-[var(--ux-accent)]"
        disabled={p.busy || p.count < 2} value={preview ?? p.percent}
        onChange={e => setPreview(Number(e.target.value))}
        onPointerUp={e => commit(e.currentTarget.value)} onPointerCancel={() => setPreview(null)}
        onKeyUp={e => { if (preview !== null) commit(e.currentTarget.value); }}/>
      <div className="flex justify-between text-xs tabular-nums text-[var(--ux-ink-2)]">
        <span>{Math.round(preview ?? p.percent)}% · 第 {Math.min(p.index + 1,p.count)} / {p.count} 句</span>
        <span>{p.busy ? "正在加载…" : "本章剩余约 " + minutes + " 分钟"}</span>
      </div>
      <div className="my-3 flex items-center justify-between">
        <button aria-label="上一章" className={keyStyle} disabled={!p.hasPrev || p.busy} onClick={() => p.move(-1)}><SkipBack size={20}/></button>
        <button aria-label="上一句" className={keyStyle} disabled={p.index <= 0 || p.busy} onClick={() => p.step(-1)}><ChevronLeft size={27}/></button>
        <button aria-label={paused ? "继续朗读" : "暂停朗读"}
          className="grid size-14 place-items-center rounded-full bg-[var(--ux-accent)] text-[var(--rd-surface)] shadow-sm active:scale-95" onClick={p.toggle}>
          {p.phase === "buffering" ? <Loader2 className="animate-spin"/> : paused ? <Play fill="currentColor" className="translate-x-px"/> : <Pause fill="currentColor"/>}
        </button>
        <button aria-label="下一句" className={keyStyle} disabled={p.index >= p.count - 1 || p.busy} onClick={() => p.step(1)}><ChevronRight size={27}/></button>
        <button aria-label="下一章" className={keyStyle} disabled={!p.hasNext || p.busy} onClick={() => p.move(1)}><SkipForward size={20}/></button>
      </div>
      <div className={p.visible ? "grid grid-cols-3 gap-2" : "grid grid-cols-2 gap-2"}>
        <button className={quick + (p.timer ? " text-[var(--ux-accent)]" : "")} onClick={() => setView("timer")}><Moon size={18}/>{timerLabel(p.timer,now)}</button>
        <button className={quick} onClick={() => setView("wave")}><AudioLines size={19}/>声波样式</button>
        {p.visible && <button className={quick} disabled={!p.pageReady} onClick={p.pick}><TextCursorInput size={19}/>点句跳读</button>}
      </div>
      <button className="mt-3 flex min-h-16 w-full items-center gap-3 rounded-2xl border border-[var(--ux-line)] px-3.5 text-left active:bg-[var(--ux-surface-2)]"
        disabled={p.busy} aria-label="声音与语速" onClick={p.setup}>
        <Settings2 size={20} className="shrink-0 text-[var(--ux-accent)]"/>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-semibold">{p.engine}</span>
          <span className="block truncate text-xs text-[var(--ux-ink-2)]">{p.voice}</span>
        </span>
        <span className="text-sm font-medium tabular-nums text-[var(--ux-accent)]">{speedLabel(p.provider,p.speed)}</span>
        <ChevronRight size={16} className="text-[var(--ux-ink-3)]"/>
      </button>
      {(!p.visible || !p.following) && <div className="mt-3 flex gap-2">
        <button className={choice + " flex flex-1 items-center justify-center gap-1.5 text-[var(--ux-accent)]"} onClick={p.follow}>
          <Crosshair size={16}/>{p.visible ? "回到朗读" : "回到阅读页"}
        </button>
        {p.visible && <button className={choice + " flex-1"} disabled={!p.pageReady} onClick={p.fromPage}>从本页听</button>}
      </div>}
    </div> : <div className="space-y-4 pt-2">
      <button className="flex min-h-11 items-center gap-2 font-semibold" onClick={back}><ChevronLeft size={18}/>{view === "timer" ? "定时停止" : "听书控制"}</button>
      {view === "wave" ? <WaveStylePicker/> : <>
        <div className="grid grid-cols-2 gap-2">{[false,true].map(ch => <button key={String(ch)} className={choice} aria-pressed={byChapter === ch}
          onClick={() => {setByChapter(ch);setAmount("");}}>{ch ? "按章节（含本章）" : "按时长"}</button>)}</div>
        <div className="grid grid-cols-3 gap-2">{(byChapter ? [1,2,3,5,8,10] : [10,15,20,30,45,60]).map(n =>
          <button key={n} className={choice} onClick={() => apply(n)}>{byChapter ? n === 1 ? "听完本章" : n + " 章" : n + " 分钟"}</button>)}</div>
        <form className="flex gap-2" onSubmit={e => {e.preventDefault(); apply(Number(amount));}}>
          <input aria-label="自定义定时" type="number" inputMode="numeric" required min={1} max={max} value={amount}
            onChange={e => setAmount(e.target.value)} placeholder={byChapter ? "自定义章数" : "自定义分钟数"}
            className="min-w-0 flex-1 rounded-xl border border-[var(--ux-line)] bg-transparent px-3 text-sm"/>
          <button className={choice + " px-5"}>确定</button>
        </form>
        {p.timer && <button className={choice + " w-full"} onClick={() => {p.setTimer(null); setView("main");}}>取消定时 · {timerLabel(p.timer,now)}</button>}
      </>}
    </div>}
  </Sheet>;
}
