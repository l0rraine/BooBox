import { Minus, Plus } from "lucide-react";
import { TTS_PARAMS_DEFAULT, type TtsModelParams } from "@/lib/types";

const paces = [
  { label: "舒缓", value: 0.8, hint: "语速偏慢，停顿自然，适合睡前听。" },
  { label: "自然", value: 1, hint: "接近平时说话的速度，吐字清楚。" },
  { label: "稍快", value: 1.15, hint: "加快节奏，句子之间更连贯。" },
  { label: "快速", value: 1.3, hint: "说话更急，长句可能不容易听清。" },
];

// 与 MiMo 的四种语速提示保持一致。
function paceOf(speed: number) {
  return paces[speed < 0.85 ? 0 : speed < 1.05 ? 1 : speed < 1.3 ? 2 : 3];
}

export function speedLabel(provider: string, speed: number) {
  return provider === "mimo" ? paceOf(speed).label : Number(speed.toFixed(2)) + "×";
}

const choice = "min-w-0 rounded-xl border border-[var(--ux-line)] px-1 py-2.5 text-sm font-medium aria-pressed:border-[var(--ux-accent)] aria-pressed:bg-[var(--ux-accent-soft)] aria-pressed:text-[var(--ux-accent)]";
const hintClass = "text-xs leading-relaxed text-[var(--ux-ink-2)]";
const action = "grid h-10 w-10 shrink-0 place-items-center rounded-xl text-[var(--ux-accent)] hover:bg-[var(--ux-accent-soft)] disabled:opacity-30";

function StepControl({label, hint, value, min, max, step, display, onChange}: {
  label: string; hint: string; value: number; min: number; max: number; step: number;
  display: string; onChange: (value: number) => void;
}) {
  function adjust(delta: number) {
    onChange(Math.min(max, Math.max(min, Number((value + delta).toFixed(3)))));
  }
  return <div className="min-w-0 space-y-1.5">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="text-sm font-medium">{label}</span>
      <div role="group" aria-label={label} className="flex max-w-full items-center rounded-xl bg-[var(--ux-surface-2)]">
        <button type="button" className={action} disabled={value <= min} aria-label={"降低" + label} onClick={() => adjust(-step)}><Minus size={16}/></button>
        <output className="min-w-0 w-16 text-center text-sm font-medium tabular-nums">{display}</output>
        <button type="button" className={action} disabled={value >= max} aria-label={"提高" + label} onClick={() => adjust(step)}><Plus size={16}/></button>
      </div>
    </div>
    <p className={hintClass}>{hint}</p>
  </div>;
}

export function SpeechSpeed({provider, value, onChange}: {
  provider: string; value: number; onChange: (value: number) => void;
}) {
  if (provider === "mimo") {
    const active = paceOf(value);
    return <div className="space-y-2">
      <p className="text-sm font-medium">语速</p>
      <div className="grid grid-cols-4 gap-1.5">
        {paces.map(p => <button type="button" key={p.label} className={choice} aria-pressed={p === active}
          onClick={() => onChange(p.value)}>{p.label}</button>)}
      </div>
      <p className={hintClass}>{active.hint}实际快慢由 MiMo 决定。</p>
    </div>;
  }
  const hint = value === 1 ? "原速。调低读得更慢，调高读得更快。"
    : value < 1 ? "比原速慢，适合细听。" : "比原速快，听不清时可以调低。";
  return <StepControl label="语速" min={0.5} max={2} step={0.05} value={value}
    hint={hint + (provider.startsWith("hojo") ? "Hojo 加速时声音也会变高，减速时会变低。" : "")}
    display={speedLabel(provider, value)} onChange={onChange}/>;
}

export function SpeechPitch({value, onChange}: {value: number; onChange: (n:number)=>void}) {
  return <StepControl label="音调" value={value} min={0.5} max={2} step={0.05} onChange={onChange}
    display={value === 1 ? "原声" : value.toFixed(2)}
    hint="调低更低沉，调高更清亮。语速保持不变，部分系统音色可能不支持。"/>;
}

export function SpeechStyle({provider, params, save}: {
  provider: string; params: TtsModelParams; save: (patch: Partial<TtsModelParams>) => void;
}) {
  const styles = [
    { label: "平稳", scene: "长时间听", temperature: 0.65, topP: 0.88, hint: "语气变化小，适合长时间听。出现怪音或读音飘忽时，先试这一档。" },
    { label: "自然", scene: "日常旁白", temperature: 0.8, topP: 0.95, hint: "语调有适度起伏。拿不准时，先用这一档。" },
    { label: "生动", scene: "人物对白", temperature: provider === "hojo40" ? 0.86 : 0.93, topP: provider === "hojo40" ? 0.95 : 0.97,
      hint: "语气变化更明显，适合人物对白。个别字音可能不够稳定。" },
    { label: "感情充沛", scene: "沉浸朗读", temperature: 0.9, topP: 0.96,
      hint: "默认档：起伏更饱满、停顿更有戏。若出现怪音可退回「自然」。" },
  ];
  const active = styles.find(s => Math.abs(params.temperature - s.temperature) < 0.0001 && Math.abs(params.topP - s.topP) < 0.0001);
  return <div className="min-w-0 space-y-3">
    <p className="text-sm font-medium">朗读风格</p>
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
      {styles.map(s => <button type="button" className={choice} key={s.label} aria-pressed={s === active}
        onClick={() => save({temperature:s.temperature, topP:s.topP})}>
          {s.label}<span className="mt-0.5 block text-[11px] font-normal">{s.scene}</span>
        </button>)}
    </div>
    <p className={hintClass}>{active?.hint ?? "已自定义语气。选择上方风格可重新设置语调和读法变化。"}</p>
    <details className="border-t border-[var(--ux-line)]">
      <summary className="cursor-pointer pt-3 text-sm font-medium">更多微调</summary>
      <div className="mt-3 space-y-4">
        <StepControl label="语调起伏" value={params.temperature} min={0.05} max={2} step={0.05}
          display={params.temperature.toFixed(2)} onChange={temperature => save({temperature})}
          hint="调低更平稳，调高更有表现力。声音忽高忽低时，试着调低。"/>
        <StepControl label="读法变化" value={params.topP} min={0.1} max={1} step={0.01}
          display={params.topP.toFixed(2)} onChange={topP => save({topP})}
          hint="调高会尝试更多读法，偶尔也会发出奇怪的声音。读音不稳时调低。"/>
        <StepControl label="减少重复" value={params.repetitionPenalty} min={1} max={2} step={0.02}
          display={params.repetitionPenalty.toFixed(2)} onChange={repetitionPenalty => save({repetitionPenalty})}
          hint="同一个音反复出现时调高一点。如果叠词听起来不自然，就往回调。"/>
        <div className="space-y-2">
          <p className="text-sm font-medium">长句上限</p>
          <div className="grid grid-cols-3 gap-2">
            {([["较短",1024],["默认",2048],["较长",4096]] as const).map(([label, limit]) =>
              <button key={limit} type="button" className={choice} aria-pressed={params.maxNewTokens === limit}
                onClick={() => save({maxNewTokens:limit})}>{label}</button>)}
          </div>
          <p className={hintClass}>
            {![1024,2048,4096].includes(params.maxNewTokens) && "当前保留了之前的自定义上限。"}
            长句常常没读完就断了，可以选「较长」。如果句尾经常拖出很长的杂音，可以试「较短」。
          </p>
        </div>
        <div className="space-y-1.5">
          <button type="button" className="min-h-10 rounded-xl bg-[var(--ux-surface-2)] px-3 text-sm"
            onClick={() => save({seed: (params.seed + 1) % 4294967296})}>换一种读法</button>
          <p className={hintClass}>保留音色和语速，试试不同的轻重和停顿。每点一次都会保存新读法。</p>
        </div>
      </div>
    </details>
    <button type="button" onClick={() => save(TTS_PARAMS_DEFAULT)}
      className="min-h-9 text-xs font-medium text-[var(--ux-accent)]">恢复默认风格和微调</button>
  </div>;
}
