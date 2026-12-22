export type ReadingRule = { word: string; replacement: string; regex?: boolean };

const key = "boobox:hojo40:pronunciation";

export function loadReadings(): ReadingRule[] {
  try {
    const list = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(list) ? list.filter(r =>
      typeof r?.word === "string" && r.word.trim() &&
      typeof r.replacement === "string" && r.replacement.trim()) : [];
  } catch {
    return [];
  }
}

export function saveReadings(rules: ReadingRule[]) {
  localStorage.setItem(key, JSON.stringify(rules));
  window.dispatchEvent(new Event("boobox-readings"));
}

const index = new WeakMap<ReadingRule[], Map<string, ReadingRule[]>>();

// 长词优先，替换后的同音字不再参与匹配。
export function correctReading(text: string, rules: ReadingRule[]) {
  if (!rules.length) return text;
  for (const rule of rules) {
    if (!rule.regex) continue;
    try { text = text.replace(new RegExp(rule.word, "gu"), rule.replacement); }
    catch { /* Ignore invalid imported expressions. */ }
  }
  let byFirst = index.get(rules);
  if (!byFirst) {
    byFirst = new Map();
    for (const rule of [...rules].sort((a, b) => b.word.length - a.word.length)) {
      if (rule.regex) continue;
      const first = rule.word[0];
      if (!byFirst.has(first)) byFirst.set(first, []);
      byFirst.get(first)!.push(rule);
    }
    index.set(rules, byFirst);
  }
  let result = "";
  for (let i = 0; i < text.length;) {
    const match = byFirst.get(text[i])?.find(r => text.startsWith(r.word, i));
    result += match?.replacement ?? text[i];
    i += match?.word.length ?? 1;
  }
  return result;
}
