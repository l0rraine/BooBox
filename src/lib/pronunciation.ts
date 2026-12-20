export type ReadingRule = { word: string; replacement: string };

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
}

// 长词优先，替换后的同音字不再参与匹配。
export function correctReading(text: string, rules: ReadingRule[]) {
  if (!rules.length) return text;
  const sorted = [...rules].sort((a, b) => b.word.length - a.word.length);
  let result = "";
  for (let i = 0; i < text.length;) {
    const match = sorted.find(r => text.startsWith(r.word, i));
    result += match?.replacement ?? text[i];
    i += match?.word.length ?? 1;
  }
  return result;
}
