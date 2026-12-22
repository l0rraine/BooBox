// 单位与 AppSettings 一致。重试上限分别由请求引擎和离线队列决定。
export const storageSteps = {
  timeoutMs: [3, 5, 10, 15, 20, 25, 30, 45, 60, 90, 120, 180, 240, 300].map(s => s * 1000),
  maxRetries: [0, 1, 2, 3, 4],
  cacheRetries: [0, 1, 2, 3, 4, 5],
};

// 对应后端 EngineMode::limits 的请求、脚本、普通章节、动态章节上限。
export const engineLimits = {
  saver: [4,1,1,0],
  balanced: [8,2,3,1],
  performance: [16,4,5,2],
} as const;

export function prefetchForMode(mode:keyof typeof engineLimits = "balanced", previous = 3) {
  return previous > 0 ? engineLimits[mode][2] : 0;
}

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
