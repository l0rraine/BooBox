import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { ChevronRight, Download, Loader2, Volume2 } from "lucide-react";
import { createTtsPlayer, type TtsConfig, type TtsPlayerLike } from "@/lib/tts";
import { noteInstalled, prepareReading, readingModeFor, setReadingMode, type AutoMode, type ReadingPlan } from "@/lib/readingPolicy";
import { cn } from "@/lib/utils";
import { toast } from "@/store/toast";
import { ReadingRules } from "./ReadingRules";
import { Sheet } from "./ui/sheet";
import license from "../../src-tauri/src/tts/wetts/LICENSE?raw";

const modes: Record<AutoMode, string> = { off:"关闭", dictionary:"词典纠音", smart:"智能纠音" };
const action = "inline-flex min-h-10 items-center justify-center gap-1 text-[13px] font-medium text-[var(--ux-accent)] disabled:opacity-50";
const secondary = "text-xs leading-relaxed text-[var(--ux-ink-2)]";

let installing: string | undefined;
function reportProgress(value?: string) {
  installing = value;
  window.dispatchEvent(new Event("boobox-wetts-progress"));
}

export function ReadingAssist({ cfg, label, previewHint, stopAudition }: {
  cfg: TtsConfig;
  label: string;
  previewHint: string;
  stopAudition: () => void;
}) {
  const { provider } = cfg;
  const [mode, select] = useState(() => readingModeFor(provider));
  const [installed, setInstalled] = useState(false);
  const [progress, setProgress] = useState(installing);
  const [dialog, setDialog] = useState<"preview"|"remove"|"license">();
  const [revision, refresh] = useState(0);
  const [word, edit] = useState("");
  const [sample, setSample] = useState("他推开门，看见三小只正趴在窗台上晒太阳。");
  const [plan, setPlan] = useState<ReadingPlan>();
  const [playing, setPlaying] = useState<"before"|"after">();
  const player = useRef<TtsPlayerLike | null>(null);
  const text = sample.trim();

  useEffect(() => {
    let active = true;
    const sync = () => {
      select(readingModeFor(provider));
      refresh(n => n + 1);
    };
    const onProgress = () => {
      setProgress(installing);
      if (!installing) void invoke<boolean>("wetts_installed").then(setInstalled).catch(() => {});
    };
    window.addEventListener("boobox-wetts-progress", onProgress);
    window.addEventListener("boobox-readings", sync);
    void invoke<boolean>("wetts_installed").then(ok => {
      if (active) { setInstalled(ok); noteInstalled(ok); }
    }).catch(() => {});
    const listener = listen<number>("wetts-progress", ({payload}) => {
      if (active && installing) reportProgress(payload >= 100 ? "正在转换并校验…" : "正在下载 " + payload + "%");
    }).catch(() => undefined);
    return () => {
      active = false;
      window.removeEventListener("boobox-wetts-progress", onProgress);
      window.removeEventListener("boobox-readings", sync);
      void listener.then(off => off?.());
      player.current?.stop();
    };
  }, [provider]);

  function stop() {
    player.current?.stop();
    player.current = null;
    setPlaying(undefined);
  }

  useEffect(() => {
    if (dialog !== "preview") return;
    stop();
    setPlan(undefined);
    if (!text) return;
    let active = true;
    const id = window.setTimeout(() => {
      void prepareReading(text, {provider, readingMode:mode}).then(result => {
        if (active) setPlan(result);
      }).catch(e => { if (active) toast.error("分析失败", String(e)); });
    }, 220);
    return () => { active = false; window.clearTimeout(id); };
  }, [sample, dialog, mode, provider, revision]);

  async function install(pick: boolean) {
    try {
      const source = pick ? await open({multiple:false, title:"选择 wetts-q8.onnx"}) : null;
      if (pick && !source) return;
      reportProgress(pick ? "正在校验…" : "正在连接…");
      await invoke("wetts_install", { source });
      setInstalled(true);
      noteInstalled(true);
      toast.success("智能纠音模型已就绪");
    } catch (e) {
      toast.error("安装失败", String(e));
    } finally {
      reportProgress();
    }
  }

  async function remove() {
    setDialog(undefined);
    try {
      reportProgress("正在移除…");
      await invoke("wetts_remove");
      setInstalled(false);
      noteInstalled(false);
      toast.success("已移除智能纠音模型");
    } catch (e) {
      toast.error("移除失败", String(e));
    } finally {
      reportProgress();
    }
  }

  function audition(which: "before"|"after") {
    stop();
    if (!plan || which === playing) return;
    const p = createTtsPlayer({...cfg, readingMode:"raw"});
    player.current = p;
    setPlaying(which);
    p.onEnd = () => { if (player.current === p) stop(); };
    p.onError = error => {
      if (player.current === p) { stop(); toast.error("试听失败", error); }
    };
    p.start([{para:0, text:which === "before" ? text : plan.text}]);
  }

  const boundaries = new Set(plan?.hints.filter(h=>h.boundary>0).map(h=>h.offset));
  let cursor = 0;
  const chars = Array.from(text, ch => {
    const offset = cursor;
    cursor += ch.length;
    return {ch, offset, end:boundaries.has(offset) || !/\p{Script=Han}/u.test(ch)};
  });
  const grouped = chars.map(({ch,end},i) =>
    ch + (end && /\p{L}/u.test(chars[i+1]?.ch ?? "") ? " / " : "")).join("");
  function editAt(offset: number, fallback: string) {
    stop();
    const i = chars.findIndex(c => c.offset === offset);
    if (i < 0 || !boundaries.size || fallback.length !== 1) return edit(fallback);
    let start = i, end = i;
    while (start > 0 && !chars[start-1].end) start--;
    while (end + 1 < chars.length && !chars[end].end && /\p{Script=Han}/u.test(chars[end+1].ch)) end++;
    edit(end - start < 6 ? chars.slice(start, end+1).map(c=>c.ch).join("") : fallback);
  }
  return <>
    <section className="paper-card px-5 pt-4 pb-1">
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-[15px] font-semibold">读音与语义</h3>
        <span className={secondary}>{label}</span>
      </div>
      <div className="my-3 flex rounded-xl bg-[var(--ux-surface-2)] p-1">
        {(Object.keys(modes) as AutoMode[]).map(id =>
          <button key={id} type="button" aria-pressed={mode===id}
            onClick={() => {stopAudition(); setReadingMode(provider,id);}}
            className={cn("min-h-9 flex-1 rounded-[9px] text-[13px] font-medium",
              mode===id ? "bg-[var(--ux-surface)] text-[var(--ux-accent)] shadow-sm" : "text-[var(--ux-ink-2)]")}>
            {modes[id]}
          </button>)}
      </div>
      <p className={secondary}>{mode==="off" ? "仅应用你添加或修改过的规则。" :
        mode==="dictionary" ? "使用完整内置词典。手动修改的同名规则优先。" :
        installed ? (provider.startsWith("hojo") ? "根据上下文为多音字注音，手动纠音优先。" : "在本机分析上下文，少量读音用同音字提示。手动纠音优先。") :
        "未安装模型，暂用手动纠音和精选词典。"}</p>
      {(mode==="smart" || installed || progress) && <div className="mt-3 rounded-xl bg-[var(--ux-surface-2)] px-3 pt-2">
        <div className="flex flex-wrap items-center justify-between gap-x-2">
          <button type="button" className={action} onClick={()=>setDialog("license")}>WeTTS INT8 · 108 MB <ChevronRight size={13}/></button>
          {progress ? <span role="status" className={action}><Loader2 size={14} className="animate-spin"/>{progress}</span> :
           installed ? <button type="button" className={action} onClick={()=>setDialog("remove")}>已安装 · 移除</button> : null}
        </div>
        {!installed && !progress && <>
          <p className={secondary}>所有引擎共用。下载约 412 MB，转换时请预留 550 MB。也可导入已转换的 wetts-q8.onnx。</p>
          <div className="flex gap-6">
            <button className={action} onClick={()=>void install(false)}><Download size={14}/>下载并转换</button>
            <button className={action} onClick={()=>void install(true)}>导入本地模型</button>
          </div>
        </>}
      </div>}
      <button className={cn(action,"mt-1 w-full justify-between")} onClick={()=>{stopAudition();setDialog("preview");}}>
        测试读音与分组 <ChevronRight size={16}/>
      </button>
    </section>
    <Sheet open={dialog==="license"} title="WeTTS 智能纠音" onClose={()=>setDialog(undefined)}>
      <p className={secondary}>WeNet · wetts_pretrained_models / Baker BERT。栖页将原始 ONNX 模型量化为 INT8，使用配套词表和发音词典。文本分析在本机完成。</p>
      <pre className="mt-3 whitespace-pre-wrap text-xs">{license}</pre>
    </Sheet>
    <Sheet open={dialog==="remove"} title="移除智能纠音模型？" onClose={()=>setDialog(undefined)}>
      <p className={secondary}>将释放约 108 MB。所有引擎的智能纠音会回退到手动规则和精选词典，已保存的规则保持不变。</p>
      <div className="flex justify-end gap-6">
        <button className={action} onClick={()=>setDialog(undefined)}>取消</button>
        <button className={cn(action,"text-[var(--ux-danger)]")} onClick={()=>void remove()}>移除模型</button>
      </div>
    </Sheet>
    <Sheet open={dialog==="preview"} title="读音测试" description={label+" · "+modes[mode]}
      onClose={()=>{if(!word){stop(); setDialog(undefined);}}}>
      <textarea aria-label="测试原文" rows={3} maxLength={120}
        className="w-full resize-none rounded-xl bg-[var(--ux-surface-2)] p-3 text-[15px] leading-relaxed"
        value={sample} onChange={e=>{setPlan(undefined);setSample(e.target.value);}} />
      {plan && <>
        {plan.warning && <p className="my-2 text-xs text-[var(--ux-danger)]">{plan.warning}</p>}
        {!!plan.hints.length && <div className="mt-3">
          <p className={secondary}>预测分组 · 斜线仅供参考</p>
          <p className="mt-1 text-sm leading-7">{grouped}</p>
        </div>}
        <p className={cn(secondary,"mt-3")}>合成输入</p>
        <p className="mt-1 break-words text-sm leading-6">{plan.text}</p>
        <p className={cn(secondary,"mt-3")}>点击字词可添加手动纠音</p>
        <div className="flex flex-wrap">
          {chars.map(({ch,offset})=><button key={offset} disabled={!ch.trim()} className={cn(action,"min-w-7 text-base")}
            onClick={()=>editAt(offset,ch)}>{ch}</button>)}
        </div>
        {plan.decisions.map((d,i)=><button key={i} className={cn(action,"flex w-full justify-between gap-2 text-left")}
          onClick={()=>editAt(d.offset,d.word)}>
          <span>{d.word} → {d.value}</span><span className={secondary}>{d.source} ›</span>
        </button>)}
      </>}
      {previewHint ? <p className={secondary}>{previewHint}</p> : provider==="mimo" &&
        <p className={secondary}>试听会把对应文本发送给 MiMo，并使用你的 API 额度。</p>}
      <div className="mt-3 flex gap-2">
        {(["before","after"] as const).map(which=><button key={which} disabled={!plan || !!previewHint}
          onClick={()=>audition(which)} className={cn(action,"flex-1 rounded-xl bg-[var(--ux-accent-soft)]")}>
          <Volume2 size={15}/>{playing===which ? "停止" : which==="before"?"原文试听":"纠音后试听"}
        </button>)}
      </div>
    </Sheet>
    {word && <ReadingRules initialWord={word} preferHojo={provider.startsWith("hojo")} onClose={()=>edit("")}/>}
  </>;
}
