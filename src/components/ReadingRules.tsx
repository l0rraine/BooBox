import { homophoneText } from "@/lib/readingAdapters";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { CircleHelp, Plus, SpellCheck } from "lucide-react";
import {
  isBuiltinReadingWord,
  loadBuiltinReadings,
  loadCustomReadings,
  resetBuiltinReadings,
  restoreBuiltinReading,
  saveBuiltinReading,
  saveCustomReadings,
  type BuiltinReading,
  type BuiltinReadingState,
  type ReadingRule,
} from "@/lib/pronunciation";
import { cn } from "@/lib/utils";
import { toast } from "@/store/toast";

import { Sheet } from "./ui/sheet";

const readings: Record<string,string[]> = {
  重:["崇 chóng","众 zhòng"], 行:["航 háng","型 xíng"], 长:["常 cháng","掌 zhǎng"], 乐:["月 yuè","泐 lè"],
  还:["孩 hái","环 huán"], 得:["德 dé","的 de"], 地:["弟 dì","的 de"], 好:["郝 hǎo","浩 hào"],
  藏:["葬 zàng"], 弹:["谈 tán","但 dàn"], 便:["变 biàn","骈 pián"], 数:["鼠 shǔ","树 shù"],
  薄:["博 bó","簸 bò"], 朝:["招 zhāo","潮 cháo"], 角:["脚 jiǎo","决 jué"], 强:["墙 qiáng","抢 qiǎng","匠 jiàng"],
  了:["钌 liǎo"], 为:["围 wéi","位 wèi"], 转:["撰 zhuàn"],
  一:["衣 yī","宜 yí","意 yì"], 挤:["己 jǐ"], 觉:["决 jué","叫 jiào"], 着:["招 zhāo","桌 zhuó"],
  只:["枝 zhī","指 zhǐ"],
  调:["条 tiáo","掉 diào"], 传:["船 chuán","撰 zhuàn"], 曾:["层 céng","增 zēng"], 单:["丹 dān","善 shàn"],
  露:["路 lù","漏 lòu"], 似:["四 sì","式 shì"], 教:["交 jiāo","叫 jiào"], 少:["绍 shào"],
  中:["忠 zhōng","众 zhòng"], 应:["英 yīng","映 yìng"], 处:["楚 chǔ","触 chù"],
  折:["哲 zhé","舌 shé"], 系:["细 xì","记 jì"], 空:["控 kòng"], 差:["叉 chā","岔 chà","拆 chāi"],
};

type EditorSource = "add" | "custom" | "builtin";
type EditorState = {
  source: EditorSource;
  originalWord?: string;
  word: string;
  replacement: string;
  regex: boolean;
  builtinState?: BuiltinReadingState;
  fromSelection?: boolean;
};

function AutoTextarea({
  value,
  onChange,
  label,
  placeholder,
  readOnly = false,
}: {
  value: string;
  onChange: (value: string) => void;
  label: string;
  placeholder?: string;
  readOnly?: boolean;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const fit = () => {
      el.style.height = "auto";
      const border = el.offsetHeight - el.clientHeight;
      el.style.height = `${el.scrollHeight + border}px`;
    };
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [value]);
  return (
    <textarea
      ref={ref}
      rows={2}
      aria-label={label}
      spellCheck={false}
      readOnly={readOnly}
      value={value}
      placeholder={placeholder}
      onChange={(e) => onChange(e.target.value)}
      className={cn(
        "block min-h-[4.5rem] w-full resize-none overflow-hidden rounded-xl border border-[var(--ux-line)] bg-[var(--ux-surface)] px-3 py-2.5 text-[15px] leading-relaxed text-[var(--ux-ink)] outline-none placeholder:text-[var(--ux-ink-3)] focus:border-[var(--ux-accent)]",
        readOnly && "bg-[var(--ux-surface-2)] focus:border-[var(--ux-line)]",
      )}
    />
  );
}

function RuleEditor({
  editor,
  onClose,
  onSave,
  onDelete,
  onRestore,
}: {
  editor: EditorState;
  onClose: () => void;
  onSave: (rule: ReadingRule, editor: EditorState) => void;
  onDelete: (editor: EditorState) => void;
  onRestore: (editor: EditorState) => void;
}) {
  const [word, setWord] = useState(editor.word);
  const [replacement, setReplacement] = useState(() => homophoneText(editor.replacement));
  const [regex, setRegex] = useState(editor.regex);
  const [help, setHelp] = useState(false);

  const isBuiltin = editor.source === "builtin";
  const title = editor.source === "add" ? "加入纠错列表" : isBuiltin ? "编辑内置词条" : "编辑词条";
  const canSave = Boolean(word.trim());
  const canDelete = editor.source === "custom";
  const canRestore = isBuiltin && editor.builtinState !== "default" && Boolean(editor.originalWord);

  const wordChars = Array.from(word);
  const suggestions = wordChars.slice(0, 40).flatMap((ch, i) =>
    (readings[ch] ?? []).map(choice => ({ i, ch, choice })),
  );
  const collidesBuiltin = editor.source !== "builtin" && isBuiltinReadingWord(word.trim());

  function pick(i: number, choice: string) {
    const existing = Array.from(replacement);
    const units = existing.length === wordChars.length ? existing : wordChars.slice();
    units[i] = choice.split(" ")[0];
    setReplacement(units.join(""));
  }

  function submit() {
    if (!canSave) return;
    if (/<zh_/i.test(replacement)) return toast.error("请用同音字填写替换内容");
    if (regex) {
      try {
        new RegExp(word, "gu");
      } catch {
        toast.error("请检查正则表达式");
        return;
      }
    }
    onSave({
      word: word.trim(),
      replacement: replacement.trim(),
      ...(regex ? { regex: true } : {}),
    }, editor);
  }

  return (
    <Sheet
      open
      title={title}
      onClose={onClose}
      footer={
        <>
          <div className="mr-auto flex items-center gap-1">
            {canDelete && (
              <button
                type="button"
                className="h-10 rounded-full px-3 text-sm font-medium text-[var(--ux-danger)] hover:bg-[var(--ux-surface-2)]"
                onClick={() => onDelete(editor)}
              >
                删除
              </button>
            )}
            {canRestore && (
              <button
                type="button"
                className="h-10 rounded-full px-3 text-sm font-medium text-[var(--ux-accent)] hover:bg-[var(--ux-surface-2)]"
                onClick={() => onRestore(editor)}
              >
                恢复默认
              </button>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="h-10 rounded-full px-4 text-sm font-medium text-[var(--ux-ink-2)] hover:bg-[var(--ux-surface-2)]"
          >
            取消
          </button>
          <button
            type="button"
            disabled={!canSave}
            onClick={submit}
            className="h-10 rounded-full bg-[var(--ux-accent)] px-5 text-sm font-medium text-[var(--ux-on-accent)] disabled:opacity-40"
          >
            保存
          </button>
        </>
      }
    >
      {editor.builtinState === "deleted" && (
        <p className="mt-1 rounded-xl bg-[var(--ux-surface-2)] px-3 py-2 text-xs leading-relaxed text-[var(--ux-ink-2)]">
          这条内置词条当前处于停用状态。保存可重新启用；点「恢复默认」可恢复出厂内容。
        </p>
      )}
      {collidesBuiltin && (
        <p className="mt-1 rounded-xl bg-[var(--ux-surface-2)] px-3 py-2 text-xs leading-relaxed text-[var(--ux-ink-2)]">
          原词与内置词条同名，保存后会覆盖内置规则，可在「系统内置」中查看和恢复默认。
        </p>
      )}

      <div className="mt-3">
        <div className="mb-1.5 text-xs font-medium text-[var(--ux-ink-2)]">
          原文{regex && "（正则表达式）"}
        </div>
        <AutoTextarea
          label="原文"
          value={word}
          onChange={setWord}
          placeholder="要纠正的词，或正则表达式"
          readOnly={isBuiltin}
        />
        {!regex && Array.from(word.trim()).length === 1 &&
          <p className="mt-1 text-xs text-[var(--ux-ink-2)]">单字规则会影响所有匹配，建议补全包含它的词组。</p>}
      </div>
      <div className="mt-3">
        <div className="mb-1.5 text-xs font-medium text-[var(--ux-ink-2)]">替换为</div>
        <AutoTextarea
          label="替换为"
          value={replacement}
          onChange={setReplacement}
          placeholder={regex ? "用 $1 引用第一个分组" : "用同音字替换，例如「崇庆」"}
        />
        <p className="mt-1 text-xs text-[var(--ux-ink-2)]">留空会跳过匹配的文字，原文保持不变。</p>
      </div>

      <div className="mt-3 rounded-xl border border-[var(--ux-line)] bg-[var(--ux-surface-2)] p-3 text-sm">
        <div className="flex items-center gap-2">
          <label className="flex items-center gap-2 font-medium">
            <input
              type="checkbox"
              className="shrink-0"
              checked={regex}
              onChange={(e) => setRegex(e.target.checked)}
            />
            正则替换
          </label>
          <button
            type="button"
            aria-label="正则替换说明"
            aria-expanded={help}
            onClick={() => setHelp(!help)}
            className="grid h-7 w-7 shrink-0 place-items-center rounded-full text-[var(--ux-ink-2)] hover:bg-[var(--ux-surface)] hover:text-[var(--ux-accent)]"
          >
            <CircleHelp className="h-4 w-4" />
          </button>
        </div>
        {help && (
          <p className="mt-2 text-xs leading-relaxed text-[var(--ux-ink-2)]">
            支持捕获组和前后断言，使用 gu 标志。例如
            <code>{String.raw`(\d+)\.(\d+)`}</code> → <code>$1点$2</code>。正则规则先于普通规则执行。
          </p>
        )}
      </div>

      {!regex && suggestions.length > 0 && (
        <div className="mt-3">
          <p className="text-xs leading-relaxed text-[var(--ux-ink-2)]">
            选择读音，自动填入同音字
          </p>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {suggestions.map(({ i, ch, choice }) => {
              return (
                <button
                  key={`${i}:${choice}`}
                  type="button"
                  aria-pressed={Array.from(replacement)[i] === choice[0]}
                  className="min-h-10 rounded-xl bg-[var(--ux-surface-2)] px-3 text-sm aria-pressed:bg-[var(--ux-accent-soft)] aria-pressed:text-[var(--ux-accent)]"
                  onClick={() => pick(i, choice)}
                >
                  {ch} · {choice.split(" ")[1]} → {choice.split(" ")[0]}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </Sheet>
  );
}

export function ReadingRules({initialWord="",onClose}:{initialWord?:string;onClose?:()=>void} = {}) {
  const [open,show] = useState(!!initialWord);
  const [tab,setTab] = useState<"custom"|"builtin">("custom");
  const [custom,setCustom] = useState(loadCustomReadings);
  const [builtins,setBuiltins] = useState(loadBuiltinReadings);
  const [query,search] = useState("");
  const [resetOpen, setResetOpen] = useState(false);
  const [editor,setEditor] = useState<EditorState | null>(() => {
    if (!initialWord) return null;
    const existing = custom.find(r=>r.word===initialWord) ?? builtins.find(b=>b.rule.word===initialWord)?.rule;
    return { source:"add", word:initialWord, replacement:existing?.replacement ?? "",
      regex:!!existing?.regex, fromSelection:true };
  });

  function refresh() {
    setCustom(loadCustomReadings());
    setBuiltins(loadBuiltinReadings());
  }

  useEffect(() => {
    window.addEventListener("boobox-readings", refresh);
    return () => window.removeEventListener("boobox-readings", refresh);
  }, []);

  function closePanel() {
    setEditor(null);
    show(false);
    onClose?.();
  }

  function openAdd() {
    setEditor({ source: "add", word: "", replacement: "", regex: false });
  }

  function openCustom(rule: ReadingRule) {
    setEditor({
      source: "custom",
      originalWord: rule.word,
      word: rule.word,
      replacement: rule.replacement,
      regex: !!rule.regex,
    });
  }

  function openBuiltin(item: BuiltinReading) {
    setEditor({
      source: "builtin",
      originalWord: item.rule.word,
      word: item.rule.word,
      replacement: item.rule.replacement,
      regex: !!item.rule.regex,
      builtinState: item.state,
    });
  }

  function saveDraft(rule: ReadingRule, from: EditorState) {
    try {
      const oldWord = from.originalWord;
      const destBuiltin = isBuiltinReadingWord(rule.word);
      if (from.source === "builtin" && oldWord) {
        saveBuiltinReading({ ...rule, word: oldWord });
      } else {
        if (from.source === "custom" && oldWord && oldWord !== rule.word) {
          saveCustomReadings(loadCustomReadings().filter(r => r.word !== oldWord));
        }
        if (destBuiltin) saveBuiltinReading(rule);
        else saveCustomReadings([...loadCustomReadings().filter(r => r.word !== rule.word), rule]);
      }
      refresh();
      setEditor(null);
      setTab(destBuiltin ? "builtin" : "custom");
      search("");
      toast.success("已保存到纠错列表");
      if (from.fromSelection) {
        show(false);
        onClose?.();
      }
    } catch {
      toast.error("保存失败，请检查正则表达式或设备存储空间");
    }
  }

  function deleteRule(from: EditorState) {
    try {
      if (from.source === "custom" && from.originalWord) {
        saveCustomReadings(loadCustomReadings().filter(r => r.word !== from.originalWord));
      }
      refresh();
      setEditor(null);
      toast.success("已删除词条");
    } catch {
      toast.error("删除失败，请检查设备存储空间");
    }
  }

  function restoreRule(from: EditorState) {
    if (from.source !== "builtin" || !from.originalWord) return;
    try {
      restoreBuiltinReading(from.originalWord);
      refresh();
      setEditor(null);
      toast.success("已恢复默认");
    } catch {
      toast.error("恢复默认失败，请检查设备存储空间");
    }
  }

  function restoreAllBuiltins() {
    try {
      resetBuiltinReadings();
      refresh();
      toast.success("已恢复内置词条，自定义词条保持不变");
    } catch {
      toast.error("恢复默认失败，请检查设备存储空间");
    }
  }

  const q = query.trim().toLowerCase();
  const rowState = (rule: ReadingRule) =>
    !q || rule.word.toLowerCase().includes(q) || homophoneText(rule.replacement).toLowerCase().includes(q);
  const customRows = custom.filter(rowState);
  const builtinRows = builtins.filter(b => rowState(b.rule))
    .sort((a,b) => Number(!!a.rule.regex) - Number(!!b.rule.regex));
  const rowCount = tab === "custom" ? customRows.length : builtinRows.length;
  const [limit, setLimit] = useState(50);
  useEffect(() => setLimit(50), [tab, query]);
  const shownRows: Array<ReadingRule | BuiltinReading> = tab === "custom"
    ? customRows.slice(0, limit)
    : builtinRows.slice(0, limit);
  const builtinModified = builtins.filter(b => b.state === "modified").length;
  const builtinDeleted = builtins.filter(b => b.state === "deleted").length;

  return (
    <>
      {!onClose && (
        <button
          type="button"
          className="paper-card flex w-full items-center gap-3 px-5 py-4 text-left"
          onClick={() => { refresh(); setTab("custom"); search(""); show(true); }}
        >
          <span className="grid h-8 w-8 shrink-0 place-items-center rounded-[9px] bg-[var(--ux-surface-2)] text-[var(--ux-ink)]">
            <SpellCheck className="h-4 w-4" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-[14.5px] font-medium text-[var(--ux-ink)]">多音字列表</span>
            <span className="mt-0.5 block text-[11px] text-[var(--ux-ink-3)]">共用一份列表，在各引擎中开启</span>
          </span>
          <span className="shrink-0 text-[13px] text-[var(--ux-ink-2)]">{custom.length + builtins.length - builtinDeleted} 条 ›</span>
        </button>
      )}

      <Sheet open={open && !initialWord} title="多音字列表" onClose={closePanel}>
        <div className="mx-auto min-w-0 w-full max-w-3xl pb-2">
          <div className="mt-1 flex items-center gap-2">
            <div role="tablist" aria-label="词条分类" className="flex min-w-0 rounded-full bg-[var(--ux-surface-2)] p-1">
              <button
                type="button"
                role="tab"
                aria-selected={tab === "custom"}
                className={cn(
                  "h-8 whitespace-nowrap rounded-full px-3 text-[13px] font-medium transition-colors",
                  tab === "custom" ? "bg-[var(--ux-surface)] text-[var(--ux-ink)] shadow-sm" : "text-[var(--ux-ink-2)]",
                )}
                onClick={() => { setTab("custom"); search(""); }}
              >
                自定义 {custom.length}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === "builtin"}
                className={cn(
                  "h-8 whitespace-nowrap rounded-full px-3 text-[13px] font-medium transition-colors",
                  tab === "builtin" ? "bg-[var(--ux-surface)] text-[var(--ux-ink)] shadow-sm" : "text-[var(--ux-ink-2)]",
                )}
                onClick={() => { setTab("builtin"); search(""); }}
              >
                系统内置 {builtins.length}
              </button>
            </div>
            {tab === "custom" ? (
              <button
                type="button"
                onClick={openAdd}
                className="ml-auto flex h-9 shrink-0 items-center gap-1 rounded-full bg-[var(--ux-accent)] px-4 text-sm font-medium text-[var(--ux-on-accent)] active:scale-95"
              >
                <Plus className="h-4 w-4" />添加
              </button>
            ) : (
              <button
                type="button"
                disabled={!builtinModified && !builtinDeleted}
                onClick={()=>setResetOpen(true)}
                className="ml-auto flex h-9 shrink-0 items-center rounded-full border border-[var(--ux-accent)] px-4 text-sm font-medium text-[var(--ux-accent)] active:scale-95 disabled:opacity-40"
              >
                重置
              </button>
            )}
          </div>

          {tab === "custom" ? (
            <p className="mt-2 text-xs leading-relaxed text-[var(--ux-ink-3)]">
              写下原词和同音字，朗读时会自动适配引擎。
            </p>
          ) : (
            <p className="mt-2 text-xs leading-relaxed text-[var(--ux-ink-3)]">
              系统内置 {builtins.length} 条{builtinModified > 0 ? `，已修改 ${builtinModified} 条` : ""}
              {builtinDeleted > 0 ? `，已停用 ${builtinDeleted} 条` : ""}。点词条可修改读音。
            </p>
          )}

          <input
            type="search"
            value={query}
            onChange={(e) => search(e.target.value)}
            aria-label="搜索词条"
            placeholder={tab === "custom" ? "搜索自定义词条" : "搜索内置词条"}
            className="my-3 w-full rounded-xl border border-[var(--ux-line)] bg-[var(--ux-surface)] px-3 py-2 text-sm text-[var(--ux-ink)] outline-none placeholder:text-[var(--ux-ink-3)] focus:border-[var(--ux-accent)]"
          />

          {rowCount === 0 ? (
            <p className="mt-8 text-center text-sm leading-relaxed text-[var(--ux-ink-3)]">
              {query.trim()
                ? "没有匹配的词条。"
                : tab === "custom"
                  ? "还没有自定义词条。点「添加」，或在阅读页选词加入。"
                  : "没有内置词条。"}
            </p>
          ) : (
            <div className="pb-2">
              {shownRows.map((row, index) => {
                const isBuiltinRow = tab === "builtin";
                const rule = isBuiltinRow ? (row as BuiltinReading).rule : (row as ReadingRule);
                const state = isBuiltinRow ? (row as BuiltinReading).state : undefined;
                const key = `${tab}:${rule.word}:${index}`;
                return (
                  <button
                    key={key}
                    type="button"
                    onClick={() => isBuiltinRow ? openBuiltin(row as BuiltinReading) : openCustom(rule)}
                    className={cn(
                      "block w-full border-b border-[var(--ux-line)] px-1 py-3 text-left transition-colors hover:border-[var(--ux-accent)]",
                      state === "deleted" && "opacity-55",
                    )}
                  >
                    <span className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--ux-ink-3)]">
                      {rule.regex && (
                        <span className="rounded-md bg-[var(--ux-surface-2)] px-1.5 py-0.5 font-medium">正则</span>
                      )}
                      {state === "modified" && (
                        <span className="rounded-md bg-[var(--ux-surface-2)] px-1.5 py-0.5 font-medium text-[var(--ux-warn)]">已修改</span>
                      )}
                      {state === "deleted" && (
                        <span className="rounded-md bg-[var(--ux-surface-2)] px-1.5 py-0.5 font-medium">已停用</span>
                      )}
                    </span>
                    <span className="grid grid-cols-[1fr_auto_1fr] items-center gap-3 whitespace-pre-wrap break-all text-sm leading-relaxed">
                      <span className="line-clamp-2">{rule.word}</span><span className="text-[var(--ux-ink-3)]">→</span>
                      <span className="line-clamp-2 text-[var(--ux-accent)]">{homophoneText(rule.replacement) || "跳过朗读"}</span>
                    </span>
                  </button>
                );
              })}
              {rowCount > limit && <button className="w-full py-4 text-sm text-[var(--ux-accent)]"
                onClick={() => setLimit(limit + 100)}>显示更多 · 还有 {rowCount - limit} 条</button>}
            </div>
          )}
        </div>
      </Sheet>

      <Sheet open={resetOpen} title="重置内置词条？" onClose={() => setResetOpen(false)}>
        <p className="text-sm text-[var(--ux-ink-2)]">将撤销对内置词条的修改，保留全部自定义词条。</p>
        <div className="mt-4 flex justify-end gap-5 text-sm">
          <button className="min-h-11" onClick={() => setResetOpen(false)}>取消</button>
          <button className="min-h-11 text-[var(--ux-danger)]" onClick={() => {setResetOpen(false); restoreAllBuiltins();}}>重置</button>
        </div>
      </Sheet>
      {editor && (
        <RuleEditor
          key={`${editor.source}:${editor.originalWord ?? ""}:${editor.word}`}
          editor={editor}
          onClose={() => initialWord ? closePanel() : setEditor(null)}
          onSave={saveDraft}
          onDelete={deleteRule}
          onRestore={restoreRule}
        />
      )}
    </>
  );
}
