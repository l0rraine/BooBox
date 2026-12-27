import { parseWavDataUrl, type WavPcm } from "./wavEnvelope";
import type { SpeakItem } from "./ttsChunks";

// 标点在部分弹幕句子里是说出来的内容。限定动作和收尾符号，普通疑问、感叹仍交给引擎。
export function spokenSymbols(text: string) {
  return text.replace(/((?:扣起|扣出|打出|刷起|发出)了(?:一[个串排]|满屏的)?[“「『"]?)([？?]+|[！!]+)(?=[”」』"]?[。；，])/gu,
    (_, lead: string, marks: string) => lead + (/[？?]/.test(marks) ? "问号" : "感叹号"));
}

function pauses(pcm: WavPcm) {
  const {samples, sampleRate} = pcm;
  const frame = Math.max(1, Math.round(sampleRate / 100));
  const energy = new Float32Array(Math.floor(samples.length / frame));
  for (let i = 0; i < energy.length; i++) {
    let sum = 0;
    for (let j = i * frame; j < (i + 1) * frame; j++) sum += samples[j] * samples[j];
    energy[i] = sum;
  }
  const threshold = energy.slice().sort()[Math.floor(energy.length * 0.95)] * 0.002;
  const gaps: { at: number; length: number }[] = [];
  let prev = -1;
  for (let i = 0; i < energy.length; i++) {
    if (!(energy[i] > threshold)) continue;
    if (prev >= 0 && i - prev > 10) {
      // 靠近下一句的发声位置提前约 70 ms，给高亮绘制留出时间。
      gaps.push({ at:(i - 7) * frame / samples.length, length:i - prev - 1 });
    }
    prev = i;
  }
  return gaps;
}

// 返回每句在音频中的相对起点。每个短句也有自己的发声和收尾时间，换行、引号不能算作字数。
export function cueStarts(items: SpeakItem[], dataUrl: string) {
  if (items.length < 2) return items.map(() => 0);
  let total = 0;
  const starts = items.map(({text}) => {
    const start = total;
    const count = spokenSymbols(text).match(/[\p{L}\p{N}]/gu)?.length ?? 1;
    const strong = /[！!？?。…⋯]|\.{3}/u.test(text);
    total += count + (strong ? 2.2 : 1) + (count <= 2 ? 1 : 0);
    return start;
  }).map(start => start / total);
  const pcm = parseWavDataUrl(dataUrl);
  if (!pcm) return starts;
  const gaps = pauses(pcm);
  const count = items.length - 1;
  if (gaps.length === count) return [0, ...gaps.map(g => g.at)];

  // 模型可能在句内换气，也可能连读。按原文顺序单调匹配，允许跳过弱停顿或缺失的边界。
  if (!gaps.length || gaps.length * count > 20000) return starts;
  const scores = Array.from({ length:count + 1 }, () => new Float64Array(gaps.length + 1));
  const matches = scores.map(() => new Uint8Array(gaps.length + 1));
  for (let i = 1; i <= count; i++) {
    for (let j = 1; j <= gaps.length; j++) {
      const gap = gaps[j-1];
      const close = 1 - Math.abs(gap.at - starts[i]) / Math.min(0.24, 1.3 / count);
      const score = scores[i-1][j-1] + close + Math.min(0.5, gap.length / 80);
      const skip = Math.max(scores[i-1][j], scores[i][j-1]);
      scores[i][j] = Math.max(skip, score);
      if (score > skip) matches[i][j] = 1;
    }
  }
  const anchors = new Map<number,number>([[0,0], [items.length,1]]);
  for (let i = count, j = gaps.length; i && j;) {
    if (matches[i][j]) { anchors.set(i--,gaps[--j].at); }
    else if (scores[i-1][j] > scores[i][j-1]) i--;
    else j--;
  }
  const aligned = [...starts];
  let left = 0;
  for (let right = 1; right <= items.length; right++) {
    if (!anchors.has(right)) continue;
    const span = (starts[right] ?? 1) - starts[left];
    for (let i = left; i < right; i++) {
      const ratio = (starts[i] - starts[left]) / span;
      aligned[i] = anchors.get(left)! + ratio * (anchors.get(right)! - anchors.get(left)!);
    }
    left = right;
  }
  return aligned;
}
