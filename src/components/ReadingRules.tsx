import { useState } from "react";
import { loadReadings, saveReadings, type ReadingRule } from "@/lib/pronunciation";
import { toast } from "@/store/toast";

export function ReadingRules() {
  const [rules, setRules] = useState(loadReadings);
  const [word, setWord] = useState("");
  const [replacement, setReplacement] = useState("");
  function commit(next: ReadingRule[]) {
    try {
      saveReadings(next);
      setRules(next);
      setWord("");
      setReplacement("");
    } catch {
      toast.error("多音字列表保存失败");
    }
  }
  const input = "w-0 flex-1 rounded-lg border border-current/20 bg-transparent px-2 py-2";
  return (
    <details className="rounded-2xl border border-current/15 p-3 text-sm">
      <summary className="cursor-pointer font-medium">多音字纠错 · {rules.length} 条</summary>
      <p className="my-2 text-xs opacity-70">用同音字指定读法，例如「重庆」读作「崇庆」。仅影响 Hojo 40M，重新开始朗读后生效。</p>
      <div className="flex items-center gap-2">
        <input className={input} aria-label="原词" placeholder="原词" value={word} onChange={e => setWord(e.target.value)} />
        <span>→</span>
        <input className={input} aria-label="同音字" placeholder="同音字" value={replacement} onChange={e => setReplacement(e.target.value)} />
        <button type="button" className="p-2 disabled:opacity-40" disabled={!word.trim() || !replacement.trim()}
          onClick={() => commit([{ word: word.trim(), replacement: replacement.trim() }, ...rules.filter(r => r.word !== word.trim())])}>
          保存
        </button>
      </div>
      {rules.map(r => (
        <div key={r.word} className="mt-2 flex items-center gap-2 border-t border-current/10 pt-2">
          <button type="button" className="min-w-0 flex-1 break-all text-left" onClick={() => { setWord(r.word); setReplacement(r.replacement); }}>
            {r.word} → {r.replacement}
          </button>
          <button type="button" className="p-2 text-red-500" onClick={() => commit(rules.filter(item => item !== r))}>删除</button>
        </div>
      ))}
    </details>
  );
}
