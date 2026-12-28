export type LineBox = { top: number; bottom: number };

// 一行可能含多个字体或双向文本片段。合并垂直范围相交的片段后才判断整行是否可见。
export function mergeLineBoxes(rects: LineBox[]) {
  const lines: LineBox[] = [];
  for (const { top, bottom } of rects.sort((a, b) => a.top - b.top)) {
    if (bottom <= top) continue;
    const last = lines.at(-1);
    if (!last || top >= last.bottom) {
      lines.push({ top, bottom });
    } else if (last.bottom - top > Math.min(last.bottom - last.top, bottom - top) / 2) {
      last.bottom = Math.max(last.bottom, bottom);
    } else {
      // 紧凑行距下相邻行的字体框可能轻微重叠，不能把整段误判成一行。
      last.bottom = (last.bottom + top) / 2;
      lines.push({ top: last.bottom, bottom });
    }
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
export function measureReaderLines(article: HTMLElement, body?: HTMLElement | null): LineBox[] {
  const origin = article.getBoundingClientRect().top;
  const range = document.createRange();
  const rects: LineBox[] = [];
  let glyphHeight = 0;
  for (const block of article.querySelectorAll("h1, p, footer button")) {
    range.selectNodeContents(block);
    for (const rect of range.getClientRects()) {
      if (!rect.width || !rect.height) continue;
      if (block.tagName === "P") glyphHeight = Math.max(glyphHeight, rect.height);
      rects.push({
        top: Math.max(0, rect.top - origin - 1),
        bottom: rect.bottom - origin + 1,
      });
    }
  }
  // 有些中文字体的字框高于紧凑行距。只在重叠时补足字框及描边留白。
  if (body && glyphHeight > parseFloat(getComputedStyle(body).lineHeight)) {
    body.style.lineHeight = `${Math.ceil(glyphHeight) + 2}px`;
    return measureReaderLines(article);
  }
  return mergeLineBoxes(rects);
}
