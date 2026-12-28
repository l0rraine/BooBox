import { invoke } from "@tauri-apps/api/core";
import type { AppSettings, CustomFont } from "@/lib/types";

/** 内置字体栈，与 index.css 里的变量保持一致 */
export const builtinStacks = {
  serif: 'var(--font-reading-serif)',
  sans: 'var(--font-reading-sans)',
  kai: 'var(--font-reading-kai)',
} as const;

export const fontFileExts = ["ttf", "otf", "ttc", "woff", "woff2"] as const;

/** FontFace 里注册的家族名，前缀避免与系统字体重名 */
export const customFamily = (id: string) => `bbfont-${id}`;

const loaded = new Set<string>();
const pending = new Map<string, Promise<boolean>>();
const loadErrors = new Map<string, string>();

/** 每次从 Rust 读取的字体分片（原始字节）：512KB → base64 约 683KB，真机 IPC 稳定 */
const FONT_READ_CHUNK = 512 * 1024;
const FONT_MAX_BYTES = 64 * 1024 * 1024;

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * 分片读取字体二进制并拼成完整 ArrayBuffer。
 * 之前用 `convertFileSrc(id, "bbfont")` + 自定义协议在模拟器可用，但部分真机
 * WebView 会拦截该 URL 请求导致 FontFace 加载失败；分片 IPC + 二进制 FontFace
 * 完全不经过网络栈，双端行为一致。
 */
async function readFontBytes(id: string): Promise<ArrayBuffer> {
  const parts: Uint8Array[] = [];
  let total = 0;
  let offset = 0;
  for (;;) {
    const chunk = await invoke<string>("custom_font_read_chunk", {
      id,
      offset,
      len: FONT_READ_CHUNK,
    });
    if (!chunk) break;
    const bytes = base64ToBytes(chunk);
    if (bytes.length === 0) break;
    parts.push(bytes);
    total += bytes.length;
    offset += bytes.length;
    if (total > FONT_MAX_BYTES) throw new Error("字体文件过大（上限 64MB）");
    if (bytes.length < FONT_READ_CHUNK) break;
  }
  if (total === 0) throw new Error("字体文件为空，请重新导入");
  const out = new Uint8Array(total);
  let pos = 0;
  for (const part of parts) {
    out.set(part, pos);
    pos += part.length;
  }
  return out.buffer;
}

/** 最近一次加载失败的原因（按字体 id），给界面 toast 用 */
export function customFontError(id: string): string {
  return loadErrors.get(id) ?? "";
}

export function isCustomFontLoaded(id: string): boolean {
  return loaded.has(id);
}

/** 把字体注册进 document.fonts，成功后返回 true（同一 id 只加载一次） */
export function loadCustomFont(font: Pick<CustomFont, "id">): Promise<boolean> {
  if (loaded.has(font.id)) return Promise.resolve(true);
  const existing = pending.get(font.id);
  if (existing) return existing;
  const task = (async () => {
    try {
      const buffer = await readFontBytes(font.id);
      const face = new FontFace(customFamily(font.id), buffer);
      await face.load();
      document.fonts.add(face);
      loaded.add(font.id);
      loadErrors.delete(font.id);
      return true;
    } catch (e) {
      loadErrors.set(font.id, e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      pending.delete(font.id);
    }
  })();
  pending.set(font.id, task);
  return task;
}

/** 批量加载设置里所有自定义字体（启动时调用，失败的静默跳过） */
export async function loadAllCustomFonts(fonts: CustomFont[] | undefined): Promise<string[]> {
  if (!fonts?.length) return [];
  const results = await Promise.all(
    fonts.map(async (f) => ((await loadCustomFont(f)) ? f.id : "")),
  );
  return results.filter(Boolean);
}

export function isCustomFamily(value: AppSettings["fontFamily"]): value is `custom:${string}` {
  return typeof value === "string" && value.startsWith("custom:");
}

export function customFontIdOf(value: AppSettings["fontFamily"]): string {
  if (value?.startsWith("system:sys-")) return value.slice("system:".length);
  return isCustomFamily(value) ? value.slice("custom:".length) : "";
}

/**
 * 当前设置对应的 CSS font-family。
 * 自定义字体优先，尾部保留内置同族栈做兜底（字体缺字时不会掉成默认无衬线）。
 */
export function cssFamilyOf(
  fontFamily: AppSettings["fontFamily"],
  customFonts: CustomFont[] | undefined,
  fallback: keyof typeof builtinStacks = "serif",
): string {
  if (fontFamily?.startsWith("system:sys-")) return `"${customFamily(customFontIdOf(fontFamily))}", ${builtinStacks[fallback]}`;
  if (isCustomFamily(fontFamily)) {
    const id = customFontIdOf(fontFamily);
    const exists = (customFonts ?? []).some((f) => f.id === id);
    if (exists) return `"${customFamily(id)}", ${builtinStacks[fallback]}`;
    return builtinStacks[fallback];
  }
  if (fontFamily === "serif" || fontFamily === "sans" || fontFamily === "kai") {
    return builtinStacks[fontFamily];
  }
  return builtinStacks[fallback];
}

export function fontTitle(font: CustomFont) {
  return localStorage.getItem("font-title:"+font.id) || font.name || "自定义字体";
}

export async function readTitle(bytes:ArrayBuffer) {
  try {
    const {create} = await import("fontkit");
    const data = create(new Uint8Array(bytes));
    const face = "fonts" in data ? data.fonts[0] : data;
    const records = (face as unknown as {name?:{records?:Record<string,Record<string,string>>}}).name?.records;
    return (records?.fullName?.zh || records?.fontFamily?.zh || face.fullName || face.familyName || "").trim().slice(0,40);
  } catch { return ""; }
}

export async function rememberTitle(font:CustomFont, title?:string) {
  const key = "font-title:"+font.id;
  if (!title && localStorage.getItem(key)) return;
  try {
    localStorage.setItem(key, title || (font.sourceSlug && font.name) || await readTitle(await readFontBytes(font.id)) || font.name || "自定义字体");
  } catch { /* 字体不可用时保留原有标签 */ }
}

export function systemFontLabel(id:string) {
  return localStorage.getItem("font-title:"+id) || "系统字体";
}

export function fontLabel(
  fontFamily: AppSettings["fontFamily"],
  customFonts: CustomFont[] | undefined,
): string {
  if (fontFamily?.startsWith("system:sys-")) return systemFontLabel(customFontIdOf(fontFamily));
  if (isCustomFamily(fontFamily)) {
    const id = customFontIdOf(fontFamily);
    const font = customFonts?.find((f) => f.id === id);
    return font ? fontTitle(font) : "自定义";
  }
  return fontFamily === "sans" ? "黑体" : fontFamily === "kai" ? "楷体" : "宋体";
}
