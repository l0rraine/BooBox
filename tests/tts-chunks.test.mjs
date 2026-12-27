import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { buildSync } from "esbuild";

const bundle = buildSync({
  stdin: {
    contents: 'export * from "./src/lib/ttsChunks"; export { createTtsPlayer } from "./src/lib/tts";',
    resolveDir: process.cwd(),
  },
  bundle: true, write: false, format: "iife", globalName: "reader",
}).outputFiles[0].text;
const tick = () => new Promise(setImmediate);
const audioFor = text => ({ data_url: text, audio_ms: text.length * 200, synth_ms: text.length * 80 });

function setup(provider = "hojo40", synth = audioFor) {
  const calls = [], played = [], cues = [], errors = [];
  const window = Object.assign(new EventTarget(), {
    setTimeout, clearTimeout,
    __TAURI_INTERNALS__: { invoke: async (_, {args}) => {
      calls.push(args.text);
      return synth(args.text, calls.length);
    }},
  });
  const context = vm.createContext({
    window, document: new EventTarget(), setTimeout, clearTimeout, Event,
    Audio: class {
      currentTime = 0;
      paused = true;
      ended = false;
      set src(text) {
        this.currentTime = 0;
        this.ended = false;
        this.duration = text.length / 5;
        this.text = text;
      }
      get src() { return this.text; }
      async play() { this.paused = false; played.push(this.src); }
      pause() { this.paused = true; }
      removeAttribute() { this.text = ""; }
      finish() { this.ended = true; this.onended(); }
    },
  });
  vm.runInContext(bundle, context);
  const player = context.reader.createTtsPlayer({provider});
  player.onIndex = item => cues.push(item);
  player.onError = error => errors.push(error);
  return { ...context.reader, calls, played, cues, errors, player };
}

const {buildSpeakItems, planBatch, SpeechPace, openingText} = setup();

test("无标点不硬切，保留跨旧预算点的三小只、时间、金额和版本号", () => {
  for (const word of ["三小只", "12:30", "２３：５９", "1,234.56", "2008/12/31", "v1.2.3"]) {
    const raw = "甲".repeat(109) + word + "乙".repeat(70);
    for (const maxChars of [22, 110]) {
      const items = buildSpeakItems([raw], {maxChars});
      assert.equal(items.length, 1);
      assert.equal(items[0].text, raw);
    }
  }
});

test("长句只沿标点拆开，收尾引号、连续省略号及原文偏移保持完整", () => {
  const raw = "  “好？！”  😀" + "甲".repeat(25) + "……" + "乙".repeat(25) + "，" + "丙".repeat(24) + "，走。";
  const items = buildSpeakItems(["略",raw], {fromPara:1, offset:2});
  assert.equal(items.length, 4);
  assert.equal(items[0].text, "“好？！”");
  assert.ok(items[1].text.endsWith("……"));
  assert.ok(items[3].text.endsWith("，走。"));
  for (const it of items) {
    assert.equal(it.para, 1);
    assert.equal(raw.slice(it.offset, it.offset + it.text.length), it.text);
  }
  assert.equal(buildSpeakItems([raw], {offset: items[2].offset, limit: 1})[0].text, items[2].text);
});

test("缓冲充分时多合并，合成变慢或余量不足时只减少自然单元数", () => {
  const pace = new SpeechPace();
  const raw = ["甲","乙","丙","丁"].map(c => c.repeat(18) + "。").join("");
  const items = buildSpeakItems([raw]);
  pace.observe(40, 4000, 8000);
  const low = planBatch(items, 0, pace.budget(1200));
  const high = planBatch(items, 0, pace.budget(15000));
  assert.equal(low.end, 1);
  assert.equal(high.end, 3);
  for (let i = 0; i < 8; i++) pace.observe(40, 14000, 8000);
  assert.ok(planBatch(items, 0, pace.budget(15000)).end < high.end);
  assert.equal(pace.leadMs(100, 2000), 1500);
  assert.equal(pace.leadMs(10, 8000), 0);
});

for (const provider of ["hojo40", "hojo80", "mimo"]) {
  test(provider + " 合并短对话、复用跨章预热，批内跟读及跳转保留原句索引", async () => {
    const {player, calls, cues, played} = setup(provider);
    const paras = ["“走。”", "“嗯。”", "“好！”", "三小只挤在门口，等着他回来。"];
    const items = buildSpeakItems(paras);
    await player.warm([openingText(paras)]);
    player.start(items);
    await tick();
    assert.deepEqual(calls, [paras.join("\n")]);
    assert.deepEqual(played, calls);
    const audio = player.audioElement;
    audio.currentTime = audio.duration * 0.85;
    audio.ontimeupdate();
    assert.deepEqual(cues, [...items]);
    audio.finish();
    await tick();
    assert.equal(player.state, "idle");
    player.start(items, 2);
    await tick();
    assert.equal(cues.at(-1), items[2]);
    assert.equal(played.at(-1), paras.slice(2).join("\n"));
    player.stop();
  });
}

test("当前音频消耗后按实际剩余时间和已完成预取计算下一批，排除正在合成的音频", async () => {
  let resolve;
  const pending = new Promise(r => resolve = r);
  const {player, calls} = setup("mimo", (text,n) =>
    n === 2 ? pending : {data_url:text, audio_ms:6000, synth_ms:text.length*80});
  const raw = ["甲","乙","丙","丁","戊","己","庚","辛","壬"].map(c=>c.repeat(19)+"。");
  player.start(buildSpeakItems([raw.join("")]));
  await tick();
  assert.equal(calls.length, 2);
  assert.equal(calls[1], raw.slice(1,3).join(""));
  player.audioElement.currentTime = 5.8;
  resolve({data_url:calls[1],audio_ms:3000,synth_ms:4000});
  await tick();
  assert.equal(calls[2], raw[3]);
  player.stop();
});

test("超限发生在预取时，拆开的两批和后续原文按顺序各播放一次", async () => {
  const {player, calls, played, errors} = setup("hojo80", (text,n) => {
    if (n === 2) throw new Error("生成达到上限 1024 仍未收尾");
    return audioFor(text);
  });
  const parts = ["甲".repeat(34)+"。", "乙".repeat(23)+"。", "丙".repeat(24)+"。", "丁".repeat(30)+"。"];
  player.start(buildSpeakItems([parts.join("")]));
  await tick();
  assert.equal(calls[1], parts[1]+parts[2]);
  for (let i=0; i<parts.length; i++) {
    player.audioElement.finish();
    await tick();
  }
  assert.deepEqual(played, parts);
  assert.equal(player.state, "idle");
  assert.deepEqual(errors, []);
});

test("播放追上在途请求时复用同一批，跳转后旧请求不能串入新队列", async () => {
  let resolve;
  const pending = new Promise(r => resolve = r);
  const {player, calls, played} = setup("mimo", (text,n) => n === 2 ? pending : audioFor(text));
  const lines = ["甲","乙","丙"].map(c=>c.repeat(35)+"。");
  player.start(buildSpeakItems(lines));
  await tick();
  player.audioElement.finish();
  await tick();
  assert.equal(player.state, "buffering");
  assert.equal(calls.length, 2);
  player.start(buildSpeakItems(["新章节。"]));
  resolve(audioFor(calls[1]));
  await tick();
  assert.deepEqual(played, [lines[0],"新章节。"]);
  assert.equal(calls.length, 3);
  player.stop();
});

for (const provider of ["hojo40","hojo80"]) {
  test(provider + " 实际撞到生成上限才允许按词界重试，同一原句两半都要播完", async () => {
    const {player, calls, played, errors} = setup(provider, (text,n) => {
      if (n === 1) throw new Error("生成达到上限 1024 仍未收尾");
      return audioFor(text);
    });
    const raw = "小猫在院子里追着落叶跑了好几圈才发现三小只里面最小的那只已经躲到树下睡着了。";
    player.start(buildSpeakItems([raw]));
    await tick();
    // 「着」是助词，内置纠音只应命中「落叶」，不能跨词命中「着落」。
    assert.equal(calls[0], raw.replace("落叶","洛叶"));
    assert.equal(calls.length,3);
    assert.ok(calls.slice(1).some(part=>part.includes("三小只")));
    player.audioElement.finish();
    await tick();
    assert.equal(played.length,2);
    assert.equal(played.join(""),calls[0]);
    player.audioElement.finish();
    await tick();
    assert.equal(player.state,"idle");
    assert.deepEqual(errors,[]);
  });
}
