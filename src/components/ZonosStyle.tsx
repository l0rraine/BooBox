import { Minus, Plus, RotateCcw } from "lucide-react";
import { SegmentedControl, Slider, Switch } from "@/components/ui/controls";
import { ZONOS_PARAMS_DEFAULT, type ZonosParams } from "@/lib/types";
import { ZONOS_LANGUAGES } from "@/lib/zonosLanguages";
import { controlAllowed, ZONOS_CONTROLS_META, zonosVoiceLabel, type ZonosControlMeta } from "@/lib/zonosCore";

const hintClass = "text-xs leading-relaxed text-[var(--ux-ink-2)]";
const sectionTitle = "text-sm font-medium";
const card = "rounded-2xl border border-[var(--ux-line)] bg-[var(--ux-surface-2)] p-3.5";
const stepperBtn =
  "grid h-9 w-9 shrink-0 place-items-center rounded-xl text-[var(--ux-accent)] hover:bg-[var(--ux-accent-soft)] disabled:opacity-30";

function SliderRow({ label, hint, value, min, max, step, display, onChange, disabled }: {
  label: string;
  hint?: string;
  value: number;
  min: number;
  max: number;
  step: number;
  display: string;
  onChange: (value: number) => void;
  disabled?: boolean;
}) {
  return (
    <div className={disabled ? "min-w-0 opacity-50" : "min-w-0"}>
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-medium">{label}</span>
        <span className="text-xs tabular-nums text-[var(--ux-ink-2)]">{display}</span>
      </div>
      <Slider
        aria-label={label}
        min={min}
        max={max}
        step={step}
        value={[value]}
        disabled={disabled}
        onValueChange={([v]) => onChange(v)}
      />
      {hint && <p className={hintClass}>{hint}</p>}
    </div>
  );
}

function Stepper({ label, hint, value, min, max, step, display, onChange }: {
  label: string;
  hint?: string;
  value: number;
  min: number;
  max: number;
  step: number;
  display: string;
  onChange: (value: number) => void;
}) {
  const adjust = (delta: number) => {
    onChange(Math.min(max, Math.max(min, Number((value + delta).toFixed(3)))));
  };
  return (
    <div className="min-w-0 space-y-1">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-medium">{label}</span>
        <div role="group" aria-label={label} className="flex items-center rounded-xl bg-[var(--ux-surface)]">
          <button type="button" className={stepperBtn} disabled={value <= min} aria-label={`降低${label}`} onClick={() => adjust(-step)}>
            <Minus size={15} />
          </button>
          <output className="w-16 text-center text-sm font-medium tabular-nums">{display}</output>
          <button type="button" className={stepperBtn} disabled={value >= max} aria-label={`提高${label}`} onClick={() => adjust(step)}>
            <Plus size={15} />
          </button>
        </div>
      </div>
      {hint && <p className={hintClass}>{hint}</p>}
    </div>
  );
}

function ToggleRow({ label, hint, checked, onChange, disabled }: {
  label: string;
  hint?: string;
  checked: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <div className={disabled ? "flex items-start justify-between gap-3 opacity-50" : "flex items-start justify-between gap-3"}>
      <span className="min-w-0">
        <span className="block text-sm font-medium">{label}</span>
        {hint && <span className={`mt-0.5 block ${hintClass}`}>{hint}</span>}
      </span>
      <Switch aria-label={label} checked={checked} disabled={disabled} onCheckedChange={onChange} />
    </div>
  );
}

const field =
  "h-10 w-full min-w-0 rounded-xl border border-[var(--ux-line)] bg-[var(--ux-surface-2)] px-3 text-sm text-[var(--ux-ink)] outline-none focus:border-[var(--ux-accent)]";

function ConditionRow({ label, unit, value, min, max, step, onChange }: {
  label: string;
  unit: string;
  value: number | null;
  min: number;
  max: number;
  step: number;
  onChange: (value: number | null) => void;
}) {
  const auto = value === null;
  const current = value ?? Math.round((min + max) / 2);
  return (
    <div className="min-w-0 space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-medium">{label}</span>
        <label className="flex items-center gap-1.5 text-xs text-[var(--ux-ink-2)]">
          自动
          <Switch
            aria-label={`${label}自动`}
            checked={auto}
            onCheckedChange={(on) => onChange(on ? null : current)}
          />
        </label>
      </div>
      {auto ? (
        <p className={hintClass}>不指定，由模型按未知条件处理。</p>
      ) : (
        <Slider
          aria-label={label}
          min={min}
          max={max}
          step={step}
          value={[current]}
          onValueChange={([v]) => onChange(v)}
        />
      )}
      {!auto && (
        <div className="flex justify-between text-[11px] tabular-nums text-[var(--ux-ink-3)]">
          <span>{min}</span>
          <span>{current} {unit}</span>
          <span>{max}</span>
        </div>
      )}
    </div>
  );
}

const PRESETS: { label: string; hint: string; patch: Partial<ZonosParams> }[] = [
  { label: "平稳", hint: "更稳、更少起伏，适合长时间听。", patch: { temperature: 0.6, topP: 0.6, topK: 60, minP: 0, repetitionPenalty: 2.4 } },
  { label: "自然", hint: "官方默认参数（temperature 0.75 / top-p 0.69 / top-k 80）。", patch: { temperature: 0.75, topP: 0.69, topK: 80, minP: 0, repetitionPenalty: 2.4 } },
  { label: "生动", hint: "加强语气变化，适合人物对白。", patch: { temperature: 0.9, topP: 0.8, topK: 100, minP: 0.02, repetitionPenalty: 2.2 } },
  { label: "深情", hint: "更明显的情绪和停顿，适合戏剧化场景。", patch: { temperature: 0.85, topP: 0.72, topK: 80, minP: 0.05, repetitionPenalty: 2.0 } },
];

function presetActive(p: ZonosParams, patch: Partial<ZonosParams>): boolean {
  return Math.abs(p.temperature - (patch.temperature ?? 0)) < 0.0001
    && Math.abs(p.topP - (patch.topP ?? 0)) < 0.0001
    && p.topK === patch.topK && Math.abs(p.minP - (patch.minP ?? 0)) < 0.0001
    && Math.abs(p.repetitionPenalty - (patch.repetitionPenalty ?? 0)) < 0.0001;
}

function controlUsable(c: ZonosControlMeta, mode: ZonosParams["speakerMode"]): boolean {
  if (c.accent) return Object.keys(c.map as Record<string, number>).every(id => controlAllowed(id, mode));
  const map = c.map as Record<string, Record<string, number>>;
  return [map["+"], map["-"]].every(m => !m || Object.keys(m).every(id => controlAllowed(id, mode)));
}

function controlDisplay(c: ZonosControlMeta, value: number): string {
  const rounded = Math.round(value * 100) / 100;
  return rounded > 0 ? `+${rounded}` : String(rounded);
}

export function ZonosStyle({ params, save, voices }: {
  params: ZonosParams;
  save: (patch: Partial<ZonosParams>) => void;
  voices: string[];
}) {
  const p = params;
  const setCondition = (key: keyof ZonosParams["conditionValues"], value: number | null) => {
    save({ conditionValues: { ...p.conditionValues, [key]: value } });
  };
  const setControl = (id: string, value: number) => {
    const next = { ...p.controlValues };
    if (!value) delete next[id];
    else next[id] = Math.round(value * 100) / 100;
    save({ controlValues: next });
  };
  const applyPresetControls = (preset: Record<string, number>) => {
    const next: Record<string, number> = {};
    for (const [k, v] of Object.entries(preset)) next[k] = v;
    save({ controlValues: next, speakerMode: "embedding" });
  };
  const activePreset = PRESETS.find(x => presetActive(p, x.patch));
  const steeringGroups = ZONOS_CONTROLS_META.groups.map(g => ({
    ...g,
    items: ZONOS_CONTROLS_META.controls.filter(c => c.group === g.id && !c.spanOnly && controlUsable(c, p.speakerMode)),
  })).filter(g => g.items.length > 0);
  const activeControls = Object.values(p.controlValues ?? {}).filter(v => v).length;
  const embedding = p.speakerMode === "embedding";

  return (
    <div className="min-w-0 space-y-4">
      {/* 朗读风格 */}
      <div className="min-w-0 space-y-2">
        <p className={sectionTitle}>朗读风格</p>
        <div className="grid grid-cols-4 gap-1.5">
          {PRESETS.map(s => (
            <button
              key={s.label}
              type="button"
              aria-pressed={activePreset === s}
              onClick={() => save(s.patch)}
              className="min-w-0 rounded-xl border border-[var(--ux-line)] px-1 py-2.5 text-sm font-medium aria-pressed:border-[var(--ux-accent)] aria-pressed:bg-[var(--ux-accent-soft)] aria-pressed:text-[var(--ux-accent)]"
            >
              {s.label}
            </button>
          ))}
        </div>
        <p className={hintClass}>{activePreset?.hint ?? "已自定义采样参数。点上方风格可重新套用官方或预设组合。"}</p>
      </div>

      {/* 语言与音色模式 */}
      <div className="min-w-0 space-y-3">
        <label className="block min-w-0 space-y-1.5">
          <span className="block text-sm font-medium">朗读语言</span>
          <select aria-label="朗读语言" className={field} value={p.language} onChange={e => save({ language: e.target.value })}>
            {ZONOS_LANGUAGES.map(l => (
              <option key={l.code} value={l.code}>{l.zh} · {l.code}</option>
            ))}
          </select>
          <span className={`block ${hintClass}`}>中文小说选「中文（普通话）· cmn」；日文、英文等按书切换。</span>
        </label>
        <div className="min-w-0 space-y-1.5">
          <span className="block text-sm font-medium">音色模式</span>
          <SegmentedControl
            ariaLabel="音色模式"
            value={p.speakerMode}
            onChange={mode => save({ speakerMode: mode })}
            options={[
              { value: "reference", label: "精确克隆" },
              { value: "embedding", label: "音色设计" },
            ]}
          />
          <p className={hintClass}>
            {embedding
              ? "用 192 维音色嵌入条件化，可用全部风格控制（角色、口音、质感等）。"
              : "用参考音频编码精确还原音色，只开放表达 / 情绪等隐空间控制；角色、口音等需切到音色设计。"}
          </p>
        </div>
        {embedding && voices.length > 1 && (
          <div className="min-w-0 space-y-2">
            <span className="block text-sm font-medium">双音色混合（可选）</span>
            <div className="grid grid-cols-2 gap-2">
              <select
                aria-label="混合音色 A"
                className={field}
                value={p.blendVoiceA}
                onChange={e => save({ blendVoiceA: e.target.value })}
              >
                <option value="">A · 不混合</option>
                {voices.map(v => <option key={v} value={v}>{zonosVoiceLabel(v)}</option>)}
              </select>
              <select
                aria-label="混合音色 B"
                className={field}
                value={p.blendVoiceB}
                onChange={e => save({ blendVoiceB: e.target.value })}
              >
                <option value="">B · 不混合</option>
                {voices.map(v => <option key={v} value={v}>{zonosVoiceLabel(v)}</option>)}
              </select>
            </div>
            {p.blendVoiceA && p.blendVoiceB && p.blendVoiceA !== p.blendVoiceB && (
              <SliderRow
                label="混合比例"
                value={Math.min(1, Math.max(0, p.blendT))}
                min={0}
                max={1}
                step={0.05}
                display={`${Math.round(p.blendT * 100)}% · ${zonosVoiceLabel(p.blendVoiceA)} ↔ ${zonosVoiceLabel(p.blendVoiceB)}`}
                onChange={blendT => save({ blendT })}
                hint="在两个音色的 192 维嵌入之间做球面插值：0 = A，1 = B。"
              />
            )}
            <p className={hintClass}>同时选 A、B 且两者不同时生效；混合时不再使用上方选中的单一音色。</p>
          </div>
        )}
      </div>

      {/* 高级参数 */}
      <details className="border-t border-[var(--ux-line)] pt-3">
        <summary className="cursor-pointer text-sm font-medium">高级参数</summary>
        <div className="mt-3 space-y-5">
          <section className="space-y-3">
            <p className="text-xs font-semibold text-[var(--ux-ink-2)]">采样</p>
            <SliderRow label="温度" value={p.temperature} min={0} max={2} step={0.05}
              display={p.temperature.toFixed(2)} onChange={temperature => save({ temperature })}
              hint="调低更平稳，调高更有表现力；官方 0.75。" />
            <SliderRow label="Top-K" value={p.topK} min={1} max={200} step={1}
              display={String(p.topK)} onChange={topK => save({ topK })}
              hint="每帧只从概率最高的 K 个候选里采样；官方 80。" />
            <SliderRow label="Top-P" value={p.topP} min={0.1} max={1} step={0.01}
              display={p.topP.toFixed(2)} onChange={topP => save({ topP })}
              hint="累计概率阈值；官方 0.69。" />
            <SliderRow label="Min-P" value={p.minP} min={0} max={0.5} step={0.01}
              display={p.minP.toFixed(2)} onChange={minP => save({ minP })}
              hint="过滤掉低于最大概率该比例的候选；官方 0。" />
            <SliderRow label="重复惩罚" value={p.repetitionPenalty} min={0.5} max={4} step={0.05}
              display={p.repetitionPenalty.toFixed(2)} onChange={repetitionPenalty => save({ repetitionPenalty })}
              hint="同一个码本反复出现时提高惩罚；官方 2.4。" />
            <SliderRow label="重复窗口" value={p.repetitionWindow} min={0} max={256} step={4}
              display={String(p.repetitionWindow)} onChange={repetitionWindow => save({ repetitionWindow })}
              hint="回看多少帧做重复惩罚；官方 96。" />
            <SliderRow label="重复码本" value={p.repetitionCodebooks} min={0} max={10} step={1}
              display={p.repetitionCodebooks === 0 ? "关闭" : String(p.repetitionCodebooks)}
              onChange={repetitionCodebooks => save({ repetitionCodebooks })}
              hint="参与重复惩罚的码本数（共 10 个）；官方 6。" />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Stepper label="随机种子" value={p.seed} min={0} max={4294967295} step={1}
                display={String(p.seed)} onChange={seed => save({ seed })}
                hint="固定种子同一句可复现；换一种读法只改种子。" />
              <button
                type="button"
                className="min-h-9 rounded-xl bg-[var(--ux-surface)] px-3 text-xs font-medium text-[var(--ux-accent)]"
                onClick={() => save({ seed: (p.seed + 1) % 4294967296 })}
              >
                换一种读法
              </button>
            </div>
          </section>

          <section className="space-y-3 border-t border-[var(--ux-line)] pt-4">
            <p className="text-xs font-semibold text-[var(--ux-ink-2)]">生成长度与防跳读</p>
            <SliderRow label="最大帧数" value={p.maxTokens} min={0} max={2000} step={50}
              display={p.maxTokens === 0 ? "自动（2000 帧）" : `${p.maxTokens} 帧 ≈ ${(p.maxTokens / 15).toFixed(1)} 秒`}
              onChange={maxTokens => save({ maxTokens })}
              hint="15 帧 = 1 秒；0 表示用引擎默认上限 2000 帧（约 133 秒）。" />
            <SliderRow label="静音预填充帧" value={p.silencePrefillFrames} min={0} max={30} step={1}
              display={p.silencePrefillFrames === 0 ? "关闭" : `${p.silencePrefillFrames} 帧`}
              onChange={silencePrefillFrames => save({ silencePrefillFrames })}
              hint="开头先垫的静音帧，帮助模型起音；0 = 关闭。开启「立即起读」且保持 3 帧时由引擎自动改为 0。" />
            <ToggleRow label="立即起读" checked={p.startImmediately}
              onChange={startImmediately => save({ startImmediately })}
              hint="在文本前加起读标记，第一帧就出声。" />
            <label className="block min-w-0 space-y-1.5">
              <span className="block text-sm font-medium">短文本保护</span>
              <select aria-label="短文本保护" className={field} value={p.shortText}
                onChange={e => save({ shortText: e.target.value === "off" ? "off" : "auto" })}>
                <option value="auto">自动（推荐）</option>
                <option value="off">关闭</option>
              </select>
              <span className={`block ${hintClass}`}>一两个词的短句会自动垫停顿与填充句，读到填充句前截断，避免短句吞字或拖长。</span>
            </label>
            <ToggleRow label="LACI 对齐保护" checked={p.laci}
              onChange={laci => save({ laci })}
              hint="用对齐头约束解码，减少跳字、复读和截断；已内置 43 个语种对齐头。" />
            <ToggleRow label="解码参考上下文" checked={p.decodeContext}
              onChange={decodeContext => save({ decodeContext })}
              hint="先解码参考音色末尾若干帧再开始生成，改善首帧衔接。" />
            {p.decodeContext && (
              <SliderRow label="参考上下文帧数" value={p.decodeContextFrames} min={1} max={450} step={5}
                display={`${p.decodeContextFrames} 帧`}
                onChange={decodeContextFrames => save({ decodeContextFrames })}
                hint="默认 30 帧（约 2 秒）。" />
            )}
          </section>

          <section className="space-y-3 border-t border-[var(--ux-line)] pt-4">
            <p className="text-xs font-semibold text-[var(--ux-ink-2)]">引导与声学条件</p>
            <SliderRow label="音色引导 CFG" value={p.speakerCfgScale} min={0} max={4} step={0.05}
              display={p.speakerCfgScale.toFixed(2)} onChange={speakerCfgScale => save({ speakerCfgScale })}
              hint="无参考 + 1×（有参考 − 无参考）；1 = 关闭。与 LACI 同开时必须为 1。" />
            <SliderRow label="风格引导 CFG" value={p.controlsCfgScale} min={0} max={4} step={0.05}
              disabled={!embedding}
              display={embedding ? p.controlsCfgScale.toFixed(2) : "仅音色设计"}
              onChange={controlsCfgScale => save({ controlsCfgScale })}
              hint="加强风格控制向量的效果，只在音色设计模式下生效；1 = 关闭。与 LACI 同开时必须为 1。" />
            <ConditionRow label="响度 loudness" unit="LUFS" value={p.conditionValues.loudness}
              min={-35} max={-10} step={0.5}
              onChange={v => setCondition("loudness", v)} />
            <ConditionRow label="高频上限 fmax" unit="Hz" value={p.conditionValues.fmax}
              min={4000} max={24000} step={500}
              onChange={v => setCondition("fmax", v)} />
            <ConditionRow label="语速 speaking_rate" unit="bytes/s" value={p.conditionValues.speakingRate}
              min={4} max={30} step={0.5}
              onChange={v => setCondition("speakingRate", v)} />
            <p className={hintClass}>三个声学条件都按官方分桶边缘量化；不指定时按未知桶处理。日常调语速用上面的「语速」倍率即可。</p>
          </section>

          <section className="space-y-3 border-t border-[var(--ux-line)] pt-4">
            <p className="text-xs font-semibold text-[var(--ux-ink-2)]">输出与流式</p>
            <div className="min-w-0 space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-medium">输出余量 headroom</span>
                <label className="flex items-center gap-1.5 text-xs text-[var(--ux-ink-2)]">
                  自动
                  <Switch aria-label="输出余量自动" checked={p.headroomDb === null}
                    onCheckedChange={(on) => save({ headroomDb: on ? null : 3 })} />
                </label>
              </div>
              {p.headroomDb === null ? (
                <p className={hintClass}>使用解码器默认值（3 dB），输出会经过 −1 dBFS 软限幅。</p>
              ) : (
                <SliderRow label="headroom_db" value={p.headroomDb} min={0} max={12} step={0.5}
                  display={`${p.headroomDb.toFixed(1)} dB`}
                  onChange={headroomDb => save({ headroomDb })} />
              )}
            </div>
            <SliderRow label="尾部淡出" value={p.fadeOutMs} min={0} max={1000} step={25}
              display={p.fadeOutMs === 0 ? "关闭" : `${p.fadeOutMs} ms`}
              onChange={fadeOutMs => save({ fadeOutMs })} />
            <ToggleRow label="流式解码" checked={p.stream}
              onChange={stream => save({ stream })}
              hint="开启后按前缀流式解码；关闭时整段解码（默认，结果最稳）。" />
            {p.stream && (
              <>
                <div className="min-w-0 space-y-1.5">
                  <span className="block text-sm font-medium">流式方式</span>
                  <SegmentedControl
                    ariaLabel="流式方式"
                    value={p.streamDecode}
                    onChange={streamDecode => save({ streamDecode })}
                    options={[
                      { value: "prefix", label: "前缀流式" },
                      { value: "whole", label: "整段" },
                    ]}
                  />
                </div>
                <SliderRow label="提前解码码本数" value={p.streamCodebooks} min={1} max={10} step={1}
                  display={`${p.streamCodebooks} / 10`}
                  onChange={streamCodebooks => save({ streamCodebooks })}
                  hint="收齐前 k 个码本就先解码该帧（缺的残差码本省略，不会重解）；1 首音最早，10 等完整帧。" />
                <div className="min-w-0 space-y-1.5">
                  <span className="block text-sm font-medium">提前解码范围</span>
                  <SegmentedControl
                    ariaLabel="提前解码范围"
                    value={p.streamCodebooksScope}
                    onChange={streamCodebooksScope => save({ streamCodebooksScope })}
                    options={[
                      { value: "first", label: "仅首块" },
                      { value: "all", label: "所有块" },
                    ]}
                  />
                </div>
              </>
            )}
            <SliderRow label="控制保持量 steer_hold" value={p.steerHold} min={0} max={1} step={0.05}
              display={p.steerHold.toFixed(2)}
              onChange={steerHold => save({ steerHold })}
              hint="1 = 全程恒定。小于 1 需要带释放曲线的 steer.gguf；当前控制包未带释放曲线，小于 1 会被引擎拒绝。" />
            {p.steerHold < 1 && (
              <>
                <SliderRow label="满剂量秒数 steer_onset_seconds" value={p.steerOnsetSeconds ?? 0} min={0} max={30} step={0.5}
                  display={`${(p.steerOnsetSeconds ?? 0).toFixed(1)} 秒`}
                  onChange={v => save({ steerOnsetSeconds: v })} />
                <SliderRow label="衰减秒数 steer_ramp_seconds" value={p.steerRampSeconds ?? 0} min={0} max={30} step={0.5}
                  display={`${(p.steerRampSeconds ?? 0).toFixed(1)} 秒`}
                  onChange={v => save({ steerRampSeconds: v })} />
              </>
            )}
          </section>

          <section className="space-y-3 border-t border-[var(--ux-line)] pt-4">
            <p className="text-xs font-semibold text-[var(--ux-ink-2)]">存储</p>
            <ToggleRow label="缓存模型分片到浏览器" checked={p.cache}
              onChange={cache => save({ cache })}
              hint="开启后首次加载会把约 0.9GB 模型分片另存到 Cache Storage，之后启动更快；关闭时每次启动直接从本机回环读，省下这 0.9GB。更改在重启应用后生效。" />
            <button
              type="button"
              className="min-h-9 text-xs font-medium text-[var(--ux-accent)]"
              onClick={() => save({ ...ZONOS_PARAMS_DEFAULT })}
            >
              恢复官方默认参数
            </button>
          </section>
        </div>
      </details>

      {/* 风格控制 */}
      <details className="border-t border-[var(--ux-line)] pt-3">
        <summary className="cursor-pointer text-sm font-medium">
          风格控制{activeControls > 0 ? ` · 已启用 ${activeControls} 项` : ""}
        </summary>
        <div className="mt-3 space-y-3">
          <p className={hintClass}>
            来自 companions/steer.gguf 的 39 个控制项：角色、口音、质感、空间、表达、情绪。
            {embedding
              ? "当前音色设计模式可用全部控制。"
              : "当前精确克隆模式只显示表达 / 情绪等隐空间控制；切到音色设计可解锁角色、口音、质感。"}
          </p>
          {Object.keys(p.controlValues ?? {}).length > 0 && (
            <button
              type="button"
              className="inline-flex min-h-9 items-center gap-1.5 rounded-xl bg-[var(--ux-surface-2)] px-3 text-xs font-medium text-[var(--ux-accent)]"
              onClick={() => save({ controlValues: {} })}
            >
              <RotateCcw size={13} /> 清空全部控制
            </button>
          )}
          {Object.keys(ZONOS_CONTROLS_META.presets ?? {}).length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {Object.entries(ZONOS_CONTROLS_META.presets).map(([name, preset]) => (
                <button
                  key={name}
                  type="button"
                  onClick={() => applyPresetControls(preset)}
                  className="min-h-8 rounded-full border border-[var(--ux-line)] px-3 text-[11px] text-[var(--ux-ink-2)] hover:border-[var(--ux-accent)] hover:text-[var(--ux-accent)]"
                >
                  {name}
                </button>
              ))}
            </div>
          )}
          {steeringGroups.map(group => {
            const groupActive = group.items.filter(c => p.controlValues?.[c.id]).length;
            return (
              <details key={group.id} className={card}>
                <summary className="cursor-pointer text-sm font-medium">
                  {group.label}{groupActive ? ` · ${groupActive}` : ""}
                </summary>
                <div className="mt-3 space-y-4">
                  {group.items.map(c => {
                    const value = p.controlValues?.[c.id] ?? 0;
                    const step = c.range[1] - c.range[0] > 16 ? 0.5 : 0.25;
                    return (
                      <div key={c.id} className="min-w-0">
                        <SliderRow
                          label={c.label}
                          value={Math.min(c.range[1], Math.max(c.range[0], value))}
                          min={c.range[0]}
                          max={c.range[1]}
                          step={step}
                          display={controlDisplay(c, value)}
                          onChange={v => setControl(c.id, v)}
                          hint={[
                            c.poles ? `${c.poles[0]} ↔ ${c.poles[1]}` : "",
                            c.effect ?? "",
                          ].filter(Boolean).join(" · ") || undefined}
                        />
                      </div>
                    );
                  })}
                </div>
              </details>
            );
          })}
        </div>
      </details>
    </div>
  );
}
