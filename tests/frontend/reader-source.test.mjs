import {correctReading} from "../../src/lib/pronunciation.ts";
import assert from "node:assert/strict";
import test from "node:test";
import {adjacentStep, storageSteps, timeoutLabel, prefetchForMode} from "../../src/lib/storageSteps.ts";
import {pageSwipe} from "../../src/lib/pageSwipe.ts";
import {readingParagraphs} from "../../src/lib/cleanParagraphs.ts";
import {repairPrompt} from "../../src/lib/repairPrompt.ts";
import {savedSearchItems, saveSearchItems} from "../../src/lib/searchCache.ts";
test("pronunciation handles decimal captures, original literal rules and longest phrases",()=>{
  const rules = [
    {word:String.raw`(\d+)\.(\d+)`,replacement:"$1点$2",regex:true},
    {word:"重",replacement:"仲"},{word:"重庆",replacement:"崇庆"}
  ];
  assert.equal(correctReading("重庆5.56毫米，0.25米。",rules),"崇庆5点56毫米，0点25米。");
  assert.equal(correctReading("重庆",rules),"崇庆");
});


test("remove stand-alone site notices while preserving dialogue and the raw text",()=>{
  const content=[
    "天才一秒记住本站地址：[爱曲小说]",
    "https://www.xbiqusa.net/最快更新！无广告！",
    "最新网址：www.xbiqusa.net",
    "章节错误,点此报送(免注册),",
    "报送后维护人员会在两分钟内校正章节内容,请耐心等待。",
    "“天才一秒记住本站地址。”他念道。",
    "https://example.org",
    "这里是正文。"
  ];
  const raw = content.join("\r\n\r\n");
  const chapter = {content:raw};
  assert.deepEqual(readingParagraphs(chapter),content.slice(-3));
  assert.deepEqual(readingParagraphs({paragraphs:[raw]}),content.slice(-3));
  assert.equal(chapter.content,raw);
});

test("repair prompt includes re-importable original identity, selectors and diagnostic, without common secrets",()=>{
  const raw = {bookSourceName:"测试",bookSourceUrl:"https://example.org",
    header:JSON.stringify({"User-Agent":"Reader",Cookie:"private-a",Authorization:"private-b"}),
    searchUrl:"/search?key={{key}}&token=private-c",ruleSearch:{bookList:"@css:.book a@href"},
    cookies:[{value:"private-d"}],apiKey:"private-e"};
  const prompt=repairPrompt({raw},{keyword:"斗破苍穹",summary:"失败",steps:[{message:"Bearer private-f"}]});
  assert.doesNotMatch(prompt,/private-/);
  assert.match(prompt,/斗破苍穹/);
  assert.match(prompt,/boobox-source-repair/);
  const original = JSON.parse(prompt.split("原始规则（已过滤常见凭据）\n")[1]);
  assert.equal(original.bookSourceUrl,raw.bookSourceUrl);
  assert.deepEqual(original.ruleSearch,raw.ruleSearch);
  assert.deepEqual(JSON.parse(original.header),{"User-Agent":"Reader"});
  assert.match(original.searchUrl,/\{\{key\}\}/);
  assert.equal(raw.cookies.length,1);
});

test("accept diagonal turns and short flicks without stealing vertical scroll or taps",()=>{
  for (const sign of [1,-1]) {
    assert.equal(pageSwipe(32*sign,38,350,true),-sign);
    assert.equal(pageSwipe(19*sign,6,65,true),-sign);
    assert.equal(pageSwipe(19*sign,6,365,true),0);
    assert.equal(pageSwipe(60*sign,110,125,true),0);
    assert.equal(pageSwipe(52*sign,49,125,false),0);
    assert.equal(pageSwipe(60*sign,20,125,false),-sign);
    assert.equal(pageSwipe(9*sign,1,10,true),0);
  }
});

test("filter escaped, split and merged biqusa notices in the shared reading and speech text",()=>{
  const paragraphs=[
    String.raw`最新网址：www\.xbiqusa.net`,
    "最新网址：ｗｗｗ．xbiqusa．net。",
    "最新网址：www.\u200bxbiqusa.net",
    "最新网址：","www.xbiqusa.net",
    "最新网址：www.xbiqusa.net第一章",
    "他回来了。最新网址：www.xbiqusa.net",
    "“最新网址：www.xbiqusa.net”",
    "最新网址：www.xbiqusa.net.example/path",
    "最新网址：","他说完了。"
  ];
  assert.deepEqual(readingParagraphs({paragraphs}),["第一章","他回来了。",...paragraphs.slice(-4)]);
});

test("cache controls respect individual limits and every step is reversible",()=>{
  const bounds={timeoutMs:[3000,300000], maxRetries:[0,4], cacheRetries:[0,5]};
  for(const [key,steps] of Object.entries(storageSteps)) {
    assert.deepEqual([steps[0],steps.at(-1)],bounds[key]);
    for(const [i,current] of steps.entries()){
      assert.equal(adjacentStep(steps,current,-1),steps[i-1]);
      assert.equal(adjacentStep(steps,current,1),steps[i+1]);
    }
  }
  assert.equal(adjacentStep(storageSteps.timeoutMs,40000,-1),30000);
  assert.equal(adjacentStep(storageSteps.timeoutMs,40000,1),45000);
  assert.deepEqual(storageSteps.timeoutMs.filter(v=>v%60000===0).map(timeoutLabel),["1 分钟","2 分钟","3 分钟","4 分钟","5 分钟"]);
});

test("automatic prefetch follows the mode while preserving the off switch",()=>{
  assert.equal(prefetchForMode("saver",10),1);
  assert.equal(prefetchForMode("balanced",1),3);
  assert.equal(prefetchForMode("performance",3),5);
  assert.equal(prefetchForMode("performance",0),0);
});

test("remove duplicate heading and pagination notices but preserve dialogue",()=>{
  const paragraphs=["第138章勃勃生机","开头。","本章未完，请点击下一页继续阅读。","“本章完。”他读道。","结尾。","（本章完）"];
  assert.deepEqual(readingParagraphs({paragraphs,title:"第138章 勃勃生机"}),["开头。","“本章完。”他读道。","结尾。"]);
});

test("completed source searches persist for the book switch dialog",()=>{
  const previous = globalThis.localStorage;
  const stored = new Map();
  globalThis.localStorage = {
    getItem: (key) => stored.get(key) ?? null,
    setItem: (key, value) => stored.set(key, value),
  };
  try {
    const first = {sourceId:"a",sourceName:"甲",bookUrl:"/a",name:" 斗破苍穹 ",author:"",cover:"",kind:"",wordCount:"",lastChapter:"",intro:""};
    const second = {sourceId:"b",sourceName:"乙",bookUrl:"/b",name:"斗破苍穹",author:"",cover:"",kind:"",wordCount:"",lastChapter:"",intro:""};
    saveSearchItems(" 斗破苍穹 ", [first, second, second]);
    assert.deepEqual(savedSearchItems("斗破苍穹"), [first, second]);
    assert.equal(savedSearchItems("别的书").length, 0);
    saveSearchItems("", [first]);
    assert.equal(savedSearchItems("").length, 0);
  } finally {
    if (previous === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previous;
  }
});
