import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { buildSync } from "esbuild";

const bundle = buildSync({
  entryPoints:["src/store/sourceTests.ts"],bundle:true,write:false,format:"iife",
  globalName:"tests",external:["@/*","./app","./toast","zustand"]
}).outputFiles[0].text;

function setup(){
  let now=0, deadline, emit, finish;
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
      api:{testSource:(_id,_word,_bg,callback)=>{emit=callback;return new Promise(resolve=>finish=resolve);}}
    })
  });
  vm.runInContext(bundle,ctx);
  const result=ctx.tests.verifySource("test","书名");
  return {result,finish,state:ctx.tests.useTests.getState,
    stage(value){emit({kind:"stage",stage:value});},
    step(value){emit({kind:"step",step:value});},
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

test("等待书源授权暂停请求计时，超时提示区分人机验证",async()=>{
  const t=setup();
  t.stage("等待书源授权");
  t.advance(60000);
  t.stage("验证窗口已关闭，继续检测");
  t.advance(10000);
  t.finish({ok:true,steps:[],summary:"通过"});
  assert.equal((await t.result).ok,true);
  const timed=setup();
  timed.stage("等待书源授权");
  timed.advance(181500);
  const result=await timed.result;
  assert.equal(result.summary,"书源授权等待超时");
  assert.equal(result.steps[0].label,"书源授权");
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

test("completed steps stream to the log before the result arrives",async()=>{
  const t=setup();
  t.stage("1/4 搜索");
  t.step({key:"search",label:"搜索",ok:true,ms:120,message:"搜索成功，共 1 条结果",details:["命中 1 本书"]});
  let live=JSON.parse(JSON.stringify(t.state().liveSteps));
  assert.equal(live.length,1);
  assert.equal(live[0].message,"搜索成功，共 1 条结果");
  assert.deepEqual(live[0].details,["命中 1 本书"]);

  t.stage("2/4 详情");
  t.step({key:"detail",label:"详情",ok:false,ms:400,message:"获取详情失败",details:[]});
  t.finish({ok:false,keyword:"书名",totalMs:520,summary:"失败",steps:JSON.parse(JSON.stringify(t.state().liveSteps)),
    sampleCover:null,sampleAuthor:null,sampleIntro:null,chapterSample:null});
  const res=await t.result;
  assert.equal(res.steps.length,2);
  assert.equal(t.state().manual,false);
});

test("a timed out verification keeps the completed log steps",async()=>{
  const t=setup();
  t.stage("1/4 搜索");
  t.step({key:"search",label:"搜索",ok:true,ms:120,message:"搜索成功，共 1 条结果",details:["命中 1 本书"]});
  t.stage("2/4 详情");
  t.advance(31500);
  const res=await t.result;
  assert.equal(res.ok,false);
  assert.deepEqual(JSON.parse(JSON.stringify(res.steps.map((step)=>step.key))),["search","timeout"]);
  assert.equal(res.steps[0].message,"搜索成功，共 1 条结果");
  assert.equal(t.state().manual,false);
});
