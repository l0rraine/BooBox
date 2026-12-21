// CSS 像素。直接取起点和终点，快速甩动可能没有中间的 touchmove。
export function pageSwipe(dx:number,dy:number,elapsedMs:number,paged:boolean): -1|0|1 {
  const x=Math.abs(dx), y=Math.abs(dy);
  // 滚动阅读仍要让纵向滚动优先。
  if (!paged && (x<44 || x<y*1.5)) return 0;
  const flick = elapsedMs>0 && elapsedMs<=190 && x/elapsedMs>=0.24;
  if (x < (flick ? 18 : 28) || x < y*0.8) return 0;
  return dx<0 ? 1 : -1;
}
