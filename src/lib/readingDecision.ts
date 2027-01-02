import { exactPhraseReading } from "./pinyinPhrases";
import type { Hint } from "./readingPolicy";

/** 坐标均为原文 UTF-16。from/to 限定重叠窗口中归本次推理负责的部分。 */
export interface WordSpan {
  start: number;
  end: number;
  pos: string;
  from?: number;
  to?: number;
}

export interface Candidate {
  word: string;
  start: number;
  pinyin: string;
  homophone?: string;
  source: "多音字列表" | "拼音词典" | "职务规则";
}

interface Choice {
  pinyin: string;
  source: string;
  confidence: number;
  homophone?: string;
  reason?: string;
}

const measurement = /^长(?:度)?(?:约为?|为|达|有|近|超过|不到)?\s*[零〇一二两三四五六七八九十百千万亿点几半\d０-９.]+(?:多|余)?\s*(?:毫米|厘米|分米|公里|千米|公分|米|英尺|英寸|丈|尺|寸|km|cm|mm|m\b)/iu;

function contextReading(text: string, i: number, word?: WordSpan): Choice | undefined {
  const ch = text[i];
  const tag = word?.pos;
  const single = word?.start === i && word.end === i + 1;
  const grammar = (pinyin: string, reason: string): Choice =>
    ({ pinyin, source: "语境规则", confidence: 1, reason });
  if (ch === "长" && measurement.test(text.slice(i, i + 32))) {
    return grammar("chang2", "后接数值和长度单位");
  }
  // “还长着呢”中的“着呢”表示程度，不能按生长解读。
  if (ch === "长" && text.startsWith("长着呢", i)) {
    return grammar("chang2", "「着呢」表示程度");
  }
  if (ch === "只" && /[一二两三四五六七八九十百千万几\d０-９]/u.test(text[i - 1] ?? "") &&
      !/[是能好有要剩会想需得可顾管怕求为用]/u.test(text[i + 1] ?? "")) {
    return grammar("zhi1", "数词后接量词");
  }
  if (ch === "只" && word && ((single && tag === "q") ||
    (tag === "m" && /[两零一二三四五六七八九十百千万几\d０-９]/u.test(text.slice(word.start, i))))) {
    return grammar("zhi1", "分词识别为量词或数量短语");
  }
  return undefined;
}

/** 同一个位置只选一次读音。缺少分词时沿用较保守的冲突门槛。 */
export function arbitrate(text: string, i: number, candidate: Candidate | undefined,
  hint: Hint | undefined, span: WordSpan | undefined, smart: boolean): Choice | undefined {
  const context = smart ? contextReading(text, i, span) : undefined;
  if (context) return context;
  const ch = text[i];
  const end = candidate ? candidate.start + candidate.word.length : 0;
  const crosses = !!(span && candidate && (candidate.start < span.start || end > span.end));
  const partial = !!(span && candidate && !crosses && (candidate.start > span.start || end < span.end));
  // 用 LAC 的完整词重新查询词典。跨词的字面匹配可能已经消耗了正确词首。
  if (smart && span && span.end - span.start > 1) {
    const word = text.slice(span.start, span.end);
    const py = exactPhraseReading(word, i - span.start);
    if (py && ((crosses && candidate?.pinyin !== py) ||
        (ch === "还" && span.pos === "v" && py === "huan2"))) {
      return { pinyin: py, source: "拼音词典", confidence: 1,
        reason: crosses ? "「" + candidate!.word + "」跨词，采用完整词「" + word + "」" :
          "「" + word + "」的动词用法与词典一致" };
    }
  }
  // 简转繁时“着”映射为“著”，过滤仅适用于“著作”的读音。
  if (smart && ch === "着" && hint?.pinyin === "zhu4") hint = undefined;
  const conflict = candidate && hint && candidate.pinyin !== hint.pinyin;
  const tag = span?.pos;
  const single = span?.start === i && span.end === i + 1;
  // 词性仅佐证模型，避免把“中了毒”的中、“还我钱”的还机械改成方位词和副词。
  const agrees = single && ((ch === "着" && tag === "u" && hint?.pinyin === "zhe5") ||
    (ch === "为" && tag === "p" && hint?.pinyin === "wei4") ||
    (ch === "得" && tag === "u" && hint?.pinyin === "de5") ||
    (ch === "中" && tag === "f" && hint?.pinyin === "zhong1"));
  const cutoff = !conflict || crosses || agrees ? 0.75 : 0.95;
  const evidence = span ? "分词「" + text.slice(span.start, span.end) + "」" : "";
  if (hint && hint.confidence >= cutoff) {
    const why = agrees ? evidence + "的词性支持预测" :
      crosses ? "「" + candidate!.word + "」跨词" :
      partial ? "「" + candidate!.word + "」只匹配了词的一部分" : "高置信度预测";
    return { pinyin: hint.pinyin, source: "智能预测", confidence: hint.confidence,
      homophone: candidate?.pinyin === hint.pinyin ? candidate.homophone : undefined,
      reason: conflict ? why + "，采用 " + hint.pinyin + "（" + (hint.confidence * 100).toFixed(1) + "%）" : undefined };
  }
  if (!candidate) return undefined;
  // 已知跨词且没有可靠模型证据时，不把可疑读音强加给引擎。
  if (crosses && conflict) return undefined;
  return { ...candidate, confidence: 1,
    reason: conflict ? "预测未达到 " + Math.round(cutoff * 100) + "%，保留「" + candidate.word + "」的读音" : undefined };
}
