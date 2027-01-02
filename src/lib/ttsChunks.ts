/** 阅读器按原文定位，合成时才把相邻的定位单元组合成一批。 */
export interface SpeakItem {
  text: string;
  para: number;
  /** 与 DOM Range 一致的 UTF-16 偏移。没有偏移的外部输入视为已经分好批。 */
  offset?: number;
}

const spoken = /[\p{L}\p{N}]/u;
const terminal = /(?:[。！？；!?;]+|(?<!\.)\.(?!\.)(?=\s|$))[”’」』）)】》〉"']*|[\r\n]+/gu;
const pause = /(?:[，,、：:]|—+|[…⋯]+|\.{3,})[”’」』）)】》〉"']*/gu;
const weakEnd = /[，,、：:—…⋯][”’」』）)】》〉"']*$/u;
const digit = /[0-9０-９]/;

function* pauses(text: string) {
  for (const match of text.matchAll(pause)) {
    const pos = match.index!;
    // 时间、千分位、比例等交给后端的数字规范化处理。
    if (/[，,：:]/.test(match[0]) && digit.test(text[pos - 1]) && digit.test(text[pos + 1])) continue;
    yield pos + match[0].length;
  }
}

/** 短句保持完整。长句只暴露有足够上下文的停顿，不按预算截字。 */
function* clauses(sentence: string, target: number) {
  let start = 0;
  if (sentence.length > target) {
    for (const end of pauses(sentence)) {
      if (end - start < Math.min(18, target / 2)) continue;
      if (sentence.length - end < 10) break;
      yield sentence.slice(start, end);
      start = end;
      if (sentence.length - start <= target) break;
    }
  }
  yield sentence.slice(start);
}

export function buildSpeakItems(
  paragraphs: string[],
  opts?: { maxChars?: number; limit?: number; fromPara?: number; offset?: number },
): SpeakItem[] {
  const target = Math.max(16, opts?.maxChars ?? 64);
  const out: SpeakItem[] = [];
  const start = Math.max(0, opts?.fromPara ?? 0);
  for (let para = start; para < paragraphs.length; para++) {
    const raw = paragraphs[para];
    let cursor = para === start ? Math.max(0, opts?.offset ?? 0) : 0;
    const addSentence = (end: number) => {
      for (const part of clauses(raw.slice(cursor, end), target)) {
        const text = part.trim();
        const offset = cursor + part.length - part.trimStart().length;
        cursor += part.length;
        if (!spoken.test(text)) continue;
        out.push({ text, para, offset });
        if (opts?.limit && out.length >= opts.limit) return true;
      }
      return false;
    };
    for (const mark of raw.matchAll(terminal)) {
      const end = mark.index! + mark[0].length;
      if (end > cursor && addSentence(end)) return out;
    }
    if (addSentence(raw.length)) return out;
  }
  return out;
}

export interface Batch {
  start: number;
  end: number; // 原文索引，右侧不含
  text: string;
}

/** 起读时只拆开页首所在的单元，保留前文供进度条回跳。 */
export function startAtPage(items: SpeakItem[], index: number, para: number, offset = 0) {
  const item = items[index];
  if (!item || item.para !== para || item.offset == null || offset <= item.offset) return { items, index };
  const at = offset - item.offset;
  let cut = 0;
  for (const end of pauses(item.text)) {
    if (end > at) break;
    cut = end;
  }
  // 没有就近停顿时从可见字开始，避免无标点长句倒退数行。
  if (at - cut > 24) cut = at;
  if (!cut) return { items, index };
  const rest = item.text.slice(cut).trimStart();
  if (!spoken.test(rest)) return { items, index: index + 1 };
  const result = items.slice();
  result.splice(index, 1, { ...item, text: item.text.slice(0, cut) },
    { text: rest, para, offset: item.offset + item.text.length - rest.length });
  return { items: result, index: index + 1 };
}

const panel = (text: string) => /^[\[［【]/u.test(text) || /[\]］】]$/u.test(text);

export function planBatch(items: SpeakItem[], start: number, budget: number, limit = items.length, provider?: string): Batch {
  // ZONOS3 每次请求重新建立参考上下文。尽量让旁白和紧邻的短对白一次读完。
  const zonos = provider === "zonos3";
  if (zonos) {
    budget = Math.max(52, budget);
    // 整段只差少量字就能读完时，先扩大预算，避免在倒数第二句就切走。
    const first = items[start];
    if (first.offset != null) {
      const cap = Math.min(84, budget + 16);
      let size = first.text.length;
      for (let i = start + 1; i < limit && size <= cap; i++) {
        const next = items[i];
        if (next.para !== first.para || next.offset == null) break;
        const prev = items[i - 1];
        size += next.text.length + (next.offset > prev.offset! + prev.text.length ? 1 : 0);
      }
      if (size <= cap) budget = Math.max(budget, size);
    }
  }
  const hojo = provider === "hojo40" || provider === "hojo80";
  const first = items[start];
  let text = first.text;
  let end = start + 1;
  while (end < limit && first.offset != null) {
    const prev = items[end - 1];
    const next = items[end];
    if (next.offset == null) break;
    if (zonos && prev.para !== next.para && text.length >= 32 && next.text.length >= 16) break;
    // Hojo 保留短对话的上下文，但不跨段拼接长旁白或面板，避免回读。
    if (hojo) {
      if (panel(prev.text) || panel(next.text)) break;
      if (prev.para !== next.para && (text.length >= 16 || next.text.length >= 16)) break;
    }
    const gap = prev.para !== next.para ? "\n" : next.offset > prev.offset! + prev.text.length ? " " : "";
    const size = text.length + gap.length + next.text.length;
    // 不用本批剩余的几个字去装下一长句的前半截。
    if (prev.para === next.para && !weakEnd.test(prev.text) && weakEnd.test(next.text)
        && end + 1 < limit && items[end + 1].para === next.para
        && size + items[end + 1].text.length > budget) break;
    // 不把几字的应答、语气词单独送模。整句只差一个分句时也允许略超预算。
    const short = text.length < 16 || (text.length < 36 && (text.match(/[\p{L}\p{N}]/gu)?.length ?? 0) < 8);
    const tail = next.text.length <= 8 && (end + 1 === limit || items[end + 1].text.length > budget);
    // 连续拟声词常是有意重复。允许一小组稍超预算，不把最后一声丢到另一批。
    const sameCall = next.text === prev.text && next.text.length <= 5;
    const allowance = sameCall ? 10 : weakEnd.test(prev.text) ? 8 : 0;
    // 遇到本就无法再按标点缩短的长句，允许它带上邻接的短语，避免只剩单字成批。
    if (size > budget + allowance && !short && !tail) break;
    text += gap + next.text;
    end++;
  }
  return { start, end, text };
}

export const START_BUDGET = 38;

export function openingText(paragraphs: string[], provider?: string) {
  const items = buildSpeakItems(paragraphs, { limit: provider === "zonos3" ? 70 : START_BUDGET + 1 });
  return items.length ? planBatch(items, 0, START_BUDGET, items.length, provider).text : "";
}

/** 已经收到模型超限错误才允许在无标点时退到词界。不要把分词结果当成日常停顿。 */
export function splitRejectedBatch(items: SpeakItem[], batch: Batch, hints: {offset:number; boundary:number}[] = []): Batch[] | undefined {
  const { start, end, text } = batch;
  if (text.length < 24) return;
  const middle = text.length / 2;
  if (end > start + 1) {
    let pos = 0;
    let split = start + 1;
    for (let i = start; i < end - 1; i++) {
      pos += items[i].text.length;
      if (i > start && pos - items[i].text.length / 2 > middle) break;
      split = i + 1;
    }
    const left = planBatch(items, start, Infinity, split);
    const right = planBatch(items, split, Infinity, end);
    return [left, right];
  }
  let cut = 0;
  const consider = (i: number) => {
    if (i < 8 || i > text.length - 8) return;
    if (Math.abs(i - middle) < Math.abs(cut - middle)) cut = i;
  };
  for (const i of pauses(text)) consider(i);
  if (!cut) {
    for (const h of hints) {
      if (h.boundary >= 2 && /[\p{Script=Han}]/u.test(text[h.offset])) consider(h.offset + 1);
    }
  }
  if (!cut && typeof Intl.Segmenter === "function") {
    for (const { index } of new Intl.Segmenter("zh", { granularity: "word" }).segment(text)) {
      // 数量短语和序号常被分词器拆开，避开数词附近的候选点。
      if (/[零〇一二三四五六七八九十百千万两0-9０-９]/.test(text.slice(index - 2, index + 1))) continue;
      consider(index);
    }
  }
  if (!cut) return;
  return [{ start, end, text: text.slice(0, cut) }, { start, end, text: text.slice(cut) }];
}

/** 只用当前配置成功合成的样本。时间单位为毫秒，首段不含模型加载时间。 */
export class SpeechPace {
  private synthPerChar = 0;
  private audioPerChar = 0;

  observe(chars: number, synthMs: number, audioMs: number) {
    if (!(chars > 0 && synthMs > 0 && audioMs > 0)) return;
    const weight = this.audioPerChar ? 0.3 : 1;
    this.synthPerChar += weight * (synthMs / chars - this.synthPerChar);
    this.audioPerChar += weight * (audioMs / chars - this.audioPerChar);
  }

  budget(bufferMs: number) {
    if (!this.synthPerChar) return START_BUDGET;
    // 留出解码和调度余量，合成较快也不要囤积过长的单次请求。
    const safe = (bufferMs * 0.85 - 750) / this.synthPerChar;
    const target = Math.min(72, 14000 / this.audioPerChar, safe);
    return Math.max(22, Math.floor(target));
  }

  // 下一批无法再沿标点缩短时，起播前可让它先合成一小会儿。
  leadMs(chars: number, audioMs: number) {
    return Math.min(1500, Math.max(0, this.synthPerChar * chars - audioMs));
  }
}
