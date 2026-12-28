export type LineBox = { top: number; bottom: number };

// 一行可能含多个字体或双向文本片段。合并垂直范围相交的片段后才判断整行是否可见。
export function mergeLineBoxes(rects: LineBox[]) {
  const lines: LineBox[] = [];
  for (const { top, bottom } of rects.sort((a, b) => a.top - b.top)) {
    if (bottom <= top) continue;
    const last = lines.at(-1);
    if (last && top < last.bottom) last.bottom = Math.max(last.bottom, bottom);
    else lines.push({ top, bottom });
  }
  return lines;
}

function crossing(lines: LineBox[], y: number) {
  let lo = 0, hi = lines.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (lines[mid].bottom <= y) lo = mid + 1;
    else hi = mid;
  }
  return lo < lines.length && lines[lo].top < y ? lines[lo] : undefined;
}

export function lineInsets(lines: LineBox[], y: number, height: number) {
  const first = crossing(lines, y);
  const last = crossing(lines, y + height);
  return {
    top: first ? first.bottom - y : 0,
    bottom: last ? y + height - last.top : 0,
  };
}

/** 只在排版变化时读取字形矩形。滚动时按两条视口边界二分查找，不逐行读 DOM。 */
export function measureReaderLines(viewport: HTMLElement, article: HTMLElement) {
  const origin = viewport.getBoundingClientRect().top - viewport.scrollTop;
  const range = document.createRange();
  const rects: LineBox[] = [];
  for (const block of article.querySelectorAll("h1, p, footer button")) {
    range.selectNodeContents(block);
    for (const rect of range.getClientRects()) {
      if (rect.width && rect.height) rects.push({ top: rect.top - origin, bottom: rect.bottom - origin });
    }
  }
  return mergeLineBoxes(rects);
}
