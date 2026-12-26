import { useEffect, useMemo, useRef, useState } from "react";
import { Check, FileUp, Loader2, Trash2, X } from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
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
  { value: "serif" as const, label: "宋体", hint: "默认，正文最好读", stack: builtinStacks.serif },
  { value: "sans" as const, label: "黑体", hint: "清晰利落", stack: builtinStacks.sans },
  { value: "kai" as const, label: "楷体", hint: "偏手写感", stack: builtinStacks.kai },
];

export function FontPickerDialog({
  open,
  settings,
  themeClass,
  onClose,
  onApply,
  onFontsChange,
}: {
  open: boolean;
  settings: AppSettings;
  themeClass: string;
  onClose: () => void;
  onApply: (fontFamily: AppSettings["fontFamily"]) => void;
  onFontsChange: (fonts: CustomFont[]) => Promise<void> | void;
}) {
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  const [, setFontPreviewTick] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const fonts = useMemo(() => settings.customFonts ?? [], [settings.customFonts]);

  // 打开字体库时预加载所有已导入字体，供列表里的「书」字预览使用
  useEffect(() => {
    if (!open || fonts.length === 0) return;
    let alive = true;
    void Promise.all(fonts.map((f) => loadCustomFont(f))).then(async () => {
      for (const font of fonts) { if (!alive) return; await rememberTitle(font); }
      if (alive) setFontPreviewTick((n) => n + 1);
    });
    return () => {
      alive = false;
    };
  }, [open, fonts]);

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

  return (
    <div className="fixed inset-0 z-[70] flex items-end justify-center sm:items-center">
      <button
        type="button"
        aria-label="关闭字体选择"
        onClick={onClose}
        className="absolute inset-0 bg-black/45 backdrop-blur-[2px]"
      />
      <div
        className={`${themeClass} relative flex max-h-[86vh] w-full max-w-[520px] flex-col overflow-hidden rounded-t-3xl border border-[var(--rd-line)] bg-[var(--rd-bg)] text-[var(--rd-ink)] shadow-2xl sm:rounded-3xl`}
      >
        <div className="flex items-center justify-between gap-3 border-b border-[var(--rd-line)] px-5 py-4">
          <div>
            <p className="text-sm font-semibold">字体库</p>
            <p className="mt-0.5 text-[11px] text-[var(--rd-muted)]">
              内置、系统及导入字体，选中即应用
            </p>
          </div>
          <button
            type="button"
            aria-label="关闭"
            onClick={onClose}
            className="grid h-9 w-9 place-items-center rounded-xl border border-[var(--rd-line)] transition-colors hover:border-[var(--rd-accent)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="scroll-area flex-1 overflow-y-auto px-5 py-4">
          <p className="mb-2 text-[11px] font-semibold tracking-wide text-[var(--rd-muted)]">
            默认字体
          </p>
          <div className="space-y-2">
            {builtinOptions.map((opt) => {
              const active = settings.fontFamily === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => onApply(opt.value)}
                  className={`flex w-full items-center gap-3 rounded-2xl border px-3.5 py-3 text-left transition-all ${
                    active
                      ? "border-[var(--rd-accent)] bg-[rgb(var(--rd-accent-rgb)_/_0.12)]"
                      : "border-[var(--rd-line)] hover:border-[var(--rd-accent)]"
                  }`}
                >
                  <span
                    className="grid h-10 w-10 shrink-0 place-items-center rounded-xl border border-[var(--rd-line)] text-lg"
                    style={{ fontFamily: opt.stack }}
                  >
                    书
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-medium">{opt.label}</span>
                    <span className="block text-[11px] text-[var(--rd-muted)]">{opt.hint}</span>
                  </span>
                  {active && <Check className="h-4 w-4 shrink-0 text-[var(--rd-accent)]" />}
                </button>
              );
            })}
          </div>

          <SystemFonts current={settings.fontFamily} onApply={onApply}/>
          <p className="mb-2 mt-5 text-[11px] font-semibold tracking-wide text-[var(--rd-muted)]">
            自定义字体（{fonts.length}）
          </p>
          {fonts.length === 0 ? (
            <p className="rounded-2xl border border-dashed border-[var(--rd-line)] px-3.5 py-4 text-[12px] leading-relaxed text-[var(--rd-muted)]">
              还没有导入字体。点下方「选择字体文件」，从本地挑一个 ttf / otf / ttc / woff / woff2
              文件，导入后会永久保存在应用数据目录里。
            </p>
          ) : (
            <div className="space-y-2">
              {fonts.map((font) => {
                const active = settings.fontFamily === `custom:${font.id}`;
                return (
                  <div
                    key={font.id}
                    className={`flex items-center gap-3 rounded-2xl border px-3.5 py-3 transition-all ${
                      active
                        ? "border-[var(--rd-accent)] bg-[rgb(var(--rd-accent-rgb)_/_0.12)]"
                        : "border-[var(--rd-line)]"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => onApply(`custom:${font.id}`)}
                      className="flex min-w-0 flex-1 items-center gap-3 text-left"
                    >
                      <span
                        className="grid h-10 w-10 shrink-0 place-items-center rounded-xl border border-[var(--rd-line)] text-lg"
                        style={{ fontFamily: `"${customFamily(font.id)}", serif` }}
                      >
                        书
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium">{fontTitle(font)}</span>
                        <span className="block truncate text-[11px] text-[var(--rd-muted)]">
                          {active ? "使用中" : "点击应用"}
                        </span>
                      </span>
                      {active && <Check className="h-4 w-4 shrink-0 text-[var(--rd-accent)]" />}
                    </button>
                    <button
                      type="button"
                      aria-label={`删除字体 ${fontTitle(font)}`}
                      disabled={busy}
                      onClick={() => void handleDelete(font)}
                      className="grid h-9 w-9 shrink-0 place-items-center rounded-xl border border-[var(--rd-line)] text-[var(--ux-danger)] transition-colors hover:border-[rgb(var(--ux-danger-rgb)_/_0.6)] disabled:opacity-50"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="border-t border-[var(--rd-line)] px-5 py-4">
          <input
            ref={inputRef}
            type="file"
            accept=".ttf,.otf,.ttc,.woff,.woff2,font/ttf,font/otf,font/collection,font/woff,font/woff2"
            className="hidden"
            onChange={(e) => void handlePick(e.target.files?.[0])}
          />
          <button
            type="button"
            disabled={busy}
            onClick={() => inputRef.current?.click()}
            className="flex w-full items-center justify-center gap-2 rounded-2xl bg-[var(--rd-accent)] py-3 text-sm font-semibold text-[var(--ux-on-accent)] transition-opacity disabled:opacity-60"
          >
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileUp className="h-4 w-4" />}
            {busy ? (progress > 0 ? `正在导入 ${progress}%` : "正在导入…") : "选择字体文件"}
          </button>
          <p className="mt-2 text-center text-[11px] text-[var(--rd-muted)]">
            字体文件会复制到应用数据目录，卸载重装前一直有效
          </p>
        </div>
      </div>
    </div>
  );
}
type SystemFont = {id:string;name:string;chinese:boolean};
function SystemFonts({current,onApply}:{current:AppSettings["fontFamily"];onApply:(family:AppSettings["fontFamily"])=>void}) {
  const [expanded,toggle]=useState(current.startsWith("system:"));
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
    if(!expanded || list) return;
    let active=true;
    void invoke<SystemFont[]>("list_system_fonts").then(fonts=>{
      if(!active) return;
      setList(fonts);
      showAll(!fonts.some(f=>f.chinese) || fonts.some(f=>!f.chinese && current==="system:"+f.id));
    }).catch(()=>{if(active) {setList([]);toast.error("读取系统字体失败");}});
    return ()=>{active=false;};
  },[expanded,list,current]);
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
  return <section className="mt-4 border-y border-[var(--rd-line)] py-2">
    <button className="flex w-full items-center justify-between py-2 text-sm font-medium" aria-expanded={expanded} onClick={()=>toggle(!expanded)}>
      系统字体<span className="text-xs text-[var(--rd-muted)]">{list ? chinese+" 款支持中文" : "查看本机字体"} {expanded?"▴":"▾"}</span>
    </button>
    {expanded && (!list ? <p className="py-3 text-xs">正在读取字体名称…</p> : !list.length ?
      <p className="py-3 text-xs text-[var(--rd-muted)]">系统没有开放可用字体，可从下方导入字体文件。</p> :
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
