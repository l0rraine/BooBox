import { homophoneText } from "./readingAdapters.ts";
import { DEFAULT_READINGS } from "./defaultReadings.ts";

/** hojoOnly 用于 Hojo 专属内置规则和旧版注音。 */
export type ReadingRule = { word: string; replacement: string; regex?: boolean; hojoOnly?: boolean };
export type BuiltinReadingState = "default" | "modified" | "deleted";
export type BuiltinReading = { rule: ReadingRule; state: BuiltinReadingState };

const key = "boobox:hojo40:pronunciation";
const offKey = "boobox:hojo40:pronunciation:off";
const defaultByWord = new Map(DEFAULT_READINGS.map(r => [r.word, r] as const));
const defaultWords = new Set(defaultByWord.keys());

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

function isRule(value: unknown): value is ReadingRule {
  const rule = value as Partial<ReadingRule> | null;
  return typeof rule?.word === "string" && rule.word.trim().length > 0
    && typeof rule?.replacement === "string";
}

type StoredState = { rules: ReadingRule[]; disabled: Set<string> };

let storedStorage: unknown = null;
let storedSig = "";
let storedState: StoredState | null = null;

function readStored(storage: Storage): StoredState {
  const raw = storage.getItem(key);
  const offRaw = storage.getItem(offKey);
  const sig = `${raw ?? "\0"}\u0001${offRaw ?? ""}`;
  if (storedState && storage === storedStorage && sig === storedSig) return storedState;
  let rules: ReadingRule[] = [];
  if (raw !== null) {
    try {
      const list = JSON.parse(raw);
      if (Array.isArray(list)) rules = list.filter(isRule);
    } catch { /* Ignore corrupted storage. */ }
  }
  storedStorage = storage;
  storedSig = sig;
  storedState = { rules, disabled: readDisabled(storage) };
  return storedState;
}

let cacheStorage: unknown = null;
let cacheSig = "";
let cacheHojo = false;
let cacheRules: ReadingRule[] = [];

function invalidate() {
  storedState = null;
  cacheStorage = null;
  cacheSig = "";
  cacheRules = [];
}

export function isBuiltinReadingWord(word: string) {
  return defaultWords.has(word);
}

function sameRule(a: ReadingRule, b: ReadingRule) {
  return a.word === b.word
    && a.replacement === b.replacement
    && Boolean(a.regex) === Boolean(b.regex)
    && Boolean(a.hojoOnly) === Boolean(b.hojoOnly);
}

/** 旧版整表保存的未修改词条仍按内置规则处理。 */
export function isDefaultReading(rule: ReadingRule) {
  const builtin = defaultByWord.get(rule.word);
  return !!builtin && sameRule(rule, builtin);
}

export function disabledPattern(word: string, hojo: boolean) {
  const rule = defaultByWord.get(word);
  return rule?.regex && (hojo || !rule.hojoOnly) ? cachedRegex(rule) : null;
}

function requiresHojo(rule: ReadingRule) {
  return rule.hojoOnly || /<zh_[a-z]+[1-5]>/.test(rule.replacement);
}

/**
 * 当前生效的纠错规则。
 *
 * 存储里的同名规则覆盖系统内置规则，缺省的内置规则仍然生效。
 * 旧注音能转回同音字时供纯文本引擎使用，无法转换时回落到内置规则。
 */
export function loadReadings(hojo = false): ReadingRule[] {
  const storage = globalThis.localStorage;
  if (!storage) return DEFAULT_READINGS;
  const stored = readStored(storage);
  const sig = `${storedSig}\u0001${hojo ? "1" : "0"}`;
  if (storage === cacheStorage && sig === cacheSig && cacheHojo === hojo) return cacheRules;
  // 专属内置规则编辑后仍按列表原顺序执行，保留引擎范围。
  const overrides = new Map(stored.rules.filter(r => defaultByWord.get(r.word)?.hojoOnly).map(r => [r.word, r]));
  const other = stored.rules.filter(r => !overrides.has(r.word));
  const selected = hojo ? other : other.flatMap(rule => {
    if (!requiresHojo(rule)) return [rule];
    const replacement = homophoneText(rule.replacement);
    if (replacement.includes("<zh_")) return [];
    return [{word:rule.word, regex:rule.regex, replacement}];
  });
  const seen = new Set(selected.map(r => r.word));
  const result = [
    ...selected,
    ...DEFAULT_READINGS.filter(r => !seen.has(r.word) && !stored.disabled.has(r.word))
      .map(r => overrides.has(r.word) ? { ...overrides.get(r.word)!, hojoOnly: true } : r),
  ];
  cacheStorage = storage;
  cacheSig = sig;
  cacheHojo = hojo;
  cacheRules = result;
  return result;
}

/** 只属于用户自己的规则。覆盖系统内置的同名规则不在其中，它们属于内置视图。 */
export function loadCustomReadings(): ReadingRule[] {
  const storage = globalThis.localStorage;
  if (!storage) return [];
  return readStored(storage).rules.filter(r => !defaultWords.has(r.word));
}

export function disabledReadings() {
  const storage = globalThis.localStorage;
  return storage ? readStored(storage).disabled : new Set<string>();
}

/** 系统内置规则及其当前状态（默认 / 已修改 / 已删除）。 */
export function loadBuiltinReadings(): BuiltinReading[] {
  const storage = globalThis.localStorage;
  if (!storage) return DEFAULT_READINGS.map(rule => ({ rule, state: "default" as const }));
  const stored = readStored(storage);
  const overrides = new Map<string, ReadingRule>();
  for (const rule of stored.rules) {
    if (defaultWords.has(rule.word)) overrides.set(rule.word, rule);
  }
  return DEFAULT_READINGS.map(rule => {
    const override = overrides.get(rule.word);
    if (override) {
      return { rule: override, state: sameRule(override, rule) ? "default" as const : "modified" as const };
    }
    if (stored.disabled.has(rule.word)) return { rule, state: "deleted" as const };
    return { rule, state: "default" as const };
  });
}

function notify() {
  const target = (globalThis as { window?: EventTarget }).window ?? globalThis;
  target.dispatchEvent?.(new Event("boobox-readings"));
}

function writeState(storage: Storage, rules: ReadingRule[], disabled: Set<string>) {
  storage.setItem(key, JSON.stringify(rules));
  writeDisabled(storage, disabled);
  invalidate();
  notify();
}

/** 保存「自定义」页的规则；系统内置规则和内置覆盖不受影响。 */
export function saveCustomReadings(rules: ReadingRule[]) {
  const storage = globalThis.localStorage;
  if (!storage) return;
  const stored = readStored(storage);
  const overrides = stored.rules.filter(r => defaultWords.has(r.word));
  const custom = rules.filter(r => !defaultWords.has(r.word));
  writeState(storage, [...custom, ...overrides], new Set(stored.disabled));
}

/** 修改一条系统内置规则；与默认值完全相同时等同于恢复默认。 */
export function saveBuiltinReading(rule: ReadingRule) {
  const builtin = defaultByWord.get(rule.word);
  if (!builtin) throw new Error("不是系统内置规则");
  if (builtin.hojoOnly) rule = { ...rule, hojoOnly: true };
  const storage = globalThis.localStorage;
  if (!storage) return;
  const stored = readStored(storage);
  const index = stored.rules.findIndex(r => r.word === rule.word);
  const rules = stored.rules.filter(r => r.word !== rule.word);
  const disabled = new Set(stored.disabled);
  disabled.delete(rule.word);
  if (!sameRule(rule, builtin)) {
    if (index >= 0) rules.splice(Math.min(index, rules.length), 0, rule);
    else rules.push(rule);
  }
  writeState(storage, rules, disabled);
}

/** 把一条内置规则恢复为出厂内容，同时重新启用它。 */
export function restoreBuiltinReading(word: string) {
  if (!defaultWords.has(word)) return;
  const storage = globalThis.localStorage;
  if (!storage) return;
  const stored = readStored(storage);
  const disabled = new Set(stored.disabled);
  disabled.delete(word);
  writeState(storage, stored.rules.filter(r => r.word !== word), disabled);
}

/** 重置系统内置规则：清掉内置覆盖和停用记录，用户自定义规则保留。 */
export function resetBuiltinReadings() {
  const storage = globalThis.localStorage;
  if (!storage) return;
  const stored = readStored(storage);
  writeState(storage, stored.rules.filter(r => !defaultWords.has(r.word)), new Set());
}

/** 旧接口：按「整张生效列表」保存（会同时调整内置规则的启用状态）。 */
export function saveReadings(rules: ReadingRule[]) {
  const storage = globalThis.localStorage;
  if (!storage) return;
  const disabled = readDisabled(storage);
  const present = new Set(rules.map(r => r.word));
  for (const word of defaultWords) {
    if (present.has(word)) disabled.delete(word);
    else disabled.add(word);
  }
  writeState(storage, rules, disabled);
}

export function resetReadings() {
  const storage = globalThis.localStorage;
  if (storage) {
    storage.removeItem(key);
    storage.removeItem(offKey);
  }
  invalidate();
  notify();
}

/**
 * HOJO 强制注音 token。输入带声调的拼音（如「chóng」「lǜ」），
 * 输出官方词表使用的形式（如 `<zh_chong2>`、`<zh_lv4>`）。
 * 没有声调符号则按轻声 5 处理。
 */
export function hojoPinyinToken(pinyin: string): string | null {
  const marks: Record<string, [string, number]> = {
    "ā": ["a", 1], "á": ["a", 2], "ǎ": ["a", 3], "à": ["a", 4],
    "ē": ["e", 1], "é": ["e", 2], "ě": ["e", 3], "è": ["e", 4],
    "ī": ["i", 1], "í": ["i", 2], "ǐ": ["i", 3], "ì": ["i", 4],
    "ō": ["o", 1], "ó": ["o", 2], "ǒ": ["o", 3], "ò": ["o", 4],
    "ū": ["u", 1], "ú": ["u", 2], "ǔ": ["u", 3], "ù": ["u", 4],
    "ǖ": ["v", 1], "ǘ": ["v", 2], "ǚ": ["v", 3], "ǜ": ["v", 4],
  };
  let tone = 5;
  let base = "";
  for (const ch of pinyin.normalize("NFC").toLowerCase()) {
    const mark = marks[ch];
    if (mark) {
      base += mark[0];
      tone = mark[1];
    } else if (ch === "ü") {
      base += "v";
    } else if (ch >= "a" && ch <= "z") {
      base += ch;
    } else {
      return null;
    }
  }
  if (!base) return null;
  return `<zh_${base}${tone}>`;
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
// hojoOnly 的规则只在注音模型（目前是本地 HOJO）下参与替换。
export function correctReading(text: string, rules: ReadingRule[], hojo = false,
  trace?: (rule: ReadingRule, offset: number) => void) {
  if (!rules.length) return text;
  const active = !hojo && rules.some(r => r.hojoOnly) ? rules.filter(r => !r.hojoOnly) : rules;
  if (!active.length) return text;
  for (const rule of active) {
    if (!rule.regex) continue;
    const re = cachedRegex(rule);
    if (re) {
      if (trace) {
        const first = re.exec(text);
        if (first) trace(rule, first.index);
        re.lastIndex = 0;
      }
      text = text.replace(re, rule.replacement);
    }
  }
  let byFirst = index.get(active);
  if (!byFirst) {
    byFirst = new Map();
    for (const rule of [...active].sort((a, b) => b.word.length - a.word.length)) {
      if (rule.regex) continue;
      const first = rule.word[0];
      if (!byFirst.has(first)) byFirst.set(first, []);
      byFirst.get(first)!.push(rule);
    }
    index.set(active, byFirst);
  }
  let result = "";
  for (let i = 0; i < text.length;) {
    const match = byFirst.get(text[i])?.find(r => text.startsWith(r.word, i));
    if (match) trace?.(match, i);
    result += match?.replacement ?? text[i];
    i += match?.word.length ?? 1;
  }
  return result;
}
