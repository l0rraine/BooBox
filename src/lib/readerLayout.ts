import type { AppSettings } from "./types";

type Spacing = Pick<AppSettings, "lineHeight" | "paragraphGap" | "letterSpacing" |
  "pageMarginTop" | "pageMarginBottom" | "pageMarginLeft" | "pageMarginRight">;

/** 预设只调整疏密，保留字体、字号、纸色和翻页偏好。 */
export const layoutPresets: { label: string; spacing: Spacing }[] = [
  { label: "紧凑", spacing: {
    lineHeight: 1.4, paragraphGap: 0.3, letterSpacing: 0.03,
    pageMarginTop: 14, pageMarginBottom: 10, pageMarginLeft: 8, pageMarginRight: 8,
  } },
  { label: "标准", spacing: {
    lineHeight: 1.6, paragraphGap: 0.6, letterSpacing: 0.1,
    pageMarginTop: 24, pageMarginBottom: 16, pageMarginLeft: 12, pageMarginRight: 12,
  } },
  { label: "舒展", spacing: {
    lineHeight: 1.9, paragraphGap: 0.9, letterSpacing: 0.12,
    pageMarginTop: 36, pageMarginBottom: 30, pageMarginLeft: 24, pageMarginRight: 24,
  } },
];

export function selectedLayout(settings: Spacing) {
  return layoutPresets.find(({spacing}) =>
    (Object.keys(spacing) as (keyof Spacing)[]).every(key => settings[key] === spacing[key])
  )?.label;
}
