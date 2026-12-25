import { create } from "zustand";
import { isActiveBackgroundTask, useBackgroundTasks } from "./backgroundTasks";

const INTRO_DISMISSED_KEY = "bb-background-continuity-hint-dismissed";
const GUIDE_SEEN_KEY = "bb-background-progress-guide-seen";
const GUIDE_DURATION_MS = 4500;

function readFlag(key: string): boolean {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

function writeFlag(key: string): void {
  try {
    localStorage.setItem(key, "1");
  } catch {
    // 存储不可用时只保留运行期状态
  }
}

interface InlineTipState {
  /** 首次后台执行说明是否已由用户点「我知道了」关闭，关闭后全局不再显示。 */
  introDismissed: boolean;
  /** 当前展示首次说明的按钮锚点。 */
  introAnchor: string | null;
  /** 「再点一次按钮可看进度」是否已经出现过，避免后续任务反复打扰。 */
  guideSeen: boolean;
  guideAnchor: string | null;
  /** 首次说明已关闭但引导还没机会展示时，等下一次任务开始再显示一次。 */
  guidePending: boolean;
  /** 当前展开进度 tip 的按钮锚点；切页时由组件卸载关闭。 */
  progressAnchor: string | null;
  revealIntro(anchor: string): void;
  dismissIntro(): void;
  hideGuide(): void;
  toggleProgress(anchor: string): void;
  closeProgress(anchor?: string): void;
}

let guideTimer: number | undefined;

function clearGuideTimer(): void {
  if (guideTimer !== undefined) {
    window.clearTimeout(guideTimer);
    guideTimer = undefined;
  }
}

function scheduleGuideHide(anchor: string): void {
  useInlineTips.setState({ guideAnchor: anchor });
  clearGuideTimer();
  guideTimer = window.setTimeout(() => useInlineTips.getState().hideGuide(), GUIDE_DURATION_MS);
}

function hasActiveInlineTask(): boolean {
  return useBackgroundTasks.getState().tasks.some(
    (task) => task.presentation === "inline" && isActiveBackgroundTask(task),
  );
}

export const useInlineTips = create<InlineTipState>((set, get) => ({
  introDismissed: readFlag(INTRO_DISMISSED_KEY),
  introAnchor: null,
  guideSeen: readFlag(GUIDE_SEEN_KEY),
  guideAnchor: null,
  guidePending: !readFlag(GUIDE_SEEN_KEY),
  progressAnchor: null,

  revealIntro(anchor) {
    const state = get();
    if (state.introDismissed) {
      if (state.guidePending && !state.guideSeen) {
        set({ guidePending: false });
        scheduleGuideHide(anchor);
      }
      return;
    }
    set({ introAnchor: anchor, guideAnchor: null, progressAnchor: null });
  },

  dismissIntro() {
    const state = get();
    if (!state.introAnchor) return;
    const anchor = state.introAnchor;
    writeFlag(INTRO_DISMISSED_KEY);
    set({ introAnchor: null, introDismissed: true });
    // 关闭首次说明后，紧接着给一次「怎么回看进度」的轻引导，稍后自然消失。
    if (!state.guideSeen) {
      if (hasActiveInlineTask()) {
        set({ guidePending: false });
        scheduleGuideHide(anchor);
      } else {
        set({ guidePending: true });
      }
    }
  },

  hideGuide() {
    clearGuideTimer();
    if (!get().guideAnchor && !get().guidePending) return;
    writeFlag(GUIDE_SEEN_KEY);
    set({ guideAnchor: null, guidePending: false, guideSeen: true });
  },

  toggleProgress(anchor) {
    const state = get();
    // 首次说明必须点「我知道了」，期间点按钮不切换。
    if (state.introAnchor === anchor) return;
    if (state.guideAnchor) get().hideGuide();
    set({ progressAnchor: state.progressAnchor === anchor ? null : anchor });
  },

  closeProgress(anchor) {
    if (anchor && get().progressAnchor !== anchor) return;
    set({ progressAnchor: null });
  },
}));

export function revealIntro(anchor: string): void {
  useInlineTips.getState().revealIntro(anchor);
}

export function toggleProgress(anchor: string): void {
  useInlineTips.getState().toggleProgress(anchor);
}
