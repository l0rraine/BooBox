import type { AppSettings } from "@/lib/types";

export type ResolvedTheme = "light" | "dark";
export type ReaderThemeClass = "reader-paper" | "reader-sepia" | "reader-green" | "reader-night";

const LIGHT_CLASSES: Record<AppSettings["readerTheme"], ReaderThemeClass> = {
  paper: "reader-paper",
  sepia: "reader-sepia",
  green: "reader-green",
};

/** 把旧数据或旧备份里的纸色收敛到可选的三档；旧的 night 一律视作日间。 */
export function normalizeReaderPaperTheme(
  readerTheme: string | null | undefined,
): AppSettings["readerTheme"] {
  return readerTheme === "sepia" || readerTheme === "green" ? readerTheme : "paper";
}

/**
 * 阅读器实际使用的配色。
 *
 * 夜间不再是可选的阅读纸色：是否深色只跟应用外观模式走，外观为深色时直接套用
 * 原有的 reader-night 配色；浅色外观下才使用保存的纸色。旧数据或旧备份里的
 * "night" 等无效纸色在浅色外观下一律回落到日间，不会意外变回深色。
 */
export function resolveReaderThemeClass(
  readerTheme: AppSettings["readerTheme"] | string | null | undefined,
  appTheme: ResolvedTheme,
): ReaderThemeClass {
  if (appTheme === "dark") return "reader-night";
  return LIGHT_CLASSES[normalizeReaderPaperTheme(readerTheme)];
}
