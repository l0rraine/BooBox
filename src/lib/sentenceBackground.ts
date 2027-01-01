/** 色块和正文共用平移层。跨栏句子保留每行的实际坐标，翻页时无需重新测量。 */
export function paintSentenceBackground(host: HTMLElement, range: Range) {
  const origin = host.getBoundingClientRect();
  const blocks: HTMLElement[] = [];
  for (const rect of Array.from(range.getClientRects())) {
    if (rect.width <= 0 || rect.height <= 0) continue;
    const block = host.ownerDocument.createElement("div");
    Object.assign(block.style, {
      position: "absolute",
      left: (rect.left - origin.left) + "px",
      top: (rect.top - origin.top) + "px",
      width: rect.width + "px",
      height: rect.height + "px",
      backgroundColor: "rgb(var(--rd-accent-rgb) / 0.21)",
    });
    blocks.push(block);
  }
  host.replaceChildren(...blocks);
  return () => host.replaceChildren();
}
