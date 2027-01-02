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
  r.saveBuiltinReading({word:"行长", replacement:""});
  for (const provider of ["hojo40","hojo80","mimo","system"]) {
    for (const readingMode of ["dictionary","smart"]) {
      const read = async text => (await r.prepareReading(text, {provider, readingMode}, [])).text;
      assert.equal(await read("甲广告乙"), "甲乙");
      assert.equal(await read("甲行长乙广告丙"), "甲乙丙");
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
      if (cmd === "g2pw_analyze") {
        calls.push(params.text);
        const result = await predict(params.text, params.offsets, params.segment);
        return Array.isArray(result) ? { hints: result, words: [] } : result;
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
  const defaults = mode => {
    for (const provider of ["hojo40","hojo80","zonos3","system"]) {
      assert.equal(r.readingModeFor(provider),mode,provider);
    }
    assert.equal(r.readingModeFor("mimo"),"off");
  };
  defaults("dictionary");
  r.noteInstalled(true);
  defaults("smart");
  r.setSemanticEnabled(false);
  defaults("dictionary");
  r.setSemanticEnabled(true);
  defaults("smart");
  r.setReadingMode("zonos3","dictionary");
  r.setReadingMode("hojo40","off");
  r.setReadingMode("system","smart");
  r.noteInstalled(false);
  assert.equal(r.preferredMode("system"),"smart");
  assert.equal(r.readingModeFor("system"),"dictionary");
  r.noteInstalled(true);
  assert.equal(r.readingModeFor("system"),"smart");
  assert.equal(r.readingModeFor("hojo40"),"off");
  assert.equal(r.readingModeFor("zonos3"),"dictionary");
});

test("用原文分析，双开时按列表注音，步行长达不能错读成行长", async () => {
  const {r,calls} = setup(() => [hint(2), hint(15,"zhe5")]);
  r.saveReadings(r.DEFAULT_READINGS);
  const input = "三小只一起去重庆见银行行长，睡着了。步行长达两小时。";
  const plan = await r.prepareReading(input,smart);
  assert.deepEqual(calls,[input]);
  assert.equal(plan.text,"三小<zh_zhi1>一起去<zh_chong2>庆见银<zh_hang2><zh_hang2><zh_zhang3>，睡<zh_zhao2>了。步行长达两小时。");
  assert.equal(plan.decisions[0].source,"精选词典");
  assert.ok(plan.decisions.some(d => d.source === "多音字列表"));
  assert.ok(plan.decisions.some(d => d.source === "精选词典"));
  await r.ttsSynth(input,{...smart,readingMode:"raw"});
  assert.equal((await r.prepareReading(input,{...smart,readingMode:"off"})).text,input);
  assert.equal(calls.length,1);
});

test("纯语义不读取列表或词典，智能模式保护精选读音，一和不由引擎处理", async () => {
  const {r, calls} = setup(() => []);
  r.noteInstalled(true);
  const read = async (text, mode, hints = []) =>
    (await r.prepareReading(text, {provider:"hojo40", readingMode:mode}, hints)).text;

  assert.equal(await read("他睡着了。","dictionary"), "他睡<zh_zhao2>了。");
  assert.equal(await read("他睡着了。","off"), "他睡着了。");
  assert.equal(await read("他睡着了。","semantic",[hint(2,"zhe5")]), "他睡<zh_zhe5>了。");
  assert.equal(await read("他睡着了。","smart",[hint(2,"zhe5")]), "他睡<zh_zhao2>了。");

  assert.equal(await read("乐清和言行。","semantic"), "乐清和言行。");
  assert.equal(await read("乐清和言行。","smart"), "<zh_yue4>清和言<zh_xing2>。");
  // 语义预测对「一 / 不」的变调不改写成同音字。
  assert.equal(await read("一起不对。","semantic",[hint(0,"yi2"),hint(2,"bu2")]), "一起不对。");
  assert.equal(calls.length, 0);
});

test("普通词典仅提供候选，冲突阈值 0.95，未改读位置阈值 0.75", async () => {
  const {r} = setup();
  const read = async (text, ...hints) => (await r.prepareReading(text, smart, hints)).text;
  assert.equal(await read("追着落叶",hint(1,"zhe5",0.95)), "追<zh_zhe5>落叶");
  assert.equal(await read("追着落叶",hint(1,"zhe5",0.949)), "追<zh_zhuo2>落叶");
  assert.equal(await read("他看着火车远去",hint(2,"zhe5")), "他看<zh_zhe5>火车远去");
  assert.equal(await read("仓库着火了",hint(2,"zhao2")), "仓库<zh_zhao2>火了");
  assert.equal(await read("事情终于有了着落",hint(6,"zhe5")), "事情终于有了<zh_zhuo2>落");
  assert.match(await read("他重重地摔倒",hint(1,"zhong4"),hint(2,"zhong4")), /他<zh_zhong4><zh_zhong4>/);
  assert.match(await read("困难重重"), /<zh_chong2><zh_chong2>$/);
  assert.equal(await read("步行长达",hint(1,"xing2",0.75),hint(2,"chang2")), "步<zh_xing2><zh_chang2>达");
  assert.equal(await read("三小只",hint(2,"zhi3",1)), "三小<zh_zhi1>");
  assert.equal(await read("银行行长",hint(1,"xing2"),hint(2,"xing2")), "银<zh_hang2><zh_hang2><zh_zhang3>");
  for (const provider of ["system","mimo"]) {
    const plain = async (text, hints) => (await r.prepareReading(text,{provider,readingMode:"smart"},hints)).text;
    assert.equal(await plain("追着落叶",[hint(1,"zhe5")]), "追着落叶");
    assert.equal(await plain("有了着落",[]), "有了卓落");
  }
  assert.equal((await r.prepareReading("追着落叶",{provider:"zonos3",readingMode:"smart"},[hint(1,"zhe5")])).text,
    "追\uE000ʈʂɤ\uE001落叶");
});

test("自定义和修改后的词条优先于跨词判断、内置正则和词典", async () => {
  const {r} = setup();
  r.saveCustomReadings([{word:"落叶",replacement:"叶子"},{word:"校长",replacement:"先生"}]);
  r.saveBuiltinReading({word:"行长",replacement:"经理"});
  for (const readingMode of ["dictionary","smart"]) {
    const p = await r.prepareReading("追着落叶，校长，步行长达",{provider:"system",readingMode},[]);
    assert.equal(p.text,"追着叶子，先生，步经理达");
  }
});

test("用户正则替换与停用的内置正则都不能被自动纠错覆盖", async () => {
  const {r} = setup();
  r.saveCustomReadings([{word:"头衔",replacement:"校长",regex:true}]);
  assert.equal((await r.prepareReading("头衔",smart,[])).text,"校长");
  const title = r.DEFAULT_READINGS.find(rule => rule.regex && rule.replacement === "掌");
  r.saveReadings(r.DEFAULT_READINGS.filter(rule => rule !== title));
  assert.equal((await r.prepareReading("校长",smart,[hint(1,"chang2")])).text,"校长");
});

test("只请求未确定的原文位置，缓存按位置区分，系统跨句计算 UTF-16 偏移", async () => {
  const requests = [];
  const {r} = setup((text, offsets) => {
    requests.push([...offsets]);
    return offsets.map(i=>hint(i,"zhi1"));
  });
  r.saveCustomReadings([{word:"小王",replacement:"小汪"}]);
  const text = "😀小王一不只";
  await r.prepareReading(text,smart);
  await r.prepareReading(text,{...smart,readingMode:"semantic"});
  await r.prepareReading(text,smart);
  await r.prepareSystemLines(["😀小王","一不只"],{provider:"system",readingMode:"smart"});
  assert.deepEqual(requests,[[6],[2,3,6],[7]]);
});

test("smart 用词边界区分跨词和完整词，纯语义不加载 LAC", async () => {
  const requests = [];
  const {r} = setup((text, offsets, segment) => {
    requests.push(segment);
    return { hints: [hint(2,"chuan2",0.88)], words: segment ? [{start:2,end:4,pos:"v"}] : [] };
  });
  const plan=await r.prepareReading("门外传来",smart);
  assert.equal(plan.text,"门外<zh_chuan2>来");
  assert.match(plan.decisions[0].reason,/外传.*跨词/);
  assert.equal((await r.prepareReading("门外传来",{...smart,readingMode:"semantic"})).text,"门外<zh_chuan2>来");
  assert.deepEqual(requests,[true,false]);
  const full=setup(()=>({hints:[hint(1,"chuan2",0.88)],words:[{start:0,end:2,pos:"n"}]})).r;
  assert.equal((await full.prepareReading("外传",smart)).text,"外<zh_zhuan4>");
});

test("词性和度量上下文可纠正高置信错误，用户替换始终优先", async () => {
  const {r}=setup(text=>text==="两只小鸟"
    ? { hints:[hint(1,"zhi3",0.99)],words:[{start:0,end:2,pos:"m"}] }
    : { hints:[hint(1,"hai2",0.96)],words:[{start:1,end:3,pos:"v"}] });
  assert.equal((await r.prepareReading("两只小鸟",smart)).text,"两<zh_zhi1>小鸟");
  assert.equal((await r.prepareReading("钱还清了",smart)).text,"钱<zh_huan2>清了");
  assert.equal((await r.prepareReading("这艘船长十米",smart,[hint(3,"zhang3",0.99)])).text,"这艘船<zh_chang2>十米");
  assert.equal((await r.prepareReading("船长来了",smart,[hint(1,"zhang3")])).text,"船<zh_zhang3>来了");
  r.saveCustomReadings([{word:"船长",replacement:"船掌"}]);
  assert.equal((await r.prepareReading("这艘船长十米",smart,[hint(3,"chang2")])).text,"这艘船<zh_zhang3>十米");
});

test("LAC 找回被跨词规则占用的词首，三引擎按同一个读音渲染",async()=>{
  const {r}=setup(()=>({hints:[hint(2,"zhao1",0.999)],words:[{start:2,end:4,pos:"a"}]}));
  const plan = await r.prepareReading("他一着急",smart);
  assert.match(plan.text,/<zh_zhao2>急$/);
  assert.match(plan.decisions.find(d=>d.offset===2).reason,/完整词「着急」/);
  for (const provider of ["zonos3","hojo80"]) {
    const result = await r.prepareReading("他一着急",{...smart,provider});
    assert.equal(result.decisions.find(d=>d.offset===2).pinyin,"zhao2");
  }
});

test("纯文本保留已知同音字，只改动需要纠正的位置",async()=>{
  const {r}=setup();
  const input="门外传来";
  const hints=["men2","wai4","chuan2","lai2"].map((py,i)=>hint(i,py));
  for (const provider of ["system","mimo"]) {
    assert.equal((await r.prepareReading(input,{...smart,provider},hints)).text,"门外船来");
  }
});

test("分词失败保留 g2pW，固定词条不截取上一个词的尾字",async()=>{
  const {r}=setup(()=>({hints:[hint(1,"zhe5")],words:[],warning:"分词不可用"}));
  const plan=await r.prepareReading("追着落叶",smart);
  assert.equal(plan.warning,"分词不可用");
  assert.equal(plan.text,"追<zh_zhe5>落叶");
  assert.match((await r.prepareReading("隆重庆祝",smart,[hint(1,"zhong4")])).text,/隆<zh_zhong4>庆祝/);
  assert.match((await r.prepareReading("略胜一着",smart,[hint(3,"zhu4")])).text,/<zh_zhao1>$/);
});

test("跨 400 字窗口和系统跨行的 LAC 词边界仍与原文对齐",async()=>{
  const {r}=setup(text=>{
    const offset=text.indexOf("传");
    return {hints:[hint(offset,"chuan2",0.82)],words:[{start:offset,end:offset+2,pos:"v"}]};
  });
  const input="😀"+"甲".repeat(397)+"门外传来";
  const plan=await r.prepareReading(input,smart);
  assert.ok(plan.text.endsWith("门外<zh_chuan2>来"));
  assert.equal(plan.decisions.at(-1).offset,401);
  const lines=await r.prepareSystemLines(["😀甲","门外传来"],{provider:"system",readingMode:"smart"});
  assert.equal(lines[1],"门外船来");
});

test("四种组合互不串用，关闭总开关只暂停语义预测，保留引擎偏好", async () => {
  const {r, calls} = setup(() => [hint(2, "hang2")]);
  r.saveCustomReadings([{word:"小王",replacement:"小汪"}]);
  const read = async (provider, text) => (await r.prepareReading(text, {provider})).text;
  r.noteInstalled(true);
  assert.equal(await read("mimo","小王行甲"), "小王行甲");
  r.setReadingMode("system","dictionary");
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
      ? "<zh_chong2>楼，校<zh_zhang3>，<zh_chong2>庆，音<zh_yue4>快乐。"
      : "崇楼，校掌，崇庆，音月快乐。");
  }
  assert.equal(r.loadCustomReadings()[0].replacement, "崇楼");
});

test("手动指定、禁用内置、正则和 HOJO 注音隔离", async () => {
  const {r} = setup(t => [hint(t.indexOf("只")),hint(t.indexOf("行"),"hang2")]);
  r.saveReadings(r.DEFAULT_READINGS.filter(rule=>rule.word!=="行长"));
  r.saveCustomReadings([
    {word:"(名字)",replacement:"新$1",regex:true},
    {word:"三小只",replacement:"三小<zh_zhi3>",hojoOnly:true},
    {word:"故意",replacement:"<zh_gu4>意"},
  ]);
  const input = "名字三小只去重庆银行行长故意";
  assert.equal((await r.prepareReading(input,{...smart,readingMode:"off"})).text,input);
  for (const readingMode of ["smart","dictionary"]) {
    const plan = await r.prepareReading(input,{...smart,readingMode});
    assert.equal(plan.text,"新名字三小<zh_zhi3>去<zh_chong2>庆银<zh_hang2>行长<zh_gu4>意");
    const plain = await r.prepareReading(input,{provider:"system",readingMode});
    assert.doesNotMatch(plain.text,/<zh_/);
    assert.equal(plain.text, "新名字三小指去崇庆银航行长固意");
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

test("语义预测按置信度过滤，低置信判断保持原文", async () => {
  const {r} = setup(()=>[hint(2),hint(6,"zhi3"),hint(9),hint(14,"zhi1",0.5)]);
  for (const provider of ["mimo","system"]) {
    const plan = await r.prepareReading("三小只，三小只招一只猫，三小只",{provider,readingMode:"semantic"});
    assert.equal(plan.text,"三小枝，三小指招一枝猫，三小只");
  }
});

test("模型失败保留手动和精选规则，恢复后不复用失败缓存",async () => {
  let failed = true;
  const {r} = setup(() => { if (failed) throw new Error("missing"); return [hint(2)]; });
  r.saveCustomReadings([{word:"小王",replacement:"小汪"}]);
  const input = "甲乙只去银行见小王";
  const fallback = await r.prepareReading(input,smart);
  assert.match(fallback.warning,/missing/);
  assert.equal(fallback.text,"甲乙只去银<zh_hang2>见小<zh_wang1>");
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
