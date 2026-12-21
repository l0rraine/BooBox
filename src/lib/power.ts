/**
 * 耗电采样：只有 Android 端存在原生桥（window.__BBPower）。
 * 桌面端返回 null，各项统计显示为「仅 Android 可测」。
 */
export interface PowerWindow {
  secs: number;
  mwh: number;
  avgMw: number;
  valid: boolean;
  samples?: number;
}

export interface PowerSnapshot {
  ma: number;
  volt: number;
  mw: number;
  level: number;
  elapsedSecs: number;
  running: boolean;
  valid: boolean;
}

interface NativePower {
  start(): string;
  stop(): string;
  peek(): string;
}

declare global {
  interface Window {
    __BBPower?: NativePower;
  }
}

function bridge(): NativePower | null {
  const b = typeof window !== "undefined" ? window.__BBPower : undefined;
  return b ?? null;
}

export const powerApi = {
  available: () => bridge() !== null,

  start(): boolean {
    const b = bridge();
    if (!b) return false;
    try {
      b.start();
      return true;
    } catch {
      return false;
    }
  },

  stop(): PowerWindow | null {
    const b = bridge();
    if (!b) return null;
    try {
      const raw = JSON.parse(b.stop()) as {
        secs?: number;
        mwh?: number;
        avgMw?: number;
        valid?: boolean;
        samples?: number;
      };
      return {
        secs: raw.secs ?? 0,
        mwh: raw.mwh ?? 0,
        avgMw: raw.avgMw ?? 0,
        valid: raw.valid ?? false,
        samples: raw.samples,
      };
    } catch {
      return null;
    }
  },

  peek(): PowerSnapshot | null {
    const b = bridge();
    if (!b) return null;
    try {
      return JSON.parse(b.peek()) as PowerSnapshot;
    } catch {
      return null;
    }
  },
};

/** 两个窗口分开累计：朗读时整机多出来的那部分，就和纯阅读窗口相减得到 */
export interface PowerBuckets {
  readMwh: number;
  readSecs: number;
  ttsMwh: number;
  ttsSecs: number;
}

export type PowerMode = "read" | "tts";

/**
 * 按窗口累计耗电。
 *
 * Android 只有一个「整机瞬时电流」读数，没法直接问「这个 App 用了多少电」。
 * 做法是把一段时间的功率积分起来，并且按当前模式分桶：
 *  - 只翻页看文字时进 read 桶
 *  - 朗读中进 tts 桶
 * 两个桶的「平均毫瓦」相减，就是朗读相对纯阅读的额外功耗。
 *
 * 每 10 秒采一次，播放模式变化时补采；后台非朗读期间暂停。
 */
export function createPowerMeter(opts: {
  initial: PowerBuckets;
  flush: (b: PowerBuckets) => void;
  periodMs?: number;
  flushEveryMs?: number;
}) {
  const buckets: PowerBuckets = { ...opts.initial };
  const period = opts.periodMs ?? 10000;
  const flushEvery = opts.flushEveryMs ?? 120000;
  let mode: PowerMode = "read";
  let timer: number | null = null;
  let lastAt = 0;
  let unsavedSince = 0;

  const tick = () => {
    const now = Date.now();
    const dt = lastAt > 0 ? Math.min(period * 3, now - lastAt) / 1000 : 0;
    lastAt = now;
    const snap = powerApi.peek();
    if (snap && snap.valid && snap.running && dt > 0) {
      const mwh = (snap.mw * dt) / 3600;
      if (mode === "tts") {
        buckets.ttsMwh += mwh;
        buckets.ttsSecs += dt;
      } else {
        buckets.readMwh += mwh;
        buckets.readSecs += dt;
      }
      if (unsavedSince === 0) unsavedSince = now;
    }
    if (unsavedSince > 0 && now - unsavedSince >= flushEvery) {
      unsavedSince = 0;
      opts.flush({ ...buckets });
    }
  };

  let enabled = false;
  const suspend = () => {
    if (timer === null) return;
    tick();
    window.clearInterval(timer);
    timer = null;
    powerApi.stop();
    if (unsavedSince) {
      unsavedSince = 0;
      opts.flush({ ...buckets });
    }
  };
  const sync = () => {
    if (!enabled || (document.hidden && mode !== "tts")) return suspend();
    if (timer !== null || !powerApi.start()) return;
    lastAt = Date.now();
    timer = window.setInterval(tick, period);
  };

  return {
    start() {
      if (enabled || !powerApi.available()) return;
      enabled = true;
      document.addEventListener("visibilitychange", sync);
      sync();
    },
    setMode(m: PowerMode) {
      if (mode === m) return;
      if (timer !== null && document.hidden && m === "read") suspend();
      else if (timer !== null) tick();
      mode = m;
      sync();
    },
    stop() {
      enabled = false;
      document.removeEventListener("visibilitychange", sync);
      suspend();
    },
    flushNow() {
      unsavedSince = 0;
      opts.flush({ ...buckets });
    },
    snapshot(): PowerBuckets {
      return { ...buckets };
    },
  };
}
