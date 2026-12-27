import type { AppSettings } from "./types";
export type WaveChoice = AppSettings["ttsWaveStyle"];
export type WaveStyle = Exclude<WaveChoice, "off" | "random">;
export const waveNames = {
  bars: "律动",
  wave: "涟漪",
  aurora: "极光",
  dots: "星阵",
} as const;
export const styles = Object.keys(waveNames) as WaveStyle[];
const tau = 2 * Math.PI,
  clamp = (v: number) => Math.max(0, Math.min(1, v));

// 封面以 object-cover 居中裁切，采样声波所在的中间区域。
export function lightCover(image: HTMLImageElement) {
  const canvas = document.createElement("canvas");
  canvas.width = 12;
  canvas.height = 6;
  const ctx = canvas.getContext("2d");
  if (!ctx) return false;
  const w = image.naturalWidth,
    h = image.naturalHeight,
    size = Math.min(w, h);
  try {
    ctx.drawImage(
      image,
      w / 2 - size * 0.36,
      h / 2 - size * 0.22,
      size * 0.72,
      size * 0.44,
      0,
      0,
      12,
      6,
    );
    const pixels = ctx.getImageData(0, 0, 12, 6).data;
    let sum = 0;
    for (let i = 0; i < pixels.length; i += 4)
      sum +=
        0.2126 * pixels[i] + 0.7152 * pixels[i + 1] + 0.0722 * pixels[i + 2];
    return sum / 72 > 154;
  } catch {
    return false;
  }
}

// 每颗球独立保留约 2/3 秒历史，用于峰值缓落和光晕的滞后。
export function createPainter(
  canvas: HTMLCanvasElement,
  style: WaveStyle,
  isLight: () => boolean,
) {
  const c = canvas.getContext("2d")!;
  const history: number[][] = [];
  return (levels: Float32Array) => {
    const t = performance.now() / 1000;
    const f = Array.from(levels, (v) => clamp((v - 0.12) / 0.88));
    const r = clamp(Math.max(...f) * 0.85 + f.reduce((a, b) => a + b, 0) / 12);
    history.unshift([...f, r]);
    if (history.length > 20) history.pop();
    c.setTransform(
      canvas.width / 50,
      0,
      0,
      canvas.height / 50,
      canvas.width / 2,
      canvas.height / 2,
    );
    c.clearRect(-25, -25, 50, 50);
    c.save();
    c.lineCap = "round";
    const circle = (
      x: number,
      y: number,
      r: number,
      color: string | CanvasGradient,
    ) => {
      c.beginPath();
      c.arc(x, y, r, 0, tau);
      c.fillStyle = color;
      c.fill();
    };
    const dark = isLight(),
      ink = dark ? "#103e42" : "#fffaf0",
      accent = dark ? "#16827a" : "#8debe4";
    const veil = c.createLinearGradient(0, -23, 0, 23),
      rgb = dark ? "255,255,250" : "10,19,28";
    for (const [at, alpha] of [
      [0, 0],
      [0.28, 0.54],
      [0.5, 0.64],
      [0.72, 0.54],
      [1, 0],
    ])
      veil.addColorStop(at, "rgba(" + rgb + "," + alpha + ")");
    c.fillStyle = veil;
    c.fillRect(-25, -25, 50, 50);
    c.strokeStyle = c.fillStyle = ink;

    if (style === "wave") {
      for (let j = 1; j >= 0; j--) {
        c.strokeStyle = j ? accent : ink;
        c.globalAlpha = j ? 0.8 : 1;
        c.lineWidth = j ? 1.55 : 2.2;
        c.beginPath();
        for (let x = -18; x <= 18; x += 0.25) {
          let y =
            Math.cos((x * Math.PI) / 36) ** 1.3 *
            r *
            (9 * Math.sin(0.43 * x - t * 6 + j * 2) +
              2 * Math.sin(0.8 * x + t * 4));
          c.lineTo(x, y);
        }
        c.stroke();
      }
    } else {
      const echo = (delay: number) => history[delay]?.[6] ?? 0;
      let slow = 0,
        fast = 0;
      for (let k = 0; k < 20; k++) {
        slow += (echo(k) * (20 - k)) / 210;
        if (k < 5) fast += (echo(k) * (5 - k)) / 15;
      }
      let power = 0.67 * fast + 0.33 * slow,
        phase = t * 1.62;
      const blue = dark ? "#36469c" : "#b5caff",
        mint = dark ? "#008478" : "#6fffe3";

      if (style === "bars") {
        const hues = dark
          ? ["#007361", "#006791", "#2849be", "#6d30b4", "#ae216a", "#c33b12"]
          : ["#48ffbd", "#52eaff", "#83baff", "#c39aff", "#ff91d0", "#ffb353"];
        const tips = dark
          ? ["#00a67c", "#0096aa", "#496df5", "#a052ea", "#ea3081", "#f36718"]
          : ["#b5ffe3", "#bafcff", "#c4e4ff", "#e9d1ff", "#ffd3ed", "#ffea99"];
        const band = c.createLinearGradient(0, -20, 0, 19);
        const paper = dark ? "255,255,255" : "5,10,28";
        for (const [s, o] of [
          [0, 0],
          [0.24, 0.56],
          [0.8, 0.56],
          [1, 0],
        ])
          band.addColorStop(s, "rgba(" + paper + "," + o + ")");
        c.fillStyle = band;
        c.fillRect(-25, -20, 50, 39);
        f.forEach((h, k) => {
          const x = (k - 2.5) * 6.2,
            level = Math.pow(clamp(h), 0.79),
            top = 7 - 18.5 * level,
            base = 9;
          const gradient = c.createLinearGradient(x, base + 2, x, top - 2);
          gradient.addColorStop(0, hues[k]);
          gradient.addColorStop(0.38, hues[k]);
          gradient.addColorStop(1, tips[k]);
          c.beginPath();
          c.moveTo(x, base);
          c.lineTo(x, top);
          c.strokeStyle = dark ? "#ffffffcf" : "#091022d9";
          c.lineWidth = 5.6;
          c.stroke();
          c.strokeStyle = gradient;
          c.lineWidth = 4.35;
          c.stroke();
          let peak = level;
          for (let j = 1; j <= 9; j++) {
            const frame = history[j];
            if (!frame) break;
            peak = Math.max(peak, Math.pow(frame[k], 0.79) - 0.018 * j * j);
          }
          const gap = (peak - level) * 18.5;
          if (gap > 4.6) {
            c.globalAlpha = clamp((gap - 4.6) / 3) * 0.95;
            c.lineWidth = 1.9;
            c.strokeStyle = hues[k];
            c.beginPath();
            c.moveTo(x - 1.05, 6 - peak * 18.5);
            c.lineTo(x + 1.05, 6 - peak * 18.5);
            c.stroke();
            c.globalAlpha = 1;
          }
        });
      } else if (style === "aurora") {
        const glow = (
          x: number,
          y: number,
          s: number,
          color: string,
          opacity: number,
        ) => {
          let g = c.createRadialGradient(x, y, 0, x, y, s);
          g.addColorStop(0, color);
          g.addColorStop(0.4, color + "bb");
          g.addColorStop(1, color + "00");
          c.globalAlpha = opacity;
          circle(x, y, s, g);
        };
        const radius = 5.4 + 9.2 * power + 2.3 * slow;
        glow(0, 0, 12 + 14 * slow, accent, 0.3 + 0.45 * power);
        for (let j = 2; j >= 0; j--) {
          const angle = phase + (j * tau) / 3,
            spread = 1.8 + 5.8 * power,
            x = spread * Math.cos(angle),
            y = spread * 0.8 * Math.sin(angle);
          const hue = [mint, blue, ink][j];
          glow(x, y, radius * (1.08 + j * 0.08), hue, 0.74);
          c.beginPath();
          for (let k = 0; k <= 96; k++) {
            const u = (tau * k) / 96,
              rad =
                (radius + j * 1.12) *
                (1 +
                  0.14 * Math.sin(3 * u + angle) +
                  0.09 * Math.cos(2 * u - angle * 1.6) +
                  0.07 * fast * Math.sin(5 * u - phase));
            c.lineTo(
              0.48 * x + Math.cos(u) * rad,
              0.48 * y + Math.sin(u) * rad,
            );
          }
          c.closePath();
          c.strokeStyle = hue;
          c.lineWidth = j === 0 ? 1.45 : 1.12;
          c.globalAlpha = 0.82 - j * 0.14;
          c.stroke();
        }
        glow(
          1.8 * Math.cos(phase),
          1.6 * Math.sin(phase),
          3.5 + 4.5 * fast,
          dark ? "#dbfff6" : "#ffffff",
          0.95,
        );
      } else {
        const dots = c.createLinearGradient(-15, 0, 15, 0);
        dots.addColorStop(0, blue);
        dots.addColorStop(0.5 + 0.37 * Math.sin(phase), mint);
        dots.addColorStop(1, blue);
        for (let x = -3; x <= 3; x++)
          for (let y = -2; y <= 2; y++) {
            const k = ((x + 3) * 5) / 6,
              h = f[Math.floor(k)] * (1 - (k % 1)) + f[Math.ceil(k)] * (k % 1),
              l = clamp(1 + 3.5 * h * (1 - (x * x) / 14) - Math.abs(y));
            const pulse = 0.5 + 0.5 * Math.sin(x * 0.95 - phase * 2);
            if (l) {
              c.globalAlpha = Math.sqrt(l);
              circle(
                x * 5,
                y * 5,
                1.38 + 0.55 * l + 0.18 * pulse,
                y === 0 ? ink : dots,
              );
            }
          }
      }
    }
    c.restore();
  };
}
