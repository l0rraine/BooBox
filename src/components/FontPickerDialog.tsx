import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Download, FileUp, Loader2, Trash2, X } from "lucide-react";
import { Channel, invoke } from "@tauri-apps/api/core";
import type { AppSettings, CustomFont } from "@/lib/types";
import {
  builtinStacks,
  customFamily,
  customFontError,
  fontFileExts,
  isCustomFamily,
  loadCustomFont, rememberTitle, readTitle, fontTitle,
} from "@/lib/customFonts";
import { toast } from "@/store/toast";
import { registerBackInterceptor } from "@/lib/backNavigation";

/** 每次经 IPC 传给 Rust 的字体分片大小（原始字节）。512KB → base64 约 683KB，真机 WebView 稳定。 */
const FONT_CHUNK_BYTES = 512 * 1024;

function randomToken(): string {
  const buf = new Uint8Array(12);
  crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
}

function readBlobSliceAsBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result;
      if (typeof result !== "string") {
        reject(new Error("读取字体文件失败"));
        return;
      }
      resolve(result.includes(",") ? result.slice(result.indexOf(",") + 1) : result);
    };
    reader.onerror = () => reject(new Error("读取字体文件失败"));
    reader.readAsDataURL(blob);
  });
}

const builtinOptions = [
  { value: "serif", label: "宋体" },
  { value: "sans", label: "黑体" },
  { value: "kai", label: "楷体" },
] as const;

type OnlineFont = { slug: string; nameZh: string };

function OnlineName({ font }: { font: OnlineFont }) {
  const [loaded, setLoaded] = useState(false);
  const [name, ...suffix] = font.nameZh.split(" ");
  return <span className="flex min-w-0 items-center gap-2">
    <img alt="" referrerPolicy="no-referrer" className={loaded ? "h-[21px] max-w-[45vw]" : "hidden"}
      style={{ filter: "var(--font-preview-filter, none)" }}
      src={`https://fonts.1jia.life/previews/${font.slug}.svg`}
      onLoad={() => setLoaded(true)} onError={() => setLoaded(false)} />
    {!loaded && <span>{name}</span>}
    {!!suffix.length && <span className="truncate text-xs text-[var(--rd-muted)]">{suffix.join(" ")}</span>}
  </span>;
}

export function FontPickerDialog({
  panelRef,
  open,
  settings,
  themeClass,
  onClose,
  onApply,
  onFontsChange,
}: {
  panelRef: (el: HTMLDivElement | null) => void;
  open: boolean;
  settings: AppSettings;
  themeClass: string;
  onClose: () => void;
  onApply: (fontFamily: AppSettings["fontFamily"]) => void;
  onFontsChange: (fonts: CustomFont[]) => Promise<void> | void;
}) {
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  const [tab, setTab] = useState<"我的" | "系统" | "在线">("我的");
  const [catalog, setCatalog] = useState<OnlineFont[] | null>(null);
  const [pending, setPending] = useState("");
  const session = useRef(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const fonts = useMemo(() => settings.customFonts ?? [], [settings.customFonts]);

  useEffect(() => {
    if (!open) { setTab("我的"); return; }
    return () => { session.current++; };
  }, [open]);

  useEffect(() => {
    if (!open || tab !== "在线" || catalog) return;
    let alive = true;
    void invoke<OnlineFont[]>("list_online_fonts").then(list => {
      if (alive) setCatalog(list);
    }).catch(() => { if (alive) setCatalog([]); });
    return () => { alive = false; };
  }, [open, tab, catalog]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, onClose]);

  useEffect(() => {
    if (!open) return;
    return registerBackInterceptor(() => {
      onClose();
      return true;
    });
  }, [open, onClose]);

  if (!open) return null;

  const selectFont = async (key: string, local?: CustomFont) => {
    if (busy) return;
    const current = session.current;
    setPending(key);
    setBusy(true);
    setProgress(0);
    try {
      let saved = local;
      if (!saved) {
        const progress = new Channel<number>();
        progress.onmessage = setProgress;
        saved = await invoke<CustomFont>("download_online_font", { slug: key, progress });
        setProgress(100);
      }
      const ok = await loadCustomFont(saved);
      if (!ok) {
        if (!fonts.some(font => font.id === saved.id)) {
          await invoke("delete_custom_font", { id: saved.id }).catch(() => undefined);
        }
        throw new Error(customFontError(saved.id) || "字体无法加载");
      }
      if (!local) {
        await rememberTitle(saved, saved.name);
        await onFontsChange([saved, ...fonts.filter(font => font.id !== saved.id)]);
      }
      if (session.current === current) onApply(`custom:${saved.id}`);
    } catch (e) {
      toast.error(local ? "字体无法加载" : "下载字体失败", e instanceof Error ? e.message : String(e));
    } finally {
      setPending("");
      setBusy(false);
      setProgress(0);
    }
  };

  const handlePick = async (file: File | undefined) => {
    if (!file) return;
    const dot = file.name.lastIndexOf(".");
    const ext = dot >= 0 ? file.name.slice(dot + 1).toLowerCase() : "";
    // 没有扩展名的文件也放行，交给 Rust 按文件头魔数判断是不是字体；有扩展名但不是字体格式的直接拦下
    if (ext && !(fontFileExts as readonly string[]).includes(ext)) {
      toast.error("不支持的字体格式", "请选择 ttf / otf / ttc / woff / woff2 文件");
      return;
    }
    if (file.size < 512) {
      toast.error("字体文件为空或已损坏", "换一个字体文件试试");
      return;
    }
    if (file.size > 60 * 1024 * 1024) {
      toast.error("字体文件过大", "上限 60MB");
      return;
    }
    setBusy(true);
    setProgress(0);
    const token = randomToken();
    try {
      const chunks = Math.max(1, Math.ceil(file.size / FONT_CHUNK_BYTES));
      for (let i = 0; i < chunks; i += 1) {
        const slice = file.slice(i * FONT_CHUNK_BYTES, Math.min(file.size, (i + 1) * FONT_CHUNK_BYTES));
        const part = await readBlobSliceAsBase64(slice);
        await invoke("custom_font_import_chunk", { token, index: i, dataBase64: part });
        setProgress(Math.round(((i + 1) / chunks) * 90));
      }
      const name = await readTitle(await file.arrayBuffer()) || "自定义字体";
      const saved = await invoke<CustomFont>("custom_font_import_finish", {
        token,
        name,
        ext: ext || "ttf",
      });
      setProgress(95);
      const ok = await loadCustomFont(saved);
      await rememberTitle(saved, name);
      const nextFonts = [saved, ...fonts.filter((f) => f.id !== saved.id)];
      await onFontsChange(nextFonts);
      if (!ok) {
        const isTtc = saved.path.toLowerCase().endsWith(".ttc");
        const detail = isTtc
          ? "这是字体集合（TTC），暂时无法直接加载，请换单个 ttf / otf 字体文件"
          : `加载失败：${customFontError(saved.id) || "文件可能已损坏"}`;
        toast.error("字体无法加载", detail);
        return;
      }
      onApply(`custom:${saved.id}`);
      toast.success("已添加字体", saved.name);
    } catch (e) {
      void invoke("custom_font_import_cancel", { token }).catch(() => undefined);
      const msg = e instanceof Error ? e.message : typeof e === "string" ? e : JSON.stringify(e);
      toast.error("添加字体失败", msg);
    } finally {
      setBusy(false);
      setProgress(0);
      if (inputRef.current) inputRef.current.value = "";
    }
  };

  const handleDelete = async (font: CustomFont) => {
    setBusy(true);
    try {
      await invoke("delete_custom_font", { id: font.id });
      const nextFonts = fonts.filter((f) => f.id !== font.id);
      await onFontsChange(nextFonts);
      if (isCustomFamily(settings.fontFamily) && settings.fontFamily === `custom:${font.id}`) {
        onApply("serif");
      }
      toast.info("已删除字体", fontTitle(font));
    } catch (e) {
      toast.error("删除失败", e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const importing = busy && !pending && !!inputRef.current?.files?.length;

  return (
    <div className="fixed inset-0 z-[70] flex items-end justify-center">
      <button type="button" aria-label="关闭字体选择" onClick={onClose} className="absolute inset-0" />
      <div ref={panelRef} role="dialog" aria-label="字体库" aria-modal="true"
        className={`${themeClass} reader-typeset relative`} style={{ maxHeight: "72dvh" }}>
        <header className="flex min-h-12 shrink-0 items-center gap-3">
          <h2 className="text-base font-semibold">字体库</h2>
          <input ref={inputRef} type="file" className="hidden"
            accept=".ttf,.otf,.ttc,.woff,.woff2,font/ttf,font/otf,font/collection,font/woff,font/woff2"
            onChange={e => void handlePick(e.target.files?.[0])} />
          <button type="button" onClick={() => inputRef.current?.click()} disabled={busy}
            className="ml-auto flex h-11 items-center gap-1.5 text-[13px] text-[var(--rd-accent)]">
            {importing ? <><Loader2 size={16} className="animate-spin"/>{progress}%</> : <><FileUp size={16}/>导入</>}
          </button>
          <button type="button" aria-label="关闭" onClick={onClose} className="grid h-11 w-8 place-items-center">
            <X size={18}/>
          </button>
        </header>
        <div className="type-options shrink-0" role="group" aria-label="默认字体">
          {builtinOptions.map(({ value, label }) => (
            <button key={value} type="button" disabled={busy} aria-pressed={settings.fontFamily === value}
              style={{fontFamily: builtinStacks[value]}} onClick={() => onApply(value)}>{label}</button>
          ))}
        </div>
        <div role="group" aria-label="字体来源" className="mt-2 flex shrink-0 gap-6 border-b border-[var(--rd-line)]">
          {(["我的", "系统", "在线"] as const).map(name => (
            <button type="button" key={name} disabled={busy} aria-pressed={name === tab} onClick={() => setTab(name)}
              className="flex h-11 items-center gap-1 text-sm text-[var(--rd-muted)] aria-pressed:font-semibold aria-pressed:text-[var(--rd-accent)] aria-pressed:shadow-[inset_0_-2px_currentColor]">
              {name}{name === "我的" && fonts.length > 0 && <span className="text-xs">{fonts.length}</span>}
            </button>
          ))}
        </div>
        <div key={tab} className="min-h-0 overflow-y-auto overscroll-contain">
          {tab === "在线" && (!catalog ? (
            <div role="status" aria-label="读取在线字体" className="grid h-28 place-items-center">
              <Loader2 size={20} className="animate-spin"/>
            </div>
          ) : !catalog.length ? (
            <button className="h-24 w-full text-sm text-[var(--rd-accent)]" type="button"
              onClick={() => setCatalog(null)}>字体清单加载失败，点击重试</button>
          ) : catalog.map(font => {
            const saved = fonts.find(f => f.sourceSlug === font.slug);
            const active = saved && settings.fontFamily === `custom:${saved.id}`;
            return (
              <button key={font.slug} type="button" disabled={busy} aria-pressed={!!active}
                aria-label={`${saved ? "选用" : "下载并选用"}${font.nameZh}`}
                className="flex h-12 w-full items-center justify-between gap-2 border-b border-[var(--rd-line)] text-sm last:border-0"
                onClick={() => void selectFont(font.slug, saved)}>
                <OnlineName font={font}/>
                <span className="flex shrink-0 items-center gap-1.5 text-xs text-[var(--rd-accent)]">
                  {pending === font.slug ? <><Loader2 className="animate-spin" size={15}/>{progress === 100 || saved ? "加载中" : progress ? `${progress}%` : "下载中"}</>
                    : active ? <Check size={18}/> : saved ? "选用" : <Download size={17}/>}
                </span>
              </button>
            );
          }))}
          {tab === "我的" && (!fonts.length ? (
            <p className="py-8 text-center text-sm text-[var(--rd-muted)]">暂无本地字体</p>
          ) : fonts.map(font => (
            <div key={font.id} className="flex h-12 items-center gap-2 border-b border-[var(--rd-line)] last:border-0">
              <button type="button" disabled={busy} onClick={() => void selectFont(font.id, font)}
                aria-pressed={settings.fontFamily === `custom:${font.id}`}
                className="flex h-full min-w-0 flex-1 items-center justify-between gap-2 text-sm aria-pressed:text-[var(--rd-accent)]">
                <span className="truncate" style={{ fontFamily: `"${customFamily(font.id)}", serif` }}>{fontTitle(font)}</span>
                {pending === font.id ? <Loader2 className="animate-spin" size={16}/> :
                  settings.fontFamily === `custom:${font.id}` && <Check className="shrink-0" size={18}/>}
              </button>
              <button type="button" aria-label={`删除字体 ${fontTitle(font)}`} disabled={busy}
                onClick={() => void handleDelete(font)} className="grid h-11 w-10 place-items-center text-[var(--rd-muted)]">
                <Trash2 size={16}/>
              </button>
            </div>
          )))}
          {tab === "系统" && <SystemFonts current={settings.fontFamily} onApply={onApply}/>}
        </div>
      </div>
    </div>
  );
}
type SystemFont = {id:string;name:string;chinese:boolean};
function SystemFonts({current,onApply}:{current:AppSettings["fontFamily"];onApply:(family:AppSettings["fontFamily"])=>void}) {
  const [list,setList]=useState<SystemFont[]|null>(null);
  const [query,search]=useState("");
  const [all,showAll]=useState(false);
  const [loading,setLoading]=useState("");
  const [limit,show]=useState(24);
  const alive=useRef(false);
  const selection=useRef(current);
  selection.current=current;
  useEffect(()=>{
    alive.current=true;
    return ()=>{alive.current=false;};
  },[]);
  useEffect(()=>{
    if(list) return;
    let active=true;
    void invoke<SystemFont[]>("list_system_fonts").then(fonts=>{
      if(!active) return;
      setList(fonts);
      showAll(!fonts.some(f=>f.chinese) || fonts.some(f=>!f.chinese && current==="system:"+f.id));
    }).catch(()=>{if(active) {setList([]);toast.error("读取系统字体失败");}});
    return ()=>{active=false;};
  },[list,current]);
  async function apply(font:SystemFont) {
    setLoading(font.id);
    const ok=await loadCustomFont(font);
    if (!alive.current) return;
    setLoading("");
    if (selection.current!==current) return;
    if (!ok) {toast.error("此字体无法用于阅读",customFontError(font.id));return;}
    localStorage.setItem("font-title:"+font.id,font.name);
    onApply(`system:${font.id}`);
  }
  const chinese=list?.filter(f=>f.chinese).length ?? 0;
  const matches=(list ?? []).filter(f=>(all||f.chinese) && f.name.toLowerCase().includes(query.trim().toLowerCase()));
  return <section className="py-2">
    {(!list ? <p className="py-3 text-xs">正在读取字体…</p> : !list.length ?
      <p className="py-3 text-xs text-[var(--rd-muted)]">暂无可用系统字体</p> :
      <div className="space-y-3 py-2">
        <div className="flex items-center gap-2 text-xs">
          {["中文 "+chinese,"全部 "+list.length].map((label,i)=><button key={i} aria-pressed={all===!!i}
            className="shrink-0 rounded-full px-3 py-2 aria-pressed:bg-[var(--rd-bg-2)] aria-pressed:text-[var(--rd-accent)]"
            onClick={()=>{showAll(!!i);show(24);}}>{label}</button>)}
          <input placeholder="搜索字体" aria-label="搜索系统字体" className="min-w-0 flex-1 rounded-full bg-[var(--rd-surface)] px-3 py-2" value={query} onChange={e=>{search(e.target.value);show(24);}}/>
        </div>
        <div className="flex flex-wrap gap-2">
          {matches.slice(0,limit).map(f=><button key={f.id} disabled={!!loading} aria-pressed={current==="system:"+f.id}
            className="max-w-full break-all rounded-xl border border-[var(--rd-line)] px-3 py-2 text-[13px] aria-pressed:border-[var(--rd-accent)] aria-pressed:text-[var(--rd-accent)]"
            onClick={()=>void apply(f)}>{loading===f.id?"加载中…":f.name}</button>)}
          {!matches.length && <p className="text-xs text-[var(--rd-muted)]">未找到字体，可切换到全部查找。</p>}
        </div>
        {matches.length>limit && <button className="w-full py-2 text-xs text-[var(--rd-accent)]" onClick={()=>show(limit+24)}>显示更多 · 还有 {matches.length-limit} 款</button>}
      </div>)}
  </section>;
}
