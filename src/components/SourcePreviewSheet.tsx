import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useLocation, useNavigate } from "react-router-dom";
import { ArrowDownToLine, ArrowLeft, ArrowUpToLine, Check, ChevronLeft, ChevronRight, Circle, CircleCheck, Crosshair, Loader2, Search, X } from "lucide-react";
import { motion } from "motion/react";
import type { Book, SearchItem, SourcePreview } from "@/lib/types";
import { api } from "@/lib/api";
import { cleanError, cn } from "@/lib/utils";
import { readingParagraphs } from "@/lib/cleanParagraphs";
import { toast } from "@/store/toast";
import { registerBackInterceptor } from "@/lib/backNavigation";

type Props = {
  book: Book;
  item: SearchItem;
  bookmarks: {chapterIdx:number}[];
  onConfirmed: (item:SearchItem, data:SourcePreview, idx:number)=>Promise<void>;
  backLabel:string;
  /** 由父级管理开关（内嵌在阅读页/换源弹层时不改浏览器历史）。 */
  onClose?: () => void;
  /** 阅读页主题类，弹层内映射到当前纸张与夜间配色。 */
  themeClass?: string;
};

const rowHeight=52;
const active="text-[var(--ux-accent)]";
const muted="text-[var(--ux-ink-3)]";
const pill="inline-flex items-center justify-center gap-1 rounded-full px-3 py-2 text-xs font-medium disabled:opacity-40";
const primary="inline-flex min-h-11 shrink-0 items-center justify-center gap-1 rounded-full bg-[var(--ux-accent)] px-5 text-sm font-semibold text-[var(--ux-on-accent)] disabled:opacity-40";

export function SourcePreviewSheet({book,item,bookmarks,onConfirmed,backLabel,onClose,themeClass}:Props) {
  const navigate=useNavigate();
  const location=useLocation();
  const controlled=onClose!==undefined;
  const [innerTrial,setInnerTrial]=useState<number|null>(null);
  const trial:number|null=controlled ? innerTrial : (location.state?.trial ?? null);
  const list=useRef<HTMLDivElement>(null);
  const token=useRef("");
  const [catalog,setCatalog]=useState<SourcePreview|null>(null);
  const [issue,setIssue]=useState("");
  const [attempt,retry]=useState(0);
  const [query,setQuery]=useState("");
  const [index,setIndex]=useState(0);
  const [scroll,setScroll]=useState(0);
  const [saving,setSaving]=useState(false);
  const [failed,setFailed]=useState<Set<number>>(new Set());
  const [read,setRead]=useState<{idx:number;lines?:string[];error?:string}|null>(null);
  const [refresh,again]=useState(0);
  const current=read?.idx===trial ? read : null;
  const back=()=>{if(saving)return;if(controlled)onClose();else navigate(-1);};
  const open=(idx:number)=>{
    if(controlled){setInnerTrial(idx);return;}
    navigate(location.pathname+location.search,{
      replace:trial!==null,state:{...location.state,trial:idx}
    });
  };

  useEffect(()=>{
    const id=crypto.randomUUID();
    token.current=id;
    let live=true;
    setIssue("");
    api.previewSource(id,book.id,item.sourceId,item.bookUrl,bookmarks.map(b=>b.chapterIdx),attempt>0).then(data=>{
      if(!live)return;
      const mismatched = data.name!==book.name || (!!book.author&&!!data.author&&data.author!==book.author);
      // A position previously saved for this exact source is authoritative. A
      // title-based alignment is a guess and must not override it just because
      // its index happens to be larger (ducks / duplicated chapter names).
      // 书名或作者不同的书不尝试匹配，直接定位到最后一章。
      const start=mismatched ? Math.max(0,data.titles.length-1) : (data.previous ?? data.aligned ?? data.indexFallback ?? (book.currentChapterIdx<0 ? 0 : data.titles.length-1));
      setIndex(start);
      setCatalog(data);
    }).catch(err=>{if(live)setIssue(cleanError(err));});
    return ()=>{ live=false; void api.discardPreview(id).catch(()=>{}); };
  },[attempt,book.id,item.sourceId,item.bookUrl]);
  useEffect(()=>{
    const handler=(e:KeyboardEvent)=>{if(e.key==="Escape"&&!saving){e.preventDefault();back();}};
    window.addEventListener("keydown",handler);
    return ()=>window.removeEventListener("keydown",handler);
  },[saving,controlled,onClose,navigate]);
  useEffect(()=>{
    if(!controlled)return;
    return registerBackInterceptor(()=>{back();return true;});
  },[controlled,onClose,saving]);

  useEffect(()=>{
    if(trial===null || !catalog)return;
    let live=true;
    setRead(null);
    const mark=(bad:boolean)=>setFailed(old=>{
      const next=new Set(old);
      if(bad)next.add(trial);else next.delete(trial);
      return next;
    });
    api.previewContent(token.current,trial).then(paragraphs=>{
      if(!live)return;
      const lines=readingParagraphs({title:catalog.titles[trial],content:"",paragraphs});
      if(!lines.length)throw new Error("本章没有可读正文");
      setRead({idx:trial,lines});mark(false);
    }).catch(err=>{
      if(live){mark(true);setRead({idx:trial,error:cleanError(err)});}
    });
    return ()=>{live=false;};
  },[trial,catalog,refresh]);

  const ordered=useMemo(()=>{
    return (catalog?.titles??[]).map((_,i)=>i);
  },[catalog]);
  const indices=useMemo(()=>{
    const term=query.trim().toLowerCase();
    return ordered.filter(i=>!term || catalog!.titles[i].toLowerCase().includes(term) || String(i+1)===term);
  },[query,catalog,ordered]);
  function jump(logicalIndex:number){
    if(!list.current)return;
    const pos=ordered.indexOf(logicalIndex);
    list.current.scrollTop=Math.max(0,pos*rowHeight-(list.current.clientHeight-rowHeight)/2);
    setScroll(list.current.scrollTop);
  }
  function jumpToEdge(edge:"top"|"bottom"){
    if(!list.current)return;
    list.current.scrollTop=edge==="top"?0:list.current.scrollHeight-list.current.clientHeight;
    setScroll(list.current.scrollTop);
  }
  useLayoutEffect(()=>{
    if(!catalog||!list.current)return;
    if(query){list.current.scrollTop=0;setScroll(0);}else jump(index);
  },[catalog,query]);
  const first=Math.max(0,Math.floor(scroll/rowHeight)-5);
  const busy=(label:string)=><div className="flex h-full items-center justify-center gap-2 text-sm opacity-70"><Loader2 className="size-4 animate-spin"/>{label}</div>;
  const errorBox=(text:string,cb:()=>void)=><div className="grid h-full place-content-center gap-3 px-6 text-center text-sm"><p className="break-words">{text}</p><button className={cn(active,pill)} onClick={cb}>重新加载</button></div>;
  const mismatch=catalog && (catalog.name!==book.name || (book.author&&catalog.author&&catalog.author!==book.author));
  const fallback=catalog && !mismatch && book.currentChapterIdx>=0 && catalog.aligned===null && catalog.previous===null;
  const count=catalog?.titles.length??0;
  const choose=(i:number)=>{setIndex(i);setQuery("");requestAnimationFrame(()=>jump(i));};
  async function confirm(){
    if(!catalog || saving || failed.has(index))return;
    setSaving(true);
    try{
      await api.confirmSource(token.current,index);
      if(controlled)onClose();else navigate(-1);
      await onConfirmed(item,catalog,index);
    }catch(err){toast.error("换源失败",cleanError(err));setSaving(false);}
  }

  return createPortal(<div role="presentation" className={cn("fixed inset-0 z-[76] flex items-end justify-center bg-black/40 md:items-center",themeClass&&`${themeClass} reader-speech`)} onClick={e=>{if(e.target===e.currentTarget)back();}}>
    <motion.section initial={{opacity:0,y:26}} animate={{opacity:1,y:0}} transition={{duration:0.18}} role="dialog" aria-modal="true" aria-label="换源预览"
      className="flex h-[90dvh] max-h-[850px] w-full max-w-[600px] flex-col overflow-hidden rounded-t-[28px] border border-[var(--ux-line)] bg-[var(--ux-surface)] text-[var(--ux-ink)] shadow-2xl md:rounded-[26px]">
      <div className="mx-auto mt-2.5 h-1 w-9 shrink-0 rounded-full bg-[var(--ux-line-2)] md:hidden" />
      <header className="shrink-0 border-b border-[var(--ux-line)] px-5 pb-3 pt-3 md:pt-4">
        <div className="flex items-center justify-between text-xs">
          <button className={cn(active,"flex min-h-8 items-center gap-1 font-semibold")} disabled={saving} onClick={back}><ArrowLeft className="size-4"/>{trial===null?backLabel:"返回目录"}</button>
        </div>
        <div className="mt-2 flex items-baseline justify-between gap-2">
          <h2 className={cn("truncate text-lg font-semibold",trial!==null&&"copyable")}>{trial!==null&&catalog?catalog.titles[trial]:catalog?.name||item.name}</h2>
          {!!count&&<span className={cn("shrink-0 text-xs tabular-nums",muted)}>{trial!==null?(trial+1)+" / "+count:"共 "+count+" 条"}</span>}
        </div>
        <p className={cn("mt-1 truncate text-xs",muted)}>{item.sourceName} · {catalog?.author || item.author || "未知作者"}</p>
      </header>
      {!catalog?<div className="min-h-0 flex-1">{issue?errorBox(issue,()=>retry(x=>x+1)):busy("正在读取新源目录")}</div>:<>
        <div className={cn("min-h-0 flex-1 flex-col",trial===null?"flex":"hidden")}>
          {(fallback||mismatch)&&<div className="mx-4 mt-3 space-y-1 text-xs">
            {fallback&&<p className={cn(active,"font-medium")}>{catalog.indexFallback!==null?"未找到可靠的对应章节，已按当前阅读序号定位。可另选起读章。":"未找到可靠对应章，已定位到末章。可另选起读章。"}</p>}
            {mismatch&&<p className="font-semibold text-[var(--ux-danger)]">书名或作者与原书不同，请先核对。</p>}
          </div>}
          <div className="mx-4 my-3 flex items-center gap-2">
            <label className="flex min-w-0 flex-1 items-center gap-2 rounded-full bg-[var(--ux-surface-2)] px-3 py-2">
              <Search className={cn("size-4 shrink-0",muted)}/>
              <input className="min-w-0 flex-1 bg-transparent text-sm outline-none" placeholder="找章节名或序号" value={query} onChange={e=>setQuery(e.target.value)}/>
              {query&&<button aria-label="清空搜索" onClick={()=>setQuery("")}><X className="size-4"/></button>}
            </label>
            <button type="button" className="grid size-8 shrink-0 place-items-center rounded-full bg-[var(--ux-surface-2)] text-[var(--ux-accent)]" aria-label="到顶" title="到顶" onClick={()=>jumpToEdge("top")}><ArrowUpToLine className="size-4"/></button>
            <button type="button" className="grid size-8 shrink-0 place-items-center rounded-full bg-[var(--ux-surface-2)] text-[var(--ux-accent)]" aria-label="到底" title="到底" onClick={()=>jumpToEdge("bottom")}><ArrowDownToLine className="size-4"/></button>
            <button className={cn(active,pill)} onClick={()=>{if(query.trim()){const first=indices[0];if(first===undefined){toast.info("没有匹配的章节");return;}choose(first);}else choose(index);}}><Crosshair className="size-4"/>定位</button>
          </div>
          <div ref={list} className="scroll-area min-h-0 flex-1 overflow-y-auto overscroll-contain px-3" onScroll={e=>setScroll(e.currentTarget.scrollTop)}>
            <div className="relative" style={{height:indices.length*rowHeight}}>
              {indices.slice(first,first+32).map((i,offset)=><div key={i} style={{top:(first+offset)*rowHeight,height:rowHeight-2}} className={cn("absolute inset-x-0 flex items-center rounded-xl",index===i&&"bg-[var(--ux-accent-soft)]")}>
                <button onClick={()=>choose(i)} className={cn("grid size-11 shrink-0 place-items-center",index===i?active:muted)} aria-label={"选为起读章 "+catalog.titles[i]} aria-pressed={index===i}>
                  {index===i?<CircleCheck className="size-[19px]"/>:<Circle className="size-4 opacity-50"/>}
                </button>
                <button onClick={()=>open(i)} className="copyable flex h-full min-w-0 flex-1 items-center gap-2 pr-3 text-left">
                  <span className={cn("min-w-0 flex-1 truncate text-sm",index===i&&"font-semibold",index===i&&active)}>{catalog.titles[i]}</span>
                  {failed.has(i)?<span className="text-xs text-[var(--ux-danger)]">阅读失败</span>:i===catalog.previous?<span className={cn("text-[11px]",muted)}>上次</span>:i===catalog.aligned?<span className={cn("text-[11px]",active)}>对应章</span>:null}
                  <ChevronRight className={cn("size-4 shrink-0",muted)}/>
                </button>
              </div>)}
              {!indices.length&&<p className="py-6 text-center text-sm opacity-60">没有匹配的章节</p>}
            </div>
          </div>
        </div>
        {trial!==null&&<div key={trial} className="scroll-area min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 py-5">
          {!current?busy("正在读取正文"):current.error?errorBox(current.error,()=>again(x=>x+1)):
            <article className="copyable break-words text-[17px] leading-[1.95]">{current.lines?.map((line,i)=><p className="mb-3 indent-[2em]" key={i}>{line}</p>)}
              <p className={cn("my-6 text-center text-xs",muted)}>本章结束 · 共 {current.lines?.length} 段</p></article>}
        </div>}
        <footer className="shrink-0 border-t border-[var(--ux-line)] px-4 pb-[max(18px,env(safe-area-inset-bottom))] pt-3">
          {trial===null?<div className="flex items-center gap-3">
            <button className="min-w-0 flex-1 text-left" onClick={()=>open(index)}>
              <span className={cn("block text-[11px]",failed.has(index)?"text-[var(--ux-danger)]":muted)}>{failed.has(index)?"阅读失败，请重试或另选章节":"从这里继续 · 点击阅读"}</span>
              <span className="mt-1 block truncate text-sm font-semibold">{catalog.titles[index]}</span>
            </button>
            <button className={primary} disabled={saving||failed.has(index)} onClick={()=>void confirm()}>{saving?<Loader2 className="size-4 animate-spin"/>:<Check className="size-4"/>}确认换源</button>
          </div>:<div className="flex items-center justify-between gap-1">
            <button className={pill} disabled={trial===0} onClick={()=>open(trial-1)}><ChevronLeft className="size-4"/>上一章</button>
            <button className={cn(primary,"px-3")} disabled={!current?.lines?.length} onClick={()=>{choose(trial);back();}}>{index===trial?"已选为起读章":"选为起读章"}</button>
            <button className={pill} disabled={trial+1>=count} onClick={()=>open(trial+1)}>下一章<ChevronRight className="size-4"/></button>
          </div>}
        </footer>
      </>}
    </motion.section>
  </div>,document.body);
}
