// 单位与 AppSettings 一致。重试上限分别由请求引擎和离线队列决定。
export const storageSteps = {
  timeoutMs: [3, 5, 10, 15, 20, 25, 30, 45, 60, 90, 120].map(s => s * 1000),
  maxRetries: [0, 1, 2, 3, 4],
  cacheRetries: [0, 1, 2, 3, 4, 5],
  prefetchChapters: Array.from({length:11}, (_, i) => i),
};

export function adjacentStep(values:readonly number[], current:number, direction:-1|1) {
  if (direction > 0) return values.find(value => value > current);
  for (let i=values.length-1; i>=0; i--) {
    if (values[i] < current) return values[i];
  }
  return undefined;
}

export function timeoutLabel(ms:number) {
  return ms % 60000 === 0 ? ms / 60000 + " 分钟" : ms / 1000 + " 秒";
}
