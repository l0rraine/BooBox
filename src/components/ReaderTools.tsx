import { voiceLabel } from "@/lib/listening";
import { useState, useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { useNavigate } from "react-router-dom";
import { invoke } from "@tauri-apps/api/core";
import { Sheet } from "./ui/sheet";
import { SpeechSpeed, SpeechPitch } from "./SpeechControls";
import { ReadingRules } from "./ReadingRules";
import { copyText } from "@/lib/copyText";
import { useAppStore } from "@/store/app";
import { toast } from "@/store/toast";
import { readerTtsConfig, ttsInfo, ttsSpeedFor, type TtsConfig, type TtsModelInfo } from "@/lib/tts";
import { openSystemTtsSettings, systemTtsAvailable, waitSystemTtsInfo, type SystemTtsInfo } from "@/lib/systemTts";
import { statusBarHeightCss } from "@/lib/android";
import { checkZonosGpu, zonosWebGpuAvailable } from "@/lib/zonos";

const actions = ["下一页","上一页","菜单","上一章","下一章","目录","朗读","朗读设置","排版","无操作"];
const defaults = Array.from({length:9}, (_,i) => i === 4 ? "菜单" : i % 3 === 0 ? "上一页" : "下一页");
const key = "reader.tapGrid.v1";
export function useTapGrid() {
  const [grid, setGrid] = useState<string[]>(() => {
    try {
      const value = JSON.parse(localStorage.getItem(key) ?? "null");
      if (Array.isArray(value) && value.length === 9 && value.includes("菜单") && value.every(v => actions.includes(v))) return value;
    } catch { /* 使用默认热区 */ }
    return defaults;
  });
  // 后台听书时阅读器仍然挂载，两处入口需要同步。
  useEffect(() => {
    const sync = (event: Event) => setGrid((event as CustomEvent<string[]>).detail);
    window.addEventListener(key, sync);
    return () => window.removeEventListener(key, sync);
  }, []);
  return [grid, (next: string[]) => {
    localStorage.setItem(key, JSON.stringify(next));
    window.dispatchEvent(new CustomEvent(key, { detail: next }));
  }] as const;
}

const primary = "rounded-xl px-4 py-2.5 text-sm bg-[var(--ux-accent)] text-[var(--ux-on-accent)] disabled:opacity-40";
const field = "block w-full min-w-0 truncate rounded-xl border border-current/15 bg-[var(--ux-surface)] px-2 py-3 text-sm";
type Close = { close: () => void };
export function TapSettings({grid, save, close}: Close & {grid:string[]; save:(g:string[])=>void}) {
  const [draft, edit] = useState(grid);
  return <Sheet open onClose={close} title="点击热区" description="每格可单独设置，请至少保留一个菜单入口。">
    <div className="grid grid-cols-3 gap-1.5">
      {draft.map((v,i) => <select key={i} aria-label={"热区 " + (i+1)} className={field + " h-20 text-center"} value={v}
        onChange={e => edit(draft.map((a,j) => i === j ? e.target.value : a))}>
        {actions.map(a => <option key={a}>{a}</option>)}
      </select>)}
    </div>
    <div className="mt-4 flex justify-between"><button onClick={() => edit(defaults)}>恢复默认</button>
      <button className={primary} disabled={!draft.includes("菜单")} onClick={() => {save(draft); close();}}>保存</button></div>
  </Sheet>;
}

export function VoicePicker({close, start, themeClass, active}:Close & {start:(config:TtsConfig)=>void;themeClass:string;active?:TtsConfig}) {
  const navigate = useNavigate();
  const s = useAppStore(x => x.settings);
  const [models, setModels] = useState<TtsModelInfo[]>([]);
  const [sys, setSys] = useState<SystemTtsInfo | null>(null);
  const fallbackProvider = systemTtsAvailable() ? "system" : "hojo40";
  const [gpuReady, setGpuReady] = useState<boolean | null>(null);
  useEffect(() => {
    let alive = true;
    void checkZonosGpu().then(ok => { if (alive) setGpuReady(ok); });
    return () => { alive = false; };
  }, []);
  const storedProvider = s.ttsProvider;
  const storedUsable =
    !!storedProvider &&
    !(storedProvider === "system" && !systemTtsAvailable()) &&
    !(storedProvider === "mimo" && !s.ttsMimoKey?.trim()) &&
    !(storedProvider === "zonos3" && !zonosWebGpuAvailable());
  const [provider, choose] = useState(active?.provider ?? (storedUsable ? storedProvider : fallbackProvider));
  const [picks, setPicks] = useState<Record<string,string>>({});
  const voice = picks[provider] ?? (provider === active?.provider ? active.voice :
    (provider === storedProvider && s.ttsVoice) || s.ttsVoices?.[provider] || "");
  const rail = useRef<HTMLDivElement>(null);
  useEffect(()=>{
    const list=rail.current;
    const item=list?.querySelector<HTMLElement>('[aria-pressed=true]');
    if (!list || !item) return;
    const delta=item.getBoundingClientRect().left-list.getBoundingClientRect().left;
    if(delta<0 || delta+item.offsetWidth>list.clientWidth) list.scrollLeft+=delta-(list.clientWidth-item.offsetWidth)/2;
  },[provider,models]);
  const [pitch,setPitch] = useState((active?.provider === "system" ? active.pitch : s.ttsPitch) ?? 1);
  const [speeds, setSpeeds] = useState<Record<string, number>>({});
  const speed = speeds[provider] ?? (provider === active?.provider ? active.speed : ttsSpeedFor(s, provider));
  const adjust = (value: number) => setSpeeds(old => ({ ...old, [provider]: value }));
  useEffect(() => {
    void ttsInfo().then(info => setModels(info.models)).catch(() => toast.error("无法读取朗读方式"));
  }, []);
  useEffect(() => {
    if (provider !== "system" || !systemTtsAvailable()) return;
    let active = true;
    void waitSystemTtsInfo(10000).then(info => { if (active) setSys(info); }).catch(() => {});
    return () => { active = false; };
  }, [provider]);
  const model = models.find(m => m.id === provider);
  const available = provider === "system" ? sys?.ready
    : provider === "mimo" ? s.ttsMimoKey?.trim()
    : provider === "zonos3" && !gpuReady ? false
    : model?.installed;
  const voices = provider === "system" ? [] :
    (model?.voices ?? []).map(v => [v, voiceLabel(provider, v)]);
  const selected = voices.find(([v]) => v === voice)?.[0] ?? voices[0]?.[0] ?? "";
  async function apply() {
    try {
      const changed = !active || provider !== active.provider || selected !== active.voice
        || speed !== active.speed || (provider === "system" && pitch !== active.pitch);
      if (!changed && !Object.keys(picks).length && !Object.keys(speeds).length) {
        close();
        return;
      }
      await useAppStore.getState().persistSettings({
        ttsProvider:provider, ttsVoice:selected,
        ttsSpeeds:{...s.ttsSpeeds,...speeds,[provider]:speed},
        ttsPitch:provider === "system" ? pitch : s.ttsPitch,
        ttsVoices:{...s.ttsVoices,...picks,[provider]:selected},
      });
      close();
      if (!active || provider !== active.provider) start(readerTtsConfig(useAppStore.getState().settings));
    } catch { toast.error("保存朗读设置失败"); }
  }
  const engines = models.map(m=>({id:m.id,label:m.name.split(/[（(]/)[0].trim()}));
  if (systemTtsAvailable()) engines.push({id:"system",label:"系统朗读"});
  return <Sheet open title="声音与语速" description="每个引擎分别记住音色和语速。" onClose={close} className={themeClass+" reader-speech"}
    footer={<div className="flex items-center justify-between gap-3">
      <button className="py-2 text-sm text-[var(--rd-muted)]" onClick={() => {close(); navigate("/settings/tts");}}>更多设置 ›</button>
      <button className="rounded-full bg-[var(--rd-accent)] px-5 py-3 text-sm font-semibold text-[var(--rd-surface)] disabled:opacity-40" disabled={!available} onClick={apply}>{active ? "应用设置" : "从当前页朗读"}</button>
    </div>}>
    <div className="space-y-5 pb-2 text-sm">
      <div role="group" aria-label="朗读方式" ref={rail} className="flex gap-1 overflow-x-auto overscroll-x-contain rounded-2xl bg-[rgb(var(--rd-ink-rgb)/0.06)] p-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {engines.map(m=><button key={m.id} aria-pressed={provider===m.id}
          onClick={()=>{
            if (m.id === "mimo" && !s.ttsMimoKey?.trim()) {
              close();
              navigate("/settings/tts", { state: { openMimo: true } });
              return;
            }
            choose(m.id);
          }}
          className="min-h-10 shrink-0 grow whitespace-nowrap rounded-xl px-3 text-[13px] font-medium text-[var(--rd-muted)] aria-pressed:bg-[var(--rd-surface)] aria-pressed:text-[var(--rd-accent)] aria-pressed:shadow-sm">{m.label}</button>)}
      </div>
      <SpeechSpeed provider={provider} value={speed} onChange={adjust}/>
      {provider === "system" ? <>
        <SpeechPitch value={pitch} onChange={setPitch}/>
        <button className="text-[var(--rd-accent)]" onClick={()=>{if (!openSystemTtsSettings()) toast.error("请在系统设置中搜索文字转语音")}}>系统语音设置 ›</button>
      </> : !!voices.length && <section>
        <h4 className="mb-2.5 text-xs font-medium text-[var(--rd-muted)]">音色 · {voices.length}</h4>
        <div role="group" aria-label="音色" className="flex flex-wrap gap-2">
          {voices.map(([id,label])=><button key={id} aria-pressed={selected===id}
            onClick={()=>setPicks(old=>({...old,[provider]:id}))}
            className="min-h-9 max-w-full break-all rounded-full border border-[var(--rd-line)] px-4 py-2 text-[13px] aria-pressed:border-[var(--rd-accent)] aria-pressed:bg-[rgb(var(--rd-accent-rgb)/0.10)] aria-pressed:font-semibold aria-pressed:text-[var(--rd-accent)]">{label}</button>)}
        </div>
      </section>}
      {!available && <p className="text-xs text-[var(--rd-muted)]">{provider==="system"?"正在等待系统语音引擎就绪":provider==="mimo"?"在更多设置中填写 MiMo 密钥后即可使用。":provider==="zonos3"&&!zonosWebGpuAvailable()?"当前设备不支持 WebGPU，无法使用 ZONOS3-Mini。":model?"在更多设置中下载该模型后即可使用。":"正在读取朗读方式…"}</p>}
    </div>
  </Sheet>;
}

type Definition = { def:string };
type Meaning = { definitions: Definition[]; pinyin?: string; bopomofo?: string };
type English = { phonetic?: string; phonetics?: {text?:string}[]; meanings:{definitions:{definition:string}[]}[] };
async function dictionary(term: string) {
  if (/^[a-z][a-z' -]*$/i.test(term)) {
    const entries = await invoke<English[]>("lookup_word",{word:term});
    return entries.slice(0,3).map(e => [e.phonetic || e.phonetics?.find(p => p.text)?.text,
      ...e.meanings.flatMap(m => m.definitions.slice(0,2).map(d => d.definition))].filter(Boolean).join("\n")).join("\n\n");
  }
  const { Converter } = await import("opencc-js/cn2t");
  const word = Converter({from:"cn",to:"tw"})(term);
  const {heteronyms} = await invoke<{heteronyms:Meaning[]}>("lookup_word",{word});
  return heteronyms.map(h => [h.pinyin || h.bopomofo,...h.definitions.map(d => d.def)].join("\n")).join("\n\n");
}
function Lookup({term, close}: Close & {term:string}) {
  const [result,setResult] = useState("查询中…");
  useEffect(() => {
    const fail = "未查到释义，请检查网络或缩短选词。";
    void dictionary(term).then(text => setResult(text || fail)).catch(() => setResult(fail));
  },[term]);
  return <Sheet open title={term} description={/^[a-z]/i.test(term) ? "Free Dictionary API" : "萌典 · 教育部《重編國語辭典修訂本》"} onClose={close}>
    <div className="whitespace-pre-line break-words text-sm leading-7">{result}</div>
  </Sheet>;
}

export function ReaderTools({article}:{article: RefObject<HTMLDivElement | null>}) {
  const [text,select] = useState("");
  const [anchor, setAnchor] = useState<{centerX:number; top:number; bottom:number} | null>(null);
  const [place, setPlace] = useState<{left:number; top:number} | null>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const [word,edit] = useState("");
  const [term,lookup] = useState("");
  useEffect(() => {
    function read() {
      const sel = window.getSelection();
      const root = article.current;
      const value = sel && root?.contains(sel.anchorNode) && root.contains(sel.focusNode) ? sel.toString().trim() : "";
      select(value);
      if (!value || !sel || sel.rangeCount === 0) { setAnchor(null); return; }
      const range = sel.getRangeAt(0);
      const rects = Array.from(range.getClientRects()).filter(r =>
        r.width > 1 && r.height > 1 && r.bottom > 0 && r.top < window.innerHeight && r.right > 0 && r.left < window.innerWidth);
      if (!rects.length) { setAnchor(null); return; }
      const top = Math.min(...rects.map(r => r.top));
      const bottom = Math.max(...rects.map(r => r.bottom));
      // 多行选区取第一行（或当前可见的第一行）的左右边界作为工具条的水平中心。
      const first = rects[0];
      const line = rects.filter(r => Math.abs(r.top - first.top) < Math.max(4, first.height / 2));
      const centerX = (Math.min(...line.map(r => r.left)) + Math.max(...line.map(r => r.right))) / 2;
      setAnchor({centerX, top, bottom});
    }
    document.addEventListener("selectionchange",read);
    const onScroll = () => { if (window.getSelection()?.toString().trim()) read(); };
    document.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onScroll);
    window.visualViewport?.addEventListener("scroll", onScroll);
    window.visualViewport?.addEventListener("resize", onScroll);
    return () => {
      document.removeEventListener("selectionchange",read);
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onScroll);
      window.visualViewport?.removeEventListener("scroll", onScroll);
      window.visualViewport?.removeEventListener("resize", onScroll);
    };
  },[article]);
  useLayoutEffect(() => {
    const bar = barRef.current;
    if (!text || !anchor || !bar) { setPlace(null); return; }
    const margin = 10, gap = 14;
    const topMargin = Math.max(margin, statusBarHeightCss() + 8);
    const w = bar.offsetWidth, h = bar.offsetHeight;
    const left = Math.max(margin, Math.min(anchor.centerX - w / 2, window.innerWidth - w - margin));
    let top = anchor.top - h - gap;
    if (top < topMargin) top = anchor.bottom + gap;
    top = Math.max(topMargin, Math.min(top, window.innerHeight - h - margin));
    setPlace({left, top});
  }, [text, anchor]);
  function clear() { window.getSelection()?.removeAllRanges(); select(""); setAnchor(null); setPlace(null); }
  return <>
    {text && <div ref={barRef} onMouseDown={e => e.preventDefault()} onPointerDown={e => e.preventDefault()} style={{left: place?.left ?? 0, top: place?.top ?? 0, visibility: place ? "visible" : "hidden"}} className="fixed z-50 flex w-max max-w-[calc(100vw-20px)] items-center gap-3 whitespace-nowrap rounded-full border border-[var(--ux-line)] bg-[var(--ux-surface)] px-3.5 py-2.5 text-[13px] font-medium text-[var(--ux-ink)] shadow-[var(--ux-shadow-float)]">
      <button onClick={() => void copyText(text).then(() => {clear(); toast.success("已复制");}).catch(() => toast.error("复制失败"))}>复制</button>
      <button onClick={() => {if (text.length > 40) return toast.info("请选择较短的字词"); lookup(text); clear();}}>在线查词</button>
      <button onClick={() => {edit(text); clear();}}>加入纠错列表</button>
      <button onClick={clear} aria-label="取消选择">×</button>
    </div>}
    {term && <Lookup term={term} close={() => lookup("")}/>}
    {word && <ReadingRules initialWord={word} onClose={() => edit("")}/>}
  </>;
}
