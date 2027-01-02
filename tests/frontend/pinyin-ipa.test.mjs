import assert from "node:assert/strict";
import test from "node:test";
import { pinyinToIpa, isZonosPhonemeText, mergePhonemeGroups, ZONOS_PHONEMES } from "../../src/lib/pinyinIpa.ts";

test("普通话声母、韵母、声调与零声母转写", () => {
  const cases = {
    ma1: "ma˥", ma2: "ma˧˥", ma3: "ma˨˩˦", ma4: "ma˥˩",
    hang2: "xɑŋ˧˥", chong2: "ʈʂʰʊŋ˧˥", zhang3: "ʈʂɑŋ˨˩˦", zhe5: "ʈʂɤ",
    de5: "tɤ", le4: "lɤ˥˩", yue4: "ɥe˥˩", nv3: "ny˨˩˦", "lü4": "ly˥˩",
    zhi1: "ʈʂɨ˥", chi2: "ʈʂʰɨ˧˥", shi4: "ʂɨ˥˩", ri4: "ʐɨ˥˩",
    zi1: "tsɨ˥", ci2: "tsʰɨ˧˥", si1: "sɨ˥", er2: "ɚ˧˥",
    jue2: "tɕɥe˧˥", jun1: "tɕyn˥", qu4: "tɕʰy˥˩", yuan2: "ɥɛn˧˥",
    yin2: "in˧˥", weng1: "wəŋ˥", shui3: "ʂweɪ˨˩˦", xiong2: "ɕjʊŋ˧˥",
  };
  for (const [py, ipa] of Object.entries(cases)) assert.equal(pinyinToIpa(py), ipa, py);
});

test("转换结果只使用模型音素符号，无法转换时返回 null", () => {
  assert.equal(ZONOS_PHONEMES.size, 136);
  for (const py of [
    "a1", "e2", "ai4", "ei4", "ao3", "ou4", "an1", "en2", "ang4", "eng1", "dong1",
    "ya2", "wu3", "yu2", "wen2", "yong3", "lv4", "lve4", "nve4", "juan1",
    "qiong2", "zhuan4", "chun2", "guang3", "kuai4", "hua1", "dia3", "niu2", "liao3",
  ]) {
    const ipa = pinyinToIpa(py);
    assert.ok(ipa, py);
    assert.ok(isZonosPhonemeText(ipa), py + " → " + ipa);
  }
  assert.equal(pinyinToIpa(""), null);
  assert.equal(pinyinToIpa("qqq1"), null);
  assert.equal(pinyinToIpa("hang6"), null);
  assert.equal(isZonosPhonemeText(""), false);
  assert.equal(isZonosPhonemeText("xɑŋɿ"), false);
});

test("相邻音素组合并成一个组", () => {
  const g = s => "\uE000" + s + "\uE001";
  assert.equal(mergePhonemeGroups(`银${g("xɑŋ˧˥")}${g("ʈʂɑŋ˨˩˦")}。`), `银${g("xɑŋ˧˥ʈʂɑŋ˨˩˦")}。`);
  assert.equal(mergePhonemeGroups(`${g("a˥")}${g("b˥")}${g("c˥")}`), g("a˥b˥c˥"));
  assert.equal(mergePhonemeGroups(`银${g("xɑŋ˧˥")}行`), `银${g("xɑŋ˧˥")}行`);
});
