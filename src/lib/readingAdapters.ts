import type { ReadingRule } from "./pronunciation.ts";
import { pinyinToIpa } from "./pinyinIpa.ts";
import { syllables } from "./readingLexicon.ts";

// 同音字只在最终输出时转成引擎格式。多音替换字仅采用列表里约定的读法。
const readings = new Map<string, string>();
const spellings = new Map<string, string>();
for (const group of syllables.split(/\s+/)) {
  const py = group.match(/^[a-z]+[1-5]/)![0];
  const chars = group.slice(py.length);
  for (const ch of chars) readings.set(ch, py);
  spellings.set(py, chars[0]);
}
for (const [ch, py] of Object.entries({
  勒:"le4", 的:"de5", 簸:"bo4", 扎:"zha1", 葛:"ge3", 泐:"le4", 枝:"zhi1", 指:"zhi3",
  崇:"chong2", 众:"zhong4", 航:"hang2", 型:"xing2", 常:"chang2", 掌:"zhang3", 月:"yue4",
  环:"huan2", 船:"chuan2", 招:"zhao1", 叫:"jiao4", 决:"jue2", 谈:"tan2", 卓:"zhuo2", 条:"tiao2",
})) {
  readings.set(ch, py);
  spellings.set(py, ch);
}

export function homophoneText(value: string) {
  return value.replace(/<zh_([a-z]+[1-5])>/g, (token, py) => spellings.get(py) ?? token);
}

/** 拼音 → 同音字（纯文本引擎替换用；没有对应字时返回 undefined）。 */
export function homophoneFor(pinyin: string) {
  return spellings.get(pinyin);
}

type Adapter = {
  annotate?: (pinyin: string) => string | null;
  acceptsHojo?: boolean;
  acceptsIpa?: boolean;
};
const hojo: Adapter = { acceptsHojo:true, annotate: py => `<zh_${py}>` };
const zonos: Adapter = {
  acceptsIpa: true,
  annotate: py => {
    const ipa = pinyinToIpa(py);
    return ipa ? `\uE000${ipa}\uE001` : null;
  },
};
const adapters = new Map<string, Adapter>([["hojo40", hojo], ["hojo80", hojo], ["zonos3", zonos]]);
const plain: Adapter = {};
export function readingAdapter(provider: string): Adapter {
  return adapters.get(provider) ?? plain;
}

// 记录适配后的规则来自哪条原始规则（决策里反查拼音用）。
const origins = new WeakMap<ReadingRule, ReadingRule>();

export const originalRule = (rule: ReadingRule) => origins.get(rule) ?? rule;
export const readingForChar = (ch: string) => readings.get(ch);

// 不给上下文注音。长度变化、捕获组等任意文本替换保持原意。
// 引擎不认识某个读音时（annotate 返回 null）保留同音字作为退路。
function adapt(rule: ReadingRule, adapter: Adapter): ReadingRule {
  const annotate = adapter.annotate;
  if (!annotate || rule.replacement.includes("<zh_")) return rule;
  let replacement: string;
  if (rule.regex) {
    // 内置职务后缀和状语规则。复杂正则仍交给原生 replace 展开。
    const py = readings.get(rule.replacement);
    if (py) {
      const annotated = annotate(py);
      if (!annotated) return rule;
      replacement = annotated;
    } else if (rule.replacement === "$1的") {
      const annotated = annotate("de5");
      if (!annotated) return rule;
      replacement = "$1" + annotated;
    } else return rule;
  } else {
    const original = Array.from(rule.word);
    const chars = Array.from(rule.replacement);
    if (chars.length !== original.length) return rule;
    replacement = chars.map((ch, i) => {
      const py = readings.get(ch);
      if (!py || original[i] === ch || !/\p{Script=Han}/u.test(original[i])) return ch;
      return annotate(py) ?? ch;
    }).join("");
  }
  if (replacement === rule.replacement) return rule;
  const next = { ...rule, replacement };
  origins.set(next, rule);
  return next;
}

function tokenPinyin(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/<zh_([a-z]+[1-5])>/g)) out.push(m[1]);
  return out;
}

/** 规则里被改读的字的拼音（多字用空格分隔），用于朗读决策展示。 */
export function rulePinyin(rule: ReadingRule): string | undefined {
  const raw = origins.get(rule) ?? rule;
  if (raw.regex) {
    const tokens = tokenPinyin(raw.replacement);
    if (tokens.length) return tokens.join(" ");
    if (raw.replacement === "$1的") return "de5";
    return readings.get(raw.replacement.replace(/\$\d+/g, ""));
  }
  const from = Array.from(raw.word);
  const to = Array.from(raw.replacement);
  const list: string[] = [];
  for (let i = 0; i < Math.min(from.length, to.length); i++) {
    if (from[i] === to[i]) continue;
    const py = readings.get(to[i]) ?? tokenPinyin(to[i])[0];
    if (py) list.push(py);
  }
  return list.length ? list.join(" ") : undefined;
}

const adapted = new WeakMap<ReadingRule[], Map<Adapter, ReadingRule[]>>();
export function adaptReadings(rules: ReadingRule[], adapter: Adapter) {
  let cache = adapted.get(rules);
  if (!cache) adapted.set(rules, cache = new Map());
  let list = cache.get(adapter);
  if (!list) {
    if (adapter.annotate) {
      // 只有接受 Hojo 注音的引擎才保留 hojoOnly 规则，其余引擎跳过。
      const active = adapter.acceptsHojo ? rules : rules.filter(rule => !rule.hojoOnly);
      list = active.map(rule => adapt(rule, adapter));
    } else {
      list = rules.filter(rule => !rule.hojoOnly);
    }
    cache.set(adapter, list);
  }
  return list;
}
