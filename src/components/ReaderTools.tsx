import { useState, useEffect, type RefObject } from "react";
import { useNavigate } from "react-router-dom";
import { invoke } from "@tauri-apps/api/core";
import { Sheet } from "./ui/sheet";
import { SpeechSpeed, SpeechPitch } from "./SpeechControls";
import { ReadingRules } from "./ReadingRules";
import { copyText } from "@/lib/copyText";
import { useAppStore } from "@/store/app";
import { toast } from "@/store/toast";
import { ttsInfo, type TtsModelInfo } from "@/lib/tts";
import { openSystemTtsSettings, systemTtsAvailable, waitSystemTtsInfo, type SystemTtsInfo } from "@/lib/systemTts";

const actions = ["下一页","上一页","菜单","上一章","下一章","目录","朗读","朗读设置","排版","无操作"];
const defaults = Array.from({length:9}, (_,i) => i === 4 ? "菜单" : "下一页");
const key = "reader.tapGrid.v1";
export function useTapGrid() {
  const [grid, setGrid] = useState<string[]>(() => {
    try {
      const value = JSON.parse(localStorage.getItem(key) ?? "null");
      if (Array.isArray(value) && value.length === 9 && value.includes("菜单") && value.every(v => actions.includes(v))) return value;
    } catch { /* 使用默认热区 */ }
    return defaults;
  });
  return [grid, (next: string[]) => { localStorage.setItem(key, JSON.stringify(next)); setGrid(next); }] as const;
}

const primary = "rounded-xl px-4 py-2.5 text-sm bg-[var(--ux-accent)] text-white disabled:opacity-40";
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

export function VoicePicker({close, start}:Close & {start:()=>void}) {
  const navigate = useNavigate();
  const s = useAppStore(x => x.settings);
  const [models, setModels] = useState<TtsModelInfo[]>([]);
  const [sys, setSys] = useState<SystemTtsInfo | null>(null);
  const [provider, choose] = useState(s.ttsProvider || (systemTtsAvailable() ? "system" : "hojo40"));
  const [voice, change] = useState(s.ttsVoice || "");
  const [pitch,setPitch] = useState(s.ttsPitch ?? 1);
  const [speed, adjust] = useState(s.ttsSpeed ?? 1);
  useEffect(() => {
    void ttsInfo().then(info => setModels(info.models)).catch(() => toast.error("无法读取朗读方式"));
    if (systemTtsAvailable()) void waitSystemTtsInfo(10000).then(setSys).catch(() => {});
  }, []);
  const model = models.find(m => m.id === provider);
  const available = provider === "system" ? sys?.ready : provider === "mimo" ? s.ttsMimoKey?.trim() : model?.installed;
  const voices = provider === "system" ? [] :
    (model?.voices ?? []).map(v => [v, v === "mimo_default" ? "默认音色" : v]);
  const selected = voices.find(([v]) => v === voice)?.[0] ?? voices[0]?.[0] ?? "";
  async function apply() {
    try {
      await useAppStore.getState().persistSettings({ttsProvider:provider,ttsVoice:selected,ttsSpeed:speed,ttsPitch:pitch,ttsVoices:{...s.ttsVoices,[provider]:selected}});
      close(); start();
    } catch { toast.error("保存朗读设置失败"); }
  }
  return <Sheet open title="朗读设置" onClose={close}>
    <div className="space-y-3 text-sm">
      <select aria-label="朗读方式" className={field} value={provider} onChange={e => {choose(e.target.value); change(s.ttsVoices?.[e.target.value] ?? "");}}>
        {models.map(m => <option value={m.id} key={m.id}>{m.name}</option>)}
        {systemTtsAvailable() && <option value="system">系统朗读</option>}
      </select>
      {provider === "system" ? <>
        <SpeechPitch value={pitch} onChange={setPitch}/>
        <button onClick={()=>{if (!openSystemTtsSettings()) toast.error("请在系统设置中搜索文字转语音")}}>更多 · 系统语音设置 ›</button>
      </> : <select aria-label="发音人" className={field} value={selected} onChange={e => change(e.target.value)}>
        {!voices.length && <option value="">默认发音人</option>}
        {voices.map(([id,label]) => <option key={id} value={id}>{label}</option>)}
      </select>}
      <SpeechSpeed provider={provider} value={speed} onChange={adjust}/>
      {!available && <p className="text-xs opacity-70">当前方式尚未就绪，可到更多设置检查语音引擎、模型或密钥。</p>}
      <div className="flex justify-between"><button onClick={() => {close(); navigate("/settings/tts");}}>更多设置 ›</button>
        <button className={primary} disabled={!available} onClick={apply}>从当前页朗读</button></div>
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
    <div className="select-text whitespace-pre-line break-words text-sm leading-7">{result}</div>
  </Sheet>;
}

export function ReaderTools({article}:{article: RefObject<HTMLDivElement | null>}) {
  const [text,select] = useState("");
  const [word,edit] = useState("");
  const [term,lookup] = useState("");
  useEffect(() => {
    function read() {
      const sel = window.getSelection();
      select(sel && article.current?.contains(sel.anchorNode) && article.current.contains(sel.focusNode) ? sel.toString().trim() : "");
    }
    document.addEventListener("selectionchange",read);
    return () => document.removeEventListener("selectionchange",read);
  },[article]);
  function clear() { window.getSelection()?.removeAllRanges(); select(""); }
  return <>
    {text && <div onMouseDown={e => e.preventDefault()} className="fixed inset-x-0 bottom-[12%] z-50 mx-auto flex w-fit max-w-full gap-4 rounded-2xl bg-[var(--ux-surface)] px-4 py-3 text-sm text-[var(--ux-ink)] shadow-lg">
      <button onClick={() => void copyText(text).then(() => {clear(); toast.success("已复制");}).catch(() => toast.error("复制失败"))}>复制</button>
      <button onClick={() => {if (text.length > 40) return toast.info("请选择较短的字词"); lookup(text); clear();}}>在线查词</button>
      <button onClick={() => {edit(text); clear();}}>添加到多音字</button>
      <button onClick={clear} aria-label="取消选择">×</button>
    </div>}
    {term && <Lookup term={term} close={() => lookup("")}/>}
    {word && <ReadingRules initialWord={word} onClose={() => edit("")}/>}
  </>;
}
