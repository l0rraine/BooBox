import {useEffect,useRef,useState, type RefObject} from 'react'
import { Shuffle, CircleOff } from "lucide-react"
import {createPainter,lightCover,styles,waveNames,type WaveChoice,type WaveStyle} from "@/lib/wavePainter"
import {useAppStore} from "@/store/app"
import {toast} from "@/store/toast"

export function WaveCanvas({style,painter}:{style:WaveStyle;painter?:RefObject<((levels:Float32Array)=>void)|null>}){
 const element=useRef<HTMLCanvasElement>(null)
 useEffect(()=>{
 const canvas=element.current!
 let light=false
 const img=canvas.parentElement?.querySelector("img")
 const sample=()=>{if(img?.naturalWidth)light=lightCover(img)}
 sample()
 img?.addEventListener("load",sample)
 const draw=createPainter(canvas,style,()=>light)
 let raf=0
 if(painter)painter.current=draw
 else{
 // 设置预览共用时钟和模拟频段，不占用正在播放的音频。
 let last=0
 const frame=(now:number)=>{
 if(now-last>=33){
 last=now
 const t=now/1000
 const strength=(.62+.25*Math.sin(t*4)+.13*Math.sin(t*9))*Math.min(1,Math.max(0,2+3*Math.sin(t*1.7)))
 draw(Float32Array.from({length:6},(_,k)=>.12+.88*strength*(.58+.42*Math.sin(t*(6+k*.36)+k*2))))
 }
 raf=requestAnimationFrame(frame)
 }
 raf=requestAnimationFrame(frame)
 }
 return ()=>{img?.removeEventListener("load",sample);if(painter)painter.current=null;cancelAnimationFrame(raf)}
 },[style,painter])
 // 播放频谱必须单独提升为合成层：直接画在页面图层里时，每次频谱重绘在翻页期间都会让
 // WebView 重新栅格化正文大图层（真机主线程 50–140ms 长帧）；translateZ + will-change 后
 // 每帧只更新 50px 圆形画布自己的小图层，正文滑动和频谱互不拖累。设置页的模拟预览不需要。
 return <canvas ref={element} aria-hidden="true" width={150} height={150}
  style={painter ? { transform: "translateZ(0)", willChange: "transform" } : undefined}
  className="pointer-events-none absolute inset-0 size-full"/>
}

export function WaveStylePicker({hideTitle=false}:{hideTitle?:boolean} = {}){
 const value=useAppStore(s=>s.settings.ttsWaveStyle)
 const [saving,setSaving]=useState(false)
 async function choose(next:WaveChoice){
 if(saving||next===value)return
 setSaving(true)
 try{await useAppStore.getState().persistSettings({ttsWaveStyle:next})}
 catch{toast.error("声波样式未能保存")}
 finally{setSaving(false)}
 }
 const button="flex items-center justify-center gap-1.5 rounded-xl border border-transparent py-2 text-xs aria-pressed:border-[var(--ux-accent)] aria-pressed:bg-[var(--ux-accent-soft)] aria-pressed:text-[var(--ux-accent)]"
 return <section role="group" aria-label="声波样式">
 {!hideTitle && <h4 className="mb-3 text-sm font-medium">声波样式</h4>}
 <div className="grid grid-cols-4 gap-1">
 {styles.map(style=><button type="button" key={style} className={button+" flex-col"} disabled={saving} aria-pressed={value===style} onClick={()=>choose(style)}>
 <span className="relative size-[50px] overflow-hidden rounded-full bg-gradient-to-br from-[#607976] via-[#273445] to-[#162637] ring-2 ring-[var(--ux-line)]"><WaveCanvas style={style}/></span>
 {waveNames[style]}</button>)}
 {(["random","off"] as const).map(key=><button key={key} type="button" className={button+" col-span-2 mt-1 min-h-11 bg-[var(--ux-surface-2)]"} aria-pressed={value===key} disabled={saving} onClick={()=>choose(key)}>{key==="random"?<><Shuffle size={15}/>随机</>:<><CircleOff size={15}/>关闭</>}</button>)}
 </div>
 <p className="mt-2 text-xs text-[var(--ux-ink-2)]">{value==="random"?"每次开始朗读时随机选择，换章时保持不变。":value==="off"?"播放时只显示封面和进度环。":"所有朗读引擎共用，声波颜色随封面明暗调整。"}</p>
 </section>
}
