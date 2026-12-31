import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const script = readFileSync(new URL("../../src-tauri/src/rules/render.js", import.meta.url), "utf8");
function fixture() {
  let clock = 0;
  const nodes = [];
  const document = {
    body: {}, documentElement: { scrollHeight: 400, outerHTML: "<html>done</html>" },
    querySelector: () => null, querySelectorAll: () => nodes,
  };
  const window = { scrollY: 0, innerHeight: 400, scrollBy(_, y) { this.scrollY += y; } };
  const poll = vm.runInNewContext("(" + script + ")", {
    document, window, location: { protocol: "https:", href: "https://example.org/ch" },
    performance: { now: () => clock },
  });
  const read = ms => {
    clock = ms;
    return poll({waitFor: "#chapter", minTextLength: 3, stableMs: 500, autoScroll: true});
  };
  return {read, document, window, nodes};
}

test("waits for nodes and stable text after scrolling, including equal-length replacements", () => {
  const { read, document, window, nodes } = fixture();
  assert.match(read(0).pending, /未匹配/);
  nodes.push({ innerText: "" });
  assert.match(read(100).pending, /为空/);
  nodes[0].innerText = "加载中...";
  assert.ok(read(700).pending);
  nodes[0].innerText = "first";
  document.documentElement.scrollHeight = 700;
  assert.ok(read(800).pending);
  assert.ok(window.scrollY > 0);
  assert.ok(read(900).pending);
  nodes[0].innerText = "final";
  assert.ok(read(1500).pending);
  assert.equal(read(2100).text, "<html>done</html>");
});

test("login and invalid CSS stop rendering", () => {
  const {read, document} = fixture();
  document.querySelectorAll = () => { throw new Error("bad CSS"); };
  assert.match(read(0).error, /选择器/);
  document.querySelector = () => ({});
  assert.match(read(1).error, /登录/);
});

test("a pending lower block must finish and error pages must not pass",()=>{
  const {read,nodes}=fixture();
  nodes.push({innerText:"首段", querySelectorAll:()=>[{innerText:"加载中..."}]});
  assert.match(read(0).pending,/分块/);
  assert.match(read(900).pending,/分块/);
  nodes[0]={innerText:"首段，远处屏幕仍在加载中。\\n末段"};
  assert.ok(read(1000).pending);
  assert.equal(read(1600).ok,true);
  nodes[0]={innerText:"区块加载失败，请刷新页面重试",querySelector:()=>({})};
  assert.match(read(1800).error,/加载失败/);
});
