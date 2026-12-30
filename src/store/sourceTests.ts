import { create } from "zustand";
import { api } from "@/lib/api";
import type { SourceRecord, SourceTestResult, TestProgress, TestStep } from "@/lib/types";
import { cleanError } from "@/lib/utils";
import { DEFAULT_TEST_WORD, DEFAULT_TEST_WORDS } from "../lib/sourceTestLabels";
import { enqueueBackgroundTask, isActiveBackgroundTask, useBackgroundTasks } from "./backgroundTasks";
import { revealIntro } from "./backgroundTips";
import { toast } from "./toast";
import { useAppStore } from "./app";

function read<T>(key:string, fallback:T):T {
  try {return JSON.parse(localStorage.getItem(key) || "null") ?? fallback;} catch {return fallback;}
}
function save(key:string,data:unknown) {
  try {localStorage.setItem(key, JSON.stringify(data));} catch {toast.info("设备空间不足，无法保存检测记录");}
}

const WORD_DEFAULT_MIGRATION = "test-words-default:guimi";

function loadWords(): string[] {
  const storedRaw = read<unknown>("test-words", []);
  const stored = Array.isArray(storedRaw)
    ? storedRaw.filter((word): word is string => typeof word === "string" && word.trim().length > 0)
    : [];
  try {
    if (!localStorage.getItem(WORD_DEFAULT_MIGRATION)) {
      // 新版默认书名置顶；旧的默认值只保留为候选项，同时把旧默认检测书名迁移一次。
      const next = stored.length
        ? [DEFAULT_TEST_WORD, ...stored.filter((word) => word !== DEFAULT_TEST_WORD)]
        : [...DEFAULT_TEST_WORDS];
      localStorage.setItem("test-words", JSON.stringify(next));
      const keys: string[] = [];
      if (typeof localStorage.key === "function") {
        for (let index = 0; index < localStorage.length; index++) {
          const key = localStorage.key(index);
          if (key) keys.push(key);
        }
      } else {
        keys.push(...Object.keys(localStorage));
      }
      for (const key of keys) {
        if (key.startsWith("manual-word:") && read<string>(key, "") === "斗破苍穹") {
          localStorage.setItem(key, JSON.stringify(DEFAULT_TEST_WORD));
        }
      }
      localStorage.setItem(WORD_DEFAULT_MIGRATION, "1");
      return next;
    }
  } catch { /* 存储不可用时使用内存中的默认书名 */ }
  return stored.length ? stored : [...DEFAULT_TEST_WORDS];
}

export const useTests = create(()=>({
  words:loadWords(),
  done:0, total:0, current:"", manual:false, activeId:"", stages:[] as string[], liveSteps:[] as TestStep[]
}));

export function keywordFor(id:string) {
  const {words} = useTests.getState();
  return read<string>("manual-word:"+id,"") || words[0] || DEFAULT_TEST_WORD;
}

export function selectWord(id:string,word:string) {
  const words = [...new Set([word, ...useTests.getState().words])];
  save("manual-word:"+id,word);
  save("test-words",words);
  useTests.setState({words});
}

export function deleteWord(word:string) {
  const words = useTests.getState().words.filter(w=>w!==word);
  for (const k of Object.keys(localStorage)) {
    if (k.startsWith("manual-word:") && read(k,"") === word) localStorage.removeItem(k);
  }
  save("test-words",words);
  useTests.setState({words});
}

export function lastTest(source:SourceRecord) {
  const data = read<SourceTestResult|null>("test-result:"+source.id,null);
  return data && data.ok === source.testOk && data.summary === source.testMsg ? data : null;
}

export async function verifySource(id:string,keyword:string,background=false) {
  if (!background) {
    if (useTests.getState().total || useTests.getState().manual) throw new Error("已有检测进行中");
    if (useBackgroundTasks.getState().tasks.some(
      (task) => task.kind === "source-test" && isActiveBackgroundTask(task),
    )) throw new Error("书源检测任务已在后台队列中");
    const words = Array.from(new Set([...useTests.getState().words,keyword]));
    save("test-words",words);
    save("manual-word:"+id,keyword);
    useTests.setState({words,manual:true});
  }
  const {sources,settings} = useAppStore.getState();
  const rule = sources.find(s=>s.id===id)?.rule;
  const renderBudget = [rule?.search?.render, rule?.bookInfo?.render, rule?.toc?.render, rule?.content?.render]
    .reduce((total, render) => total + (render ? Math.min(300000,Math.max(1000,render.timeoutMs ?? 20000)) : 0), 0);
  const limit = Math.min(300000,Math.max(3000,rule?.timeoutMs ?? settings.timeoutMs ?? 30000)) + renderBudget;
  let timer: number | undefined;
  let running = true;
  try {
    useTests.setState({activeId:id, stages:["开始校验"], liveSteps:[]});
    // Mirror the native deadlines, with a little time for IPC delivery.
    const started = performance.now();
    let since = started;
    let waiting = "";
    let normalMs = limit + 1500;
    let verificationMs = 181500;
    let arm!: () => void;
    const fallback = new Promise<SourceTestResult>(resolve=>{
      arm = () => {
        window.clearTimeout(timer);
        timer = window.setTimeout(()=>resolve({
          ok:false, keyword, totalMs:Math.round(performance.now()-started),
          summary:waiting?`${waiting}等待超时`:"校验超时", steps:[],
          sampleCover:null,sampleAuthor:null,sampleIntro:null,chapterSample:null
        }),waiting ? verificationMs : normalMs);
      };
      arm();
    });
    const request = api.testSource(id,keyword,background,(event: TestProgress | string)=>{
      if (!running) return;
      if (typeof event !== "string" && event.kind === "step") {
        useTests.setState(s=>{
          const index = s.liveSteps.findIndex(step=>step.key===event.step.key);
          const liveSteps = index>=0
            ? [...s.liveSteps.slice(0,index), event.step]
            : [...s.liveSteps, event.step];
          return {liveSteps};
        });
        return;
      }
      const stage = typeof event === "string" ? event : event.stage;
      if (stage === "已从 Legado 原规则更新转换结果") {
        // The newly compiled rule may now use a WebView. The native test owns its exact deadline.
        normalMs = Math.max(normalMs, 241500);
        arm();
      }
      const next = stage==="等待人机验证" || stage==="等待书源授权" ? stage.slice(2) : "";
      if (next!==waiting) {
        const now = performance.now();
        if (waiting) verificationMs -= now-since;
        else normalMs -= now-since;
        since = now;
        waiting = next;
        arm();
      }
      useTests.setState(s=>({
        stages:[...s.stages,stage],
        liveSteps:/^1\/4\s/.test(stage) ? [] : s.liveSteps,
      }));
    });
    const res = await Promise.race([request,fallback]);
    if (!res.steps.length && !res.ok) {
      const state = useTests.getState();
      const rawStage = state.stages.at(-1) ?? "开始校验";
      const stage = waiting || rawStage.replace(/^\d+\/\d+\s+/, "");
      res.steps = [...state.liveSteps, {key:"timeout",label:stage,ok:false,ms:res.totalMs,message:res.summary,details:[]}];
    }
    save("test-result:"+id,{...res,sampleCover:null,sampleAuthor:null,sampleIntro:null,chapterSample:null,
      steps:res.steps.map(step=>({...step,details:step.details.slice(0,3).map(d=>d.slice(0,400))}))});
    useAppStore.setState(s=>({sources:s.sources.map(source=>source.id===id ? {...source,testOk:res.ok,testMsg:res.summary} : source)}));
    return res;
  } finally {
    running = false;
    window.clearTimeout(timer);
    useTests.setState({manual:false,activeId:""});
  }
}

export const SOURCE_TEST_ALL_KEY = "source-test:all";

/**
 * 批量校验进入全局后台队列。即使离开书源页、关闭页面或锁屏，也会继续。
 * 只有用户手动停止或关闭 App 才会终止。
 */
export function verifyAll(): Promise<number | undefined> {
  const {sources} = useAppStore.getState();
  if (!sources.length || useTests.getState().total || useTests.getState().manual) return Promise.resolve(undefined);
  const captured = [...sources];
  const handle = enqueueBackgroundTask<number>({
    kind: "source-test",
    key: SOURCE_TEST_ALL_KEY,
    presentation: "inline",
    title: "检测全部书源",
    detail: `准备检测 ${captured.length} 个书源`,
    total: captured.length,
    cancel: () => api.cancelSourceTest(),
    run: async (ctx) => {
      useTests.setState({total:captured.length, done:0});
      let ok = 0;
      try {
        for (const [index,source] of captured.entries()) {
          if (ctx.cancelled) break;
          useTests.setState({current:source.name,done:index});
          ctx.progress(index, captured.length, `正在检测：${source.name}`);
          try {
            if ((await verifySource(source.id,keywordFor(source.id),true)).ok) ok++;
          } catch(e) {
            console.warn("书源校验失败",cleanError(e));
            if (ctx.cancelled) break;
          }
          ctx.progress(index+1, captured.length, `已检测：${source.name}`);
        }
        if (!ctx.cancelled) {
          toast.info("书源校验完成", "校验通过 "+ok+" 个，异常 "+(captured.length-ok)+" 个");
        }
        return ok;
      } finally {
        useTests.setState({done:0,total:0,current:""});
      }
    },
  });
  if (handle) revealIntro("sources-test-all");
  return handle ? handle.done : Promise.resolve(undefined);
}
