import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { Brain, ChevronRight, Download, Loader2, Volume2 } from "lucide-react";
import { buildSpeakItems, createTtsPlayer, type TtsConfig, type TtsPlayerLike } from "@/lib/tts";
import { Switch } from "./ui/controls";
import { correctionMode, noteInstalled, prepareReading, preferredMode, readingModeFor, semanticEnabled, semanticInstalled, setReadingMode, setSemanticEnabled, usesList, usesSemantic, type ReadingPlan } from "@/lib/readingPolicy";
import { cn } from "@/lib/utils";
import { toast } from "@/store/toast";
import { ReadingRules } from "./ReadingRules";
import { Sheet } from "./ui/sheet";
import lacLicense from "../../src-tauri/src/tts/g2pw/lac/LICENSE?raw";
import license from "../../src-tauri/src/tts/g2pw/LICENSE?raw";

export const sampleText = "长街尽头，雨停了。她提着灯，朝渡口轻声问：“你还记得回家的路吗？”重重暮色里，忽然传来一声——“娘，我回来了！”她笑了。手里的灯没有晃，满河的星光却碎了。";
const action = "inline-flex min-h-10 items-center justify-center gap-1 text-[13px] font-medium text-[var(--ux-accent)] disabled:opacity-50";
const secondary = "text-xs leading-relaxed text-[var(--ux-ink-2)]";
/** 音素组（U+E000 IPA U+E001）在界面里显示成 [IPA]。 */
const displayReading = (text: string) => text.replace(/\uE000/g, "[").replace(/\uE001/g, "]");

let installing: string | undefined;
function reportProgress(value?: string) {
  installing = value;
  window.dispatchEvent(new Event("boobox-g2pw-progress"));
}

export function SemanticEngine() {
  const [enabled, setEnabled] = useState(semanticEnabled);
  const [installed, setInstalled] = useState(semanticInstalled);
  const [progress, setProgress] = useState(installing);
  const [dialog, setDialog] = useState<"remove"|"license">();

  useEffect(() => {
    let active = true;
    const check = () => void invoke<boolean>("g2pw_installed").then(ok => {
      if (!active) return;
      noteInstalled(ok);
      setInstalled(ok);
      setEnabled(semanticEnabled());
    }).catch(() => {});
    const onProgress = () => {
      setProgress(installing);
      if (!installing) check();
    };
    window.addEventListener("boobox-g2pw-progress", onProgress);
    check();
    const listener = listen<number>("g2pw-progress", ({payload}) => {
      if (active && installing) reportProgress(payload >= 100 ? "正在校验…" : "正在下载 " + payload + "%");
    }).catch(() => undefined);
    return () => {
      active = false;
      window.removeEventListener("boobox-g2pw-progress", onProgress);
      void listener.then(off => off?.());
    };
  }, []);

  async function install(pick: boolean) {
    try {
      const source = pick ? await open({multiple:false, title:"选择 g2pw.int8.onnx"}) : null;
      if (pick && !source) return;
      reportProgress(pick ? "正在校验…" : "正在连接…");
      await invoke("g2pw_install", { source });
      setInstalled(true);
      noteInstalled(true);
      toast.success("语义模型已就绪");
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
      await invoke("g2pw_remove");
      setInstalled(false);
      noteInstalled(false);
      toast.success("已移除语义模型");
    } catch (e) {
      toast.error("移除失败", String(e));
    } finally {
      reportProgress();
    }
  }

  return <>
    <section className="paper-card px-5 py-3.5">
      <div className="flex items-center gap-3">
        <span className="grid size-8 shrink-0 place-items-center rounded-[9px] bg-[var(--ux-surface-2)]"><Brain size={16}/></span>
        <div className="min-w-0 flex-1">
          <h3 className="text-[14.5px] font-medium">语义引擎</h3>
          <p className="mt-0.5 text-[11px] text-[var(--ux-ink-3)]">
            {enabled && installed ? "g2pW 已就绪，前往各引擎设置测试" : "在本机分析上下文，所有引擎共用"}
          </p>
        </div>
        <Switch aria-label="语义引擎" checked={enabled} disabled={!!progress}
          onCheckedChange={value => { setSemanticEnabled(value); setEnabled(value); }}/>
      </div>
      {enabled && <div className="mt-3 rounded-xl bg-[var(--ux-surface-2)] px-3 py-1">
        <div className="flex flex-wrap items-center justify-between gap-x-2">
          <button type="button" className={action} onClick={()=>setDialog("license")}>g2pW INT8 · 159 MB <ChevronRight size={13}/></button>
          {progress ? <span role="status" className={action}><Loader2 size={14} className="animate-spin"/>{progress}</span> :
           installed ? <button type="button" className={action} onClick={()=>setDialog("remove")}>移除模型</button> : null}
        </div>
        {!installed && !progress && <>
          <p className={secondary}>下载约 159 MB。可直接导入 g2pw.int8.onnx。</p>
          <div className="flex gap-6">
            <button className={action} onClick={()=>void install(false)}><Download size={14}/>下载模型</button>
            <button className={action} onClick={()=>void install(true)}>导入本地模型</button>
          </div>
        </>}
      </div>}
    </section>
    <Sheet open={dialog==="license"} title="语义引擎与分词模型" onClose={()=>setDialog(undefined)}>
      <p className={secondary}>g2pW（Interspeech 2022，Apache-2.0）· bert-base-chinese 底座。模型为社区动态 INT8 量化版（159 MB），使用配套多音字表、注音转拼音与简繁字典。文本分析在本机完成。</p>
      <p className={cn(secondary,"mt-2")}>智能纠错使用百度 LAC 轻量版（Apache-2.0），已转换为 ONNX。分词和词性标注在本机完成。</p>
      <details className="mt-3 text-xs"><summary>g2pW 许可</summary><pre className="whitespace-pre-wrap">{license}</pre></details>
      <details className="mt-3 text-xs"><summary>百度 LAC 许可</summary><pre className="whitespace-pre-wrap">{lacLicense}</pre></details>
    </Sheet>
    <Sheet open={dialog==="remove"} title="移除语义模型？" onClose={()=>setDialog(undefined)}>
      <p className={secondary}>将释放约 159 MB。所有引擎将暂停语义纠错，多音字列表保持不变。</p>
      <div className="flex justify-end gap-6">
        <button className={action} onClick={()=>setDialog(undefined)}>取消</button>
        <button className={cn(action,"text-[var(--ux-danger)]")} onClick={()=>void remove()}>移除模型</button>
      </div>
    </Sheet>
  </>;
}

export function ReadingAssist({ cfg, label, previewHint, stopAudition }: {
  cfg: TtsConfig;
  label: string;
  previewHint: string;
  stopAudition: () => void;
}) {
  const { provider } = cfg;
  const [revision, refresh] = useState(0);
  const [preview, setPreview] = useState(false);
  const [word, edit] = useState("");
  const [sample, setSample] = useState(sampleText);
  const [plan, setPlan] = useState<ReadingPlan>();
  const [playing, setPlaying] = useState<"before"|"after">();
  const player = useRef<TtsPlayerLike | null>(null);
  const text = sample.trim();
  const ready = semanticEnabled() && semanticInstalled();
  const mode = preferredMode(provider);
  const list = usesList(mode);
  const semantic = usesSemantic(mode);
  const online = provider === "mimo";

  useEffect(() => {
    const sync = () => refresh(n => n + 1);
    window.addEventListener("boobox-readings", sync);
    return () => {
      window.removeEventListener("boobox-readings", sync);
      player.current?.stop();
    };
  }, []);

  function change(nextList: boolean, nextSemantic: boolean) {
    stopAudition();
    setReadingMode(provider, correctionMode(nextList, nextSemantic));
    if (online && ((!list && nextList) || (!semantic && nextSemantic))) {
      toast.info("在线纠错可能让朗读效果变差", "建议对比原文试听。");
    }
  }

  function stop() {
    player.current?.stop();
    player.current = null;
    setPlaying(undefined);
  }

  useEffect(() => {
    if (!preview || !ready || !semantic) return;
    stop();
    setPlan(undefined);
    if (!text) return;
    let active = true;
    const id = window.setTimeout(() => {
      void prepareReading(text, {provider, readingMode:readingModeFor(provider)}).then(result => {
        if (active) setPlan(result);
      }).catch(e => { if (active) toast.error("分析失败", String(e)); });
    }, 220);
    return () => { active = false; window.clearTimeout(id); };
  }, [sample, preview, ready, semantic, mode, provider, revision]);

  function audition(which: "before"|"after") {
    stop();
    if (which === playing) return;
    const items = buildSpeakItems([which === "before" ? text : plan?.text ?? ""]);
    if (!items.length) { toast.info("没有可朗读的文字"); return; }
    const p = createTtsPlayer({...cfg, readingMode:"raw"});
    player.current = p;
    setPlaying(which);
    p.onEnd = () => { if (player.current === p) stop(); };
    p.onError = error => {
      if (player.current === p) { stop(); toast.error("试听失败", error); }
    };
    p.start(items);
  }

  const boundaries = new Set(plan?.hints.filter(h=>h.boundary>0).map(h=>h.offset));
  let cursor = 0;
  const chars = Array.from(text, ch => {
    const offset = cursor;
    cursor += ch.length;
    return {ch, offset, end:boundaries.has(offset) || !/\p{Script=Han}/u.test(ch)};
  });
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
    <h4 className="mb-2 px-1 text-xs font-semibold text-[var(--ux-ink-2)]">纠错设置</h4>
    <section className="paper-card mb-4 divide-y divide-[var(--ux-line)] px-4">
      <div className="flex items-center justify-between gap-3 py-3.5">
        <div><p className="text-sm font-medium">列表纠错</p>
          <p className={secondary}>{provider.startsWith("hojo") || provider === "zonos3" ? "匹配内置多音字列表与词组词典，自动转成注音" : "用内置列表与词组词典的同音字替换原词"}</p>
        </div>
        <Switch aria-label="列表纠错" checked={list} onCheckedChange={value=>change(value,semantic)}/>
      </div>
      <div className="flex items-center justify-between gap-3 py-3.5">
        <div><p className="text-sm font-medium">语义纠错</p>
          <p className={secondary}>{!semanticEnabled() ? "请先在通用设置打开语义引擎" : !ready ? "请先在通用设置安装 g2pW" :
            list ? "优先保留自定义读音，结合分词、词性和上下文纠正读音" : "仅用 g2pW 根据上下文判断读音"}</p>
        </div>
        <Switch aria-label="语义纠错" checked={ready && semantic} disabled={!ready} onCheckedChange={value=>change(list,value)}/>
      </div>
      {online && (list || (ready && semantic)) && <p className="py-3 text-xs leading-relaxed text-[var(--ux-warn)]">
        MiMo 会自行判断读音，额外纠错可能让朗读效果变差。
      </p>}
      {ready && semantic && <button className={cn(action,"w-full justify-between")} onClick={()=>{stopAudition();setPreview(true);}}>
        语义测试 <ChevronRight size={16}/>
      </button>}
    </section>
    <Sheet open={preview && ready && semantic} title={label + " · 语义测试"} description={list ? "结合列表、词典、LAC 分词与 g2pW 预测" : "仅使用 g2pW 语义纠错"}
      onClose={()=>{if(!word){stop(); setPreview(false);}}}>
      <textarea aria-label="测试原文" rows={4} maxLength={120}
        className="w-full resize-none rounded-xl bg-[var(--ux-surface-2)] p-3 text-[15px] leading-relaxed"
        value={sample} onChange={e=>{setPlan(undefined);setSample(e.target.value);}} />
      {plan && <>
        {plan.warning && <p className="my-2 text-xs text-[var(--ux-danger)]">{plan.warning}</p>}
        <p className={cn(secondary,"mt-3")}>{boundaries.size ? "斜线表示预测停顿，点字加入纠错列表" : "点字加入纠错列表"}</p>
        <div className="mt-1 flex flex-wrap">
          {chars.map(({ch,offset,end},i)=><button key={offset} disabled={!ch.trim()} className={cn(action,"min-w-6 text-base")}
            onClick={()=>editAt(offset,ch)}>{ch}{end && /\p{L}/u.test(chars[i+1]?.ch ?? "") &&
              <span aria-hidden className="px-1 text-[var(--ux-ink-3)]">/</span>}</button>)}
        </div>
        <p className={cn(secondary,"mt-3")}>合成输入</p>
        <p className="mt-1 break-words text-sm leading-6">{displayReading(plan.text)}</p>
        {plan.decisions.map((d,i)=><button key={i} className={cn(action,"flex w-full justify-between gap-2 text-left")}
          onClick={()=>editAt(d.offset,d.word)}>
          <span className="min-w-0 break-words">{d.word} → {d.value ? displayReading(d.value) : "跳过朗读"}
            {d.reason && <span className={cn(secondary,"mt-1 block")}>{d.reason}</span>}
          </span><span className={cn(secondary,"shrink-0")}>{d.source} ›</span>
        </button>)}
      </>}
      {previewHint ? <p className={secondary}>{previewHint}</p> : provider==="mimo" &&
        <p className={secondary}>试听会把对应文本发送给 MiMo，并使用你的 API 额度。</p>}
      <div className="mt-3 flex gap-2">
        {(["before","after"] as const).map(which=><button key={which} disabled={!!previewHint || (which === "before" ? !text : !plan)}
          onClick={()=>audition(which)} className={cn(action,"flex-1 rounded-xl bg-[var(--ux-accent-soft)]")}>
          <Volume2 size={15}/>{playing===which ? "停止" : which==="before"?"原文试听":"纠错后试听"}
        </button>)}
      </div>
    </Sheet>
    {word && <ReadingRules initialWord={word} onClose={()=>edit("")}/>}
  </>;
}
