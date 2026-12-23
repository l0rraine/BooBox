import { DEFAULT_READINGS } from "./defaultReadings.ts";

export type ReadingRule = { word: string; replacement: string; regex?: boolean };

const key = "boobox:hojo40:pronunciation";
const offKey = "boobox:hojo40:pronunciation:off";
const defaultWords = new Set(DEFAULT_READINGS.map(r => r.word));

let cacheStorage: unknown = null;
let cacheSig = "";
let cacheRules: ReadingRule[] = [];

function readDisabled(storage: Storage): Set<string> {
  try {
    const list = JSON.parse(storage.getItem(offKey) ?? "[]");
    return new Set(Array.isArray(list) ? list.filter(x => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}

function writeDisabled(storage: Storage, disabled: Set<string>) {
  try { storage.setItem(offKey, JSON.stringify([...disabled])); } catch { /* Ignore quota errors. */ }
}

export function loadReadings(): ReadingRule[] {
  const storage = globalThis.localStorage;
  if (!storage) return DEFAULT_READINGS;
  const raw = storage.getItem(key);
  const offRaw = storage.getItem(offKey);
  const sig = `${raw ?? "\0"}\u0001${offRaw ?? ""}`;
  if (storage === cacheStorage && sig === cacheSig) return cacheRules;
  let user: ReadingRule[] = [];
  if (raw !== null) {
    try {
      const list = JSON.parse(raw);
      if (Array.isArray(list)) {
        user = list.filter(r =>
          typeof r?.word === "string" && r.word.trim() &&
          typeof r.replacement === "string" && r.replacement.trim()) as ReadingRule[];
      }
    } catch { /* Ignore corrupted storage. */ }
  }
  let result: ReadingRule[];
  if (raw === null) {
    result = DEFAULT_READINGS;
  } else {
    const seen = new Set(user.map(r => r.word));
    const disabled = readDisabled(storage);
    result = [...user, ...DEFAULT_READINGS.filter(r => !seen.has(r.word) && !disabled.has(r.word))];
  }
  cacheStorage = storage;
  cacheSig = sig;
  cacheRules = result;
  return result;
}

function notify() {
  const target = (globalThis as { window?: EventTarget }).window ?? globalThis;
  target.dispatchEvent?.(new Event("boobox-readings"));
}

export function saveReadings(rules: ReadingRule[]) {
  const storage = globalThis.localStorage;
  const disabled = storage ? readDisabled(storage) : new Set<string>();
  const present = new Set(rules.map(r => r.word));
  for (const word of defaultWords) {
    if (present.has(word)) disabled.delete(word);
    else disabled.add(word);
  }
  if (storage) {
    storage.setItem(key, JSON.stringify(rules));
    writeDisabled(storage, disabled);
  }
  cacheStorage = null;
  notify();
}

export function resetReadings() {
  const storage = globalThis.localStorage;
  if (storage) {
    storage.removeItem(key);
    storage.removeItem(offKey);
  }
  cacheStorage = null;
  notify();
}

const index = new WeakMap<ReadingRule[], Map<string, ReadingRule[]>>();
const regexCache = new WeakMap<ReadingRule, RegExp>();

function cachedRegex(rule: ReadingRule): RegExp | null {
  let re = regexCache.get(rule);
  if (!re) {
    try { re = new RegExp(rule.word, "gu"); regexCache.set(rule, re); }
    catch { return null; }
  }
  re.lastIndex = 0;
  return re;
}

// 正则规则先按列表顺序执行（可级联），字面规则随后长词优先、单趟扫描，替换结果不再参与匹配。
export function correctReading(text: string, rules: ReadingRule[]) {
  if (!rules.length) return text;
  for (const rule of rules) {
    if (!rule.regex) continue;
    const re = cachedRegex(rule);
    if (re) text = text.replace(re, rule.replacement);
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
