import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { buildSync } from "esbuild";

const bundle = buildSync({
  stdin: {
    contents: [
      "readingPolicy", "pronunciation", "defaultReadings", "tts", "ttsChunks",
    ].map(name => 'export * from "./src/lib/'+name+'";').join("\n"),
    resolveDir: process.cwd(),
  },
  bundle:true, write:false, format:"iife", globalName:"reader",
}).outputFiles[0].text;

const tick = () => new Promise(setImmediate);
const smart = { provider:"hojo40", readingMode:"smart" };

test("自定义和内置词条替换为空时只跳过命中的词，保留两侧文字", async () => {
  const {r} = setup();
  r.saveCustomReadings([{word:"广告", replacement:""}]);
  r.saveBuiltinReading({word:"重庆", replacement:""});
  for (const provider of ["hojo40","hojo80","mimo","system"]) {
    for (const readingMode of ["dictionary","smart"]) {
      const read = async text => (await r.prepareReading(text, {provider, readingMode}, [])).text;
      assert.equal(await read("甲广告乙"), "甲乙");
      assert.equal(await read("甲重庆乙广告丙"), "甲乙丙");
    }
  }
});

test("空替换保留词条并跳过整段，不向引擎提交空文本", async () => {
  for (const provider of ["hojo40", "mimo", "system"]) {
    const {r,spoken,chapters,window} = setup();
    r.saveCustomReadings([{word:"忽略", replacement:""}, {word:"广告[0-9]+", replacement:"", regex:true}]);
    assert.equal(r.loadCustomReadings().length, 2);
    const cfg = {...smart,provider};
    assert.equal((await r.prepareReading("甲忽略广告12乙",cfg)).text, "甲乙");
    assert.equal((await r.prepareReading("忽略",{...cfg,readingMode:"raw"})).text, "忽略");
    const p = r.createTtsPlayer(cfg);
    const lines = ["忽略","广告2","甲","忽略","乙"];
    p.start(lines.map((text,para)=>({text,para})));
    await tick();
    if (provider === "system") {
      assert.deepEqual(chapters[0].lines, ["甲"]);
      window.__bbTtsEvent({type:"done",id:chapters[0].id});
      await tick();
      assert.deepEqual(chapters[1].lines, ["乙"]);
    } else {
      assert.equal(spoken[0], "甲");
      assert.ok(!spoken.includes(""));
    }
    p.stop();
  }
});
const hint = (offset, pinyin="zhi1", confidence=0.99) => ({ offset, pinyin, confidence, boundary:2 });
function setup(predict = () => []) {
  const calls = [], spoken = [], chapters = [], data = new Map();
  const window = Object.assign(new EventTarget(), {
    setTimeout, clearTimeout,
    __TAURI_INTERNALS__:{ invoke:async (cmd, params) => {
      if (cmd === "wetts_analyze") {
        calls.push(params.text);
        return predict(params.text);
      }
      assert.equal(cmd,"tts_synth");
      spoken.push(params.args.text);
      return { data_url:"ok" };
    }},
    __BBTts:{ stop(){}, speakChapter(id,json){ chapters.push({id,lines:JSON.parse(json)}); } },
  });
  const localStorage = { getItem:k => data.get(k) ?? null, setItem:(k,v)=>data.set(k,v), removeItem:k=>data.delete(k) };
  const context = vm.createContext({window,localStorage,Event,document:new EventTarget(),setTimeout,clearTimeout});
  vm.runInContext(bundle,context);
  context.reader.noteInstalled(true);
  return { r:context.reader,window,calls,spoken,chapters };
}

test("Hojo 面板纠错可修改或停用，普通人数和属性不推断为任务", async () => {
  const {r} = setup();
  const read = async (text, provider = "hojo40", readingMode = "smart") =>
    (await r.prepareReading(text, {provider, readingMode}, [])).text;
  assert.equal(await read("敏捷  5/10"), "敏捷，5斜杠10");
  assert.equal(await read("【生命值 ８０ ／ １００】", "hojo80", "dictionary"), "【生命值，８０斜杠１００】");
  assert.equal(await read("[让1976/2000人摸摸你]"), "[让1976斜杠2000人摸摸你]");
  assert.equal(await read("120km/h"), "120km/h");
  assert.equal(await read("任务进度 5/10"), "任务进度，已完成5，共10");
  const slash = r.DEFAULT_READINGS.find(rule => rule.replacement === "斜杠");
  r.saveBuiltinReading({word:slash.word, regex:true, replacement:"比"});
  assert.equal(await read("5/10"), "5<zh_bi3>10");
  assert.equal(await read("[任务进度：5/10]"), "[任务进度，已完成5，共10]");
  for (const provider of ["mimo", "system"]) {
    for (const mode of ["smart", "dictionary"]) {
      assert.equal(await read("任务进度 5/10", provider, mode), "任务进度 5/10");
    }
  }
  assert.equal(await read("5/10", "hojo40", "raw"), "5/10");
  r.saveReadings(r.DEFAULT_READINGS.filter(rule => rule !== slash));
  assert.equal(await read("5/10"), "5/10");
  r.restoreBuiltinReading(slash.word);
  assert.equal(await read("5/10"), "5斜杠10");
});

test("按引擎保存模式，安装和移除共用模型不会覆盖显式选择", () => {
  const {r} = setup();
  r.noteInstalled(false);
  assert.equal(r.readingModeFor("system"),"dictionary");
  assert.equal(r.readingModeFor("mimo"),"off");
  assert.equal(r.readingModeFor("hojo40"),"dictionary");
  r.noteInstalled(true);
  assert.equal(r.readingModeFor("hojo40"),"smart");
  r.setReadingMode("hojo40","off");
  r.setReadingMode("system","smart");
  r.noteInstalled(false);
  assert.equal(r.preferredMode("system"),"smart");
  assert.equal(r.readingModeFor("system"),"dictionary");
  r.noteInstalled(true);
  assert.equal(r.readingModeFor("system"),"smart");
  assert.equal(r.readingModeFor("hojo40"),"off");
});

test("用原文分析，双开时按列表注音，步行长达不能错读成行长", async () => {
  const {r,calls} = setup(() => [hint(2), hint(15,"zhe5")]);
  r.saveReadings(r.DEFAULT_READINGS);
  const input = "三小只一起去重庆见银行行长，睡着了。步行长达两小时。";
  const plan = await r.prepareReading(input,smart);
  assert.deepEqual(calls,[input]);
  assert.equal(plan.text,"三小<zh_zhi1><zh_yi4>起去<zh_chong2>庆见银<zh_hang2><zh_hang2><zh_zhang3>，睡<zh_zhao2>了。步<zh_xing2>长达两小时。");
  assert.equal(plan.decisions[0].source,"智能预测");
  assert.equal(plan.decisions.at(-1).source,"多音字列表");
  assert.ok(plan.decisions.some(d => d.source === "精选词典"));
  await r.ttsSynth(input,{...smart,readingMode:"raw"});
  assert.equal((await r.prepareReading(input,{...smart,readingMode:"off"})).text,input);
  assert.equal(calls.length,1);
});

test("四种组合互不串用，关闭总开关只暂停语义预测，保留引擎偏好", async () => {
  const {r, calls} = setup(() => [hint(2, "hang2")]);
  r.saveCustomReadings([{word:"小王",replacement:"小汪"}]);
  const read = async (provider, text) => (await r.prepareReading(text, {provider})).text;
  r.noteInstalled(true);
  assert.equal(await read("mimo","小王行甲"), "小王行甲");
  assert.equal(await read("system","小王行乙"), "小汪行乙");
  assert.equal(calls.length,0);
  r.setReadingMode("system",r.correctionMode(false,true));
  r.setReadingMode("mimo",r.correctionMode(true,true));
  assert.equal(await read("system","小王行丙"), "小王航丙");
  assert.equal(await read("mimo","小王行丁"), "小汪航丁");
  assert.equal(await read("hojo40","小王行戊"), "小<zh_wang1><zh_hang2>戊");
  assert.equal(calls.length,3);
  r.setSemanticEnabled(false);
  assert.equal((await r.prepareReading("小王行",smart)).text,"小<zh_wang1>行");
  assert.equal(await read("system","小王行己"), "小王行己");
  assert.equal(await read("mimo","小王行庚"), "小汪行庚");
  assert.equal(calls.length,3);
  r.setSemanticEnabled(true);
  assert.equal(await read("system","小王行辛"), "小王航辛");
  assert.equal(r.preferredMode("mimo"), "smart");
  r.setReadingMode("mimo","off");
  assert.equal(await read("mimo","小王重庆"), "小王重庆");
  assert.equal(calls.length,4);
});

test("同一列表只为变更的字注音，内置及自定义规则都能跨引擎使用", async () => {
  const {r} = setup();
  r.saveCustomReadings([{word:"重楼",replacement:"崇楼"}]);
  const text = "重楼，校长，重庆，音乐快乐。";
  for (const provider of ["hojo40","hojo80","system","mimo","unknown"]) {
    const result = await r.prepareReading(text, {provider, readingMode:"dictionary"});
    assert.equal(result.text, provider.startsWith("hojo")
      ? "<zh_chong2>楼，校<zh_zhang3>，<zh_chong2>庆，音<zh_yue4>快<zh_le4>。"
      : "崇楼，校掌，崇庆，音月快勒。");
  }
  assert.equal(r.loadCustomReadings()[0].replacement, "崇楼");
});

test("手动指定、禁用内置、正则和 HOJO 注音隔离", async () => {
  const {r} = setup(t => [hint(t.indexOf("只")),hint(t.indexOf("行"),"hang2")]);
  r.saveReadings(r.DEFAULT_READINGS.filter(rule=>rule.word!=="银行"));
  r.saveBuiltinReading({word:"重庆",replacement:"重擎"});
  r.saveCustomReadings([
    {word:"(名字)",replacement:"新$1",regex:true},
    {word:"三小只",replacement:"三小<zh_zhi3>",hojoOnly:true},
    {word:"故意",replacement:"<zh_gu4>意"},
  ]);
  const input = "名字三小只去重庆银行故意";
  assert.equal((await r.prepareReading(input,{...smart,readingMode:"off"})).text,input);
  for (const readingMode of ["smart","dictionary"]) {
    const plan = await r.prepareReading(input,{...smart,readingMode});
    assert.equal(plan.text,"新名字三小<zh_zhi3>去重<zh_qing2>银行<zh_gu4>意");
    const plain = await r.prepareReading(input,{provider:"system",readingMode});
    assert.doesNotMatch(plain.text,/<zh_/);
    assert.equal(plain.text, "新名字三小指去重擎银行固意");
  }
  assert.equal((await r.prepareReading(input,{...smart,readingMode:"raw"})).text,input);
});

test("正则多处扩写和级联后仍对中间未改动的字注音", async () => {
  const {r} = setup(t=>[hint(t.indexOf("只"))]);
  r.saveCustomReadings([
    {word:"(猫|狗)",replacement:"小$1",regex:true},
    {word:"(?<=小)猫",replacement:"花猫",regex:true},
  ]);
  const plan = await r.prepareReading("😀猫跟三小只和狗",smart);
  assert.equal(plan.text,"😀小花猫跟三小<zh_zhi1>和小狗");
});

test("纯文本只提示高置信昵称，校名、普通量词和低置信判断保持原文", async () => {
  const {r} = setup(()=>[hint(2),hint(6,"zhi3"),hint(9),hint(14,"zhi1",0.81)]);
  for (const provider of ["mimo","system"]) {
    const plan = await r.prepareReading("三小只，三小只招一只猫，三小只",{...smart,provider});
    assert.equal(plan.text,"三小枝，三小只招一只猫，三小只");
  }
});

test("模型失败保留手动和精选规则，恢复后不复用失败缓存",async () => {
  let failed = true;
  const {r} = setup(() => { if (failed) throw new Error("missing"); return [hint(2)]; });
  r.saveCustomReadings([{word:"小王",replacement:"小汪"}]);
  const input = "三小只去银行见小王";
  const fallback = await r.prepareReading(input,smart);
  assert.match(fallback.warning,/missing/);
  assert.equal(fallback.text,"三小只去银<zh_hang2>见小<zh_wang1>");
  failed = false;
  assert.ok((await r.prepareReading(input,smart)).text.includes("<zh_zhi1>"));
});

test("长句窗口重叠只输出一次，原文偏移按 UTF-16 计算", async () => {
  const {r,calls} = setup(s=>Array.from(s.matchAll(/只/g),m=>hint(m.index)));
  const input = "😀"+"甲".repeat(398)+"只只"+"乙".repeat(400)+"只";
  const plan = await r.prepareReading(input,smart);
  assert.equal(calls.length,3);
  assert.ok(calls.every(s=>Array.from(s).length<=464));
  assert.deepEqual(Array.from(plan.hints,h=>h.offset),[400,401,802]);
  assert.equal(plan.text,input.replaceAll("只","<zh_zhi1>"));
});

test("停止朗读后未完成的智能分析不能触发在线或系统合成",async () => {
  for (const provider of ["mimo","system"]) {
    let resolve;
    const {r,calls,spoken,chapters} = setup(()=>new Promise(done=>{resolve=done;}));
    const p = r.createTtsPlayer({...smart,provider});
    p.start([{para:0,text:"三小只。"}]);
    assert.equal(calls.length,1);
    p.stop();
    resolve([hint(2)]);
    await tick();
    assert.deepEqual(spoken,[]);
    assert.deepEqual(chapters,[]);
  }
});

test("系统引擎联合分析相邻句，保留原生逐句回调及下一组顺序", async () => {
  const {r,calls,chapters,window} = setup(s=>Array.from(s.matchAll(/只/g),m=>hint(m.index)));
  const p = r.createTtsPlayer({...smart,provider:"system"});
  const lines = ["😀开门。","三小只。","甲".repeat(160),"三小只回家。"];
  p.start(lines.map((text,para)=>({text,para})));
  await tick();
  assert.deepEqual(calls,[lines.slice(0,3).join("\n"),lines[3]]);
  assert.deepEqual(chapters[0].lines,[lines[0],"三小枝。",lines[2]]);
  const id = chapters[0].id+":2";
  window.__bbTtsEvent({type:"start",id});
  window.__bbTtsEvent({type:"done",id});
  await tick();
  assert.deepEqual(chapters[1].lines,["三小枝回家。"]);
  assert.equal(calls.length,2);
  p.stop();
});

test("超限才用韵律边界，标点优先于预测分组", () => {
  const {r} = setup();
  for (const punct of ["甲","，"]) {
    const text = "甲".repeat(11)+punct+"乙".repeat(20);
    const parts = r.splitRejectedBatch([{text}],{start:0,end:1,text},[hint(15)]);
    assert.equal(parts[0].text.length,punct==="，"?12:16);
    assert.equal(parts.map(p=>p.text).join(""),text);
  }
});

test("弹幕里的问号是内容，普通问句和反复出现的感叹保留原标点", async () => {
  const {r} = setup();
  const input = "看到这一幕画面的观众们，无不是扣起了？。你说谁烧？喵喵喵！！";
  for (const provider of ["hojo40","system","mimo"]) {
    for (const readingMode of ["smart","off","dictionary"]) {
      const plan = await r.prepareReading(input,{provider,readingMode});
      assert.equal(plan.text,"看到这一幕画面的观众们，无不是扣起了问号。你说谁烧？喵喵喵！！");
    }
  }
  assert.equal((await r.prepareReading(input,{...smart,readingMode:"raw"})).text,input);
});
