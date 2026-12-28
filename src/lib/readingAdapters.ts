import type { ReadingRule } from "./pronunciation.ts";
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
  环:"huan2", 招:"zhao1", 叫:"jiao4", 决:"jue2", 谈:"tan2", 桌:"zhuo2", 条:"tiao2",
})) {
  readings.set(ch, py);
  spellings.set(py, ch);
}

export function homophoneText(value: string) {
  return value.replace(/<zh_([a-z]+[1-5])>/g, (token, py) => spellings.get(py) ?? token);
}

type Adapter = { annotate?: (pinyin: string) => string; acceptsHojo?: boolean };
const hojo: Adapter = { acceptsHojo:true, annotate: py => `<zh_${py}>` };
const adapters = new Map<string, Adapter>([["hojo40", hojo], ["hojo80", hojo]]);
const plain: Adapter = {};
export function readingAdapter(provider: string): Adapter {
  return adapters.get(provider) ?? plain;
}

// 不给上下文注音。长度变化、捕获组等任意文本替换保持原意。
function adapt(rule: ReadingRule, adapter: Adapter): ReadingRule {
  const annotate = adapter.annotate;
  if (!annotate || rule.replacement.includes("<zh_")) return rule;
  let replacement: string;
  if (rule.regex) {
    // 内置职务后缀和状语规则。复杂正则仍交给原生 replace 展开。
    const py = readings.get(rule.replacement);
    if (py) replacement = annotate(py);
    else if (rule.replacement === "$1的") replacement = "$1" + annotate("de5");
    else return rule;
  } else {
    const original = Array.from(rule.word);
    const chars = Array.from(rule.replacement);
    if (chars.length !== original.length) return rule;
    replacement = chars.map((ch, i) => {
      const py = readings.get(ch);
      return py && original[i] !== ch && /\p{Script=Han}/u.test(original[i]) ? annotate(py) : ch;
    }).join("");
  }
  return replacement === rule.replacement ? rule : { ...rule, replacement };
}

const adapted = new WeakMap<ReadingRule[], Map<Adapter, ReadingRule[]>>();
export function adaptReadings(rules: ReadingRule[], adapter: Adapter) {
  let cache = adapted.get(rules);
  if (!cache) adapted.set(rules, cache = new Map());
  let list = cache.get(adapter);
  if (!list) cache.set(adapter, list = adapter.annotate
    ? rules.map(rule => adapt(rule, adapter))
    : rules.filter(rule => !rule.hojoOnly));
  return list;
}
