import { useState } from "react";
import { SpellCheck } from "lucide-react";
import { loadReadings, resetReadings, saveReadings, type ReadingRule } from "@/lib/pronunciation";
import { DEFAULT_READINGS } from "@/lib/defaultReadings";
import { toast } from "@/store/toast";

import { Sheet } from "./ui/sheet";

const readings: Record<string,string[]> = {
  重:["崇 chóng","众 zhòng"], 行:["航 háng","型 xíng"], 长:["常 cháng","掌 zhǎng"], 乐:["月 yuè","泐 lè"],
  还:["孩 hái","环 huán"], 得:["德 dé","的 de"], 地:["弟 dì","的 de"], 好:["郝 hǎo","浩 hào"],
  藏:["葬 zàng"], 弹:["谈 tán","但 dàn"], 便:["变 biàn","骈 pián"], 数:["鼠 shǔ","树 shù"],
  薄:["博 bó","簸 bò"], 朝:["招 zhāo","潮 cháo"], 角:["脚 jiǎo","决 jué"], 强:["墙 qiáng","抢 qiǎng","匠 jiàng"],
  了:["钌 liǎo"], 为:["围 wéi","位 wèi"], 转:["撰 zhuàn"],
  一:["衣 yī","宜 yí","意 yì"], 挤:["己 jǐ"], 觉:["决 jué","叫 jiào"], 着:["招 zhāo","桌 zhuó"],
  调:["条 tiáo","掉 diào"], 传:["船 chuán","撰 zhuàn"], 曾:["层 céng","增 zēng"], 单:["丹 dān","善 shàn"],
  露:["路 lù","漏 lòu"], 似:["四 sì","式 shì"], 教:["交 jiāo","叫 jiào"], 少:["绍 shào"],
  中:["忠 zhōng","众 zhòng"], 应:["英 yīng","映 yìng"], 处:["楚 chǔ","触 chù"],
  折:["哲 zhé","舌 shé"], 系:["细 xì","记 jì"], 空:["控 kòng"], 差:["叉 chā","岔 chà","拆 chāi"],
};

export function ReadingRules({initialWord="",onClose}:{initialWord?:string;onClose?:()=>void} = {}) {
  const [open,show] = useState(!!initialWord);
  const [query,search] = useState("");
  const [rules, setRules] = useState(loadReadings);
  const [word, setWord] = useState(initialWord);
  const [replacement, setReplacement] = useState("");
  const [regex, setRegex] = useState(false);
  function commit(next: ReadingRule[]) {
    try {
      for (const r of next) if (r.regex) new RegExp(r.word, "gu");
      saveReadings(next);
      setRules(next);
      toast.success("已更新多音字");
      onClose?.();
      setWord("");
      setReplacement("");
    } catch {
      toast.error("请检查正则表达式或设备存储空间");
    }
  }
  const input = "w-0 flex-1 rounded-lg border border-current/20 bg-transparent px-2 py-2";
  return (
    <>
      {!onClose && <button type="button" className="paper-card flex w-full items-center gap-3 px-5 py-4 text-left" onClick={() => {setRules(loadReadings());show(true);}}>
        <span className="grid h-8 w-8 shrink-0 place-items-center rounded-[9px] bg-[var(--ux-surface-2)] text-[var(--ux-ink)]">
          <SpellCheck className="h-4 w-4" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-[14.5px] font-medium text-[var(--ux-ink)]">多音字纠错</span>
          <span className="mt-0.5 block text-[11px] text-[var(--ux-ink-3)]">适用于所有朗读方式，保存后立即生效</span>
        </span>
        <span className="shrink-0 text-[13px] text-[var(--ux-ink-2)]">{rules.length} 条 ›</span>
      </button>}
      <Sheet open={open} title="多音字纠错" onClose={() => {show(false);onClose?.();}}>
        <p className="my-2 text-xs opacity-70">适用于所有朗读方式，保存后立即生效，当前句读音有变化时会重读。例：重庆 → 崇庆。</p>
        <p className="mb-2 text-xs opacity-70">默认内置 {DEFAULT_READINGS.length} 条常用词组规则，可逐条修改、删除或恢复默认。本地 HOJO 另支持强制注音，如「今天」→「今<code>{"<zh_tian1>"}</code>」（声调 1–5，仅本地 HOJO 生效）；数字、小数、日期会自动按中文读法朗读。</p>
        <div className="mb-2 flex items-center justify-between text-xs opacity-70">
          <span>正则规则先于普通规则执行</span>
          <button type="button" className="underline" onClick={() => { resetReadings(); setRules(loadReadings()); toast.success("已恢复默认配置"); }}>恢复默认</button>
        </div>
        <label className="flex items-center gap-2 py-2 text-sm"><input type="checkbox" checked={regex} onChange={e=>setRegex(e.target.checked)}/>正则替换</label>
        {regex && <p className="mb-2 text-xs">完整 JS 正则语法，固定 gu 标志：支持捕获组、前瞻/后顾断言、Unicode 属性，不支持 i/m/s 标志。示例：<code>{String.raw`(\d+)\.(\d+)`}</code> → $1点$2</p>}
      <div className="flex items-center gap-2">
        <input className={input} aria-label="原词" placeholder="原词" value={word} onChange={e => { setWord(e.target.value); setReplacement(""); }} />
        <span>→</span>
        <input className={input} aria-label="同音字" placeholder="同音字" value={replacement} onChange={e => setReplacement(e.target.value)} />
        <button type="button" className="p-2 disabled:opacity-40" disabled={!word.trim() || !replacement.trim()}
          onClick={() => commit([{ regex, word: word.trim(), replacement: replacement.trim() }, ...rules.filter(r => r.word !== word.trim())])}>
          保存
        </button>
      </div>
      <div className="my-2 flex flex-wrap gap-2">
        {Array.from(word.slice(0,80)).slice(0,40).flatMap((ch,i) => (readings[ch] ?? []).map(choice => {
          const text = Array.from(replacement && replacement.length === word.length ? replacement : word);
          text[i] = choice.split(" ")[0];
          return <button key={i+choice} className="rounded-xl bg-[var(--ux-surface-2)] px-2 py-1.5 text-sm"
            onClick={() => setReplacement(text.join(""))}>{ch} → {choice}</button>;
        }))}
      </div>
      <input className="my-2 w-full rounded-xl border border-current/15 bg-transparent p-2" placeholder="搜索原词或同音字" value={query} onChange={e => search(e.target.value)}/>
      {!query && rules.length > 150 && <p className="mb-2 text-xs opacity-60">当前显示前 150 条，输入关键词可检索全部 {rules.length} 条。</p>}
      <div className="max-h-[42dvh] overflow-y-auto text-sm">
      {rules.filter(r => r.word.includes(query) || r.replacement.includes(query)).slice(0, query ? 200 : 150).map(r => (
        <div key={r.word} className="mt-2 flex items-center gap-2 border-t border-current/10 pt-2">
          <button type="button" className="min-w-0 flex-1 break-all text-left" onClick={() => { setRegex(!!r.regex); setWord(r.word); setReplacement(r.replacement); }}>
            {r.regex && "正则 · "}{r.word} → {r.replacement}
          </button>
          <button type="button" className="p-2 text-red-500" onClick={() => commit(rules.filter(item => item !== r))}>删除</button>
        </div>
      ))}
      </div>
      </Sheet>
    </>
  );
}
