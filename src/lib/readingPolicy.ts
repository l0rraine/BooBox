import { arbitrate, type WordSpan, type Candidate } from "./readingDecision";
import { readingForChar, originalRule, adaptReadings, homophoneFor, readingAdapter, rulePinyin } from "./readingAdapters";
import { mergePhonemeGroups } from "./pinyinIpa";
import { isPhrase, phraseReadings } from "./pinyinPhrases";
import { spokenSymbols } from "./ttsTiming";
import { invoke } from "@tauri-apps/api/core";
import { disabledPattern, isDefaultReading, loadReadings, disabledReadings, type ReadingRule } from "./pronunciation";

export type AutoMode = "off" | "dictionary" | "semantic" | "smart";
export type ReadingMode = AutoMode | "raw";
export interface ReadingConfig { provider: string; readingMode?: ReadingMode }
export interface Hint { offset: number; boundary: number; pinyin: string; confidence: number }
interface Analysis { hints: Hint[]; words: WordSpan[]; warning?: string }
export interface Decision {
  reason?: string;
  offset: number;
  word: string;
  value: string;
  source: string;
  /** 覆盖的原文长度（UTF-16，单字为 1） */
  length?: number;
  /** 目标读音（带调拼音，多字规则用空格分隔） */
  pinyin?: string;
  /** 0~1：列表/词典为 1，语义模型为预测置信度 */
  confidence?: number;
}
export interface ReadingPlan {
  text: string;
  hints: Hint[];
  decisions: Decision[];
  warning?: string;
}
const installedKey = "boobox.g2pw.v1";
const key = (provider: string) => "boobox.readingMode." + provider;
const enabledKey = "boobox.g2pw.enabled";
export const semanticInstalled = () => globalThis.localStorage?.getItem(installedKey) === "1";
export function semanticEnabled() {
  const saved = globalThis.localStorage?.getItem(enabledKey);
  return saved == null ? semanticInstalled() : saved === "1";
}
export function setSemanticEnabled(enabled: boolean) {
  localStorage.setItem(enabledKey, enabled ? "1" : "0");
  if (!enabled) cache.clear();
  changed();
}

export const usesSemantic = (mode?: ReadingMode) => mode === "semantic" || mode === "smart";
export const usesList = (mode: ReadingMode) => mode === "dictionary" || mode === "smart";
export function correctionMode(list: boolean, semantic: boolean): AutoMode {
  return semantic ? (list ? "smart" : "semantic") : (list ? "dictionary" : "off");
}

// 保留旧设置。公共开关和模型状态只决定能否运行，不改写各引擎的选择。
export function preferredMode(provider: string): AutoMode {
  const saved = globalThis.localStorage?.getItem(key(provider));
  if (saved === "off" || saved === "dictionary" || saved === "smart" || saved === "semantic") return saved;
  if (provider === "mimo") return "off";
  const local = provider.startsWith("hojo") || provider === "zonos3" || provider === "system";
  return local && semanticInstalled() ? "smart" : "dictionary";
}
export function readingModeFor(provider: string, mode = preferredMode(provider)): AutoMode {
  return correctionMode(usesList(mode), usesSemantic(mode) && semanticEnabled() && semanticInstalled());
}

function changed() {
  window.dispatchEvent(new Event("boobox-readings"));
}

export function setReadingMode(provider: string, mode: AutoMode) {
  localStorage.setItem(key(provider), mode);
  changed();
}

export function noteInstalled(installed: boolean) {
  const value = installed ? "1" : "0";
  if (localStorage.getItem(installedKey) === value) return;
  localStorage.setItem(installedKey, value);
  cache.clear();
  changed();
}

const layers = new WeakMap<ReadingRule[], { user: ReadingRule[]; builtin: ReadingRule[] }>();
function ruleLayers(rules: ReadingRule[]) {
  let split = layers.get(rules);
  if (!split) {
    split = { user: [], builtin: [] };
    // 面板正则有固定的级联顺序，修改后仍在原位置执行。
    for (const rule of rules) {
      (isDefaultReading(rule) || (rule.hojoOnly && rule.regex) ? split.builtin : split.user).push(rule);
    }
    layers.set(rules, split);
  }
  return split;
}

export function profile(cfg: ReadingConfig) {
  const adapter = readingAdapter(cfg.provider);
  const hojo = !!adapter.acceptsHojo;
  const mode: ReadingMode = cfg.readingMode === "raw" ? "raw" : readingModeFor(cfg.provider, cfg.readingMode);
  const semantic = usesSemantic(mode);
  const split = usesList(mode) ? ruleLayers(loadReadings(hojo)) : { user: [], builtin: [] };
  const rules = adaptReadings(split.builtin, adapter);
  const user = adaptReadings(split.user, adapter);
  const disabled = usesList(mode) ? disabledReadings() : new Set<string>();
  const signature = JSON.stringify([mode, user, rules, [...disabled], semantic && semanticInstalled()]);
  return { adapter, hojo, mode, semantic, user, rules, disabled, signature };
}

const cache = new Map<string, Promise<Analysis>>();
function analyze(text: string, offsets: number[], segment: boolean) {
  const id = JSON.stringify([text, offsets, segment]);
  const hit = cache.get(id);
  if (hit) return hit;
  const request = invoke<Analysis>("g2pw_analyze", { text, offsets, segment }).catch(error => {
    if (cache.get(id) === request) cache.delete(id);
    throw error;
  });
  cache.set(id, request);
  if (cache.size > 32) cache.delete(cache.keys().next().value!);
  return request;
}

// 长文本使用重叠窗口。只取中心区域的结果，偏移始终按原文 UTF-16 计算。
async function predict(text: string, targets: Set<number>, segment: boolean): Promise<Analysis> {
  const result: Analysis = { hints: [], words: [] };
  const chars = Array.from(text);
  let offset = 0;
  for (let start = 0; start < chars.length; start += 400) {
    const prefix = chars.slice(Math.max(0, start - 32), start).join("");
    const body = chars.slice(start, start + 400).join("");
    const right = chars.slice(start + 400, start + 432).join("");
    const offsets: number[] = [];
    for (let i = 0; i < body.length; i++) {
      if (targets.has(offset + i)) offsets.push(prefix.length + i);
    }
    if (offsets.length) {
      const part = await analyze(prefix + body + right, offsets, segment);
      const shift = offset - prefix.length;
      const end = offset + body.length;
      for (const hint of part.hints) {
        const pos = hint.offset + shift;
        if (pos >= offset && pos < end && targets.has(pos)) result.hints.push({ ...hint, offset: pos });
      }
      for (const word of part.words) {
        const start = word.start + shift, stop = word.end + shift;
        // 保留跨窗口词的完整边界，只在中心区使用其词性。
        if (stop > offset && start < end) result.words.push({ start, end: stop, pos: word.pos,
          from: Math.max(start, offset), to: Math.min(stop, end) });
      }
      if (part.warning) result.warning = part.warning;
    }
    offset += body.length;
  }
  return result;
}

// 在原文上决定读音，最后才按引擎输出。没有可靠同音字时保留原字。
const preferred: [string, number, string, string][] = [
  ["三小只", 2, "zhi1", "枝"],
  ["银行", 1, "hang2", "航"], ["银行行长", 2, "hang2", "航"], ["银行行长", 3, "zhang3", "掌"],
  ["重庆", 0, "chong2", "崇"], ["睡着了", 1, "zhao2", "着"], ["睡着啦", 1, "zhao2", "着"],
];

const fixedWords = new Set(["行长", "有着落", "有了着落", "无着落", "个着落", "妙着", "绝着", "得闲", "差生", "很差", "太差"]);
const literals = new WeakMap<ReadingRule[], Map<string, ReadingRule[]>>();
function listMatches(text: string, rules: ReadingRule[], builtin: boolean) {
  const locked = new Set<number>();
  const edits = new Map<number, Decision>();
  const matches = new Map<number, ReadingRule>();
  let byFirst = literals.get(rules);
  if (!byFirst) {
    byFirst = new Map();
    // 与 correctReading 一致：字面规则按词长降序，同首字按原顺序。
    for (const rule of [...rules].filter(r => !r.regex).sort((a, b) => b.word.length - a.word.length)) {
      const first = rule.word[0];
      if (!byFirst.has(first)) byFirst.set(first, []);
      byFirst.get(first)!.push(rule);
    }
    literals.set(rules, byFirst);
  }
  for (let i = 0; i < text.length;) {
    const match = byFirst.get(text[i])?.find(r => text.startsWith(r.word, i));
    if (!match) { i += 1; continue; }
    // 前一字与规则首字组成词典词时视为跨词匹配（如「步行长达」中的「行长」）。
    if (builtin && i > 0 && isPhrase(text.slice(i - 1, i + 1))) { i += 1; continue; }
    matches.set(i, match);
    edits.set(i, { offset:i, word:match.word, value:match.replacement, source:"多音字列表",
      length: match.word.length, pinyin: rulePinyin(match), confidence: 1 });
    for (let j = i; j < i + match.word.length; j++) locked.add(j);
    i += match.word.length;
  }
  return { locked, edits, matches };
}

// 仅映射未被正则覆盖的 UTF-16 位置。每一轮都使用原生 replace 展开捕获组和前后文。
function applyRegex(text: string, rules: ReadingRule[], trace: (rule: ReadingRule, offset: number) => void) {
  let origins = Array.from({length:text.length}, (_, i) => i);
  for (const rule of rules) {
    if (!rule.regex) continue;
    let pattern: RegExp;
    try { pattern = new RegExp(rule.word, "gu"); } catch { continue; }
    const single = new RegExp(rule.word, "yu");
    const next: number[] = [];
    let cursor = 0;
    let matched = false;
    for (const match of text.matchAll(pattern)) {
      const i = match.index!;
      if (!matched) trace(rule, i);
      matched = true;
      for (let j = cursor; j < i; j++) next.push(origins[j]);
      let size = rule.replacement.length;
      if (rule.replacement.includes("$")) {
        single.lastIndex = i;
        size = text.replace(single, rule.replacement).length - text.length + match[0].length;
      }
      for (let j = 0; j < size; j++) next.push(-1);
      cursor = i + match[0].length;
    }
    if (!matched) continue;
    for (let j = cursor; j < text.length; j++) next.push(origins[j]);
    origins = next;
    text = text.replace(pattern, rule.replacement);
  }
  const positions = new Map<number,number>();
  origins.forEach((original,i) => { if (original >= 0) positions.set(original,i); });
  return { replaced:text, positions };
}

function planReading(text: string, config: ReadingConfig) {
  const { adapter, hojo, mode, semantic, user, rules, disabled } = profile(config);
  const decisions: Decision[] = [];
  const trace = (r: ReadingRule, offset: number) => {
    decisions.push({
      offset, word:r.word, value:r.replacement, source:r.regex ? "正则规则" : "多音字列表",
      length: r.regex ? undefined : r.word.length, pinyin: rulePinyin(r), confidence: 1,
    });
  };

  const blocked = new Set<number>();
  for (const word of disabled) {
    if (!word) continue;
    const pattern = disabledPattern(word, hojo);
    if (pattern) {
      for (const match of text.matchAll(pattern)) {
        for (let i = 0; i < match[0].length; i++) blocked.add(match.index! + i);
      }
      continue;
    }
    for (let i = text.indexOf(word); i >= 0; i = text.indexOf(word, i + 1)) {
      for (let j = i; j < i + word.length; j++) blocked.add(j);
    }
  }
  // 用户字面词和停用区间在内置正则、列表及词典中不可见，保留 UTF-16 长度。
  const first = applyRegex(text, user, trace);
  const manual = listMatches(first.replaced, user, false);
  const protectedChars = new Map<number, string>();
  for (const i of blocked) {
    const pos = first.positions.get(i);
    if (pos != null) protectedChars.set(pos, text[i]);
  }
  // 用户正则的替换结果可以继续参与用户规则，但不能被内置规则再次改写。
  if (user.length) {
    const unchanged = new Set(first.positions.values());
    for (let i = 0; i < first.replaced.length; i++) {
      if (!unchanged.has(i)) protectedChars.set(i, first.replaced[i]);
    }
  }
  for (const pos of manual.locked) protectedChars.set(pos, first.replaced[pos]);
  const masked = protectedChars.size
    ? first.replaced.split("").map((ch, i) => protectedChars.has(i) ? "\uFFFC" : ch).join("")
    : first.replaced;
  // 职务“长”在智能模式下也需要结合上下文判定，暂不展开为注音。
  const title = mode === "smart" ? rules.find(r => r.regex && originalRule(r).replacement === "掌") : undefined;
  const { replaced, positions: after } = applyRegex(masked, title ? rules.filter(r => r !== title) : rules, trace);
  const { locked, edits, matches } = listMatches(replaced, rules, true);
  const positions = new Map<number, number>();
  for (const [orig, i] of first.positions) {
    const pos = after.get(i);
    if (pos != null && !protectedChars.has(i)) positions.set(orig, pos);
  }
  const restored = new Map<number, string>();
  for (const [i, ch] of protectedChars) {
    const pos = after.get(i);
    if (pos != null) restored.set(pos, ch);
  }
  for (const [i, edit] of manual.edits) {
    const pos = after.get(i);
    if (pos != null) edits.set(pos, edit);
  }

  const candidates = new Map<number, Candidate>();
  if (usesList(mode)) {
    for (const [pos, fix] of phraseReadings(replaced)) candidates.set(pos, { ...fix, source: "拼音词典" });
  }
  if (title) {
    for (const match of replaced.matchAll(new RegExp(title.word, "gu"))) {
      const pos = match.index!;
      candidates.set(pos, { start: pos - 1, word: replaced.slice(pos - 1, pos + 1), pinyin: "zhang3", source: "职务规则" });
    }
  }
  // 仅将能逐字解释的内置替换拆成候选。自定义、停用、姓氏及固定读音不参与竞争。
  if (mode === "smart") {
    for (const [start, rule] of matches) {
      const { word, replacement } = originalRule(rule);
      if (word.startsWith("姓") || fixedWords.has(word) || word.length !== replacement.length) continue;
      const changes: [number, Candidate][] = [];
      for (let j = 0; j < word.length; j++) {
        if (word[j] === replacement[j]) continue;
        const pinyin = readingForChar(replacement[j]);
        if (!pinyin) { changes.length = 0; break; }
        changes.push([start + j, { word, start, pinyin, homophone: replacement[j], source: "多音字列表" }]);
      }
      if (!changes.length) continue;
      edits.delete(start);
      for (let j = 0; j < word.length; j++) locked.delete(start + j);
      for (const [pos, candidate] of changes) {
        candidates.set(pos, candidate);
      }
    }
  }

  function choose(offset: number, pinyin: string, homophone: string | undefined, source: string, confidence: number, reason?: string) {
    const pos = positions.get(offset);
    if (pos == null || locked.has(pos) || edits.has(pos)) return;
    // 纯文本引擎已能直接读出的字不替换，避免“来 → 崃”等无意义改写。
    if (!adapter.annotate && readingForChar(text[offset]) === pinyin) return;
    const value = adapter.annotate?.(pinyin) ?? homophone;
    if (!value || value === text[offset]) return;
    edits.set(pos, { offset, word:text[offset], value, source, length: 1, pinyin, confidence, reason });
  }

  if (semantic && usesList(mode)) {
    for (const [word, index, py, homophone] of preferred) {
      for (let i = text.indexOf(word); i >= 0; i = text.indexOf(word, i + 1)) {
        const pos = positions.get(i + index);
        if (pos == null || locked.has(pos)) continue;
        // 不能截取已命中词条的尾字，例如“隆重庆祝”中的“重庆”。
        const existing = candidates.get(pos);
        if (existing?.source === "多音字列表" && existing.start < pos - index) continue;
        choose(i + index, py, homophone, "精选词典", 1);
        locked.add(pos);
      }
    }
  }

  const targets = new Set<number>();
  for (const [orig, pos] of positions) {
    if (locked.has(pos) || edits.has(pos) || text[orig] === "一" || text[orig] === "不") continue;
    if (semantic && /\p{Script=Han}/u.test(text[orig])) targets.add(orig);
  }

  function finish(hints: Hint[], warning?: string, words: WordSpan[] = []): ReadingPlan {
    const predictions = new Map(hints.map(h => [h.offset, h]));
    const spans = new Map<number, WordSpan>();
    for (const word of words) {
      for (let i = word.from ?? word.start; i < (word.to ?? word.end); i++) spans.set(i, word);
    }
    for (const [orig, pos] of positions) {
      if (locked.has(pos) || edits.has(pos)) continue;
      const candidate = candidates.get(pos);
      if (text[orig] === "一" || text[orig] === "不") {
        if (candidate?.source === "多音字列表") choose(orig, candidate.pinyin, candidate.homophone, candidate.source, 1);
        continue;
      }
      const hint = targets.has(orig) ? predictions.get(orig) : undefined;
      const choice = arbitrate(text, orig, candidate && { ...candidate, start: orig + candidate.start - pos },
        hint, spans.get(orig), mode === "smart");
      if (choice) choose(orig, choice.pinyin, choice.homophone ?? homophoneFor(choice.pinyin),
        choice.source, choice.confidence, choice.reason);
    }
    let output = "";
    for (let i = 0; i < replaced.length;) {
      const edit = edits.get(i);
      output += edit?.value ?? restored.get(i) ?? replaced[i];
      i += edit?.word.length ?? 1;
    }
    if (adapter.acceptsIpa) output = mergePhonemeGroups(output);
    return { text: mode === "raw" ? output : spokenSymbols(output), hints, warning,
      decisions: [...decisions, ...edits.values()].sort((a,b) => a.offset - b.offset) };
  }
  return { targets, finish, segment: mode === "smart" };
}

export async function prepareReading(text: string, config: ReadingConfig, knownHints?: Hint[]): Promise<ReadingPlan> {
  const plan = planReading(text, config);
  if (!plan.targets.size) return plan.finish([]);
  if (knownHints) return plan.finish(knownHints);
  let analysis: Analysis;
  try {
    analysis = await predict(text, plan.targets, plan.segment);
  } catch (error) {
    return plan.finish([], "语义引擎不可用，已跳过语义分析。" + String(error));
  }
  return plan.finish(analysis.hints, analysis.warning, analysis.words);
}

/** 同步纠错（不含模型预测），供系统 TTS 的偏移计算使用。 */
export function prepareReadingText(text: string, config: ReadingConfig) {
  return planReading(text, config).finish([]).text;
}

// 保留系统 TTS 的逐句回调。用相邻句作上下文，按原文偏移分发预测。
export async function prepareSystemLines(lines: string[], cfg: ReadingConfig) {
  const targets = new Set<number>();
  let cursor = 0;
  const plans = lines.map(text => {
    const start = cursor;
    cursor += text.length + 1;
    const plan = planReading(text, cfg);
    for (const offset of plan.targets) targets.add(start + offset);
    return { start, end: start + text.length, plan };
  });
  const empty: Analysis = { hints: [], words: [] };
  const { hints, words } = targets.size
    ? await predict(lines.join("\n"), targets, plans[0].plan.segment).catch(() => empty) : empty;
  return plans.map(({ start, end, plan }) => {
    const local = hints.filter(h => h.offset >= start && h.offset < end)
      .map(h => ({ ...h, offset:h.offset-start }));
    const spans = words.filter(w => w.start >= start && w.end <= end).map(w => ({
      start: w.start - start, end: w.end - start, pos: w.pos,
      from: (w.from ?? w.start) - start, to: (w.to ?? w.end) - start,
    }));
    return plan.finish(local, undefined, spans).text;
  });
}
