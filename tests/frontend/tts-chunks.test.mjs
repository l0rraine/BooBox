import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { buildSync } from "esbuild";

const bundle = buildSync({
  stdin: {
    contents: 'export * from "./src/lib/ttsTiming"; export * from "./src/lib/ttsChunks"; export { createTtsPlayer, ttsSpeedFor } from "./src/lib/tts";',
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
    window, atob, document: new EventTarget(), setTimeout, clearTimeout, Event,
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
  return { ...context.reader, calls, played, cues, errors, player, window };
}

const {buildSpeakItems, planBatch, SpeechPace, openingText} = setup();

const taskLines = [
  "其实这节目按理来说它是不会轻易表演的，不过嘛，为了刷刷任务，不孬！",
  "随着一名名学生撸完大白猫走出人群，江月也时刻注意着系统任务的上涨。",
  "[出来卖的（2）]",
  "[让1976/2000人摸摸你]",
  "[倒计时：00h：10m：35s]",
];

for (const provider of ["hojo40", "hojo80"]) {
  test(provider + " 旁白和任务各自成批，预热和重复结束通知不导致回读", async () => {
    const {player, calls, played, errors, window} = setup(provider);
    player.setConfig({provider, readingMode:"raw"});
    const items = buildSpeakItems(taskLines);
    for (const i of items.keys()) {
      assert.equal(planBatch(items, i, 72, items.length, provider).text, taskLines[i]);
      assert.equal(openingText(taskLines.slice(i), provider), taskLines[i]);
    }
    await player.warm([openingText(taskLines, provider)]);
    player.start(items);
    await tick();
    for (const line of taskLines) {
      assert.equal(played.at(-1), line);
      const audio = player.audioElement;
      const ended = audio.onended;
      audio.ended = true;
      window.dispatchEvent(new Event("boobox-playback-check"));
      ended();
      await tick();
    }
    assert.deepEqual(played, taskLines);
    assert.deepEqual(calls, taskLines);
    assert.deepEqual(errors, []);
    assert.equal(player.state, "idle");
  });
}

test("MiMo 仍按原预算合并任务行", () => {
  assert.equal(openingText(taskLines.slice(2), "mimo"), taskLines.slice(2, 4).join("\n"));
});

for (const provider of ["hojo40", "hojo80", "mimo"]) {
  test(provider + " 异常长音频仅在 Hojo 拆分重合成，原文连续两句相同仍读两次", async () => {
    const line = "小猫在窗台上晒着太阳睡着了。";
    const raw = line + line;
    const {player, played, errors} = setup(provider, text =>
      text === raw ? {...audioFor(text), audio_ms: 13000} : audioFor(text));
    player.setConfig({provider, readingMode:"raw"});
    player.start(buildSpeakItems([raw]));
    await tick();
    for (let i = 0; i < 2 && player.state === "playing"; i++) {
      player.audioElement.finish();
      await tick();
    }
    assert.deepEqual(played, provider === "mimo" ? [raw] : [line, line]);
    assert.deepEqual(errors, []);
    assert.equal(player.state, "idle");
  });
}

for (const provider of ["hojo40", "mimo"]) {
  test(provider + " 连播 200 段时缓存按音频体积受限，淘汰不影响待播队列", async () => {
    const {player, calls, played, errors} = setup(provider, text => ({
      data_url: text.padEnd(768 * 1024, "A"), audio_ms: 6000, synth_ms: 200,
    }));
    const lines = Array.from({length: 200}, (_, para) => ({para, text: "第" + para + "段。"}));
    player.start(lines);
    for (const line of lines) {
      await tick();
      assert.equal(played.shift()?.slice(0, line.text.length), line.text);
      const cached = await Promise.all(player.cache.values());
      const bytes = cached.reduce((n, entry) => n + entry.dataUrl.length, 0);
      assert.ok(bytes <= (provider === "mimo" ? 10 : 4) * 1024 * 1024);
      assert.equal(player.sizes.size, player.cache.size);
      player.audioElement.finish();
    }
    await tick();
    assert.equal(calls.length, lines.length);
    assert.deepEqual(errors, []);
    assert.equal(player.state, "idle");
  });
}

test("拖动期间保留下一段，松手恢复预取，停止后不再请求", async () => {
  const {player, calls, window} = setup("hojo40", text => ({data_url:text, audio_ms:8000, synth_ms:200}));
  let turning = true;
  let resume;
  window.setTimeout = fn => { resume = fn; };
  player.isPageTurning = () => turning;
  const lines = Array.from({length: 6}, (_, para) => ({para, text: "第" + para + "段。"}));
  player.start(lines);
  await tick();
  assert.equal(calls.length, 2);
  turning = false;
  resume();
  await tick();
  assert.equal(calls.length, 4);
  turning = true;
  player.audioElement.finish();
  await tick();
  player.stop();
  resume();
  await tick();
  assert.equal(calls.length, 4);
});

test("从页首或点选处起读只回到最近停顿，长句回退过远时就地起读", () => {
  const {startAtPage} = setup();
  const raw = "前文，第二句，下午12:30才到。";
  const items = buildSpeakItems([raw]);
  const start = startAtPage(items, 0, 0, raw.indexOf("30"));
  assert.equal(start.items[start.index].text, "下午12:30才到。");
  assert.equal(start.items.map(it => it.text).join(""), raw);
  assert.equal(items.length, 1);
  const long = buildSpeakItems(["甲".repeat(60) + "乙丙。"]);
  const here = startAtPage(long, 0, 0, 60);
  assert.equal(here.items[here.index].offset, 60);
  assert.equal(here.items[here.index].text, "乙丙。");
});

test("原文试听沿正文标点分批完整播放，不整段送入短句模型", async () => {
  const {player, played, errors} = setup("hojo40", text => {
    if (text.length > 48) throw Error("样文过长");
    return audioFor(text);
  });
  player.setConfig({provider:"hojo40",readingMode:"raw"});
  const sample = "长街尽头，雨停了。她提着灯，朝渡口轻声问：“你还记得回家的路吗？”重重暮色里，忽然传来一声——“娘，我回来了！”她笑了。手里的灯没有晃，满河的星光却碎了。";
  player.start(buildSpeakItems([sample]));
  await tick();
  for (let i = 0; i < 10 && player.state === "playing"; i++) {
    player.audioElement.finish();
    await tick();
  }
  assert.deepEqual(errors, []);
  assert.equal(played.join(""), sample);
  assert.equal(player.state, "idle");
});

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
  assert.equal(items.length, 3);
  assert.equal(items[0].text, "“好？！”");
  assert.ok(items[1].text.endsWith("……"));
  assert.ok(items[2].text.endsWith("，走。"));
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
    const raw = "小猫在院子里追着枯叶跑了好几圈才发现三小只里面最小的那只已经躲到树下睡着了。";
    player.start(buildSpeakItems([raw]));
    await tick();
    // 「睡着」由拼音词典注音，其余位置保持原字。
    assert.equal(calls[0], raw.replace("睡着","睡<zh_zhao2>"));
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

test("连续单字保留次数和上下文，低缓冲也不拆开三声啪", () => {
  const items = buildSpeakItems(["但迎来的却是几声......", "啪！", "啪！", "啪！", "“你说谁烧？", "喵？”", "“让你乱说！”", "喵！", "“倒反天罡了你这家伙！”", "喵喵喵！！"]);
  for (const budget of [22,38,72]) {
    const batches = [];
    for (let i = 0; i < items.length;) {
      const batch = planBatch(items,i,budget);
      batches.push(batch.text);
      i = batch.end;
    }
    assert.ok(batches.some(text => text.includes("啪！\n啪！\n啪！")));
    assert.equal(batches.join("\n"),items.map(it=>it.text).join("\n"));
    assert.equal(batches.filter(t=>/^[啪喵]！$/.test(t)).length,0);
  }
});

function pulseWav(frames) {
  const total = frames.reduce((a,b)=>a+b,0) * 80;
  const buf = Buffer.alloc(44 + total * 2);
  buf.write("RIFF"); buf.writeUInt32LE(buf.length-8,4);
  buf.write("WAVEfmt ",8); buf.writeUInt32LE(16,16);
  buf.writeUInt16LE(1,20); buf.writeUInt16LE(1,22); buf.writeUInt32LE(8000,24);
  buf.writeUInt32LE(16000,28);buf.writeUInt16LE(2,32);buf.writeUInt16LE(16,34);
  buf.write("data",36);buf.writeUInt32LE(total*2,40);
  let pos=44;
  frames.forEach((length,index)=>{
    const end=pos+length*160;
    if(index%2===0)buf.fill(40,pos,end);
    pos=end;
  });
  return "data:audio/wav;base64,"+buf.toString("base64");
}

test("单字跟读按实际波形停顿前进，缺少停顿时仍按原文顺序定位", () => {
  const {cueStarts} = setup();
  const items = buildSpeakItems(["啪！","啪！","啪！","“你说谁烧？”"]);
  const starts = cueStarts(items,pulseWav([20,50,20,25,20,30,85]));
  assert.deepEqual(Array.from(starts, x=>Math.round(x*250)),[0,63,108,158]);
  for (const audio of [pulseWav([20,50,20,25,85]),pulseWav([20,50,20,25,20,30,50,15,20]),"mock"]) {
    const xs = cueStarts(items,audio);
    assert.equal(xs.length,4);
    assert.equal(xs[0],0);
    assert.ok(xs.every((x,i)=>x<1 && (!i || x>xs[i-1])));
  }
});

test("中断后前台焦点和 WebView 自播都不能解除暂停，尾帧暂停恢复不重放旧批次",async () => {
  const {player,window,played} = setup();
  player.start([{para:0,text:"上一句。"},{para:1,text:"下一句。"}]);
  await tick();
  const audio = player.audioElement;
  audio.pause();
  window.dispatchEvent(new Event("focus"));
  assert.equal(player.state,"paused");
  audio.paused=false;
  audio.onplaying();
  assert.equal(audio.paused,true);
  assert.deepEqual(played,["上一句。"]);
  audio.ended=true;
  audio.onended();
  player.resume();
  await tick();
  assert.deepEqual(played,["上一句。","下一句。"]);
  player.stop();
});

test("语速从对应引擎读取，缺省不会继承上一个引擎", () => {
  const {ttsSpeedFor}=setup();
  const settings={ttsSpeeds:{hojo40:1.25,system:0.8}};
  assert.equal(ttsSpeedFor(settings,"system"),0.8);
  assert.equal(ttsSpeedFor(settings,"hojo40"),1.25);
  assert.equal(ttsSpeedFor(settings,"mimo"),1);
});

test("预算不足时不拆开常见的带逗号长句", () => {
  const full = "甲".repeat(24) + "，" + "乙".repeat(25) + "。";
  const items = buildSpeakItems([full + full]);
  assert.equal(items.length, 2);
  assert.equal(planBatch(items, 0, 22).text, full);
  assert.equal(planBatch(items, 1, 22).text, full);
});

test("准备、播放和暂停时修改同一引擎设置，均不重复队首", async () => {
  const {player, played, errors} = setup("hojo40");
  const config = { provider: "hojo40", voice: "A", speed: 1.2 };
  player.start([{text:"甲",para:0},{text:"乙",para:1},{text:"丙",para:2}]);
  player.setConfig(config);
  await tick();
  player.setConfig({...config, voice:"B"});
  await tick();
  player.pause();
  player.setConfig({...config, speed:1.5});
  await tick();
  assert.equal(player.state,"paused");
  assert.deepEqual(played,["甲"]);
  player.resume();
  await tick();
  // 模拟 Audio 会把继续播放同一个 src 也记录为一次 play。
  assert.deepEqual(played,["甲","甲"]);
  for (let i=0;i<3;i++) {
    player.audioElement.finish();
    await tick();
  }
  assert.deepEqual(played.slice(1),["甲","乙","丙"]);
  assert.deepEqual(errors,[]);
  assert.equal(player.state,"idle");
});
