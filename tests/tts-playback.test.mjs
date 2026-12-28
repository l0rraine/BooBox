import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { buildSync } from "esbuild";

const bundle = buildSync({
  stdin: { contents: 'export { createTtsPlayer, readerTtsConfig } from "./src/lib/tts"; export { saveReadings } from "./src/lib/pronunciation";', resolveDir:process.cwd() },
  bundle:true,write:false,format:"iife",globalName:"reader"
}).outputFiles[0].text;

test("锁屏丢失 ended 时补一次续播，暂停和停止后不抢播", async () => {
  const window = Object.assign(new EventTarget(), {
    setTimeout, clearTimeout,
    __TAURI_INTERNALS__: { invoke: async () => ({ data_url:"mock", audio_ms:1000 }) },
  });
  const context = vm.createContext({
    window, Event, document:Object.assign(new EventTarget(), {hidden:true}), setTimeout, clearTimeout,
    Audio:class {async play(){} pause(){} removeAttribute(){}},
  });
  vm.runInContext(bundle, context);
  const player = context.reader.createTtsPlayer({provider:"hojo40", readingMode:"raw"});
  const check = () => window.dispatchEvent(new Event("boobox-playback-check"));
  let ends = 0;
  player.onEnd = () => ends++;
  for (const action of ["pause","stop","play"]) {
    player.start([{text:"山雨初歇。",para:0}]);
    await new Promise(setImmediate);
    const audio = player.audioElement;
    const late = audio.onended;
    if (action !== "play") player[action]();
    audio.ended = true;
    check();
    check();
    late();
    assert.equal(ends, action === "play" ? 1 : 0);
    audio.ended = false;
    player.stop();
  }
});

test("修改默认引擎不影响 Hojo 续读，显式应用或重新起播才采用新配置", async () => {
  const spoken = [];
  const window = Object.assign(new EventTarget(), {
    setTimeout, clearTimeout,
    __TAURI_INTERNALS__: { invoke: async (_, {args}) => {
      spoken.push([args.provider, args.voice, args.speed]);
      return {data_url:"mock", synth_ms:10, audio_ms:1000};
    }},
  });
  const context = vm.createContext({
    window, Event, document:new EventTarget(), setTimeout, clearTimeout,
    localStorage:{getItem:()=>null},
    Audio:class {async play(){} pause(){} removeAttribute(){}},
  });
  vm.runInContext(bundle, context);
  const {createTtsPlayer, readerTtsConfig} = context.reader;
  const settings = {ttsProvider:"hojo40", ttsVoice:"hojo_zh_f_01", ttsSpeeds:{hojo40:1.2}};
  const active = readerTtsConfig(settings);
  const player = createTtsPlayer(active);
  try {
    for (const provider of ["system", "mimo"]) {
      settings.ttsProvider = provider;
      settings.ttsVoice = provider === "system" ? "" : "mimo_default";
      settings.ttsSpeeds.hojo40 = 1.5;
      const continued = readerTtsConfig(settings, active);
      assert.equal(continued.provider, "hojo40");
      player.setConfig(continued);
      player.start([{text:provider === "system" ? "第一章" : "第二章", para:0}]);
      await new Promise(setImmediate);
      assert.equal(player.state, "playing");
      assert.deepEqual(spoken.at(-1), ["hojo40","hojo_zh_f_01",1.2]);
      player.pause();
      assert.equal(player.state, "paused");
      const applied = readerTtsConfig(settings);
      assert.equal(applied.provider, provider);
      assert.equal(applied.voice, settings.ttsVoice);
      assert.equal(createTtsPlayer(applied).isSystem, provider === "system");
      player.resume();
      await new Promise(setImmediate);
      assert.equal(player.state, "playing");
    }
    assert.equal(spoken.length, 2);
  } finally {
    player.stop();
  }
});

for (const provider of ["system","mimo","hojo40"]) {
  test(provider + " applies pronunciation edits while playing and detaches on stop", async () => {
    const spoken = [];
    let drain;
    const window = Object.assign(new EventTarget(),{
      setTimeout, clearTimeout,
      __TAURI_INTERNALS__: { invoke: async (_, {args}) => {
        spoken.push(args.text);
        return {data_url:"mock",synth_ms:10,audio_ms:1000};
      }},
      __BBTts: {
        stop(){}, offsetOf(){return 0;},
        drainQueue(id){ drain = () => window.__bbTtsEvent({type:"done",id}); },
        speakChapter(id, texts){
          spoken.push(...JSON.parse(texts));
          window.__bbTtsEvent({type:"start",id});
        }
      }
    });
    const data = new Map([["boobox.readingMode." + provider, "dictionary"]]);
    const context = vm.createContext({
      window, Event, document:new EventTarget(), setTimeout, clearTimeout,
      localStorage:{getItem:key=>data.get(key),setItem:(key,value)=>data.set(key,value)},
      Audio:class {async play(){} pause(){} removeAttribute(){}}
    });
    vm.runInContext(bundle,context);
    const {createTtsPlayer,saveReadings} = context.reader;
    const player = createTtsPlayer({provider});
    player.start([{text:"重庆",para:0},{text:"重庆市",para:1}]);
    await new Promise(setImmediate);
    const first = provider === "hojo40" ? "<zh_chong2>庆" : "崇庆";
    assert.deepEqual(spoken, [first,first + "市"]);
    saveReadings([{word:"重庆",replacement:"仲庆"}]);
    await new Promise(setImmediate);
    const second = provider === "hojo40" ? "<zh_zhong4>庆" : "仲庆";

    if (provider === "system") {
      assert.equal(spoken.length, 2);
      drain();
      await new Promise(setImmediate);
    }
    assert.deepEqual(spoken.slice(2), [second + "市"]);
    player.stop();
    saveReadings([]);
    await new Promise(setImmediate);
    assert.equal(spoken.length,3);

    const indices = [];
    player.onIndex = (_, index) => indices.push(index);
    player.start([{text:"甲",para:0},{text:"乙",para:1}], 1, true);
    await new Promise(setImmediate);
    assert.equal(player.state, "paused");
    assert.equal(spoken.length, 3);
    player.resume();
    await new Promise(setImmediate);
    assert.deepEqual(spoken.slice(3), ["乙"]);
    assert.equal(indices.at(-1), 1);
    player.stop();
  });
}
