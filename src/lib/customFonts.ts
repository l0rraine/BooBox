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

function base64ToBytes(b64: string): Uint8Array {
  const clean = b64.includes(",") ? b64.slice(b64.indexOf(",") + 1) : b64;
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

/** 把字体注册进 document.fonts，成功后返回 true（同一 id 只加载一次） */
export function loadCustomFont(font: CustomFont): Promise<boolean> {
  if (loaded.has(font.id)) return Promise.resolve(true);
  const existing = pending.get(font.id);
  if (existing) return existing;
  const task = (async () => {
    try {
      const b64 = await invoke<string>("read_custom_font", { id: font.id });
      const bytes = base64ToBytes(b64);
      const face = new FontFace(customFamily(font.id), bytes.buffer as ArrayBuffer);
      await face.load();
      document.fonts.add(face);
      loaded.add(font.id);
      return true;
    } catch {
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

export function fontLabel(
  fontFamily: AppSettings["fontFamily"],
  customFonts: CustomFont[] | undefined,
): string {
  if (isCustomFamily(fontFamily)) {
    const id = customFontIdOf(fontFamily);
    return customFonts?.find((f) => f.id === id)?.name ?? "自定义";
  }
  return fontFamily === "sans" ? "黑体" : fontFamily === "kai" ? "楷体" : "宋体";
}