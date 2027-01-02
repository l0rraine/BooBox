/**
 * 拼音（带调数字，如 "hang2"）→ ZONOS3-Mini 音素组的 IPA。
 *
 * 模型通过 U+E000 IPA U+E001 音素组读取指定读音，组内每个字符必须是
 * `text_tokenizer_spec.phonemes.symbols` 里的音素符号（共 136 个，见
 * models/web/backbone/manifest.json）。这里只使用该表里的符号：声调写成
 * 五度声调字母 ˥ ˦ ˧ ˨ ˩，舌尖元音写成 ɨ（表里没有 ɿ/ʅ），轻声不加调号。
 */
export const ZONOS_PHONEMES: ReadonlySet<string> = new Set(Array.from(
  "abcdefhijklmnopqrstuvwxyz" + "²³¹ãäæçïðõøħĩŋœũɐɑɒɓɔɕɖɗɘəɚɛɜɝɟɡɣɤɥɦɧɨɪɫɭɯɰɱɲɳɴɵɸɹɻɽɾʀʁʂʃʈʉʊʋʌʍʎʏʐʑʒʔʕʝʰʱʲʷʼˀːˣˤ˥˦˧˨˩"
  + "̝̞̟̠̥̩̪̯̹͈̃̊̍̚͡βθχᵝẽỹ⁴⁵⁻⁽⁾",
));

const TONES: Record<number, string> = { 1: "˥", 2: "˧˥", 3: "˨˩˦", 4: "˥˩", 5: "" };

const INITIALS: Record<string, string> = {
  b: "p", p: "pʰ", m: "m", f: "f", d: "t", t: "tʰ", n: "n", l: "l",
  g: "k", k: "kʰ", h: "x", j: "tɕ", q: "tɕʰ", x: "ɕ",
  zh: "ʈʂ", ch: "ʈʂʰ", sh: "ʂ", r: "ʐ", z: "ts", c: "tsʰ", s: "s",
};

const BASE_FINALS: Record<string, string> = {
  a: "a", o: "o", e: "ɤ", ai: "aɪ", ei: "eɪ", ao: "ɑʊ", ou: "oʊ",
  an: "an", en: "ən", ang: "ɑŋ", eng: "əŋ", ong: "ʊŋ",
};
const I_FINALS: Record<string, string> = {
  i: "i", ia: "ja", ie: "jɛ", iao: "jɑʊ", iu: "joʊ", ian: "jɛn",
  in: "in", iang: "jɑŋ", ing: "iŋ", iong: "jʊŋ",
};
const U_FINALS: Record<string, string> = {
  u: "u", ua: "wa", uo: "wo", uai: "waɪ", ui: "weɪ", uan: "wan",
  un: "wən", uang: "wɑŋ", ueng: "wəŋ",
};
const V_FINALS: Record<string, string> = { v: "y", ve: "ɥe", van: "ɥɛn", vn: "yn" };
const JQX_FINALS: Record<string, string> = { u: "y", ue: "ɥe", uan: "ɥɛn", un: "yn" };
const APICAL_FINALS: Record<string, string> = { i: "ɨ" };

const ZERO_FINALS: Record<string, string> = {
  a: "a", o: "o", e: "ɤ", ai: "aɪ", ei: "eɪ", ao: "ɑʊ", ou: "oʊ",
  an: "an", en: "ən", ang: "ɑŋ", eng: "əŋ", er: "ɚ",
  yi: "i", ya: "ja", ye: "jɛ", yao: "jɑʊ", you: "joʊ", yan: "jɛn",
  yin: "in", yang: "jɑŋ", ying: "iŋ", yong: "jʊŋ", yo: "jo",
  wu: "u", wa: "wa", wo: "wo", wai: "waɪ", wei: "weɪ", wan: "wan",
  wen: "wən", wang: "wɑŋ", weng: "wəŋ",
  yu: "y", yue: "ɥe", yuan: "ɥɛn", yun: "yn",
};

const SYLLABLES = new Map<string, string>();
function add(initial: string, finals: Record<string, string>) {
  const head = INITIALS[initial] ?? "";
  for (const [spelling, ipa] of Object.entries(finals)) {
    SYLLABLES.set(initial + spelling, head + ipa);
  }
}
for (const initial of ["b", "p", "m"]) add(initial, { ...BASE_FINALS, ...I_FINALS, u: "u" });
add("f", { ...BASE_FINALS, u: "u" });
for (const initial of ["d", "t", "n", "l"]) add(initial, { ...BASE_FINALS, ...I_FINALS, ...U_FINALS });
for (const initial of ["n", "l"]) add(initial, V_FINALS);
for (const initial of ["g", "k", "h"]) add(initial, { ...BASE_FINALS, ...U_FINALS });
for (const initial of ["j", "q", "x"]) add(initial, { ...I_FINALS, ...JQX_FINALS });
for (const initial of ["zh", "ch", "sh", "r", "z", "c", "s"]) {
  add(initial, { ...BASE_FINALS, ...U_FINALS, ...APICAL_FINALS });
}
for (const [spelling, ipa] of Object.entries(ZERO_FINALS)) SYLLABLES.set(spelling, ipa);

const ACCENTS: Record<string, [string, number]> = {
  "ā": ["a", 1], "á": ["a", 2], "ǎ": ["a", 3], "à": ["a", 4],
  "ē": ["e", 1], "é": ["e", 2], "ě": ["e", 3], "è": ["e", 4],
  "ī": ["i", 1], "í": ["i", 2], "ǐ": ["i", 3], "ì": ["i", 4],
  "ō": ["o", 1], "ó": ["o", 2], "ǒ": ["o", 3], "ò": ["o", 4],
  "ū": ["u", 1], "ú": ["u", 2], "ǔ": ["u", 3], "ù": ["u", 4],
  "ǖ": ["v", 1], "ǘ": ["v", 2], "ǚ": ["v", 3], "ǜ": ["v", 4],
};

function parsePinyin(raw: string): { syllable: string; tone: number } | null {
  let s = raw.trim().toLowerCase().normalize("NFC");
  if (!s) return null;
  let tone = 5;
  const last = s.at(-1)!;
  if (last >= "1" && last <= "5") {
    tone = Number(last);
    s = s.slice(0, -1);
  } else {
    let base = "";
    for (const ch of s) {
      const mark = ACCENTS[ch];
      if (mark) {
        base += mark[0];
        tone = mark[1];
      } else {
        base += ch;
      }
    }
    s = base;
  }
  s = s.replace(/ü/g, "v").replace(/u:/g, "v");
  if (!s || !/^[a-z]+$/.test(s)) return null;
  return { syllable: s, tone };
}

/** 拼音 → IPA（带五度声调字母）；不在音节表或含模型不认识的音素时返回 null。 */
export function pinyinToIpa(pinyin: string): string | null {
  const parsed = parsePinyin(pinyin);
  if (!parsed) return null;
  const base = SYLLABLES.get(parsed.syllable);
  if (!base) return null;
  const ipa = base + (TONES[parsed.tone] ?? "");
  return isZonosPhonemeText(ipa) ? ipa : null;
}

/** 整段文本是否都由模型的音素符号组成（音素组里每个码点都必须认识）。 */
export function isZonosPhonemeText(text: string): boolean {
  if (!text) return false;
  for (const ch of text) if (!ZONOS_PHONEMES.has(ch)) return false;
  return true;
}

/** 把相邻的音素组合并成一个组：模型对紧挨着的两个组会重复或乱读。 */
export function mergePhonemeGroups(text: string): string {
  let out = text;
  for (;;) {
    const next = out.replace(/\uE001\uE000/g, "");
    if (next === out) return out;
    out = next;
  }
}
