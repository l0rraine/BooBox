import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { buildSync } from "esbuild";

const bundle = buildSync({
  entryPoints:["src/store/sourceTests.ts"],bundle:true,write:false,format:"iife",
  globalName:"tests",external:["@/*","./app","./toast","zustand"]
}).outputFiles[0].text;

function setup(){
  let now=0, deadline, stage, finish;
  const ctx=vm.createContext({
    performance:{now:()=>now},
    window:{
      setTimeout(fn,ms){deadline={fn,at:now+ms};return 1;},
      clearTimeout(){deadline=null;}
    },
    localStorage:{getItem:()=>null,setItem(){}},
    require:()=>({
      create:init=>{
        let state=init();
        return {getState:()=>state,setState:change=>Object.assign(state,typeof change==="function"?change(state):change)};
      },
      useAppStore:{getState:()=>({sources:[],settings:{timeoutMs:30000}}),setState(){}},
      api:{testSource:(_id,_word,_bg,callback)=>{stage=callback;return new Promise(resolve=>finish=resolve);}}
    })
  });
  vm.runInContext(bundle,ctx);
  const result=ctx.tests.verifySource("test","书名");
  return {result,stage,finish,state:ctx.tests.useTests.getState,
    advance(ms){now+=ms;if(deadline && now>=deadline.at)deadline.fn();}};
}

test("verification can outlast the request timeout and return a result",async()=>{
  const t=setup();
  t.advance(10000);
  t.stage("等待人机验证");
  t.advance(60000);
  t.stage("验证窗口已关闭，继续检测");
  t.advance(10000);
  t.finish({ok:true,steps:[],summary:"通过"});
  assert.equal((await t.result).ok,true);
  assert.equal(t.state().manual,false);
});

test("closing verification preserves elapsed request time",async()=>{
  const t=setup();
  t.advance(20000);
  t.stage("等待人机验证");
  t.advance(50000);
  t.stage("验证窗口已关闭，继续检测");
  t.advance(11500);
  assert.equal((await t.result).summary,"校验超时");
  assert.equal(t.state().manual,false);
});

test("verification watchdog releases the test lock",async()=>{
  const t=setup();
  t.stage("等待人机验证");
  t.advance(181500);
  assert.equal((await t.result).summary,"人机验证等待超时");
  assert.equal(t.state().manual,false);
});
