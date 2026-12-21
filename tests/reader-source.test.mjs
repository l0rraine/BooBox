import assert from "node:assert/strict";
import test from "node:test";
import {pageSwipe} from "../src/lib/pageSwipe.ts";
import {readingParagraphs} from "../src/lib/cleanParagraphs.ts";
import {repairPrompt} from "../src/lib/repairPrompt.ts";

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
