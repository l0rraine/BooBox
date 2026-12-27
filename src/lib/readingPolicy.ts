import { spokenSymbols } from "./ttsTiming";
import { invoke } from "@tauri-apps/api/core";
import { correctReading, loadReadings, manualReadings, type ReadingRule } from "./pronunciation";

export type AutoMode = "off" | "dictionary" | "smart";
export type ReadingMode = AutoMode | "raw";
export interface ReadingConfig { provider: string; readingMode?: ReadingMode }
export interface Hint { offset: number; boundary: number; pinyin: string; confidence: number }
export interface Decision { offset: number; word: string; value: string; source: string }
export interface ReadingPlan {
  text: string;
  hints: Hint[];
  decisions: Decision[];
  warning?: string;
}
const installedKey = "boobox.wetts.v1";
const key = (provider: string) => "boobox.readingMode." + provider;
export function readingModeFor(provider: string): AutoMode {
  const saved = globalThis.localStorage?.getItem(key(provider));
  if (saved === "off" || saved === "dictionary" || saved === "smart") return saved;
  if (provider === "mimo") return "off";
  return provider.startsWith("hojo") && globalThis.localStorage?.getItem(installedKey) === "1"
    ? "smart" : "dictionary";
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

export function profile(cfg: ReadingConfig) {
  const hojo = cfg.provider === "hojo40" || cfg.provider === "hojo80";
  const mode = cfg.readingMode ?? "dictionary";
  const manual = manualReadings(hojo);
  const rules = mode === "raw" ? [] : mode === "dictionary" ? loadReadings(hojo) : manual.rules;
  const signature = JSON.stringify([mode, rules, mode === "smart" && [...manual.disabled],
    mode === "smart" && globalThis.localStorage?.getItem(installedKey)]);
  return { hojo, mode, rules, disabled: manual.disabled, signature };
}

const cache = new Map<string, Promise<Hint[]>>();
function analyze(text: string) {
  const hit = cache.get(text);
  if (hit) return hit;
  const request = invoke<Hint[]>("wetts_analyze", { text }).catch(error => {
    if (cache.get(text) === request) cache.delete(text);
    throw error;
  });
  cache.set(text, request);
  if (cache.size > 32) cache.delete(cache.keys().next().value!);
  return request;
}

// 长文本使用重叠窗口。只取中心区域的结果，偏移始终按原文 UTF-16 计算。
async function predict(text: string): Promise<Hint[]> {
  const result: Hint[] = [];
  const chars = Array.from(text);
  let offset = 0;
  for (let start = 0; start < chars.length; start += 400) {
    const prefix = chars.slice(Math.max(0, start - 32), start).join("");
    const body = chars.slice(start, start + 400).join("");
    const right = chars.slice(start + 400, start + 432).join("");
    for (const hint of await analyze(prefix + body + right)) {
      const pos = hint.offset - prefix.length;
      if (pos >= 0 && pos < body.length) result.push({ ...hint, offset: offset + pos });
    }
    offset += body.length;
  }
  return result;
}

// 在原文上决定读音，最后才按引擎输出。没有可靠同音字时保留原字。
const preferred: [string, number, string, string][] = [
  ["银行", 1, "hang2", "航"], ["银行行长", 2, "hang2", "航"], ["银行行长", 3, "zhang3", "掌"],
  ["重庆", 0, "chong2", "崇"], ["睡着了", 1, "zhao2", "着"], ["睡着啦", 1, "zhao2", "着"],
];
const supported: Record<string, Record<string, string>> = {
  "只": { zhi1: "枝", zhi3: "只" },
  "着": { zhe5: "着", zhuo2: "桌", zhao1: "招", zhao2: "着" },
  "行": { hang2: "航", xing2: "行" }, "长": { chang2: "常", zhang3: "掌" },
  "重": { chong2: "崇", zhong4: "重" }, "乐": { yue4: "月", le4: "乐" },
  "还": { huan2: "环", hai2: "还" }, "朝": { zhao1: "招", chao2: "朝" },
  "觉": { jiao4: "叫", jue2: "觉" }, "数": { shu3: "鼠", shu4: "数" },
  "角": { jue2: "决", jiao3: "角" }, "调": { diao4: "调", tiao2: "条" },
  "弹": { tan2: "谈", dan4: "弹" }, "藏": { zang4: "葬", cang2: "藏" },
};

function manualMatches(text: string, rules: ReadingRule[]) {
  const locked = new Set<number>();
  const edits = new Map<number, Decision>();
  correctReading(text, rules.filter(r => !r.regex), true, (r,i) => {
    edits.set(i, { offset:i, word:r.word, value:r.replacement, source:"手动纠音" });
    for (let j = i; j < i + r.word.length; j++) locked.add(j);
  });
  return { locked, edits };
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

export async function prepareReading(text: string, config: ReadingConfig, knownHints?: Hint[]): Promise<ReadingPlan> {
  const { mode, hojo, rules, disabled } = profile(config);
  const decisions: Decision[] = [];
  const trace = (r: ReadingRule, offset: number) => {
    decisions.push({ offset, word:r.word, value:r.replacement, source:r.regex ? "正则规则" : "手动纠音" });
  };
  if (mode !== "smart") {
    const manual = new Set(manualReadings(hojo).rules);
    const output = correctReading(text, rules, hojo, (rule, offset) => {
      trace(rule, offset);
      if (!manual.has(rule)) decisions[decisions.length - 1].source = "内置词典";
    });
    return { text:mode === "raw" ? output : spokenSymbols(output), hints:[], decisions };
  }

  let hints: Hint[] = [];
  let warning: string | undefined;
  try {
    hints = knownHints ?? await predict(text);
  } catch (error) {
    warning = "智能模型不可用，已使用手动和精选词典。" + String(error);
  }

  const { replaced, positions } = applyRegex(text, rules, trace);
  const { locked, edits } = manualMatches(replaced, rules);
  const blocked = new Set<number>();
  for (const word of disabled) {
    if (!word) continue;
    for (let i = text.indexOf(word); i >= 0; i = text.indexOf(word, i + 1)) {
      for (let j = i; j < i + word.length; j++) blocked.add(j);
    }
  }
  function choose(offset: number, pinyin: string, homophone: string, source: string) {
    const pos = positions.get(offset);
    if (pos == null || blocked.has(offset) || locked.has(pos) || edits.has(pos)) return;
    const value = hojo ? "<zh_" + pinyin + ">" : homophone;
    if (value === text[offset]) return;
    edits.set(pos, { offset, word:text[offset], value, source });
  }
  for (const [word, index, py, homophone] of preferred) {
    for (let i = text.indexOf(word); i >= 0; i = text.indexOf(word, i + 1)) {
      choose(i + index, py, homophone, "精选词典");
    }
  }
  for (const h of hints) {
    const ch = text[h.offset];
    const homophone = supported[ch]?.[h.pinyin];
    if (!homophone || h.confidence < 0.75) continue;
    // “只”是副词时保留原文。只对量词等少量场景向纯文本引擎推荐同音字。
    if (!hojo && (h.confidence < 0.9 || h.pinyin !== "zhi1"
      || !text.slice(0, h.offset + 1).endsWith("三小只"))) continue;
    choose(h.offset, h.pinyin, homophone, "智能预测");
  }
  let output = "";
  for (let i = 0; i < replaced.length;) {
    const edit = edits.get(i);
    output += edit?.value ?? replaced[i];
    i += edit?.word.length ?? 1;
  }
  return { text:spokenSymbols(output), hints, warning, decisions:[...decisions, ...edits.values()].sort((a,b)=>a.offset-b.offset) };
}

// 保留系统 TTS 的逐句回调。用相邻句作上下文，按原文偏移分发预测。
export async function prepareSystemLines(lines: string[], cfg: ReadingConfig) {
  const hints = await predict(lines.join("\n")).catch(() => []);
  let cursor = 0;
  return Promise.all(lines.map(async text => {
    const start = cursor;
    cursor += text.length + 1;
    const local = hints.filter(h => h.offset >= start && h.offset < start + text.length)
      .map(h => ({ ...h, offset:h.offset-start }));
    return (await prepareReading(text, cfg, local)).text;
  }));
}
