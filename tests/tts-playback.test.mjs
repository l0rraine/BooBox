import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { buildSync } from "esbuild";

const bundle = buildSync({
  stdin: { contents: 'export { createTtsPlayer } from "./src/lib/tts"; export { saveReadings } from "./src/lib/pronunciation";', resolveDir:process.cwd() },
  bundle:true,write:false,format:"iife",globalName:"reader"
}).outputFiles[0].text;

for (const provider of ["system","mimo","hojo40"]) {
  test(provider + " applies pronunciation edits while playing and detaches on stop", async () => {
    const spoken = [];
    const window = Object.assign(new EventTarget(),{
      setTimeout, clearTimeout,
      __TAURI_INTERNALS__: { invoke: async (_, {args}) => {
        spoken.push(args.text);
        return {data_url:"mock",synth_ms:10,audio_ms:1000};
      }},
      __BBTts: {
        stop(){}, offsetOf(){return 0;},
        speakChapter(id, texts){
          spoken.push(...JSON.parse(texts));
          window.__bbTtsEvent({type:"start",id});
        }
      }
    });
    const data = new Map();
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
    assert.deepEqual(spoken, ["崇庆","崇庆市"]);
    saveReadings([{word:"重庆",replacement:"仲庆"}]);
    await new Promise(setImmediate);
    assert.deepEqual(spoken.slice(2), ["仲庆","仲庆市"]);
    player.stop();
    saveReadings([]);
    await new Promise(setImmediate);
    assert.equal(spoken.length,4);

    const indices = [];
    player.onIndex = (_, index) => indices.push(index);
    player.start([{text:"甲",para:0},{text:"乙",para:1}], 1, true);
    await new Promise(setImmediate);
    assert.equal(player.state, "paused");
    assert.equal(spoken.length, 4);
    player.resume();
    await new Promise(setImmediate);
    assert.deepEqual(spoken.slice(4), ["乙"]);
    assert.equal(indices.at(-1), 1);
    player.stop();
  });
}
