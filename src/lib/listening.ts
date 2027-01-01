import type { SpeakItem } from "./tts";
import type { Book, Chapter } from "./types";

export type SleepTimer = { until: number } | { chapters: number } | null;

export function voiceLabel(provider: string, value?: string) {
  if (provider === "system") return "系统默认";
  if (!value || value === "mimo_default") return "默认音色";
  if (provider === "zonos3") {
    if (value === "meilin") return "梅琳 · 中文女声";
    if (value === "haoran") return "浩然 · 中文男声";
    return value;
  }
  const match = /^hojo_zh_([fm])_0*(\d+)$/i.exec(value);
  return match ? (match[1].toLowerCase() === "f" ? "中文女声 " : "中文男声 ") + match[2] : value;
}

// Range 与正文容器使用同一个坐标系，翻页动画的平移量会相互抵消。
export function cuePage(left: number, stride: number, columns: number) {
  if (stride <= 0 || columns <= 0) return 0;
  return Math.max(0, Math.floor((left + 1) / (stride * columns)) * columns);
}
export function afterChapter(timer: SleepTimer): SleepTimer {
  return timer && "chapters" in timer ? timer.chapters > 1 ? { chapters: timer.chapters - 1 } : null : timer;
}

// Offset is measured in UTF-16, like the DOM Range offsets and buildSpeakItems.
export function sentenceAt(items: SpeakItem[], para: number, offset = 0) {
  return items.findIndex(it => it.para > para ||
    (it.para === para && (it.offset ?? 0) + it.text.length > offset));
}

export function listeningTimeline(items: SpeakItem[]) {
  let total = 0;
  const starts = items.map(it => {
    const start = total;
    total += it.text.length;
    return start;
  });
  return { starts, total };
}

export function sentenceAtPercent(starts: number[], total: number, percent: number) {
  const target = total * percent / 100;
  const next = starts.findIndex(start => start > target);
  return next < 0 ? starts.length - 1 : Math.max(0, next - 1);
}

type Bookmark = { source: string; url: string; title: string; para: number; offset: number };
const key = (id: string) => "reader.listen.v1." + id;

export function saveListening(book: Book, chapter: Chapter, item: SpeakItem) {
  try {
    const mark: Bookmark = { source: book.sourceId, url: chapter.url, title: chapter.title,
      para: item.para, offset: item.offset ?? 0 };
    localStorage.setItem(key(book.id), JSON.stringify(mark));
  } catch { /* Storage unavailable: keep playing. */ }
}

export function loadListening(book: Book, chapters: Chapter[]) {
  try {
    const mark: Bookmark = JSON.parse(localStorage.getItem(key(book.id)) ?? "null");
    if (!mark || mark.source !== book.sourceId || !mark.url ||
        !Number.isInteger(mark.para) || mark.para < 0 || !Number.isInteger(mark.offset) || mark.offset < 0) return;
    const index = chapters.findIndex(c => c.url === mark.url && c.title === mark.title);
    if (index >= 0) return { index, para: mark.para, offset: mark.offset };
  } catch { /* Malformed local bookmark. */ }
}

export function clearListening(id: string) {
  try { localStorage.removeItem(key(id)); } catch { /* optional */ }
}
