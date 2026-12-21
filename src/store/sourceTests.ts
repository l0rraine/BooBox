import { create } from "zustand";
import { api } from "@/lib/api";
import type { SourceRecord, SourceTestResult } from "@/lib/types";
import { cleanError } from "@/lib/utils";
import { toast } from "./toast";
import { useAppStore } from "./app";

function read<T>(key:string, fallback:T):T {
  try {return JSON.parse(localStorage.getItem(key) || "null") ?? fallback;} catch {return fallback;}
}
function save(key:string,data:unknown) {
  try {localStorage.setItem(key, JSON.stringify(data));} catch {toast.info("设备空间不足，无法保存检测记录");}
}

export const useTests = create(()=>({
  words:read<string[]>("test-words",["斗破苍穹","诡秘之主"]),
  done:0, total:0, current:"", manual:false
}));

export function keywordFor(id:string) {
  const {words} = useTests.getState();
  return read<string>("manual-word:"+id,"") || words[0] || "斗破苍穹";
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
    const words = Array.from(new Set([...useTests.getState().words,keyword]));
    save("test-words",words);
    save("manual-word:"+id,keyword);
    useTests.setState({words,manual:true});
  }
  try {
    const res = await api.testSource(id,keyword,background);
    save("test-result:"+id,{...res,sampleCover:null,sampleAuthor:null,sampleIntro:null,chapterSample:null,
      steps:res.steps.map(step=>({...step,details:step.details.slice(0,3).map(d=>d.slice(0,400))}))});
    useAppStore.setState(s=>({sources:s.sources.map(source=>source.id===id ? {...source,testOk:res.ok,testMsg:res.summary} : source)}));
    return res;
  } finally { if (!background) useTests.setState({manual:false}); }
}

export async function verifyAll() {
  const {sources} = useAppStore.getState();
  if (!sources.length || useTests.getState().total || useTests.getState().manual) return;
  useTests.setState({total:sources.length, done:0});
  let ok = 0;
  try {
    for (const [index,source] of sources.entries()) {
      useTests.setState({current:source.name,done:index});
      try { if ((await verifySource(source.id,keywordFor(source.id),true)).ok) ok++; }
      catch(e) {console.warn("书源检测失败",cleanError(e));}
    }
    toast.info("书源检测完成", "搜索可用 "+ok+" 个，异常 "+(sources.length-ok)+" 个");
  } finally { useTests.setState({done:0,total:0,current:""}); }
}
