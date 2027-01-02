import { listen } from "@tauri-apps/api/event";
import { memo, useLayoutEffect, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type Location, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { AnimatePresence, motion } from "motion/react";
import {
  AlertCircle,
  ArrowDownToLine,
  ArrowLeft,
  ArrowUpDown,
  ArrowUpToLine,
  ChevronLeft,
  ChevronRight,
  Copy,
  Crosshair,
  Ellipsis,
  Headphones,
  Download,
  List,
  Check,
  ChevronsUpDown,
  ArrowLeftRight,
  BookOpen,
  Zap,
  SlidersHorizontal,
  Loader2,
  LogIn,
  Minus,
  Pause,
  Play,
  Plus,
  Repeat2,
  RotateCw,
  Search,
  Settings2,
  Square,
  Type,
  Volume2,
  X,
} from "lucide-react";
import { ListeningSheet } from "@/components/ListeningSheet";
import { voiceLabel, cuePage, afterChapter, clearListening, listeningTimeline, loadListening, saveListening, sentenceAt, sentenceAtPercent, type SleepTimer } from "@/lib/listening";
import { publishListening } from "@/lib/android";
import { FloatingTtsBall } from "@/components/FloatingTtsBall";
import { EmptyState } from "@/components/PageHeader";
import { Slider } from "@/components/ui/controls";
import { api } from "@/lib/api";
import { setStatusBarHidden, setStatusBarBackground, setTtsKeepAlive, isAndroid, setReaderVisible, requestPageRefresh } from "@/lib/android";
import { systemTtsAvailable } from "@/lib/systemTts";
import { cleanError, cn, loginRequiredMessage, resolveChapterUrl, webPreviewMessage } from "@/lib/utils";
import { useAppStore } from "@/store/app";
import { resolveReaderThemeClass } from "@/lib/readerTheme";
import { copyText } from "@/lib/copyText";
import { SourceSwitchSheet } from "@/components/SourceSwitchSheet";
import { readBookmarks, rememberSwitchCandidate, remapBookmarksForSwitch } from "@/lib/sourceSwitch";
import { isActiveCacheJob, observeCacheJob, useCacheTasks } from "@/store/cacheTasks";
import { notifyBackgroundTaskStarted, showBackgroundTaskPanel } from "@/store/backgroundTasks";
import { toast } from "@/store/toast";
import { backFromReader, readerFrom, registerBackInterceptor } from "@/lib/backNavigation";
import { FontPickerDialog } from "@/components/FontPickerDialog";
import { LoginDialog } from "@/components/LoginDialog";
import type { SourceRecord } from "@/lib/types";
import { createPortal } from "react-dom";
import { Grid3X3 } from "lucide-react";
import { readingParagraphs } from "@/lib/cleanParagraphs";
import { pageSwipe } from "@/lib/pageSwipe";
import { paintSentenceBackground } from "@/lib/sentenceBackground";
import { PageStrip } from "@/lib/pageStrip";
import { PaperFold, type FoldPlayback } from "@/lib/paperFold";
import { layoutPresets, selectedLayout } from "@/lib/readerLayout";
import { lineInsets, measureReaderLines, type LineBox } from "@/lib/readerLines";
import { EDGE_BOUNDARY_DISTANCE, TAP_SLIDE_MS, slideMotion, type TurnMotion, KEY_TURN_MS, ReaderTurnDrag, SLIDE_TURN_MS, TURN_DIRECTION_SLOP } from "@/lib/pageTurnMotion";
import { speedLabel } from "@/components/SpeechControls";
import { ReaderTools, VoicePicker, TapSettings, useTapGrid } from "@/components/ReaderTools";
import { watchPrefetchAvailability } from "@/lib/readerPrefetch";
import { prefetchForMode } from "@/lib/storageSteps";
import { openingText, startAtPage, type SpeakItem } from "@/lib/ttsChunks";
import { buildSpeakItems, createTtsPlayer, readerTtsConfig, type TtsConfig, type TtsPlayerLike } from "@/lib/tts";
import { ZONOS_STATE_EVENT, type ZonosEngineState } from "@/lib/zonos";

import {
  cssFamilyOf,
  customFontError,
  customFontIdOf,
  isCustomFontLoaded,
  loadCustomFont, fontLabel, rememberTitle,
} from "@/lib/customFonts";
import type { AppSettings, Book, Chapter, ChapterContent, SearchItem, SourcePreview } from "@/lib/types";

const themeOptions: { value: AppSettings["readerTheme"]; label: string; swatch: string }[] = [
  { value: "paper", label: "日间", swatch: "#F7F3EA" },
  { value: "sepia", label: "羊皮纸", swatch: "#EDE2CB" },
  { value: "green", label: "护眼", swatch: "#DCE8DC" },
];

const fontOptions: { value: AppSettings["fontFamily"]; label: string }[] = [
  { value: "serif", label: "宋体" },
  { value: "sans", label: "黑体" },
  { value: "kai", label: "楷体" },
];

const pageTurnOptions: {
  value: AppSettings["pageTurn"];
  label: string;
  hint: string;
}[] = [
  { value: "slide", label: "滑动", hint: "整页横向滑入，最顺滑" },
  { value: "curl", label: "仿真", hint: "拖动纸角卷页，回拖撤销" },
  { value: "scroll", label: "滚动", hint: "纵向连续滚动，不分页" },
  { value: "none", label: "无动画", hint: "瞬间切换，最省电" },
];

// 字重逐级可调：不少中文字体只有常规/粗体两档，直接写 500/600 会落回 400 或跳到 700；
// 这里统一用常规字形 + 同色偏移模拟中间档位，保证每一档的视觉变化均匀且不改变排版尺寸。
const FONT_WEIGHT_MIN = 400;
const FONT_WEIGHT_MAX = 800;
const FONT_WEIGHT_LEVELS = [
  { value: 400, label: "常规" },
  { value: 500, label: "中等" },
  { value: 600, label: "半粗" },
  { value: 700, label: "粗体" },
  { value: 800, label: "特粗" },
] as const;

function normalizeFontWeight(value: number): number {
  return Math.min(FONT_WEIGHT_MAX, Math.max(FONT_WEIGHT_MIN, Math.round(value / 100) * 100));
}

/** 复用字形位图，避免 WebView 快速换页时逐字重新栅格化描边路径。 */
function fontWeightShadow(weight: number, size: number): string {
  const level = (normalizeFontWeight(weight) - FONT_WEIGHT_MIN) / 100;
  if (!level) return "none";
  // 对角两次同色绘制同时加粗横竖笔画，不改变排版和选区。
  const radius = level * 0.005;
  let offset = `${radius}em`;
  let color = "";
  // 小于一个物理像素时，部分设备会把多个档位取整到同一位置。
  const density = window.devicePixelRatio || 1;
  if (density < 2 && radius * size * density < 1) {
    offset = `${1 / density}px`;
    color = ` color-mix(in srgb, currentColor ${radius * size * density * 100}%, transparent)`;
  }
  return `-${offset} -${offset}${color}, ${offset} ${offset}${color}`;
}

const textAlignOptions: { value: AppSettings["textAlign"]; label: string; hint: string }[] = [
  { value: "justify", label: "两端对齐", hint: "左右边缘齐整，长段更接近纸书" },
  { value: "left", label: "左对齐", hint: "右侧自然参差，字距更均匀" },
];

const dualPageOptions: { value: AppSettings["dualPage"]; label: string; hint: string }[] = [
  { value: "auto", label: "自动", hint: "横屏或宽屏自动双页，其余单页" },
  { value: "single", label: "单页", hint: "始终单栏阅读" },
  { value: "spread", label: "双页", hint: "始终并排两页（滚动模式除外）" },
];

const paperTextureOptions: {
  value: AppSettings["paperTexture"];
  label: string;
  hint: string;
}[] = [
  { value: "none", label: "无", hint: "纯色纸面" },
  { value: "subtle", label: "细纸", hint: "细腻纸浆颗粒" },
  { value: "paper", label: "纸纹", hint: "细颗粒与横向纸纤维" },
  { value: "linen", label: "亚麻", hint: "交织纹理，质感最明显" },
];

const BOOK_EDGE_WIDTH = 12;
const BOOK_EDGE_LAYERS = 6;
const BOOK_EDGE_INSET = 1.2;
const BOOK_EDGE_SPREAD_GUTTER = 60;
const BOOK_EDGE_SPREAD_MIN_WIDTH = 960;

/**
 * 版心宽度档位。
 *
 * 实际栏宽是 `min(可用宽度, pageWidth)`，所以**只有最窄档也小于可用宽度时这些选项才有区别**。
 * 手机竖屏可用宽度只有 500 多 px，四档全部被裁到同一个值，设置项毫无意义——
 * 这时不该把选项摆给用户看。
 */
const FULL_WIDTH = 1200;
const PAGE_WIDTH_OPTIONS = [
  { value: 640, label: "窄版 · 舒适" },
  { value: 760, label: "标准" },
  { value: 920, label: "宽版" },
  { value: FULL_WIDTH, label: "铺满" },
];
const PAGE_WIDTH_MIN = Math.min(...PAGE_WIDTH_OPTIONS.map((o) => o.value));

/** 仅在明确处于移动网络（或离线）时返回 false；拿不到连接类型或 WebView 返回 other/unknown 时按可用处理 */
function isWifiConnection(): boolean {
  if (typeof navigator === "undefined") return true;
  const conn = (navigator as Navigator & { connection?: { type?: string } }).connection;
  const type = conn?.type;
  if (!type) return true;
  return type !== "cellular" && type !== "none";
}

function useReadingFont(settingsLoaded: boolean, settings: AppSettings) {
  const family = settings.fontFamily;
  const id = customFontIdOf(family);
  const exists = id.startsWith("sys-") || (!!id && !!settings.customFonts?.some(font => font.id === id));
  const selected = cssFamilyOf(family, settings.customFonts);
  const ready = settingsLoaded && (!exists || isCustomFontLoaded(id));
  const [active, setActive] = useState<string | null>(null);

  useEffect(() => {
    if (!settingsLoaded) return;
    if (ready) {
      if (id && !exists) toast.error("自定义字体加载失败", "字体已不存在，请重新导入");
      setActive(selected);
      return;
    }
    let cancelled = false;
    void loadCustomFont({ id }).then(ok => {
      if (cancelled) return;
      setActive(ok ? selected : cssFamilyOf("serif", undefined));
      if (!ok) toast.error(id.startsWith("sys-") ? "系统字体不可用，已使用宋体" : "自定义字体加载失败", customFontError(id) || "请重新导入字体");
    });
    return () => { cancelled = true; };
  }, [settingsLoaded, id, exists, selected, ready]);

  // 首次打开等待字体注册；阅读中换字体则保留当前字体，避免卸载正文。
  return ready ? selected : active;
}

// 切换朗读书籍时必须先释放旧系统引擎，再启动下一个会话。
let currentPlayer: TtsPlayerLike | null = null;

type SpeechSource = {
  chapter: number;
  content: ChapterContent;
  items: ReturnType<typeof buildSpeakItems>;
};
type SpeechTrack = SpeechSource & { config: TtsConfig };
type ChapterSheet = { content: ChapterContent; paragraphs: string[] };
type LeavingSheet = ChapterSheet & { page: number; destination: ChapterContent; motion?: TurnMotion };
let keepAliveUsers = 0;

export function ReaderPage({visible, entry, hostPathname = "/", onPlayback}: {
  entry: Location;
  visible: boolean;
  hostPathname?: string;
  onPlayback: (active: boolean) => void;
}) {
  const [gridOpen, setGridOpen] = useState(false);
  const [grid, changeGrid] = useTapGrid();
  const { bookId } = useParams<{ bookId: string }>();
  const cacheJob = useCacheTasks((state) => (bookId ? state.jobs[bookId] : undefined));
  const cacheActive = isActiveCacheJob(cacheJob);
  useEffect(() => {
    if (!visible) return;
    setReaderVisible(true);
    return () => setReaderVisible(false);
  }, [visible]);
  const [searchParams] = useSearchParams();
  const chapterParam = searchParams.get("chapter");
  const openTocParam = searchParams.get("toc");
  const navigate = useNavigate();
  const returnToBook = () => backFromReader(navigate, bookId, entry.state);
  const lastEntry = useRef(entry.key);

  const settings = useAppStore((s) => s.settings);
  const resolvedTheme = useAppStore((s) => s.resolvedTheme);
  // 是否夜间只看外观模式；浅色外观下才使用保存的阅读纸色。
  const readerThemeClass = resolveReaderThemeClass(settings.readerTheme, resolvedTheme);

  const [book, setBook] = useState<Book | null>(null);
  const [chapters, setChapters] = useState<Chapter[]>([]);
  const [fatal, setFatal] = useState<string | null>(null);
  const [booted, setBooted] = useState(false);

  const [currentIdx, setCurrentIdx] = useState(-1);
  const [content, setContent] = useState<ChapterContent | null>(null);
  const [fetchingChapter, setFetchingChapter] = useState(false);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const settingsLoaded = useAppStore((s) => s.settingsLoaded);
  const fontFamilyCss = useReadingFont(settingsLoaded, settings);
  // 章节和字体并行读取。首屏排版、进度恢复和朗读必须使用相同的最终字体与视口。
  const layoutPending = !fontFamilyCss || !size.w || !size.h;
  const contentLoading = !booted || fetchingChapter || (layoutPending && !!content);
  const [contentError, setContentError] = useState<string | null>(null);
  const [loginRequired, setLoginRequired] = useState(false);
  const [webPreview, setWebPreview] = useState(false);
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginRecord, setLoginRecord] = useState<SourceRecord | null>(null);
  const [loginDialogOpen, setLoginDialogOpen] = useState(false);
  const [showLoading, setShowLoading] = useState(false);

  const [tocOpen, setTocOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(() => searchParams.get("settings") === "1");
  const [demoId, setDemoId] = useState(0);
  const [moreOpen, setMoreOpen] = useState(false);
  const [sourceSwitchOpen, setSourceSwitchOpen] = useState(false);

  const scrollRef = useRef<HTMLDivElement>(null);
  const requestTokenRef = useRef(0);
  const bookRef = useRef<Book | null>(null);
  bookRef.current = book;
  const loginInFlightRef = useRef(false);
  const reloadAfterLoginRef = useRef<((idx: number) => void) | null>(null);
  // 仅保留当前书相邻的三章。换书、刷新和过期请求都不能复用旧结果。
  const chapterWindow = useRef(new Map<number, ChapterContent>());
  const chaptersRef = useRef<Chapter[]>([]);
  chaptersRef.current = chapters;
  const currentIdxRef = useRef(-1);
  currentIdxRef.current = currentIdx;
  const currentTitleRef = useRef("");
  currentTitleRef.current =
    currentIdx >= 0 ? (chapters[currentIdx]?.title ?? content?.title ?? "") : "";
  const loadingRef = useRef(false);
  loadingRef.current = contentLoading;
  const touchStartRef = useRef<{ x:number; y:number; paperY:number; at:number; id:number; selecting:boolean } | null>(null);
  // slide 翻页的方向锁/回退滞回/回弹判定全部在纯状态机里，拖动期间不写 React state。
  const turnDragRef = useRef<ReaderTurnDrag | null>(null);
  const pendingSwipe = useRef<{dir:number; token:number; at:number; motion?:TurnMotion} | null>(null);
  const touchMovedRef = useRef(false);
  // 滑动结束后浏览器若仍补发一次 click，用它把这次点击挡掉，避免「滑一页又翻一页」
  const suppressTapRef = useRef(0);
  const contentTopTimerRef = useRef<number | null>(null);

  // ---------- 分页 / 工具栏 ----------
  const [barsVisible, setBarsVisible] = useState(false);
  const topBar = useRef<HTMLDivElement>(null);
  const bottomBar = useRef<HTMLDivElement>(null);
  const [panel, setPanel] = useState<HTMLDivElement | null>(null);
  const [pageIdx, setPageIdx] = useState(0);
  const [pageCount, setPageCount] = useState(1);
  // 切到上一章时置位：等新章内容排好版后直接落到最后一页/最底部，而不是从开头读
  const landAtEndRef = useRef(false);
  // 打开书/重新加载时要恢复到的页内位置（分页列号 + 滚动比例）
  const restoreProgressRef = useRef<{ page: number; scrollPct: number; pageRatio?: number } | null>(null);
  // 正文排版/恢复完成前不回写页号，避免加载瞬间的 0 覆盖已保存进度
  const progressReadyRef = useRef(false);
  const [waitingForPosition, setWaitingForPosition] = useState(false);
  const progressTimerRef = useRef<number | null>(null);
  const [scrollProgress, setScrollProgress] = useState(0);
  const pageIdxRef = useRef(0);
  // 卷页中目标页已改变，工具栏还没刷新。其他状态重绘不能把实时页号退回旧页。
  useLayoutEffect(() => { pageIdxRef.current = pageIdx; }, [pageIdx]);
  const scrollProgressRef = useRef(0);
  const scrollLines = useRef<LineBox[]>([]);
  const scrollSpace = useRef<HTMLDivElement>(null);
  const covered = useRef({ top: 0, bottom: 0 });
  const clipScrollLines = useCallback((el: HTMLElement, y: number, height: number) => {
    const { top, bottom } = covered.current;
    const cut = lineInsets(scrollLines.current, y + top, Math.max(0, height - top - bottom));
    // 原生滚动只提供惯性和位置。正文与整行裁切在同一帧更新，避免合成器先滚过半行。
    if (pagerRef.current) pagerRef.current.style.transform = `translate3d(0,${-y}px,0)`;
    el.style.clipPath = `inset(${top + cut.top}px 0 ${bottom + cut.bottom}px 0)`;
  }, []);
  const pagedRef = useRef(true);
  pagedRef.current = settings.pageTurn !== "scroll";
  const viewportRef = useRef<HTMLDivElement>(null);
  const pagerRef = useRef<HTMLElement>(null);
  const articleRef = useRef<HTMLDivElement>(null);
  const layoutAnchor = useRef<{ content: ChapterContent; fromPara: number; offset?: number } | null>(null);
  const anchorRect = useCallback(() => {
    const anchor = layoutAnchor.current;
    if (!anchor || anchor.content !== content || anchor.offset == null) return;
    const node = articleRef.current?.children.item(anchor.fromPara)?.firstChild;
    if (!node?.textContent || anchor.offset >= node.textContent.length) return;
    const range = document.createRange();
    range.setStart(node, anchor.offset);
    range.setEnd(node, anchor.offset + 1);
    return range.getBoundingClientRect();
  }, [content]);
  const stripRef = useRef<HTMLDivElement>(null);
  const sentenceBackground = useRef<HTMLDivElement>(null);
  const pageStrip = useRef<PageStrip | null>(null);
  const activeSheet = useRef<ChapterSheet | null>(null);
  const [leaving, setLeaving] = useState<LeavingSheet | null>(null);
  const incomingHost = useRef<HTMLDivElement>(null);
  const leavingHost = useRef<HTMLDivElement>(null);
  const chapterAnimation = useRef<Animation | FoldPlayback | null>(null);
  // 分页用实际句首所在栏，滚动等手势结束再检查，防止拖动途中抢回页面。
  const scrollSettled = useRef<number | undefined>(undefined);
  const nextScrollRefresh = useRef(0);
  // 翻页/滚动动画期间暂停频谱绘制，避免抢占手势主线程；动画结束后自然续上。
  const isPageTurning = useCallback(() => !!pageStrip.current?.animation || !!chapterAnimation.current ||
    (pagedRef.current && !!touchStartRef.current) ||
    (!pagedRef.current && scrollSettled.current !== undefined), []);
  const measuredCue = useRef<{ para: number; offset: number; page: number } | null>(null);

  // ---------- 朗读 ----------
  const [track, setTrack] = useState<SpeechTrack | null>(null);
  const trackRef = useRef<SpeechTrack | null>(null);
  const updateTrack = useCallback((next: SpeechTrack | null) => {
    trackRef.current = next;
    setTrack(next);
  }, []);
  const ttsOn = track !== null;
  useLayoutEffect(() => { onPlayback(ttsOn); }, [ttsOn]);
  useEffect(() => {
    if (visible) return;
    setTocOpen(false);
    setSettingsOpen(false);
    setGridOpen(false);
    setTtsSetupOpen(false);
    setPicking(false);
    setControls(false);
    setMoreOpen(false);
    setSourceSwitchOpen(false);
    setBarsVisible(false);
  }, [visible]);
  useEffect(() => {
    if (!barsVisible) setMoreOpen(false);
  }, [barsVisible]);
  useEffect(() => {
    if (!moreOpen) return;
    return registerBackInterceptor(() => {
      setMoreOpen(false);
      return true;
    });
  }, [moreOpen]);
  useEffect(() => {
    if (!visible || !barsVisible) return;
    return registerBackInterceptor(() => {
      setBarsVisible(false);
      return true;
    });
  }, [visible, barsVisible]);
  const [ttsPhase, setTtsPhase] = useState<"idle" | "buffering" | "playing" | "paused">("idle");
  // 当前正在读的段落下标，用来画高亮 + 对齐翻页
  const bufferingTimer = useRef<number | undefined>(undefined);
  const lastPhase = useRef<typeof ttsPhase>("idle");
  const [speakPara, setSpeakPara] = useState(-1);
  const [ttsSetupOpen, setTtsSetupOpen] = useState(false);
  const [controls, setControls] = useState(false);
  const [picking, setPicking] = useState(false);
  const [following, showFollowing] = useState(true);
  const followingRef = useRef(true);
  const setFollowing = useCallback((value: boolean) => {
    followingRef.current = value;
    showFollowing(value);
  }, []);
  const speechRequest = useRef(0);
  const [switchingSpeech, setSwitchingSpeech] = useState(false);
  const [startingModel, setStartingModel] = useState(false);
  const [loadingModel, setLoadingModel] = useState("");
  useEffect(() => {
    const listener = listen<string>("tts-model-loading", e => {
      setLoadingModel(e.payload);
      if (e.payload === trackRef.current?.config.provider) setStartingModel(false);
    }).catch(() => undefined);
    return () => { void listener.then(off => off?.()); };
  }, []);
  useEffect(() => {
    const onZonos = (event: Event) => {
      const detail = (event as CustomEvent<ZonosEngineState>).detail;
      if (detail.phase === "loading") setLoadingModel("zonos3");
      else if (detail.phase === "ready" || detail.phase === "error") {
        setLoadingModel(current => (current === "zonos3" ? "" : current));
      }
    };
    window.addEventListener(ZONOS_STATE_EVENT, onZonos);
    return () => window.removeEventListener(ZONOS_STATE_EVENT, onZonos);
  }, []);
  const [sentence, setSentence] = useState(0);
  const [timer, setTimerState] = useState<SleepTimer>(null);
  const sleepRef = useRef<SleepTimer>(null);
  const setTimer = (value: SleepTimer) => { sleepRef.current = value; setTimerState(value); };
  const pauseAfterLoad = useRef(false);
  const resumeMark = useRef<ReturnType<typeof loadListening>>(undefined);
  const finishedChapter = useRef<() => void>(() => {});
  const onSentence = useRef<(index: number) => void>(() => {});
  const detach = () => { if (ttsOn) setFollowing(false); };
  const playerRef = useRef<TtsPlayerLike | null>(null);
  const warmChapterRef = useRef<number | null>(null);
  const warmNextChapterRef = useRef<(() => void) | null>(null);
  const warmContent = useRef<ChapterContent | null>(null);


  // ---------- 正文加载 ----------
  const persistProgress = useCallback(
    (page: number, scrollPct: number, idxOverride?: number, titleOverride?: string) => {
      if (!bookId) return;
      const idx = idxOverride ?? currentIdxRef.current;
      if (idx < 0) return;
      const title = titleOverride ?? currentTitleRef.current;
      void api
        .updateReadingProgress(
          bookId,
          idx,
          title,
          Math.max(0, Math.round(page)),
          Math.max(0, Math.min(1, scrollPct)),
        )
        .catch(() => {});
    },
    [bookId],
  );

  const beginSourceLogin = useCallback(async (target: number) => {
    if (loginInFlightRef.current) return;
    const sourceId = bookRef.current?.sourceId;
    if (!sourceId) {
      toast.error("无法登录", "找不到当前书籍对应的书源");
      return;
    }
    loginInFlightRef.current = true;
    setLoginBusy(true);
    try {
      // 带 loginUi 表单的登录 UI 源：打开应用内登录面板按需执行登录脚本
      try {
        const record = await api.getSource(sourceId);
        const login = record.rule.login;
        if (login?.script?.trim() && (login.ui?.length ?? 0) > 0) {
          setLoginRecord(record);
          setLoginDialogOpen(true);
          return;
        }
      } catch {
        // 读取书源失败时退回网页登录流程
      }
      // Android uses the main WebView for the login page and reloads the
      // previous URL afterwards. Keep the failing chapter in the hash so the
      // reload returns here instead of the last successfully saved chapter.
      try {
        const rawHash = window.location.hash.replace(/^#/, "");
        const queryAt = rawHash.indexOf("?");
        const path = queryAt >= 0 ? rawHash.slice(0, queryAt) : rawHash;
        const params = new URLSearchParams(queryAt >= 0 ? rawHash.slice(queryAt + 1) : "");
        params.set("chapter", String(target));
        params.delete("toc");
        window.history.replaceState(window.history.state, "", `#${path}?${params.toString()}`);
      } catch {
        // A malformed URL must not prevent the login flow from opening.
      }
      await api.startSourceLogin(sourceId);
      toast.success("已登录", "正在重新加载本章");
      reloadAfterLoginRef.current?.(target);
    } catch (e) {
      toast.error("登录未完成", cleanError(e));
    } finally {
      loginInFlightRef.current = false;
      setLoginBusy(false);
    }
  }, []);

  const loadChapter = useCallback(
    async (
      target: number,
      force = false,
      landAtEnd = false,
      restore: { page: number; scrollPct: number; pageRatio?: number } | null = null,
      fromPlayback = false,
      motion?: TurnMotion,
    ) => {
      if (!bookId) return;
      const list = chaptersRef.current;
      if (target < 0 || target >= list.length) return;
      const token = ++requestTokenRef.current;
      if (progressTimerRef.current) {
        window.clearTimeout(progressTimerRef.current);
        progressTimerRef.current = null;
      }
      setPicking(false);
      // 浏览只移动阅读位置。音频、听书书签和章节定时均属于独立的朗读队列。
      if (trackRef.current && !fromPlayback) setFollowing(false);
      progressReadyRef.current = false;
      setContentError(null);
      setLoginRequired(false);
      setWebPreview(false);
      setShowLoading(false);
      if (force) chapterWindow.current.delete(target);
      const ready = fromPlayback && trackRef.current?.chapter === target
        ? trackRef.current.content : chapterWindow.current.get(target);
      if (!ready) setFetchingChapter(true);
      try {
        const res = ready ?? await api.getChapterContent(bookId, target, force);
        if (token !== requestTokenRef.current) return;
        for (const idx of chapterWindow.current.keys()) {
          if (Math.abs(idx - target) > 1) chapterWindow.current.delete(idx);
        }
        chapterWindow.current.set(target, res);
        // 请求成功才交接。按章节 key 保留旧页的 DOM，直到新章完成排版并滑入。
        const old = activeSheet.current;
        setLeaving(old && !restore && !force && old.content.bookId === bookId && Math.abs(old.content.idx - target) === 1
          ? { ...old, page: pageIdxRef.current, destination: res, motion } : null);
        setWaitingForPosition(landAtEnd || !!restore);
        landAtEndRef.current = landAtEnd;
        restoreProgressRef.current = restore;
        setCurrentIdx(target);
        setPageIdx(0);
        pageIdxRef.current = 0;
        setScrollProgress(0);
        scrollProgressRef.current = 0;
        setContent(res);
        setFetchingChapter(false);
        const title = list[target]?.title ?? res.title;
        // 反向跨章只在排版完成后写末页，避免提前写入首页覆盖末页进度。
        const initPage = restore && !landAtEnd ? Math.max(0, Math.round(restore.page)) : 0;
        const initPct = restore && !landAtEnd ? Math.max(0, Math.min(1, restore.scrollPct)) : 0;
        // 更新阅读进度（异步，不阻塞阅读）。
        // 换源后按比例恢复页号时新章节页数尚未测量，等排版完成由 persistProgress 写入最终页号，
        // 避免这里先写一个 0 与后面的正确页号产生竞态。
        if (!landAtEnd && restore?.pageRatio == null) {
          void api
            .updateReadingProgress(bookId, target, title, initPage, initPct)
            .then((updated) => {
              if (token !== requestTokenRef.current) return;
              setBook((prev) =>
                prev
                  ? {
                      ...prev,
                      currentChapterIdx: updated.currentChapterIdx,
                      currentChapterTitle: updated.currentChapterTitle,
                      currentPageIdx: updated.currentPageIdx,
                      currentScrollPct: updated.currentScrollPct,
                    }
                  : prev,
              );
              // 进度接口已经返回了本书的最新记录。缓存统计在打开设置时刷新。
              useAppStore.setState(state => {
                if (!state.books.some(entry => entry.id === bookId)) return state;
                return { books: [updated, ...state.books.filter(entry => entry.id !== bookId)] };
              });
            })
            .catch(() => {});
        }
      } catch (e) {
        if (token !== requestTokenRef.current) return;
        setCurrentIdx(target);
        setWaitingForPosition(false);
        setPageIdx(0);
        setContent(null);
        const loginMessage = loginRequiredMessage(e);
        const previewMessage = webPreviewMessage(e);
        setContentError(loginMessage ?? previewMessage ?? cleanError(e));
        setLoginRequired(Boolean(loginMessage));
        setWebPreview(Boolean(previewMessage));
        setFetchingChapter(false);
      }
    },
    [bookId, beginSourceLogin],
  );

  useEffect(() => {
    reloadAfterLoginRef.current = (idx) => {
      if (currentIdxRef.current === idx) void loadChapter(idx, true);
    };
  }, [loadChapter]);

  // 保持预读条件与章节切换独立，翻章时让后端复用正在下载的下一章。
  const [prefetch, setPrefetch] = useState<{ bookId: string; count: number } | null>(null);
  const prefetchCount = prefetchForMode(settings.engineMode, settings.prefetchChapters);
  useEffect(() => {
    if (!bookId || !visible || !settingsLoaded || !prefetchCount) {
      setPrefetch(null);
      return;
    }
    return watchPrefetchAvailability(
      document, window, (navigator as Navigator & { connection?: EventTarget }).connection,
      () => !document.hidden && navigator.onLine !== false &&
        (settings.prefetchWifiOnly === false || isWifiConnection()),
      (available) => {
        setPrefetch(available ? { bookId, count: prefetchCount } : null);
        if (!available) void api.stopPrefetch().catch(() => {});
      },
    );
  }, [bookId, visible, settingsLoaded, prefetchCount, settings.prefetchWifiOnly]);

  useEffect(() => {
    if (!prefetch || prefetch.bookId !== bookId || !visible || content?.bookId !== bookId || fetchingChapter) return;
    const nextIdx = content.idx + 1;
    if (nextIdx >= chapters.length) return;
    const token = requestTokenRef.current;
    let cancelled = false;
    void api.prefetchChapters(bookId, nextIdx, prefetch.count).then(next => {
      if (cancelled || token !== requestTokenRef.current || next?.bookId !== bookId || next.idx !== nextIdx) return;
      chapterWindow.current.set(nextIdx, next);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [prefetch, visible, bookId, content, fetchingChapter, chapters.length]);

  // ---------- 初始化 ----------
  useEffect(() => {
    if (!bookId) return;
    let cancelled = false;
    chapterWindow.current.clear();
    setBooted(false);
    setFatal(null);
    setContent(null);
    setContentError(null);
    setLoginRequired(false);
    setWebPreview(false);
    setFetchingChapter(false);
    setTocOpen(openTocParam === "1");

    void (async () => {
      try {
        let [b, chs] = await Promise.all([api.getBook(bookId), api.getChapters(bookId)]);
        if (cancelled) return;
        if (!chs.length) {
          const refreshed = await api.refreshBook(bookId);
          if (!refreshed.chapters.length) throw new Error("书源返回的目录为空，请稍后重试或更换书源。");
          b = refreshed.book;
          chs = refreshed.chapters;
          void useAppStore.getState().refreshBookshelf();
        }
        if (cancelled) return;
        bookRef.current = b;
        setBook(b);
        chaptersRef.current = chs;
        setChapters(chs);
        const paramNum = chapterParam !== null ? Number(chapterParam) : NaN;
        const saved = autoTtsParam && chapterParam === null ? loadListening(b, chs) : undefined;
        resumeMark.current = saved;
        const initial = saved?.index ?? (
          Number.isInteger(paramNum) && paramNum >= 0 && paramNum < chs.length
            ? paramNum
            : b.currentChapterIdx >= 0 && b.currentChapterIdx < chs.length
              ? b.currentChapterIdx
              : 0);
        setBooted(true);
        const sameAsSaved = initial === b.currentChapterIdx;
        const restore = sameAsSaved
          ? { page: b.currentPageIdx ?? 0, scrollPct: b.currentScrollPct ?? 0 }
          : null;
        void loadChapter(initial, false, false, restore);
      } catch (e) {
        if (cancelled) return;
        setFatal(cleanError(e));
        setBooted(true);
      }
    })();

    return () => {
      cancelled = true;
      requestTokenRef.current++;
      if (contentTopTimerRef.current) window.clearTimeout(contentTopTimerRef.current);
    };
  }, [bookId, chapterParam, openTocParam, loadChapter]);

  // 本地章节通常一瞬间就绪，只有较慢的请求显示加载提示。
  const opening = contentLoading || layoutPending;
  useEffect(() => {
    if (!opening) {
      setShowLoading(false);
      return;
    }
    const timer = window.setTimeout(() => setShowLoading(true), 320);
    return () => window.clearTimeout(timer);
  }, [opening, currentIdx, booted, fetchingChapter]);

  // ---------- 设置持久化（防抖） ----------
  const patchSettings = useLayoutPatch(setDemoId);

  // ---------- Android 状态栏（仅阅读页生效，离开时复位） ----------
  useLayoutEffect(() => {
    if (!visible) return;
    setStatusBarHidden(false);
    document.body.classList.add("reader-active");
    return () => document.body.classList.remove("reader-active");
  }, [visible]);

  // 状态栏透明，背景就是页面顶部留白区。阅读页可能随外观模式或所选纸色变浅/变深，
  // 必须把留白区刷成实际阅读桌面色，否则状态栏会是一条异色带、图标也看不见。
  useEffect(() => {
    if (!visible || !isAndroid()) return;
    const id = window.requestAnimationFrame(() => {
      const shell = viewportRef.current?.closest<HTMLElement>(".reader-shell");
      if (!shell) return;
      const desk = window.getComputedStyle(shell).getPropertyValue("--rd-paper").trim();
      if (desk) setStatusBarBackground(desk);
    });
    return () => window.cancelAnimationFrame(id);
  }, [readerThemeClass, visible]);

  useEffect(() => {
    if (!visible) return;
    return () => {
      // 退出阅读页必须恢复状态栏，否则书架等页面会一直缺状态栏
      setStatusBarHidden(false);
      if (isAndroid()) {
        const page = window
          .getComputedStyle(document.documentElement)
          .getPropertyValue("--ux-page")
          .trim();
        setStatusBarBackground(page || "#0F1012");
      }
    };
  }, [visible]);

  // ---------- 章节切换 ----------
  const goRelative = useCallback(
    (delta: number, continuous = false, motion?: TurnMotion) => {
      if (contentLoading) return;
      const list = chaptersRef.current;
      const target = currentIdxRef.current + delta;
      if (target < 0 || target >= list.length) return;
      setTocOpen(false);
      setSettingsOpen(false);
      void loadChapter(target, false, continuous && delta < 0, null, false, motion);
    },
    [contentLoading, loadChapter],
  );

  // 复用朗读会话时仍响应从书籍详情显式选择的新章节。
  useEffect(() => {
    if (!visible || lastEntry.current === entry.key || !booted) return;
    lastEntry.current = entry.key;
    const params = new URLSearchParams(entry.search);
    if (params.get("toc") === "1") setTocOpen(true);
    const idx = params.get("chapter");
    if (idx !== null && Number.isInteger(Number(idx))) void loadChapter(Number(idx));
    // 路由恢复可能仍带着旧的 tts 参数。暂停后只有明确的播放动作可继续。
  }, [visible, entry, booted, loadChapter]);

  const selectChapter = useCallback(
    (idx: number) => {
      setTocOpen(false);
      setSettingsOpen(false);
      if (idx === currentIdxRef.current && content && !contentError) return;
      void loadChapter(idx, false);
    },
    [content, contentError, loadChapter],
  );

  const reloadChapter = useCallback(
    (force = false) => {
      if (currentIdxRef.current < 0) return;
      void loadChapter(currentIdxRef.current, force, false, {
        page: pagedRef.current ? pageIdxRef.current : 0,
        scrollPct: pagedRef.current ? 0 : scrollProgressRef.current,
      });
    },
    [loadChapter],
  );

  const paragraphs = useMemo(() => content ? readingParagraphs(content) : [], [content]);

  const currentChapter = currentIdx >= 0 ? chapters[currentIdx] : undefined;
  const chapterLink = currentIdx >= 0 ? resolveChapterUrl(chapters[currentIdx]?.url ?? "", book?.url) : "";
  const hasPrev = currentIdx > 0;
  const hasNext = currentIdx >= 0 && currentIdx < chapters.length - 1;

  const copyChapterUrl = async () => {
    setMoreOpen(false);
    if (!chapterLink) {
      toast.info("暂无可复制的链接", "当前章节还没有加载章节地址");
      return;
    }
    try {
      await copyText(chapterLink);
      toast.success("已复制本章链接", chapterLink);
    } catch {
      toast.error("复制失败", "请手动长按选择文字");
    }
  };

  const downloadFollowing = async () => {
    if (!bookId || currentIdx < 0) return;
    try {
      // 区间从当前章开始，但后端只会下载其中还没缓存的章节。
      observeCacheJob(await api.startBulkCache(bookId, currentIdx, null));
      // 进度只在底部动作条里，且默认隐藏，必须告诉用户怎么找回来。
      notifyBackgroundTaskStarted("已加入后台缓存队列");
    } catch (e) {
      const message = cleanError(e);
      if (message.includes("都已缓存")) toast.info("无需缓存", message);
      else toast.error("下载失败", message);
    }
  };

  // ---------- 分页排版 ----------
  const paged = settings.pageTurn !== "scroll";
  const isLandscape = size.w > size.h * 1.08;
  const spreadWanted =
    settings.dualPage === "spread" ||
    (settings.dualPage === "auto" && size.w >= BOOK_EDGE_SPREAD_MIN_WIDTH && isLandscape);
  const spread = paged && spreadWanted;
  const colsPerView = spread ? 2 : 1;
  const edgeW = paged && settings.bookEdges ? BOOK_EDGE_WIDTH : 0;
  const { pageMarginTop, pageMarginBottom, pageMarginLeft, pageMarginRight } = settings;
  const usableW = Math.max(1, size.w - edgeW * 2 - pageMarginLeft - pageMarginRight);
  const columnGap = spread ? BOOK_EDGE_SPREAD_GUTTER : 44;
  const availableColumn = spread ? (usableW - columnGap) / 2 : usableW;
  const pageWidthMatters = availableColumn > PAGE_WIDTH_MIN;
  const widthLimit = settings.pageWidth >= FULL_WIDTH ? Infinity : settings.pageWidth;
  const singleW = Math.max(1, Math.min(availableColumn, widthLimit));
  const contentW = spread ? singleW * 2 + columnGap : singleW;
  const stride = singleW + columnGap;
  const pageH = Math.max(1, size.h - pageMarginTop - pageMarginBottom);
  const offsetLeft = edgeW + pageMarginLeft + (usableW - contentW) / 2;
  const viewCount = Math.max(1, Math.ceil(pageCount / colsPerView));
  const viewIdx = Math.floor(pageIdx / colsPerView);
  const pageLabel =
    colsPerView === 2
      ? `第 ${Math.min(pageIdx + 1, pageCount)}–${Math.min(pageIdx + 2, pageCount)} / ${pageCount} 页`
      : `本章第 ${pageIdx + 1} / ${pageCount} 页`;
  const paperTextureClass = `paper-tex-${settings.paperTexture}`;
  const readerArticleVars = {
    ["--reader-line-height" as string]: String(settings.lineHeight),
    ["--reader-paragraph-gap" as string]: String(settings.paragraphGap),
    ["--reader-indent" as string]: settings.paragraphIndent ? "2em" : "0em",
    ["--reader-text-align" as string]: settings.textAlign,
  } as React.CSSProperties;
  const typographyStyle: React.CSSProperties = {
    fontFamily: fontFamilyCss ?? undefined,
    fontSize: `${settings.fontSize}px`,
    // 固定基础字重，避免浏览器在 500/600 处跳档；粗细由同色字形叠加。
    fontWeight: FONT_WEIGHT_MIN,
    textShadow: fontWeightShadow(settings.fontWeight, settings.fontSize),
    lineHeight: settings.lineHeight,
    letterSpacing: `${settings.letterSpacing}em`,
    textAlign: settings.textAlign,
  };

  useLayoutEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const sync = () => {
      const w = el.clientWidth, h = el.clientHeight;
      setSize(prev => prev.w === w && prev.h === h ? prev : { w, h });
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, [booted]);

  // 滚动与分页互切时，在重新测量之前交给已有的进度恢复逻辑。
  // 滚动使用实时位置，不能取隐藏工具栏上一次渲染时的百分比。
  const previousPaged = useRef(paged);
  const pagedFractionRef = useRef(0);
  useLayoutEffect(() => {
    if (previousPaged.current !== paged && content && !contentLoading && !waitingForPosition) {
      restoreProgressRef.current = paged
        ? { page: 0, scrollPct: 0, pageRatio: scrollProgressRef.current }
        : { page: 0, scrollPct: pagedFractionRef.current };
    }
    previousPaged.current = paged;
    if (paged) pagedFractionRef.current = viewCount > 1 ? viewIdx / (viewCount - 1) : 0;
  }, [paged, viewIdx, viewCount, content, contentLoading, waitingForPosition]);

  // 在浏览器首次绘制正文前完成页数测量与进度恢复。
  useLayoutEffect(() => {
    // 翻页只平移整层，同一句的页码可复用到下次排版。
    measuredCue.current = null;
    if (!paged) {
      setPageCount(1);
      return;
    }
    // 加载中/没有正文时不能排版测量：否则会按加载占位算出 1 页，把「落在上一章末尾」的标记提前消耗掉
    if (contentLoading || !content) return;
    const el = pagerRef.current;
    if (!el) return;
    let cancelled = false;
    const measure = () => {
      if (cancelled) return;
      const total = el.scrollWidth;
      if (total <= 0) return;
      const n = Math.max(1, Math.round((total + columnGap) / stride));
      setPageCount(n);
      const maxStart = Math.max(0, (Math.ceil(n / colsPerView) - 1) * colsPerView);
      if (landAtEndRef.current) {
        // 从下一章切回上一章：直接停到最后一屏（双栏时是最后一屏的起始列）
        landAtEndRef.current = false;
        setWaitingForPosition(false);
        setPageIdx(maxStart);
        pageIdxRef.current = maxStart;
        persistProgress(maxStart, 0);
        window.setTimeout(() => {
          if (!cancelled) progressReadyRef.current = true;
        }, 0);
        return;
      }
      const rect = anchorRect();
      if (rect) {
        const aligned = Math.min(maxStart, cuePage(rect.left - el.getBoundingClientRect().left, stride, colsPerView));
        restoreProgressRef.current = null;
        pageIdxRef.current = aligned;
        setPageIdx(aligned);
        return;
      }
      const restore = restoreProgressRef.current;
      if (restore) {
        // 重新打开书：回到上次读到的页（排版变化时按新页数夹取并落到整屏起始列）
        restoreProgressRef.current = null;
        const requested = restore.pageRatio != null
          ? Math.round(restore.pageRatio * Math.max(0, n - 1))
          : Math.round(restore.page);
        const clamped = Math.max(0, Math.min(requested, n - 1));
        const aligned = Math.min(maxStart, clamped - (clamped % colsPerView));
        setWaitingForPosition(false);
        setPageIdx(aligned);
        pageIdxRef.current = aligned;
        persistProgress(aligned, 0);
        window.setTimeout(() => {
          if (!cancelled) progressReadyRef.current = true;
        }, 0);
        return;
      }
      setPageIdx((p) => {
        const clamped = Math.max(0, Math.min(p, n - 1));
        return Math.min(maxStart, clamped - (clamped % colsPerView));
      });
      window.setTimeout(() => {
        if (!cancelled) progressReadyRef.current = true;
      }, 0);
    };
    // 自定义字体已由 useReadingFont 确认就绪，无需等待其他 UI 字体。
    measure();
    return () => { cancelled = true; };
  }, [
    paged,
    contentLoading,
    content,
    paragraphs,
    settings.fontSize,
    settings.lineHeight,
    settings.paragraphGap,
    settings.fontWeight,
    settings.letterSpacing,
    settings.paragraphIndent,
    settings.textAlign,
    fontFamilyCss,
    contentW,
    singleW,
    columnGap,
    stride,
    pageH,
    colsPerView,
    anchorRect,
    persistProgress,
  ]);

  // 工具栏与排版预览也只露出整行，切换面板不改变阅读进度。
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (paged || !el || !visible) return;
    const above = barsVisible ? topBar.current : null;
    const below = settingsOpen ? panel : barsVisible ? bottomBar.current : null;
    const update = () => {
      covered.current = {
        top: Math.max(0, (above?.offsetHeight ?? 0) - (viewportRef.current?.offsetTop ?? 0) - pageMarginTop),
        bottom: Math.max(0, (below?.offsetHeight ?? 0) - pageMarginBottom),
      };
      clipScrollLines(el, el.scrollTop, el.clientHeight);
    };
    update();
    const observer = new ResizeObserver(update);
    if (above) observer.observe(above);
    if (below) observer.observe(below);
    return () => observer.disconnect();
  }, [paged, visible, barsVisible, settingsOpen, panel, pageMarginTop, pageMarginBottom, clipScrollLines]);

  // 先建立滚动范围，再恢复进度。正文在 sticky 视口内，不参与外层滚动高度计算。
  useLayoutEffect(() => {
    const el = scrollRef.current, article = pagerRef.current, space = scrollSpace.current;
    if (paged || !visible || !el || !article || !space) return;
    const body = articleRef.current;
    const measure = () => {
      const height = el.clientHeight;
      scrollLines.current = measureReaderLines(article, body);
      const extra = Math.max(0, Math.ceil(article.getBoundingClientRect().height) - height);
      space.style.height = extra + "px";
      clipScrollLines(el, Math.min(extra, el.scrollTop), height);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    observer.observe(article);
    return () => {
      observer.disconnect();
      if (body) body.style.lineHeight = "";
      scrollLines.current = [];
      article.style.transform = "";
      el.style.clipPath = "";
    };
  }, [paged, visible, content, layoutPending, fontFamilyCss, settings, clipScrollLines]);

  // 滚动模式：恢复上次滚动位置 / 从下一章切回上一章时落到上一章底部
  useLayoutEffect(() => {
    if (paged || contentLoading || !content) return;
    const el = scrollRef.current;
    if (!el) return;
    const landAtEnd = landAtEndRef.current;
    const restore = restoreProgressRef.current;
    if (!landAtEnd && !restore) {
      el.scrollTop = 0;
      clipScrollLines(el, 0, el.clientHeight);
      progressReadyRef.current = true;
      return;
    }
    landAtEndRef.current = false;
    restoreProgressRef.current = null;
    const targetPct = landAtEnd ? 1 : Math.max(0, Math.min(1, restore?.scrollPct ?? 0));
    const max = Math.max(0, el.scrollHeight - el.clientHeight);
    el.scrollTop = targetPct * max;
    clipScrollLines(el, el.scrollTop, el.clientHeight);
    setWaitingForPosition(false);
    setScrollProgress(targetPct);
    scrollProgressRef.current = targetPct;
    progressReadyRef.current = true;
    persistProgress(0, targetPct);
  }, [paged, contentLoading, content, persistProgress, clipScrollLines]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    const article = pagerRef.current;
    if (paged || !visible || !el || !article || !content || layoutPending) return;
    const rect = anchorRect();
    if (rect) {
      el.scrollTop += rect.top - el.getBoundingClientRect().top - 2;
      clipScrollLines(el, el.scrollTop, el.clientHeight);
    }
  }, [paged, visible, content, layoutPending, fontFamilyCss, settings, clipScrollLines, anchorRect]);

  // 分页模式：页码变化后防抖写回（排版恢复期间跳过，恢复/落尾由 measure 显式写入）
  useEffect(() => {
    if (!paged || !bookId || contentLoading || !content) return;
    if (!progressReadyRef.current) return;
    if (progressTimerRef.current) window.clearTimeout(progressTimerRef.current);
    const idx = currentIdxRef.current;
    const title = currentTitleRef.current;
    const page = pageIdx;
    progressTimerRef.current = window.setTimeout(() => {
      progressTimerRef.current = null;
      void api.updateReadingProgress(bookId, idx, title, page, 0).catch(() => {});
    }, 400);
    return () => {
      if (progressTimerRef.current) {
        window.clearTimeout(progressTimerRef.current);
        progressTimerRef.current = null;
      }
    };
  }, [paged, contentLoading, content, pageIdx, bookId]);

  // 离开阅读页 / 切到后台时立即落盘最新页进度，避免防抖窗口内退出丢失
  useEffect(() => {
    const flush = () => {
      if (!bookId || !progressReadyRef.current) return;
      const idx = currentIdxRef.current;
      if (idx < 0) return;
      const page = pagedRef.current ? pageIdxRef.current : 0;
      const pct = pagedRef.current ? 0 : scrollProgressRef.current;
      const title = currentTitleRef.current;
      void api.updateReadingProgress(bookId, idx, title, page, pct).catch(() => {});
    };
    const onVis = () => {
      if (document.visibilityState === "hidden") flush();
    };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onVis);
      if (progressTimerRef.current) {
        window.clearTimeout(progressTimerRef.current);
        progressTimerRef.current = null;
      }
      flush();
    };
  }, [bookId]);

  // 单屏短章也可以与相邻章衔接。
  const turnMode = visible && (settings.pageTurn === "slide" || settings.pageTurn === "curl")
    ? settings.pageTurn : "none";
  const curlStyle = turnMode === "curl" ? JSON.stringify([typographyStyle, readerArticleVars]) : "";
  useLayoutEffect(() => {
    activeSheet.current = content && turnMode !== "none" && !layoutPending && !waitingForPosition
      ? { content, paragraphs } : null;
  }, [content, paragraphs, turnMode, layoutPending, waitingForPosition]);

  useLayoutEffect(() => {
    const layer = stripRef.current;
    const article = pagerRef.current;
    if (!layer || !article || !paged || !content || layoutPending || waitingForPosition) return;
    const strip = new PageStrip(layer, article, stride * colsPerView, turnMode, pageIdxRef.current * stride, {
      pageWidth: singleW,
      height: pageH,
      gap: columnGap,
      cols: spread ? 2 : 1,
    });
    pageStrip.current = strip;
    return () => {
      strip.destroy();
      pageStrip.current = null;
    };
  }, [content, paged, layoutPending, waitingForPosition, stride, colsPerView, pageH, turnMode, singleW, columnGap, spread, curlStyle]);

  useLayoutEffect(() => {
    // 恢复进度、拖进度条和朗读定位也会改变页码。已启动的手动翻页在 moveTo 内去重。
    if (pageIdx === pageIdxRef.current) pageStrip.current?.moveTo(pageIdx * stride, settingsOpen ? 0 : undefined);
  }, [pageIdx, stride, settingsOpen]);

  useLayoutEffect(() => {
    if (!leaving) return;
    const from = leavingHost.current;
    const to = incomingHost.current;
    if (!from || !to || !content || leaving.destination !== content || turnMode === "none" || document.hidden) {
      setLeaving(null);
      return;
    }
    // 旧 PageStrip 已卸载。保留末屏的绝对位置，反向翻章则等待上章末屏定位。
    const oldLayer = from.firstElementChild as HTMLElement;
    oldLayer.style.transform = `translate3d(${-leaving.page * stride}px, 0, 0)`;
    if (waitingForPosition || layoutPending) return;
    requestPageRefresh();
    const distance = Math.sign(content.idx - leaving.content.idx) * stride * colsPerView;
    if (turnMode === "curl") {
      if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
        setLeaving(null);
        return;
      }
      const forward = distance > 0;
      const fold = new PaperFold(forward ? from : to, contentW, pageH);
      const animation = fold.play(forward ? 0 : 1, forward ? 1 : 0, SLIDE_TURN_MS);
      chapterAnimation.current = animation;
      animation.onfinish = () => setLeaving(prev => prev === leaving ? null : prev);
      return () => {
        chapterAnimation.current = null;
        fold.destroy();
      };
    }
    const at = (x: number) => ({ transform: `translate3d(${x}px, 0, 0)` });
    const { points, duration, easing } = slideMotion(-distance, leaving.motion);
    const timing = { duration, easing, fill: "both" } as const;
    const outgoing = from.animate(points.map(p => at(-distance * p)), timing);
    const incoming = to.animate(points.map(p => at(distance * (1 - p))), timing);
    chapterAnimation.current = incoming;
    incoming.onfinish = () => setLeaving(prev => prev === leaving ? null : prev);
    return () => {
      chapterAnimation.current = null;
      incoming.onfinish = null;
      incoming.cancel();
      outgoing.cancel();
    };
  }, [leaving, content, turnMode, waitingForPosition, layoutPending, stride, colsPerView, contentW, pageH]);

  // 切换模式前先撤掉演示位移，避免滚动预览的清理覆盖新分页的定位。
  useLayoutEffect(() => {
    if (!settingsOpen && demoId) setDemoId(0);
    if (!settingsOpen || !demoId || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    let stop: (() => void) | undefined;
    const frame = requestAnimationFrame(() => {
      if (paged) {
        const dir = pageIdxRef.current + colsPerView >= pageCount && pageIdxRef.current > 0 ? -1 : 1;
        stop = pageStrip.current?.preview(dir);
        return;
      }
      const el = scrollRef.current, article = pagerRef.current;
      if (!el || !article) return;
      const y = el.scrollTop, h = el.clientHeight, max = el.scrollHeight - h;
      const travel = Math.min(96, Math.max(max - y, y)) * (max - y >= y ? 1 : -1);
      const start = performance.now();
      let raf = 0;
      const tick = (now: number) => {
        const t = Math.min(1, (now - start) / 760);
        const delta = travel * Math.sin(Math.PI * t) ** 2;
        clipScrollLines(el, y + delta, h);
        if (t < 1) raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);
      stop = () => {
        cancelAnimationFrame(raf);
        if (!pagedRef.current) clipScrollLines(el, el.scrollTop, el.clientHeight);
      };
    });
    return () => { cancelAnimationFrame(frame); stop?.(); };
  }, [demoId, settingsOpen, paged, clipScrollLines]);

  const turnPage = useCallback(
    (dir: number, motion?: TurnMotion) => {
      if (contentLoading) return;
      if (!paged) return;
      if (chapterAnimation.current) setLeaving(null);
      const next = pageIdxRef.current + dir * colsPerView;
      if (next < 0) {
        if (hasPrev) goRelative(-1, true, motion);
        return;
      }
      if (next >= pageCount) {
        if (hasNext) goRelative(1, false, motion);
        else toast.info("已读完全部章节");
        return;
      }
      if (ttsOn) followingRef.current = false;
      // 在输入事件内直接启动合成动画，不等 React 更新菜单、进度和朗读状态。
      if (motion === KEY_TURN_MS && turnMode !== "none") requestPageRefresh();
      pageIdxRef.current = next;
      pageStrip.current?.moveTo(next * stride, motion);
      const commit = () => {
        if (pageIdxRef.current !== next) return;
        if (ttsOn) showFollowing(followingRef.current);
        setPageIdx(next);
      };
      if (pageStrip.current) pageStrip.current.commitPage(commit);
      else commit();
    },
    [contentLoading, paged, pageCount, colsPerView, stride, hasPrev, hasNext, goRelative, ttsOn, turnMode],
  );

  // 滚动模式下「翻一页」= 平滑滚动一屏；已到本章底部/顶部则接上一章/下一章
  const scrollPage = useCallback(
    (dir: number) => {
      const el = scrollRef.current;
      if (!el) return;
      const step = Math.max(160, Math.round(el.clientHeight * 0.86));
      if (dir > 0) {
        const max = el.scrollHeight - el.clientHeight;
        const remain = max - el.scrollTop;
        if (remain <= 12) {
          if (hasNext) goRelative(1);
          else toast.info("已读完全部章节");
          return;
        }
        detach();
        requestPageRefresh();
        el.scrollBy({ top: Math.min(step, remain), behavior: "smooth" });
      } else {
        if (el.scrollTop <= 12) {
          if (hasPrev) goRelative(-1, true);
          return;
        }
        detach();
        requestPageRefresh();
        el.scrollBy({ top: -Math.min(step, el.scrollTop), behavior: "smooth" });
      }
    },
    [hasNext, hasPrev, goRelative, ttsOn],
  );

  // 统一的「前进/后退一页」入口：分页模式翻页，滚动模式滚动一屏
  const advancePage = useCallback(
    (dir: number, motion?: TurnMotion) => {
      if (paged) turnPage(dir, motion);
      else scrollPage(dir);
    },
    [paged, turnPage, scrollPage],
  );

  // 换章期间旧页仍然可见，只接收一次最近的滑动，避免慢请求完成后意外跳页。
  useEffect(()=>{
    if (contentLoading || waitingForPosition) return;
    const intent=pendingSwipe.current;
    if (!intent) return;
    if (!visible || !paged || !content || contentError || intent.token!==requestTokenRef.current) {
      pendingSwipe.current=null;
      return;
    }
    // 新章测量更新页数后再执行；若先收到新手势则取消旧请求。
    const frame=requestAnimationFrame(()=>{
      if (pendingSwipe.current!==intent) return;
      pendingSwipe.current=null;
      if (intent.token===requestTokenRef.current && performance.now()-intent.at<=700) advancePage(intent.dir, intent.motion);
    });
    return ()=>cancelAnimationFrame(frame);
  },[contentLoading,waitingForPosition,visible,paged,content,contentError,advancePage]);

  const chapterPct = paged
    ? viewCount > 1
      ? Math.round((viewIdx / (viewCount - 1)) * 100)
      : 100
    : Math.round(scrollProgress * 100);

  const seekChapter = (pct: number) => {
    const clamped = Math.max(0, Math.min(100, pct));
    if (paged) {
      const views = Math.max(1, Math.ceil(pageCount / colsPerView));
      const targetView = views > 1 ? Math.round((clamped / 100) * (views - 1)) : 0;
      if (targetView * colsPerView !== pageIdx) detach();
      setPageIdx(targetView * colsPerView);
      return;
    }
    const el = scrollRef.current;
    if (!el) return;
    const max = el.scrollHeight - el.clientHeight;
    detach();
    el.scrollTop = (clamped / 100) * Math.max(0, max);
  };

  // ---------- 朗读：分段 → 合成 → 播放 → 对齐翻页 ----------
  const pageItems = useMemo(() => buildSpeakItems(paragraphs), [paragraphs]);
  const openingCue = useRef<{ item: SpeakItem; offset: number } | null>(null);
  const items = track?.items ?? pageItems;
  const audioIdx = track?.chapter ?? currentIdx;
  const audioChapter = chapters[audioIdx];
  const audioHasNext = audioIdx >= 0 && audioIdx + 1 < chapters.length;
  const audioHasPrev = audioIdx > 0;
  const timeline = useMemo(() => listeningTimeline(items), [items]);
  const spokenChars = timeline.starts[sentence] ?? 0;
  const spokenPercent = timeline.total ? 100 * spokenChars / timeline.total : 0;
  const spoken = track?.items[sentence];
  const cue = audioIdx === currentIdx && spoken &&
    paragraphs[spoken.para]?.startsWith(spoken.text, spoken.offset ?? 0) ? spoken : undefined;
  // 多栏布局中同一段可跨多页。按字符位置二分查找当前页的起点。
  const firstVisible = useCallback(() => {
    const pager = pagerRef.current;
    const sc = scrollRef.current;
    if (!pager || !sc) return { fromPara: 0 };
    const edge = paged ? pager.getBoundingClientRect().left + pageIdx * stride - 2
      : sc.getBoundingClientRect().top + lineInsets(scrollLines.current, sc.scrollTop, sc.clientHeight).top + 2;
    const before = (r: DOMRect) => paged ? r.left < edge : r.bottom <= edge;
    const range = document.createRange();
    const rows = articleRef.current?.children;
    if (!rows) return { fromPara: 0 };
    // 段落按阅读顺序排列，跨栏时以最后一块矩形判断整段是否在当前页之前。
    let left = 0, right = rows.length;
    while (left < right) {
      const mid = (left + right) >> 1;
      const rects = rows[mid].getClientRects();
      if (rects.length && before(rects[rects.length - 1])) left = mid + 1;
      else right = mid;
    }
    for (let i = left; i < rows.length; i++) {
      const node = rows[i].firstChild;
      if (!node?.textContent) continue;
      let lo = 0;
      let hi = node.textContent.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        range.setStart(node, mid);
        range.setEnd(node, mid + 1);
        if (before(range.getBoundingClientRect())) lo = mid + 1;
        else hi = mid;
      }
      if (lo < node.textContent.length) return { fromPara: i, offset: lo };
    }
    return { fromPara: paragraphs.length };
  }, [paged, pageIdx, stride, paragraphs]);

  // 同一次调排版始终以打开面板时的首个可见字为准，防止来回换预设越调越往前。
  useLayoutEffect(() => {
    if (!settingsOpen || !content) {
      layoutAnchor.current = null;
    } else if (!contentLoading && !layoutPending && !waitingForPosition && layoutAnchor.current?.content !== content) {
      const atStart = paged ? pageIdxRef.current === 0 : !scrollRef.current?.scrollTop;
      layoutAnchor.current = { content, ...(atStart ? { fromPara: 0 } : firstVisible()) };
    }
  }, [settingsOpen, content, contentLoading, layoutPending, waitingForPosition, paged, firstVisible]);

  const locateCue = useCallback((i: number, offset: number, reveal: boolean) => {
    const cached = measuredCue.current;
    if (paged && cached?.para === i && cached.offset === offset) {
      return alignCuePage(cached.page);
    }
    const node = articleRef.current?.children.item(i)?.firstChild;
    const pager = pagerRef.current;
    const sc = scrollRef.current;
    if (!node?.textContent || !pager || !sc || offset >= node.textContent.length) return;
    const range = document.createRange();
    range.setStart(node, offset);
    range.setEnd(node, offset + 1);
    const r = range.getBoundingClientRect();
    if (paged) {
      const target = cuePage(r.left - pager.getBoundingClientRect().left, stride, colsPerView);
      measuredCue.current = { para: i, offset, page: target };
      return alignCuePage(target);
    }
    const view = sc.getBoundingClientRect();
    const inset = lineInsets(scrollLines.current, sc.scrollTop, sc.clientHeight);
    const inView = r.top >= view.top + inset.top && r.bottom <= view.bottom - inset.bottom;
    if (reveal && !inView) {
      requestPageRefresh();
      sc.scrollBy({ top: r.top - view.top - 12, behavior: "smooth" });
    }
    return inView;

    function alignCuePage(target: number) {
      if (reveal && target !== pageIdxRef.current) {
        if (turnMode !== "none" && Math.abs(target - pageIdxRef.current) === colsPerView) requestPageRefresh();
        pageIdxRef.current = target;
        const strip = pageStrip.current;
        strip?.moveTo(target * stride);
        if (strip) strip.commitPage(() => {
          if (pageIdxRef.current === target) setPageIdx(target);
        });
        else setPageIdx(target);
      }
      return target === pageIdxRef.current;
    }
  }, [paged, stride, colsPerView, turnMode]);

  const ensurePlayer = useCallback((cfg: TtsConfig) => {
    let p = playerRef.current;
    // 已有播放器但朗读方式换了（比如本地 Hojo ↔ Android 系统 TTS）：接口不同，必须重建
    if (p && (cfg.provider === "system") !== p.isSystem) {
      p.stop();
      playerRef.current = null;
      p = null;
    }
    if (!p) {
      p = createTtsPlayer(cfg);
      p.isPageTurning = isPageTurning;
      p.onIndex = (_item, index) => onSentence.current(index);
      p.onState = (s) => {
        if (s === "playing" || s === "paused" || s === "idle") setStartingModel(false);
        window.clearTimeout(bufferingTimer.current);
        // 已预取的短句会立即开始播放，避免每句都切换一次加载动画。
        if (s === "buffering" && lastPhase.current === "playing") {
          bufferingTimer.current = window.setTimeout(() => {
            lastPhase.current = "buffering";
            setTtsPhase("buffering");
          }, 150);
        } else {
          lastPhase.current = s;
          setTtsPhase(s);
        }
      };
      p.onError = (msg) => {
        toast.error("朗读中断", msg);
        updateTrack(null);
        setTtsPhase("idle");
      };
      p.onEnd = () => finishedChapter.current();
      // 本章快读完时提前合成下一章开头，翻过去能立刻出声
      p.onNearEnd = () => warmNextChapterRef.current?.();
      playerRef.current = p;
    } else {
      p.setConfig(cfg);
    }
    return p;
  }, [updateTrack, isPageTurning]);

  const startSpeak = useCallback(
    (requested?: number | { fromPara: number; offset: number }, paused = false, source?: SpeechSource, applied?: TtsConfig) => {
      const config = applied ?? readerTtsConfig(useAppStore.getState().settings, trackRef.current?.config);
      // 没有可用引擎（桌面端默认的系统 TTS 不可用）时先弹出朗读设置
      if (config.provider === "system" && !systemTtsAvailable()) {
        setTtsSetupOpen(true);
        return;
      }
      if (!source && (!content || contentLoading || waitingForPosition)) return;
      const selected = { ...(source ?? { chapter: currentIdx, content: content!, items: pageItems }), config };
      const page = typeof requested === "number" ? null : requested ?? firstVisible();
      const { items, index } = page
        ? startAtPage(selected.items, sentenceAt(selected.items, page.fromPara, page.offset), page.fromPara, page.offset)
        : { items: selected.items, index: typeof requested === "number" ? requested : 0 };
      selected.items = items;
      speechRequest.current++;
      setSwitchingSpeech(false);
      if (!source) setFollowing(true);
      if (!items[index]) {
        playerRef.current?.stop();
        updateTrack(null);
        setSpeakPara(-1);
        toast.info("当前页之后没有可朗读的正文");
        return;
      }
      if (trackRef.current?.chapter !== selected.chapter) {
        warmChapterRef.current = null;
        warmContent.current = null;
      }
      const changedEngine = trackRef.current?.config.provider !== config.provider;
      // 可以读页首前的半句，但跟读视图留在当前页。
      openingCue.current = page?.offset != null && items[index].para === page.fromPara && (items[index].offset ?? 0) < page.offset
        ? { item: items[index], offset: page.offset } : null;
      updateTrack(selected);
      pauseAfterLoad.current = false;
      // 起播时上下工具条自动回位，只显示悬浮球完整形态
      setBarsVisible(false);
      setMoreOpen(false);
      const next = ensurePlayer(config);
      if (currentPlayer && currentPlayer !== next) currentPlayer.stop();
      currentPlayer = next;
      setSentence(index);
      setSpeakPara(items[index].para);
      next.start(items, index, paused);
      setStartingModel(!paused && (!source || changedEngine) && config.provider.startsWith("hojo"));
      if (paused) onSentence.current(index);
    },
    [pageItems, firstVisible, ensurePlayer, currentIdx, content, contentLoading, waitingForPosition, setFollowing, updateTrack],
  );

  // 设置页和阅读面板共用同一入口。换引擎由明确的播放动作接管。
  useEffect(() => {
    const current = trackRef.current;
    if (!current) return;
    const provider = current.config.provider;
    const config = readerTtsConfig(provider === settings.ttsProvider ? settings : {
      ...settings, ttsProvider: provider, ttsVoice: settings.ttsVoices?.[provider] ?? current.config.voice,
    });
    if (JSON.stringify(current.config) === JSON.stringify(config)) return;
    playerRef.current?.setConfig(config);
    updateTrack({ ...current, config });
  }, [settings, updateTrack]);

  const stopSpeak = useCallback(() => {
    speechRequest.current++;
    setSwitchingSpeech(false);
    setTimer(null);
    setFollowing(true);
    setPicking(false);
    setControls(false);
    playerRef.current?.stop();
    if (currentPlayer === playerRef.current) currentPlayer = null;
    pauseAfterLoad.current = false;
    updateTrack(null);
    warmContent.current = null;
    warmChapterRef.current = null;
    setTtsPhase("idle");
    setSpeakPara(-1);
  }, [updateTrack]);

  const switchSource = async (item: SearchItem, result: SourcePreview, idx: number) => {
    if (!bookId) return;
    const currentBook = bookRef.current;
    if (!currentBook) return;
    // 换源前记录当前章节内的阅读进度：分页模式记页比例，滚动模式记滚动百分比。
    const oldMaxStart = Math.max(0, (Math.ceil(pageCount / colsPerView) - 1) * colsPerView);
    const oldPageRatio = oldMaxStart > 0 ? Math.max(0, Math.min(1, pageIdxRef.current / oldMaxStart)) : 0;
    const oldScrollPct = Math.max(0, Math.min(1, scrollProgressRef.current));
    rememberSwitchCandidate(bookId, item);
    remapBookmarksForSwitch(
      bookId,
      currentBook.sourceId,
      readBookmarks().filter((mark) => mark.bookId === bookId),
      item,
      result,
    );
    stopSpeak();
    setSourceSwitchOpen(false);
    setBarsVisible(false);
    try {
      const [nextBook, nextChapters] = await Promise.all([api.getBook(bookId), api.getChapters(bookId)]);
      if (!nextChapters.length) throw new Error("新书源目录为空");
      const target = Math.max(0, Math.min(idx, nextChapters.length - 1));
      const mismatched = result.name !== currentBook.name
        || (!!currentBook.author && !!result.author && result.author !== currentBook.author);
      const lastIdx = Math.max(0, result.titles.length - 1);
      let restore: { page: number; scrollPct: number; pageRatio?: number } | null = null;
      if (result.previous === target) {
        // 这个书源以前读过：沿用后端恢复的该源专属位置。
        restore = { page: nextBook.currentPageIdx ?? 0, scrollPct: nextBook.currentScrollPct ?? 0 };
      } else if (result.aligned === target || (mismatched && target === lastIdx)) {
        // 对应章节（或书名/作者不同直落末章）：保留原章节内的页比例 / 滚动百分比，不回到章节首页。
        restore = paged
          ? { page: 0, scrollPct: 0, pageRatio: oldPageRatio }
          : { page: 0, scrollPct: oldScrollPct };
      }
      chapterWindow.current.clear();
      bookRef.current = nextBook;
      setBook(nextBook);
      chaptersRef.current = nextChapters;
      setChapters(nextChapters);
      setContent(null);
      setContentError(null);
      setLoginRequired(false);
      setWebPreview(false);
      setCurrentIdx(target);
      currentIdxRef.current = target;
      toast.success("已切换到" + item.sourceName, result.titles[target] ?? nextChapters[target]?.title ?? "");
      await loadChapter(target, false, false, restore);
      await Promise.all([
        useAppStore.getState().refreshBookshelf(),
        useAppStore.getState().refreshOverview(),
      ]);
    } catch (e) {
      toast.error("切换书源后加载失败", cleanError(e));
    }
  };

  // 提前合成下一章开头（读到本章倒数第二段时触发一次），翻章时就不用再等
  const warmNextChapter = useCallback(() => {
    const timer = sleepRef.current;
    if (timer && "chapters" in timer && timer.chapters === 1) return;
    if (!bookId) return;
    if (!trackRef.current) return;
    const nextIdx = trackRef.current.chapter + 1;
    if (nextIdx >= chaptersRef.current.length) return;
    if (warmChapterRef.current === nextIdx) return;
    const p = playerRef.current;
    if (!p) return;
    warmChapterRef.current = nextIdx;
    void (async () => {
      try {
        const res = chapterWindow.current.get(nextIdx) ?? await api.getChapterContent(bookId, nextIdx, false);
        const paras = readingParagraphs(res);
        if (warmChapterRef.current !== nextIdx) return;
        if (playerRef.current !== p || p.state === "idle" || p.state === "paused" || trackRef.current?.chapter !== nextIdx - 1) {
          warmChapterRef.current = null;
          return;
        }
        warmContent.current = res;
        if (Math.abs(currentIdxRef.current - nextIdx) <= 1) chapterWindow.current.set(nextIdx, res);
        const opening = openingText(paras, trackRef.current.config.provider);
        if (opening) await p.warm([opening]);
      } catch {
        // 预取失败就允许下次再试，不影响当前朗读
        if (warmChapterRef.current === nextIdx) warmChapterRef.current = null;
      }
    })();
  }, [bookId]);
  warmNextChapterRef.current = warmNextChapter;

  const toggleSpeak = useCallback(() => {
    if (switchingSpeech) {
      pauseAfterLoad.current = !pauseAfterLoad.current;
      setTtsPhase(pauseAfterLoad.current ? "paused" : "buffering");
      return;
    }
    if (!ttsOn || ttsPhase === "idle") {
      startSpeak();
      return;
    }
    if (ttsPhase === "paused") playerRef.current?.resume();
    else playerRef.current?.pause();
  }, [ttsOn, ttsPhase, startSpeak, switchingSpeech]);

  // 页码改变会重建 startSpeak，悬浮球无需跟着每次翻页重绘。
  const latestToggle = useRef(toggleSpeak);
  useLayoutEffect(() => { latestToggle.current = toggleSpeak; }, [toggleSpeak]);
  const toggleFromBall = useCallback(() => latestToggle.current(), []);
  const openBallControls = useCallback(() => { setBarsVisible(false); setControls(true); }, []);

  // 从书架「听书」/ 详情页进入（?tts=1）：正文就绪后自动开始朗读
  const autoTtsParam = searchParams.get("tts") === "1";
  const autoTtsFiredRef = useRef(false);
  useEffect(() => {
    if (waitingForPosition || !autoTtsParam || autoTtsFiredRef.current) return;
    if (!booted || contentLoading || !content || paragraphs.length === 0) return;
    autoTtsFiredRef.current = true;
    const mark = resumeMark.current;
    resumeMark.current = undefined;
    const index = mark && mark.index === currentIdx ? sentenceAt(pageItems, mark.para, mark.offset) : -1;
    startSpeak(mark && index >= 0 ? { fromPara: mark.para, offset: mark.offset } : undefined);
  }, [waitingForPosition, autoTtsParam, booted, contentLoading, content, paragraphs, startSpeak]);

  // 听书换章和阅读换章各自取消过期请求。等正文时仍可暂停、停止或自由翻页。
  const moveAudio = useCallback(async (delta: number) => {
    const source = trackRef.current;
    if (!source || !bookId) return;
    const target = source.chapter + delta;
    if (!chaptersRef.current[target]) return;
    const key = ++speechRequest.current;
    const player = playerRef.current;
    pauseAfterLoad.current = player?.state === "paused" || pauseAfterLoad.current;
    player?.stop();
    setSwitchingSpeech(true);
    setTtsPhase(pauseAfterLoad.current ? "paused" : "buffering");
    try {
      const cached = warmChapterRef.current === target ? warmContent.current : undefined;
      const res = cached ?? chapterWindow.current.get(target) ?? await api.getChapterContent(bookId, target, false);
      if (key !== speechRequest.current || currentPlayer !== player) return;
      const next = { chapter: target, content: res, items: buildSpeakItems(readingParagraphs(res)) };
      if (!next.items.length) throw new Error("本章没有可朗读的正文");
      startSpeak(0, pauseAfterLoad.current, next);
      if (followingRef.current && currentIdxRef.current !== target) void loadChapter(target, false, false, null, true);
    } catch (error) {
      if (key !== speechRequest.current) return;
      stopSpeak();
      toast.error("朗读换章失败", cleanError(error));
    }
  }, [bookId, loadChapter, startSpeak, stopSpeak]);

  const provider = track?.config.provider ?? "";
  const engineLabel = provider === "hojo40"
    ? "Hojo 40M"
    : provider === "hojo80"
      ? "Hojo 80M" : provider === "mimo" ? "MiMo 在线" : provider === "zonos3" ? "ZONOS3-Mini" : "系统朗读";

  const pendingSentence = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(pendingSentence.current), []);
  onSentence.current = index => {
    window.clearTimeout(pendingSentence.current);
    // 拖动期间只保留最新的句子，避免同步测量 DOM、写进度和重绘高亮。
    if (pagedRef.current && isPageTurning()) {
      const request = speechRequest.current;
      pendingSentence.current = window.setTimeout(() => {
        if (speechRequest.current === request) onSentence.current(index);
      }, 80);
      return;
    }
    const source = trackRef.current;
    const item = source?.items[index];
    const chapter = source && chaptersRef.current[source.chapter];
    if (!item || !book || !chapter) return;
    setSentence(index);
    setSpeakPara(item.para);
    saveListening(book, chapter, item);
  };

  const rejoin = useRef<() => void>(() => {});
  rejoin.current = () => {
    if (followingRef.current || !visible || picking || !cue || contentLoading || waitingForPosition) return;
    if (locateCue(cue.para, cue.offset ?? 0, false)) setFollowing(true);
  };
  const checkAfterScroll = useCallback(() => {
    window.clearTimeout(scrollSettled.current);
    scrollSettled.current = window.setTimeout(() => {
      scrollSettled.current = undefined;
      rejoin.current();
    }, 180);
  }, []);
  useLayoutEffect(() => {
    if (!visible || picking || !cue || contentLoading || waitingForPosition) return;
    const opening = openingCue.current;
    if (opening && opening.item !== cue) openingCue.current = null;
    if (followingRef.current) locateCue(cue.para, openingCue.current?.offset ?? cue.offset ?? 0, true);
    else if (paged) rejoin.current();
    else checkAfterScroll();
  }, [following, cue, visible, picking, contentLoading, waitingForPosition, locateCue, pageIdx, paged, checkAfterScroll, pageH]);

  // 保留正文节点和字符偏移，换页后再定位当前句。
  useLayoutEffect(() => {
    if (!visible || !settings.ttsHighlight || speakPara < 0 || !cue || contentLoading) return;
    if (waitingForPosition) return;
    const highlight = () => {
      const current = articleRef.current?.children.item(cue.para);
      const node = current?.firstChild;
      if (!node || (cue.offset ?? 0) + cue.text.length > (node.textContent?.length ?? 0)) return;
      const range = document.createRange();
      range.setStart(node, cue.offset ?? 0);
      range.setEnd(node, (cue.offset ?? 0) + cue.text.length);
      // Android WebView 在滑动整章多栏文字时，CSS Highlight 会拖慢新区域的绘制。
      if (turnMode === "slide" && sentenceBackground.current) {
        return paintSentenceBackground(sentenceBackground.current, range);
      }
      if (typeof Highlight === "undefined" || !CSS.highlights) {
        current.classList.add("tts-speaking");
        return () => current.classList.remove("tts-speaking");
      }
      CSS.highlights.set("boobox-sentence", new Highlight(range));
      return () => { CSS.highlights.delete("boobox-sentence"); };
    };
    const strip = pageStrip.current;
    if (!strip?.animation) return highlight();
    let clear: (() => void) | undefined;
    const cancel = strip.afterTurn(() => { clear = highlight(); });
    return () => {
      cancel();
      clear?.();
    };
  }, [visible, cue, speakPara, settings.ttsHighlight, contentLoading, waitingForPosition, turnMode,
    pageH, singleW, columnGap, colsPerView, fontFamilyCss, settings.fontSize, settings.lineHeight,
    settings.paragraphGap, settings.paragraphIndent, settings.letterSpacing, settings.textAlign]);

  finishedChapter.current = () => {
    const timer = sleepRef.current;
    const next = afterChapter(timer);
    if (next !== timer) setTimer(next);
    const stopHere = timer && ("chapters" in timer ? !next : timer.until <= Date.now());
    if (!audioHasNext || stopHere) {
      if (book) {
        if (audioHasNext) saveListening(book, chapters[audioIdx + 1], { text: "", para: 0 });
        else clearListening(book.id);
      }
      stopSpeak();
      toast.info(stopHere ? "已按定时停止朗读" : "已读完最后一章");
    } else void moveAudio(1);
  };
  const jump = (index: number, paused = ttsPhase === "paused") => {
    if (!track || !track.items[index] || switchingSpeech) return;
    startSpeak(index, paused, track);
  };
  const returnToSpeech = () => {
    setControls(false);
    setFollowing(true);
    if (!visible) navigate("/read/" + bookId, readerFrom(hostPathname));
    if (track && (track.chapter !== currentIdx || !cue || fetchingChapter))
      void loadChapter(track.chapter, false, false, null, true);
    else if (cue && visible) locateCue(cue.para, cue.offset ?? 0, true);
  };
  useEffect(() => {
    if (ttsOn) return;
    setSpeakPara(-1);
    setControls(false);
    setPicking(false);
    setFollowing(true);
    setTimer(null);
  }, [ttsOn]);
  useEffect(() => {
    if (!picking) return;
    return registerBackInterceptor(() => { setPicking(false); return true; });
  }, [picking]);
  useEffect(() => {
    if (!ttsOn || !timer || !("until" in timer)) return;
    let id: number;
    const expire = () => {
      if (sleepRef.current !== timer) return;
      clearTimeout(id);
      const remaining = timer.until - Date.now();
      if (remaining > 0) {
        id = window.setTimeout(expire, remaining);
        return;
      }
      stopSpeak();
      toast.info("已按定时停止朗读");
    };
    expire();
    document.addEventListener("visibilitychange", expire);
    return () => { clearTimeout(id); document.removeEventListener("visibilitychange", expire); };
  }, [ttsOn, timer, stopSpeak]);

  // 暂停仍保留媒体会话，CPU 锁由原生播放状态单独控制。
  const keepAlive = ttsOn && (settings.ttsKeepAlive ?? true);
  useEffect(() => {
    if (!keepAlive || !isAndroid()) return;
    if (++keepAliveUsers === 1) setTtsKeepAlive(true);
    return () => {
      if (--keepAliveUsers === 0) setTtsKeepAlive(false);
    };
  }, [keepAlive]);
  useEffect(() => {
    if (keepAlive && book && audioChapter)
      publishListening(book.name, audioChapter.title, ttsPhase !== "paused", audioHasPrev, audioHasNext, provider === "system");
  }, [keepAlive, book?.name, audioChapter, ttsPhase, audioHasPrev, audioHasNext, provider]);
  useEffect(() => {
    if (!ttsOn) return;
    const command = (event: Event) => {
      const p = playerRef.current;
      if (!p || p !== currentPlayer) return;
      const action = (event as CustomEvent<string>).detail;
      if (action === "stop") return stopSpeak();
      if (action === "previous" || action === "next") return void moveAudio(action === "next" ? 1 : -1);
      if (action !== "play" && action !== "pause") return;
      if (switchingSpeech) {
        pauseAfterLoad.current = action === "pause";
        setTtsPhase(pauseAfterLoad.current ? "paused" : "buffering");
      } else if (action === "play" && p.state === "paused") p.resume();
      else if (action === "pause") p.pause();
    };
    window.addEventListener("boobox-media", command);
    return () => window.removeEventListener("boobox-media", command);
  }, [ttsOn, moveAudio, switchingSpeech, stopSpeak]);

  useEffect(() => {
    return () => {
      speechRequest.current++;
      window.clearTimeout(scrollSettled.current);
      if (currentPlayer === playerRef.current) {
        currentPlayer?.stop();
        currentPlayer = null;
      }
      window.clearTimeout(bufferingTimer.current);
      playerRef.current = null;
    };
  }, []);

  const handleTap = (e: React.MouseEvent<HTMLDivElement>) => {
    if (window.getSelection()?.toString()) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest("button, a, input, textarea, select, [role='slider']")) return;
    // 刚结束一次滑动手势，忽略浏览器可能补发的 click
    if (Date.now() - suppressTapRef.current < 400) return;
    if (picking) {
      const row = target?.closest<HTMLElement>("[data-para]");
      if (!row || !articleRef.current?.contains(row)) return;
      const range = document.caretRangeFromPoint?.(e.clientX, e.clientY);
      if (!range || !row.contains(range.startContainer)) return;
      setPicking(false);
      startSpeak({ fromPara: Number(row.dataset.para), offset: range.startOffset });
      return;
    }
    if (settingsOpen) {
      setSettingsOpen(false);
      return;
    }
    if (barsVisible) {
      setBarsVisible(false);
      return;
    }
    const el = viewportRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;
    const cell = (v: number) => Math.min(2, Math.max(0, Math.floor(3 * v)));
    const action = grid[cell((e.clientY - rect.top) / rect.height) * 3 + cell((e.clientX - rect.left) / rect.width)];
    if (contentError || action === "菜单") {
      if (!paged) setScrollProgress(scrollProgressRef.current);
      return setBarsVisible(true);
    }
    if (action === "目录") return setTocOpen(true);
    if (action === "排版") return setSettingsOpen(true);
    if (contentLoading) return;
    if (action === "上一页" || action === "下一页") {
      advancePage(action === "上一页" ? -1 : 1, turnMode === "slide" ? TAP_SLIDE_MS : undefined);
      return;
    }
    if (action === "上一章") goRelative(-1);
    if (action === "下一章") goRelative(1);
    if (action === "朗读") toggleSpeak();
    if (action === "朗读设置") setTtsSetupOpen(true);
  };

  useEffect(() => {
    if (!visible || gridOpen || ttsSetupOpen || controls || picking) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.key === "Escape") {
        if (moreOpen) setMoreOpen(false);
        if (tocOpen) setTocOpen(false);
        return;
      }
      if (moreOpen || tocOpen || settingsOpen || sourceSwitchOpen) return;
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        advancePage(-1, KEY_TURN_MS);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        advancePage(1, KEY_TURN_MS);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [advancePage, moreOpen, tocOpen, settingsOpen, sourceSwitchOpen, visible, gridOpen, ttsSetupOpen, controls, picking]);

  if (fatal) {
    return (
      <div className={`reader-shell ${readerThemeClass} flex h-full flex-col overflow-hidden`}>
        <ReaderTopBar
          bookName={book?.name ?? "阅读"}
          chapterTitle=""
          onBack={returnToBook}
        />
        <div className="scroll-area flex-1 overflow-y-auto p-5 md:p-8">
          <div className="mx-auto max-w-xl">
            <EmptyState
              icon={<AlertCircle className="h-7 w-7" />}
              title="无法开始阅读"
              description={fatal}
              action={
                <>
                  <button
                    type="button"
                    onClick={returnToBook}
                    className="rounded-xl bg-[var(--rd-accent)] px-4 py-2 text-sm font-medium text-[var(--ux-on-accent)]"
                  >
                    返回书籍详情
                  </button>
                  <button
                    type="button"
                    onClick={() => navigate("/")}
                    className="rounded-xl border border-[var(--rd-line)] px-4 py-2 text-sm font-medium"
                  >
                    返回书架
                  </button>
                </>
              }
            />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={`reader-shell ${readerThemeClass} relative h-full overflow-hidden`}>
      <motion.div
        ref={topBar}
        className={`absolute inset-x-0 top-0 z-40 ${barsVisible ? "pointer-events-auto" : "pointer-events-none"}`}
        inert={!barsVisible}
        initial={false}
        animate={{ y: barsVisible ? 0 : "-108%" }}
        transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
      >
        <ReaderTopBar
          bookName={book?.name ?? "阅读"}
          chapterTitle={currentChapter?.title ?? ""}
          remaining={currentChapter ? chapters.length - currentIdx - 1 : undefined}
          onBack={returnToBook}
          onMore={() => setMoreOpen((v) => !v)}
          moreOpen={moreOpen}
        />
      </motion.div>

      <AnimatePresence>
        {moreOpen && (
          <motion.div
            key="reader-more"
            className="fixed inset-0 z-[55]"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.15 }}
            onClick={() => setMoreOpen(false)}
          >
            <div className="absolute inset-0 bg-black/10" aria-hidden />
            <motion.div
              role="menu"
              aria-label="更多操作"
              initial={{ opacity: 0, y: -8, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: -6, scale: 0.97 }}
              transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
              className="absolute right-3 top-[calc(var(--android-status-bar,0px)+54px)] w-[min(76vw,232px)] overflow-hidden rounded-[18px] border border-[var(--rd-line)] bg-[var(--rd-surface)] p-1.5 text-[var(--rd-ink)] shadow-[0_18px_44px_rgba(0,0,0,0.28)]"
              onClick={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                role="menuitem"
                disabled={!chapterLink}
                onClick={() => void copyChapterUrl()}
                className="flex w-full items-center gap-3 rounded-[13px] px-3 py-2.5 text-left transition-colors hover:bg-[rgb(var(--rd-ink-rgb)_/_0.07)] disabled:pointer-events-none disabled:opacity-35"
              >
                <Copy className="h-[17px] w-[17px] shrink-0 text-[var(--rd-accent)]" />
                <span className="text-[13px] font-medium">复制本章链接</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMoreOpen(false);
                  setBarsVisible(false);
                  setSourceSwitchOpen(true);
                }}
                className="flex w-full items-center gap-3 rounded-[13px] px-3 py-2.5 text-left transition-colors hover:bg-[rgb(var(--rd-ink-rgb)_/_0.07)]"
              >
                <Repeat2 className="h-[17px] w-[17px] shrink-0 text-[var(--rd-accent)]" />
                <span className="text-[13px] font-medium">换源</span>
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={contentLoading || currentIdx < 0}
                onClick={() => {
                  setMoreOpen(false);
                  reloadChapter(true);
                }}
                className="flex w-full items-center gap-3 rounded-[13px] px-3 py-2.5 text-left transition-colors hover:bg-[rgb(var(--rd-ink-rgb)_/_0.07)] disabled:pointer-events-none disabled:opacity-35"
              >
                <RotateCw className="h-[17px] w-[17px] shrink-0 text-[var(--rd-accent)]" />
                <span className="text-[13px] font-medium">强制更新</span>
              </button>
              <div className="my-1 h-px bg-[var(--rd-line)]" />
              <button
                type="button"
                role="menuitem"
                disabled={contentLoading || currentIdx < 0}
                onClick={() => {
                  setMoreOpen(false);
                  // 动作条默认隐藏：任务在跑时再点一次菜单项就是把它叫出来。
                  if (cacheActive) {
                    showBackgroundTaskPanel();
                    return;
                  }
                  void downloadFollowing();
                }}
                className="flex w-full items-center gap-3 rounded-[13px] px-3 py-2.5 text-left transition-colors hover:bg-[rgb(var(--rd-ink-rgb)_/_0.07)] disabled:pointer-events-none disabled:opacity-35"
              >
                {cacheActive ? (
                  <Loader2 className={cn("h-[17px] w-[17px] shrink-0", cacheJob?.status === "running" && "animate-spin")} />
                ) : (
                  <Download className="h-[17px] w-[17px] shrink-0" />
                )}
                <span className="block text-[13px] font-medium">{cacheActive ? "缓存进行中 · 点击查看进度" : "下载后续章节"}</span>
              </button>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

          <div className={`reader-paper-surface ${paperTextureClass} ${turnMode === "curl" ? "reader-curl" : ""}`} aria-hidden>
            <div className="reader-paper-texture" />
            <div className="reader-vignette" />
            {paged && settings.bookEdges && (
              <>
                <BookEdge side="left" width={edgeW} />
                <BookEdge side="right" width={edgeW} />
              </>
            )}
            {spread && (
              <div
                className="reader-spine"
                style={{
                  left: `${offsetLeft + singleW + columnGap / 2 - 22}px`,
                  width: "44px",
                }}
              />
            )}
          </div>
      <div
        ref={viewportRef}
        className="absolute inset-0"
        style={{ top: "var(--android-status-bar, 0px)", touchAction: paged ? "none" : "pan-y" }}
        onClick={handleTap}
        onTouchStart={(e) => {
          const t=e.touches[0];
          pendingSwipe.current=null;
          touchMovedRef.current=false;
          turnDragRef.current=null;
          if (e.touches.length!==1 || !t) {
            touchStartRef.current=null;
            suppressTapRef.current=Date.now();
            pageStrip.current?.cancelDrag();
            pageStrip.current?.endTouch();
            return;
          }
          const selecting=!!window.getSelection()?.toString();
          // 新手势从已选中的整页开始，避免连续滑动时被上一段补间拉住。
          if (!selecting) pageStrip.current?.beginTouch();
          if (!selecting && turnMode === "slide") pageStrip.current?.finishSlide();
          suppressTapRef.current=selecting ? Date.now() : 0;
          const paperY = turnMode === "curl"
            ? (t.clientY - e.currentTarget.getBoundingClientRect().top - pageMarginTop) / pageH : 0.85;
          touchStartRef.current={x:t.clientX,y:t.clientY,paperY,id:t.identifier,at:e.timeStamp,selecting};
        }}
        onTouchMove={(e) => {
          const start=touchStartRef.current;
          const t=e.touches[0];
          if (!start || !t) return;
          const dx=t.clientX-start.x, dy=t.clientY-start.y;
          if (Math.abs(dx)>10 || Math.abs(dy)>10) touchMovedRef.current=true;
          // 识别横拖后才接手，轻触或长按不会把尚未落位的合成动画冻住。
          if (!turnDragRef.current && paged && turnMode!=="none" && !start.selecting &&
              Math.abs(dx)>=TURN_DIRECTION_SLOP && Math.abs(dx)>Math.abs(dy)*0.8) {
            if (chapterAnimation.current) setLeaving(null);
            const base=pageStrip.current?.beginDrag(start.paperY);
            if (typeof base==="number") {
              turnDragRef.current=new ReaderTurnDrag({startX:start.x,width:stride*colsPerView,initialOffset:base});
            }
          }
          const drag=turnDragRef.current;
          if (drag) {
            drag.update(t.clientX, e.timeStamp);
            const dir=drag.direction;
            const next=pageIdxRef.current+dir*colsPerView;
            const atEdge=dir>0 ? next>=pageCount : next<0;
            if (!atEdge) pageStrip.current?.dragTo(drag.offset,dir);
          }
        }}
        onTouchCancel={() => {
          touchStartRef.current=null;
          touchMovedRef.current=false;
          turnDragRef.current=null;
          pageStrip.current?.cancelDrag();
          pageStrip.current?.endTouch();
        }}
        onTouchEnd={(e) => {
          // 所有提前返回路径都在提交翻页或回弹后再解除手势保护。
          const touchedStrip = pageStrip.current;
          if (touchedStrip) queueMicrotask(() => touchedStrip.endTouch());
          const start=touchStartRef.current;
          touchStartRef.current=null;
          const drag=turnDragRef.current;
          turnDragRef.current=null;
          const t=e.changedTouches[0];
          if (!start || !t || start.id!==t.identifier || start.selecting || window.getSelection()?.toString()) {
            pageStrip.current?.cancelDrag();
            return;
          }
          const dx=t.clientX-start.x, dy=t.clientY-start.y;
          // 点击时把可能已轻微跟手的页面弹回。
          if (!touchMovedRef.current && Math.max(Math.abs(dx),Math.abs(dy))<=10) {
            pageStrip.current?.cancelDrag();
            return;
          }
          suppressTapRef.current=Date.now();
          const swipeMotion = turnMode === "slide" ? {
            velocity: drag ? drag.releaseVelocity(t.clientX, e.timeStamp) : dx / Math.max(1, e.timeStamp - start.at),
          } : undefined;
          if (drag) {
            const dir=drag.direction;
            const next=pageIdxRef.current+dir*colsPerView;
            const atEdge=dir>0 ? next>=pageCount : next<0;
            const action=drag.release({atEdge});
            if (action==="cancel") {
              // 包括滑过中点后明显回退：不猜「最接近哪一页」，只按方向决定回弹。
              pageStrip.current?.cancelDrag(swipeMotion?.velocity);
              return;
            }
            if (contentLoading || waitingForPosition) {
              pageStrip.current?.cancelDrag();
              if (paged && content) pendingSwipe.current={dir,token:requestTokenRef.current,at:performance.now(),motion:swipeMotion};
              return;
            }
            pendingSwipe.current=null;
            if (action==="boundary") {
              // 章界纸页全程未动；推进超过 32px 才接上一章/下一章。
              pageStrip.current?.cancelDrag();
              advancePage(dir, swipeMotion);
              return;
            }
            // commit：保留 dragActive 与当前 dragOffset，紧接着的 moveTo 从手指位置补完剩余位移。
            advancePage(dir, swipeMotion);
            return;
          }
          // 快速甩动可能只有 touchstart / touchend，沿用起终点判定并保留跨章门槛。
          const dir=pageSwipe(dx,dy,e.timeStamp-start.at,paged);
          if (!dir) {
            pageStrip.current?.cancelDrag();
            return;
          }
          if (contentLoading || waitingForPosition) {
            pageStrip.current?.cancelDrag();
            if (paged && content) pendingSwipe.current={dir,token:requestTokenRef.current,at:performance.now(),motion:swipeMotion};
            return;
          }
          pendingSwipe.current=null;
          // 本章边界 / 无效目标不会触发 pageIdx → PageStrip.moveTo，先回弹再由原逻辑接上下章
          if (paged) {
            const next = pageIdxRef.current + dir * colsPerView;
            if (next < 0 || next >= pageCount) {
              pageStrip.current?.cancelDrag();
              if (turnMode==="slide" && Math.abs(dx)<=EDGE_BOUNDARY_DISTANCE) return;
              advancePage(dir, swipeMotion);
              return;
            }
          }
          advancePage(dir, swipeMotion);
        }}
      >
        <div
          className={paged ? "absolute inset-0 overflow-hidden" : "h-full"}
        >
          {showLoading && contentLoading && (
            <div role="status" className="pointer-events-none fixed inset-0 z-20 grid place-items-center">
              <div className="flex items-center gap-3 rounded-2xl border border-[var(--rd-line)] bg-[var(--rd-surface)] px-6 py-4 text-lg font-semibold text-[var(--rd-ink)] shadow-lg">
                <Loader2 className="size-6 animate-spin" />
                {!booted ? "正在加载目录…" : fetchingChapter ? "正在加载正文…" : "正在准备排版…"}
              </div>
            </div>
          )}
          <main
            ref={scrollRef}
            className={
              paged
                ? "relative z-10 h-full overflow-clip [overflow-anchor:none]"
                : "scroll-area absolute inset-x-0 overflow-y-auto [overflow-anchor:none]"
            }
            style={paged ? undefined : { top: pageMarginTop, bottom: pageMarginBottom }}
            onWheel={() => { if (!paged) detach(); }}
            onTouchMove={() => { if (!paged) detach(); }}
            onScroll={
              paged
                ? undefined
                : () => {
                    const el = scrollRef.current;
                    if (!el) return;
                    // 惯性滚动可能比原生的 400ms 高刷窗口更长，节流续期。
                    const now = performance.now();
                    if (now >= nextScrollRefresh.current) {
                      nextScrollRefresh.current = now + 180;
                      requestPageRefresh();
                    }
                    const height = el.clientHeight, y = el.scrollTop;
                    const max = el.scrollHeight - height;
                    clipScrollLines(el, y, height);
                    if (!followingRef.current) checkAfterScroll();
                    const pct = max > 0 ? y / max : 0;

                    // 隐藏工具栏时仅记录精确进度，呼出时再同步百分比。
                    if (barsVisible && Math.round(pct * 100) !== Math.round(scrollProgressRef.current * 100)) {
                      setScrollProgress(pct);
                    }
                    scrollProgressRef.current = pct;
                    if (!bookId || !progressReadyRef.current || currentIdxRef.current < 0) return;
                    if (progressTimerRef.current) window.clearTimeout(progressTimerRef.current);
                    const idx = currentIdxRef.current;
                    const title = currentTitleRef.current;
                    progressTimerRef.current = window.setTimeout(() => {
                      progressTimerRef.current = null;
                      void api.updateReadingProgress(bookId, idx, title, 0, pct).catch(() => {});
                    }, 320);
                  }
            }
          >
            {(leaving && leaving.destination === content && turnMode !== "none" ? [null, leaving] : [null]).map(old => (
            <div
              key={old ? old.content.idx : currentIdx}
              ref={old ? leavingHost : incomingHost}
              inert={!!old}
              aria-hidden={old ? true : undefined}
              className={paged ? "absolute z-10 overflow-clip" : "sticky top-0 h-full overflow-clip"}
              style={
                paged
                  ? {
                      left: `${offsetLeft}px`,
                      top: pageMarginTop,
                      width: `${contentW}px`,
                      height: `${pageH}px`,
                    }
                  : undefined
              }
            >
            <div ref={old ? undefined : stripRef} className={!paged ? "contents" :
              turnMode === "slide" || old ? "absolute top-0 h-full w-full overflow-visible" :
              "absolute top-0 h-full w-full overflow-clip [contain:paint]"}>
            {!old && turnMode === "slide" && (
              <div ref={sentenceBackground} aria-hidden="true" className="absolute inset-0 pointer-events-none" />
            )}
            <article
              ref={old ? undefined : pagerRef}
              className={
                paged
                  ? "absolute overflow-visible"
                  : "relative mx-auto overflow-hidden pt-[0.25em] pb-[0.15em] will-change-transform"
              }
              style={
                paged
                  ? {
                      left: "0px",
                      top: "0px",
                      width: `${contentW}px`,
                      height: `${pageH}px`,
                      columnWidth: `${singleW}px`,
                      columnGap: `${columnGap}px`,
                      columnFill: "auto" as const,
                      ...typographyStyle,
                      ...readerArticleVars,
                    }
                  : {
                      maxWidth: Number.isFinite(widthLimit) ? widthLimit + pageMarginLeft + pageMarginRight : undefined,
                      paddingLeft: pageMarginLeft,
                      paddingRight: pageMarginRight,
                      ...typographyStyle,
                      ...readerArticleVars,
                    }
              }
            >
          {!content || (layoutPending && !old) ? (
            contentLoading ? null : contentError ? (
              <ChapterErrorPanel
                chapterTitle={currentChapter?.title}
                error={contentError}
                loginRequired={loginRequired}
                webPreview={webPreview}
                loginBusy={loginBusy}
                onLogin={() => { if (currentIdx >= 0) void beginSourceLogin(currentIdx); }}
                hasPrev={hasPrev}
                hasNext={hasNext}
                onReload={() => reloadChapter(false)}
                onForceReload={() => reloadChapter(true)}
                onPrev={() => goRelative(-1)}
                onNext={() => goRelative(1)}
              />
            ) : (
              <div className="py-6">
                <h1 className="text-[calc(0.75em+10px)] font-semibold leading-snug">
                  {currentChapter?.title ?? "章节"}
                </h1>
              </div>
            )
          ) : (
            <div style={{ visibility: waitingForPosition && !old ? "hidden" : "visible" }}>
              <header className="copyable mb-8 border-b border-[var(--rd-line)] pb-6 md:mb-10">
                <h1 className={cn("text-[calc(0.75em+10px)] font-semibold tracking-tight", paged ? "leading-snug" : "leading-[1.6]")}>
                  {old ? chapters[old.content.idx]?.title || old.content.title || `第 ${old.content.idx + 1} 章`
                    : currentChapter?.title || content.title || `第 ${currentIdx + 1} 章`}
                </h1>
              </header>

              <div ref={old ? undefined : articleRef} className="reader-article copyable">
                <ChapterText paragraphs={old?.paragraphs ?? paragraphs} />
              </div>

              {!paged && (
                <footer className="mt-12 border-t border-[var(--rd-line)] pt-7">
                  <div className="flex items-center justify-between gap-3">
                    <button
                      type="button"
                      disabled={!hasPrev}
                      onClick={() => goRelative(-1)}
                      className="inline-flex h-11 flex-1 items-center justify-center gap-1.5 rounded-2xl border border-[var(--rd-line)] bg-[var(--rd-surface)] px-4 text-sm font-medium transition-colors hover:border-[var(--rd-accent)] disabled:pointer-events-none disabled:opacity-35"
                    >
                      <ChevronLeft className="h-4 w-4" />
                      上一章
                    </button>
                    <button
                      type="button"
                      disabled={!hasNext}
                      onClick={() => goRelative(1)}
                      className="inline-flex h-11 flex-1 items-center justify-center gap-1.5 rounded-2xl bg-[var(--rd-accent)] px-4 text-sm font-medium text-[var(--ux-on-accent)] transition-opacity hover:opacity-90 disabled:pointer-events-none disabled:opacity-35"
                    >
                      下一章
                      <ChevronRight className="h-4 w-4" />
                    </button>
                  </div>
                  <p className="mt-4 text-center text-[0.7em] text-[var(--rd-muted)]">
                    {hasNext ? "向上 / 向下滚动阅读 · 点击菜单热区呼出工具栏" : "已是最后一章"}
                  </p>
                </footer>
              )}
            </div>
          )}
        </article>
            </div>
            </div>
            ))}
            {!paged && <div ref={scrollSpace} aria-hidden="true" />}
          </main>
        </div>
      </div>

      <motion.div
        ref={bottomBar}
        className={`absolute inset-x-0 bottom-0 z-40 ${barsVisible ? "pointer-events-auto" : "pointer-events-none"}`}
        inert={!barsVisible}
        initial={false}
        animate={{ y: barsVisible ? 0 : "118%" }}
        transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
      >
        <ReaderBottomBar
          onGrid={() => {setBarsVisible(false); setGridOpen(true);}}
          pct={chapterPct}
          onSeek={seekChapter}
          paged={paged}
          pageLabel={pageLabel}
          chapterIdx={currentIdx}
          chapterTotal={chapters.length}
          hasPrev={hasPrev}
          hasNext={hasNext}
          loading={contentLoading}
          onPrev={() => goRelative(-1)}
          onNext={() => goRelative(1)}
          onOpenToc={() => {
            setBarsVisible(false);
            setTocOpen(true);
          }}
          onOpenSettings={() => {
            setBarsVisible(false);
            setSettingsOpen(true);
          }}
          ttsOn={ttsOn}
          ttsPhase={ttsPhase}
          onToggleTts={toggleSpeak}
          onStopTts={stopSpeak}
          onOpenTtsSetup={() => {setBarsVisible(false); setControls(true);}}
        />
      </motion.div>

      {createPortal(<div className={readerThemeClass}><TocDrawer
        open={tocOpen}
        onClose={() => setTocOpen(false)}
        bookName={book?.name ?? ""}
        chapters={chapters}
        currentIdx={currentIdx}
        onSelect={selectChapter}
      /></div>, document.body)}

      <ReaderSettingsSheet
        panelRef={setPanel}
        open={settingsOpen}
        onClose={() => { setDemoId(0); setSettingsOpen(false); }}
        onDemo={() => setDemoId(v => v + 1)}
        settings={settings}
        themeClass={readerThemeClass}
        onPatch={patchSettings}
        pageWidthMatters={pageWidthMatters}
      />

      {sourceSwitchOpen && book && (
        <SourceSwitchSheet
          book={book}
          bookmarks={readBookmarks().filter((mark) => mark.bookId === book.id)}
          themeClass={readerThemeClass}
          onClose={() => setSourceSwitchOpen(false)}
          onSwitched={switchSource}
        />
      )}

      {visible && <>
        <ReaderTools article={articleRef} />
        {gridOpen && <TapSettings grid={grid} save={changeGrid} close={() => setGridOpen(false)} />}
      </>}
      <LoginDialog
        open={loginDialogOpen}
        record={loginRecord}
        onOpenChange={setLoginDialogOpen}
        onUpdated={(next, event) => {
          setLoginRecord(next);
          if (event?.value === "true") {
            setLoginDialogOpen(false);
            toast.success("登录状态已更新", "正在重新加载本章");
            reloadAfterLoginRef.current?.(currentIdxRef.current);
          }
        }}
      />
      {ttsOn && controls && <ListeningSheet
        theme={readerThemeClass} title={book?.name ?? "听书"} cover={book?.cover}
        chapter={audioChapter?.title ?? "正在加载章节…"} engine={engineLabel} provider={provider}
        voice={voiceLabel(provider, track.config.voice)} speed={track.config.speed} phase={ttsPhase} timer={timer} setTimer={setTimer}
        percent={spokenPercent} remainingChars={timeline.total - spokenChars} count={items.length} index={sentence}
        hasNext={audioHasNext} hasPrev={audioHasPrev} following={following} visible={visible} busy={switchingSpeech}
        pageReady={!!content && !contentLoading && !waitingForPosition}
        close={() => setControls(false)} toggle={toggleSpeak}
        setup={() => {setControls(false); setTtsSetupOpen(true);}}
        step={dir => jump(sentence + dir)} move={dir => void moveAudio(dir)}
        seek={pct => jump(sentenceAtPercent(timeline.starts, timeline.total, pct))}
        follow={returnToSpeech}
        fromPage={() => {setControls(false); startSpeak();}}
        pick={() => {setControls(false); setBarsVisible(false); setFollowing(false); setPicking(true);}}
      />}
      {visible && ttsOn && (picking || !following) && !barsVisible && !controls && !ttsSetupOpen && !tocOpen && !contentLoading && !waitingForPosition &&
        <div className="absolute inset-x-0 bottom-[max(24px,env(safe-area-inset-bottom))] z-30 mx-auto flex w-fit items-center gap-1 rounded-full border border-[var(--rd-line)] bg-[var(--rd-surface)] px-2 text-sm text-[var(--rd-accent)] shadow-lg">
          {picking ? <><span className="px-3 text-[var(--rd-ink)]">轻点要朗读的句子</span><button className="h-11 px-3" onClick={() => setPicking(false)}>取消</button></>
            : <><button className="h-11 px-3" onClick={returnToSpeech}>回到朗读</button>
            <button disabled={!content} className="h-11 px-3 disabled:opacity-40" onClick={() => startSpeak()}>从本页听</button></>}
        </div>}
      {ttsSetupOpen && <VoicePicker themeClass={readerThemeClass} active={track?.config} close={() => setTtsSetupOpen(false)}
        start={config => startSpeak(track ? sentence : undefined, ttsPhase === "paused", track ?? undefined, config)} />}

      {ttsOn && (
        <FloatingTtsBall
          system={provider === "system"}
          visible={visible}
          isPageTurning={isPageTurning}
          loadingModel={startingModel || loadingModel === provider}
          reserveBottom={visible && !following}
          hidden={hostPathname.startsWith("/settings/tts") || controls || picking || tocOpen || ttsSetupOpen || (visible && (barsVisible || settingsOpen))}
          hostPathname={hostPathname}
          themeClass={readerThemeClass}
          bookName={book?.name ?? "阅读"}
          cover={book?.cover}
          chapterPct={spokenPercent}
          ttsPhase={ttsPhase}
          audioElement={playerRef.current?.audioElement ?? null}
          engineLabel={engineLabel}
          speedLabel={speedLabel(provider, track.config.speed)}
          onToggleSpeak={toggleFromBall}
          onStopSpeak={stopSpeak}
          onOpenTtsSetup={openBallControls}
        />
      )}
    </div>
  );
}

const ChapterText = memo(function ChapterText({ paragraphs }: { paragraphs: string[] }) {
  return paragraphs.length ? paragraphs.map((p, i) => <p key={i} data-para={i}>{p}</p>)
    : <p className="text-[var(--rd-muted)]">本章没有可显示的正文内容。</p>;
});

function ChapterErrorPanel({
  chapterTitle,
  error,
  loginRequired = false,
  webPreview = false,
  loginBusy = false,
  onLogin,
  hasPrev,
  hasNext,
  onReload,
  onForceReload,
  onPrev,
  onNext,
}: {
  chapterTitle?: string;
  error: string;
  loginRequired?: boolean;
  webPreview?: boolean;
  loginBusy?: boolean;
  onLogin?: () => void;
  hasPrev: boolean;
  hasNext: boolean;
  onReload: () => void;
  onForceReload: () => void;
  onPrev: () => void;
  onNext: () => void;
}) {
  return (
    <div className="mx-auto max-w-xl py-6">
      <div className="rounded-2xl border border-[rgb(var(--rd-accent-rgb)_/_0.35)] bg-[var(--rd-surface)] p-5 md:p-6">
        <div className="min-w-0">
            <h2 className="text-base font-semibold">
              {webPreview ? "网页版仅提供试读" : loginRequired ? "需要登录后继续阅读" : "本章正文加载失败"}
            </h2>
            {chapterTitle && <p className="mt-1 text-xs text-[var(--rd-muted)]">{chapterTitle}</p>}
            <p className="mt-3 whitespace-pre-wrap break-words rounded-xl bg-[rgb(var(--rd-ink-rgb)_/_0.05)] p-3 text-xs leading-relaxed opacity-85">
              {error}
            </p>
            <div className="mt-4 flex flex-wrap gap-2">
              {loginRequired && onLogin && (
                <button
                  type="button"
                  onClick={onLogin}
                  disabled={loginBusy}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--rd-accent)] px-3.5 py-2 text-xs font-medium text-[var(--ux-on-accent)] transition-opacity hover:opacity-90 disabled:opacity-50"
                >
                  {loginBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <LogIn className="h-3.5 w-3.5" />}
                  {loginBusy ? "等待登录…" : "登录并继续"}
                </button>
              )}
              <button
                type="button"
                onClick={onReload}
                className={loginRequired && onLogin
                  ? "inline-flex items-center gap-1.5 rounded-xl border border-[var(--rd-line)] px-3.5 py-2 text-xs font-medium transition-colors hover:bg-[rgb(var(--rd-ink-rgb)_/_0.06)]"
                  : "inline-flex items-center gap-1.5 rounded-xl bg-[var(--rd-accent)] px-3.5 py-2 text-xs font-medium text-[var(--ux-on-accent)] transition-opacity hover:opacity-90"}
              >
                <RotateCw className="h-3.5 w-3.5" />
                重新加载
              </button>
              <button
                type="button"
                onClick={onForceReload}
                className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--rd-line)] px-3.5 py-2 text-xs font-medium transition-colors hover:bg-[rgb(var(--rd-ink-rgb)_/_0.06)]"
              >
                忽略缓存重试
              </button>
              {hasPrev && (
                <button
                  type="button"
                  onClick={onPrev}
                  className="inline-flex items-center gap-1 rounded-xl px-3 py-2 text-xs font-medium opacity-75 hover:opacity-100"
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                  上一章
                </button>
              )}
              {hasNext && (
                <button
                  type="button"
                  onClick={onNext}
                  className="inline-flex items-center gap-1 rounded-xl px-3 py-2 text-xs font-medium opacity-75 hover:opacity-100"
                >
                  下一章
                  <ChevronRight className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
        </div>
      </div>
    </div>
  );
}

function iconButtonClass(disabled?: boolean) {
  return `grid h-9 w-9 shrink-0 place-items-center rounded-xl text-[var(--rd-ink)] transition-colors hover:bg-[rgb(var(--rd-ink-rgb)_/_0.08)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--rd-accent)] ${
    disabled ? "pointer-events-none opacity-35" : ""
  }`;
}

function ReaderBottomBar({
  onGrid,
  pct,
  onSeek,
  paged,
  pageLabel,
  chapterIdx,
  chapterTotal,
  hasPrev,
  hasNext,
  loading,
  onPrev,
  onNext,
  onOpenToc,
  onOpenSettings,
  ttsOn,
  ttsPhase,
  onToggleTts,
  onStopTts,
  onOpenTtsSetup,
}: {
  pct: number;
  onSeek: (pct: number) => void;
  paged: boolean;
  pageLabel: string;
  chapterIdx: number;
  chapterTotal: number;
  hasPrev: boolean;
  hasNext: boolean;
  loading: boolean;
  onPrev: () => void;
  onNext: () => void;
  onOpenToc: () => void;
  onOpenSettings: () => void;
  ttsOn: boolean;
  ttsPhase: "idle" | "buffering" | "playing" | "paused";
  onToggleTts: () => void;
  onStopTts: () => void;
  onGrid: () => void;
  onOpenTtsSetup: () => void;
}) {
  return (
    <div className="box-border mx-auto w-full max-w-2xl overflow-hidden rounded-t-[24px] border-t border-[var(--rd-line)] bg-[var(--rd-surface)] px-4 pb-[max(18px,env(safe-area-inset-bottom))] pt-3.5 shadow-[0_-10px_30px_rgba(0,0,0,0.16)] sm:px-5 md:mb-4 md:rounded-[24px] md:border md:px-6 md:pb-5">
      {/* 朗读状态迷你条（菜单展开且正在朗读时显示） */}
      {ttsOn && (
        <div className="mb-3 flex items-center justify-between gap-2 rounded-full border border-[var(--rd-line)] bg-[rgb(var(--rd-ink-rgb)_/_0.05)] px-3 py-1.5">
          <div className="flex min-w-0 items-center gap-2">
            {ttsPhase === "buffering" ? (
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--rd-accent)]" />
            ) : (
              <Volume2 className="h-3.5 w-3.5 shrink-0 text-[var(--rd-accent)]" />
            )}
            <span className="truncate text-[12px] font-medium">
              {ttsPhase === "paused"
                ? "朗读已暂停"
                : ttsPhase === "buffering"
                  ? "正在准备语音…"
                  : "正在朗读"}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={onOpenTtsSetup}
              aria-label="朗读设置"
              title="朗读设置"
              className="grid h-7 w-7 place-items-center rounded-full text-[var(--rd-muted)] hover:bg-[rgb(var(--rd-ink-rgb)_/_0.1)] hover:text-[var(--rd-ink)]"
            >
              <Settings2 className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={onStopTts}
              aria-label="停止朗读"
              title="停止朗读"
              className="grid h-7 w-7 place-items-center rounded-full text-[var(--rd-muted)] hover:bg-[rgb(var(--rd-ink-rgb)_/_0.1)] hover:text-[var(--rd-ink)]"
            >
              <Square className="h-3 w-3" />
            </button>
          </div>
        </div>
      )}

      {/* 章节进度行 */}
      <div className="mb-3 flex w-full min-w-0 items-center gap-1.5">
        <button
          type="button"
          disabled={!hasPrev || loading}
          onClick={onPrev}
          className="inline-flex h-8 shrink-0 items-center whitespace-nowrap pr-1 text-[12px] font-semibold text-[var(--rd-ink)] disabled:pointer-events-none disabled:opacity-35"
        >
          <ChevronLeft className="h-4 w-4 shrink-0" />
          上一章
        </button>
        <div className="min-w-0 flex-1 px-1.5">
          <div className="mb-1 flex items-center justify-between text-[10px] tabular-nums text-[var(--rd-muted)]">
            <span className="truncate">{paged ? pageLabel : `第 ${chapterIdx + 1}/${chapterTotal} 章`}</span>
            <span className="ml-1 shrink-0">{pct}%</span>
          </div>
          <Slider
            min={0}
            max={100}
            step={1}
            value={[pct]}
            onValueChange={(v) => v[0] !== undefined && onSeek(v[0])}
          />
        </div>
        <button
          type="button"
          disabled={!hasNext || loading}
          onClick={onNext}
          className="inline-flex h-8 shrink-0 items-center whitespace-nowrap pl-1 text-[12px] font-semibold text-[var(--rd-ink)] disabled:pointer-events-none disabled:opacity-35"
        >
          下一章
          <ChevronRight className="h-4 w-4 shrink-0" />
        </button>
      </div>

      {/* 目录 / 朗读 / 排版 / 热区 */}
      <div className="grid grid-cols-4 gap-1.5">
        <button
          type="button"
          onClick={onOpenToc}
          className="flex flex-col items-center justify-center gap-1 rounded-[12px] py-2 text-[11px] font-medium text-[var(--rd-ink)] transition-colors hover:bg-[rgb(var(--rd-ink-rgb)_/_0.07)]"
        >
          <List className="h-[19px] w-[19px]" />
          目录
        </button>
        <button
          type="button"
          disabled={loading}
          onClick={onToggleTts}
          className={`flex flex-col items-center justify-center gap-1 rounded-[12px] py-2 text-[11px] font-medium transition-colors disabled:opacity-40 ${
            ttsOn
              ? "bg-[rgb(var(--rd-accent-rgb)_/_0.14)] text-[var(--rd-accent)]"
              : "text-[var(--rd-ink)] hover:bg-[rgb(var(--rd-ink-rgb)_/_0.07)]"
          }`}
        >
          {ttsPhase === "buffering" ? (
            <Loader2 className="h-[19px] w-[19px] animate-spin" />
          ) : ttsOn && ttsPhase === "playing" ? (
            <Pause className="h-[19px] w-[19px]" />
          ) : ttsOn && ttsPhase === "paused" ? (
            <Play className="h-[19px] w-[19px]" />
          ) : (
            <Headphones className="h-[19px] w-[19px]" />
          )}
          {!ttsOn ? "朗读" : ttsPhase === "paused" ? "继续" : "暂停"}
        </button>
        <button
          type="button"
          onClick={onOpenSettings}
          className="flex flex-col items-center justify-center gap-1 rounded-[12px] py-2 text-[11px] font-medium text-[var(--rd-ink)] hover:bg-[rgb(var(--rd-ink-rgb)_/_0.07)]"
        >
          <Type className="h-[19px] w-[19px]" />
          排版
        </button>
        <button type="button" className="flex flex-col items-center justify-center gap-1 py-2 text-[11px]" onClick={onGrid}><Grid3X3 size={19}/>热区</button>
      </div>
    </div>
  );
}

function ReaderTopBar({
  bookName,
  chapterTitle,
  remaining,
  onBack,
  onMore,
  moreOpen,
}: {
  bookName: string;
  chapterTitle: string;
  remaining?: number;
  onBack: () => void;
  onMore?: () => void;
  moreOpen?: boolean;
}) {
  return (
    <header style={{paddingTop:"var(--android-status-bar, 0px)", height:"calc(48px + var(--android-status-bar, 0px))"}} className="flex items-center gap-1 border-b border-[var(--rd-line)] bg-[var(--rd-surface)] px-2 md:px-4">
      <button type="button" aria-label="返回书籍详情" title="返回书籍详情" className={iconButtonClass()} onClick={onBack}>
        <ArrowLeft className="h-4.5 w-4.5" />
      </button>
      <div className="flex min-w-0 flex-1 flex-col px-1">
        <span className="truncate text-sm font-semibold leading-5">{bookName}</span>
        <span className="truncate text-xs text-[var(--rd-muted)]">{chapterTitle}</span>
      </div>
      {remaining !== undefined && (
        <span className="shrink-0 whitespace-nowrap px-1 text-xs tabular-nums text-[var(--rd-muted)]">
          剩余 {remaining} 章
        </span>
      )}
      {onMore && (
        <button
          type="button"
          aria-label="更多操作"
          aria-haspopup="menu"
          aria-expanded={moreOpen}
          title="更多操作"
          className={`${iconButtonClass()} ${moreOpen ? "bg-[rgb(var(--rd-ink-rgb)_/_0.08)]" : ""}`}
          onClick={onMore}
        >
          <Ellipsis className="h-[18px] w-[18px]" />
        </button>
      )}
    </header>
  );
}

function ReaderDrawer({
  open,
  onClose,
  title,
  subtitle,
  headerAction,
  side = "left",
  children,
  widthClass = "w-[min(84vw,340px)]",
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  headerAction?: React.ReactNode;
  side?: "left" | "right";
  children: React.ReactNode;
  widthClass?: string;
}) {
  const fromLeft = side === "left";
  useEffect(() => {
    if (!open) return;
    return registerBackInterceptor(() => {
      onClose();
      return true;
    });
  }, [open, onClose]);
  return (
    <AnimatePresence>
      {open && (
        <motion.div
          className={`fixed inset-0 z-50 flex ${fromLeft ? "justify-start" : "justify-end"}`}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.2 }}
        >
          <div
            className="absolute inset-0 bg-black/45"
            onClick={onClose}
            aria-hidden
          />
          <motion.aside
            initial={{ x: fromLeft ? "-100%" : "100%" }}
            animate={{ x: 0 }}
            exit={{ x: fromLeft ? "-100%" : "100%" }}
            transition={{ type: "spring", stiffness: 380, damping: 36 }}
            className={`relative flex h-full ${widthClass} flex-col ${
              fromLeft
                ? "border-r shadow-[24px_0_60px_-30px_rgba(0,0,0,0.5)]"
                : "border-l shadow-[-24px_0_60px_-30px_rgba(0,0,0,0.6)]"
            } border-[var(--rd-line)] bg-[var(--rd-bg)] pt-[var(--android-status-bar,0px)] text-[var(--rd-ink)]`}
          >
            <div className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-[var(--rd-line)] px-4">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-semibold">{title}</p>
                {subtitle && (
                  <p className="mt-0.5 truncate text-[11px] text-[var(--rd-muted)]">{subtitle}</p>
                )}
              </div>
              {headerAction}
              <button
                type="button"
                aria-label="关闭"
                onClick={onClose}
                className={iconButtonClass()}
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            {children}
          </motion.aside>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

const TOC_ROW_HEIGHT = 52;

// 关闭时保留退出动画，但翻页无需重新构建隐藏的目录和设置。
const TocDrawer = memo(function TocDrawer({
  open,
  onClose,
  bookName,
  chapters,
  currentIdx,
  onSelect,
}: {
  open: boolean;
  onClose: () => void;
  bookName: string;
  chapters: Chapter[];
  currentIdx: number;
  onSelect: (idx: number) => void;
}) {
  const [filter, setFilter] = useState("");
  const [reverse, setReverse] = useState(false);
  const [scrollTop, setScrollTop] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  const kw = filter.trim().toLowerCase();
  const filtered = useMemo(() => {
    if (!open) return [];
    const base = reverse ? [...chapters].reverse() : chapters;
    if (!kw) return base;
    return base.filter(
      (ch) => ch.title.toLowerCase().includes(kw) || String(ch.idx + 1) === kw,
    );
  }, [open, chapters, kw, reverse]);

  const jumpToCurrent = useCallback(() => {
    const el = listRef.current;
    if (!el) return;
    const pos = filtered.findIndex((ch) => ch.idx === currentIdx);
    if (pos < 0) return;
    const next = Math.max(0, pos * TOC_ROW_HEIGHT - (el.clientHeight - TOC_ROW_HEIGHT) / 2);
    el.scrollTop = next;
    setScrollTop(next);
  }, [filtered, currentIdx]);

  const jumpToEdge = (edge: "top" | "bottom") => {
    const el = listRef.current;
    if (!el) return;
    const next = edge === "top" ? 0 : Math.max(0, el.scrollHeight - el.clientHeight);
    el.scrollTop = next;
    setScrollTop(next);
  };

  useEffect(() => {
    if (!open) {
      setFilter("");
      setScrollTop(0);
      return;
    }
    const raf = requestAnimationFrame(() => {
      if (kw) {
        if (listRef.current) listRef.current.scrollTop = 0;
        setScrollTop(0);
      } else {
        jumpToCurrent();
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [open, reverse, kw, jumpToCurrent]);

  const first = Math.max(0, Math.floor(scrollTop / TOC_ROW_HEIGHT) - 6);
  const visibleRows = filtered.slice(first, first + 38);

  return (
    <ReaderDrawer
      open={open}
      onClose={onClose}
      side="left"
      title={bookName || "目录"}
      subtitle={`共 ${chapters.length} 章 · ${reverse ? "倒序" : "正序"}`}
      headerAction={
        <button
          type="button"
          onClick={() => setReverse((v) => !v)}
          aria-label={reverse ? "切换为正序" : "切换为倒序"}
          title={reverse ? "切换为正序" : "切换为倒序"}
          className={iconButtonClass()}
        >
          <ArrowUpDown className={`h-4 w-4 transition-transform ${reverse ? "text-[var(--rd-accent)]" : ""}`} />
        </button>
      }
    >
      <div className="shrink-0 border-b border-[var(--rd-line)] p-3">
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--rd-muted)]" />
          <input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="搜索章节名或章节号"
            className="h-10 w-full rounded-xl border border-[var(--rd-line)] bg-[rgb(var(--rd-ink-rgb)_/_0.04)] pl-9 pr-8 text-sm outline-none transition-colors placeholder:text-[var(--rd-muted)] focus:border-[var(--rd-accent)]"
          />
          {filter && (
            <button
              type="button"
              aria-label="清空筛选"
              onClick={() => setFilter("")}
              className="absolute right-2.5 top-1/2 grid h-6 w-6 -translate-y-1/2 place-items-center rounded-full opacity-65 hover:opacity-100"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>
        <div className="mt-2 flex items-center justify-between gap-2 px-1">
          <p className="min-w-0 truncate text-[11px] text-[var(--rd-muted)]">
            {kw ? `匹配 ${filtered.length} 章` : `当前阅读：第 ${currentIdx + 1} 章`}
          </p>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              aria-label="到顶"
              title="到顶"
              onClick={() => jumpToEdge("top")}
              className="grid h-7 w-7 place-items-center rounded-lg text-[var(--rd-muted)] transition-colors hover:bg-[rgb(var(--rd-ink-rgb)_/_0.07)] hover:text-[var(--rd-accent)]"
            >
              <ArrowUpToLine className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              aria-label="到底"
              title="到底"
              onClick={() => jumpToEdge("bottom")}
              className="grid h-7 w-7 place-items-center rounded-lg text-[var(--rd-muted)] transition-colors hover:bg-[rgb(var(--rd-ink-rgb)_/_0.07)] hover:text-[var(--rd-accent)]"
            >
              <ArrowDownToLine className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              aria-label="定位当前章"
              title="定位当前章"
              disabled={!filtered.some((ch) => ch.idx === currentIdx)}
              onClick={jumpToCurrent}
              className="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[11px] font-medium text-[var(--rd-accent)] transition-colors hover:bg-[rgb(var(--rd-accent-rgb)_/_0.12)] disabled:opacity-35"
            >
              <Crosshair className="h-3 w-3" />
              定位
            </button>
          </div>
        </div>
      </div>

      <div
        ref={listRef}
        onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
        className="scroll-area flex-1 overflow-y-auto overscroll-contain"
      >
        {filtered.length === 0 ? (
          <div className="px-4 py-12 text-center text-sm text-[var(--rd-muted)]">
            没有匹配“{filter}”的章节
          </div>
        ) : (
          <div className="relative" style={{ height: filtered.length * TOC_ROW_HEIGHT }}>
            {visibleRows.map((ch, offset) => {
              const active = ch.idx === currentIdx;
              return (
                <div
                  key={ch.idx}
                  style={{ top: (first + offset) * TOC_ROW_HEIGHT, height: TOC_ROW_HEIGHT }}
                  className="absolute inset-x-0"
                >
                  <button
                    type="button"
                    onClick={() => onSelect(ch.idx)}
                    className={`copyable relative flex w-full items-center gap-3 h-full border-b border-[var(--rd-line)] px-4 text-left transition-colors ${
                      active
                        ? "bg-[rgb(var(--rd-accent-rgb)_/_0.14)]"
                        : "hover:bg-[rgb(var(--rd-ink-rgb)_/_0.05)]"
                    }`}
                  >
                    {active && (
                      <span className="absolute left-0 top-1/2 h-6 w-[3px] -translate-y-1/2 rounded-r-full bg-[var(--rd-accent)]" />
                    )}
                    <span
                      className={`w-9 shrink-0 text-right text-[11px] tabular-nums ${
                        active ? "font-semibold text-[var(--rd-accent)]" : "text-[var(--rd-muted)]"
                      }`}
                    >
                      {ch.idx + 1}
                    </span>
                    <span
                      className={`min-w-0 flex-1 truncate text-[13px] leading-5 ${
                        active ? "font-medium text-[var(--rd-accent)]" : ""
                      }`}
                    >
                      {ch.title}
                    </span>
                    {active && (
                      <span className="shrink-0 rounded-full bg-[var(--rd-accent)] px-2 py-0.5 text-[10px] font-medium leading-none text-[var(--ux-on-accent)]">
                        当前
                      </span>
                    )}
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </ReaderDrawer>
  );
}, (prev, next) => !prev.open && !next.open);

function BookEdge({ side, width }: { side: "left" | "right"; width: number }) {
  if (width <= 0) return null;
  const layerW = width / BOOK_EDGE_LAYERS;
  return (
    <div className={`reader-book-edge ${side}`} style={{ width }} aria-hidden>
      {Array.from({ length: BOOK_EDGE_LAYERS }, (_, idx) => {
        // 从最外层开始画，内层最后覆盖，形成纸页叠放的接缝
        const i = BOOK_EDGE_LAYERS - 1 - idx;
        return (
          <span
            key={i}
            className={`reader-edge-layer edge-layer-${i}`}
            style={{
              left: side === "left" ? width - (i + 1) * layerW : i * layerW,
              width: layerW,
              top: i * BOOK_EDGE_INSET,
              bottom: i * BOOK_EDGE_INSET,
            }}
          />
        );
      })}
    </div>
  );
}

function useLayoutPatch(setDemoId: (id: number) => void) {
  const timer = useRef<number | undefined>(undefined);
  const flush = useCallback(() => {
    if (timer.current == null) return;
    window.clearTimeout(timer.current);
    timer.current = undefined;
    void useAppStore.getState().persistSettings().catch(() => toast.error("保存排版设置失败"));
  }, []);
  useEffect(() => flush, [flush]);
  return useCallback((patch: Partial<AppSettings>) => {
    if (!patch.pageTurn) setDemoId(0);
    useAppStore.getState().updateSettingsLocal(patch);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(flush, 450);
  }, [flush, setDemoId]);
}

/** 设置页不打开真实章节，复用阅读器的排版面板和字体加载流程。 */
export function LayoutSettingsPage() {
  const navigate = useNavigate();
  const settings = useAppStore(s => s.settings);
  const loaded = useAppStore(s => s.settingsLoaded);
  const theme = resolveReaderThemeClass(settings.readerTheme, useAppStore(s => s.resolvedTheme));
  const family = useReadingFont(loaded, settings);
  const [demo, setDemo] = useState(0);
  const patch = useLayoutPatch(setDemo);
  const shellRef = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(window.innerWidth);
  useEffect(() => {
    const resize = () => setWidth(window.innerWidth);
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);
  useLayoutEffect(() => {
    const hadReaderActive = document.body.classList.contains("reader-active");
    document.body.classList.add("reader-active");
    return () => {
      if (!hadReaderActive) {
        document.body.classList.remove("reader-active");
        if (isAndroid()) {
          const page = window.getComputedStyle(document.documentElement).getPropertyValue("--ux-page").trim();
          setStatusBarBackground(page || "#0F1012");
        }
      }
    };
  }, []);
  useEffect(() => {
    if (!isAndroid()) return;
    const id = window.requestAnimationFrame(() => {
      const shell = shellRef.current;
      if (!shell) return;
      const paper = window.getComputedStyle(shell).getPropertyValue("--rd-paper").trim();
      if (paper) setStatusBarBackground(paper);
    });
    return () => window.cancelAnimationFrame(id);
  }, [theme]);
  const close = useCallback(() => {
    if (window.history.state?.idx > 0) navigate(-1);
    else navigate("/settings", { replace: true });
  }, [navigate]);
  const {pageMarginLeft, pageMarginRight, pageMarginTop, pageMarginBottom, pageTurn} = settings;
  const animate = demo && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  return createPortal(
    <div ref={shellRef} className={`reader-shell ${theme} fixed inset-0 z-[100] overflow-hidden`}>
      <div className={`paper-tex-${settings.paperTexture} relative h-full overflow-hidden bg-[var(--rd-paper)]`}
        style={{padding: `calc(var(--android-status-bar, 0px) + ${pageMarginTop}px) ${pageMarginRight}px ${pageMarginBottom}px ${pageMarginLeft}px`}}>
        <div className="reader-paper-texture" aria-hidden />
        <motion.article key={demo} aria-label="排版预览" className="reader-article relative mx-auto"
          initial={!animate || pageTurn === "none" ? false : pageTurn === "scroll" ? {y: 80} :
            pageTurn === "curl" ? {rotateY: -60, transformPerspective: 900} : {x: "100%"}}
          animate={{x: 0, y: 0, rotateY: 0}} transition={{duration: 0.35}}
          style={{
            maxWidth: settings.pageWidth >= FULL_WIDTH ? undefined : settings.pageWidth,
            fontFamily: family ?? undefined, fontSize: settings.fontSize, fontWeight: FONT_WEIGHT_MIN,
            textShadow: fontWeightShadow(settings.fontWeight, settings.fontSize), lineHeight: settings.lineHeight,
            letterSpacing: `${settings.letterSpacing}em`, textAlign: settings.textAlign,
            "--reader-line-height": settings.lineHeight, "--reader-paragraph-gap": settings.paragraphGap,
            "--reader-indent": settings.paragraphIndent ? "2em" : "0em",
          } as React.CSSProperties}>
          <p>雨刚停，书店门口的风铃响了两声。小满收起伞，沿着木楼梯走到二楼。靠窗的那张桌子上，摊着一本翻到一半的书。</p>
          <p>她认得那一页。去年夏天，她在这里夹了一片银杏叶，还用铅笔在页边写下一个日期。</p>
          <p>窗外的树又绿了。她轻轻翻过一页，发现有人在背面画了一只小小的纸船。</p>
        </motion.article>
      </div>
      <ReaderSettingsSheet open panelRef={() => {}} onClose={close} settings={settings}
        onDemo={() => setDemo(n => n + 1)} themeClass={theme} onPatch={patch}
        pageWidthMatters={width - pageMarginLeft - pageMarginRight > PAGE_WIDTH_MIN}/>
    </div>, document.body);
}

const readingControls = [
  ["fontSize", "字号", 14, 28, 1],
  ["lineHeight", "行距", 1.4, 2.4, 0.05],
  ["paragraphGap", "段间距", 0.2, 2, 0.05],
  ["letterSpacing", "字间距", 0, 0.12, 0.01],
] as const;

const marginControls = [
  ["pageMarginTop", "上边距", 0, 64, 2],
  ["pageMarginBottom", "下边距", 0, 64, 2],
  ["pageMarginLeft", "左边距", 0, 64, 2],
  ["pageMarginRight", "右边距", 0, 64, 2],
] as const;

const ReaderSettingsSheet = memo(function ReaderSettingsSheet({
  panelRef,
  open,
  onClose,
  onDemo,
  settings,
  themeClass,
  onPatch,
  pageWidthMatters,
}: {
  panelRef: (el: HTMLDivElement | null) => void;
  open: boolean;
  onClose: () => void;
  onDemo: () => void;
  settings: AppSettings;
  themeClass: string;
  onPatch: (patch: Partial<AppSettings>) => void;
  /** 版心宽度各档位在当前屏幕下是否真能产生差异；false 时整组隐藏 */
  pageWidthMatters: boolean;
}) {
  const [fontOpen, setFontOpen] = useState(false);
  const [detail, setDetail] = useState<"文字" | "边距" | "书页" | null>(null);
  const [,refreshTitles] = useState(0);
  // 深色外观下阅读配色自动使用夜间；纸色按钮只代表浅色外观下的选择，不冒充当前生效项。
  const autoNight = themeClass === "reader-night";
  useEffect(()=>{
    if (!open) return;
    let alive=true;
    void (async()=>{
      for(const font of settings.customFonts ?? []) {
        if (!alive) return;
        await rememberTitle(font);
      }
      if (alive) refreshTitles(v=>v+1);
    })();
    return ()=>{alive=false;};
  },[open,settings.customFonts]);
  useEffect(() => {
    if (!open) { setFontOpen(false); setDetail(null); }
  }, [open]);
  useEffect(() => {
    if (!open || fontOpen) return;
    const back = () => {
      if (detail) setDetail(null);
      else onClose();
      return true;
    };
    const unregister = registerBackInterceptor(back);
    const escape = (e: KeyboardEvent) => { if (e.key === "Escape") back(); };
    window.addEventListener("keydown", escape);
    return () => { unregister(); window.removeEventListener("keydown", escape); };
  }, [open, fontOpen, detail, onClose]);
  const preset = selectedLayout(settings);
  const externalFont = !fontOptions.some(opt => opt.value === settings.fontFamily);

  function renderControl([key, label, min, max, step]:
    (typeof readingControls)[number] | (typeof marginControls)[number]) {
    const value = settings[key];
    const change = (delta: number) => {
      const next = Math.round((value + delta) * 100) / 100;
      onPatch({ [key]: Math.min(max, Math.max(min, next)) });
    };
    const button = "grid h-9 flex-1 place-items-center rounded-lg font-semibold active:bg-[var(--rd-bg)] disabled:opacity-30";
    return (
      <div key={key} className="flex items-center gap-2 text-[13px]">
        <span className="w-12 shrink-0 text-xs text-[var(--rd-muted)]">{label}</span>
        <div className="flex flex-1 items-center rounded-xl bg-[rgb(var(--rd-ink-rgb)/0.07)] p-[3px]">
          <button type="button" className={button} aria-label={`减小${label}`}
            disabled={value <= min} onClick={() => change(-step)}>
            {key === "fontSize" ? "A−" : <Minus className="h-4 w-4" />}
          </button>
          <output aria-label={label} className="w-16 text-center font-semibold tabular-nums">
            {step < 1 ? value.toFixed(2) : value}
          </output>
          <button type="button" className={button} aria-label={`增大${label}`}
            disabled={value >= max} onClick={() => change(step)}>
            {key === "fontSize" ? "A+" : <Plus className="h-4 w-4" />}
          </button>
        </div>
      </div>
    );
  }

  function renderWeightControl() {
    const weight = normalizeFontWeight(settings.fontWeight);
    const label = FONT_WEIGHT_LEVELS.find((l) => l.value === weight)?.label ?? "常规";
    const stepButton = "grid h-9 w-11 shrink-0 place-items-center rounded-lg font-semibold active:bg-[var(--rd-bg)] disabled:opacity-30";
    const preview = { fontWeight: FONT_WEIGHT_MIN, textShadow: fontWeightShadow(weight, 15) } as React.CSSProperties;
    return (
      <div key="fontWeight" className="flex items-center gap-2 text-[13px]">
        <span className="w-12 shrink-0 text-xs text-[var(--rd-muted)]">字重</span>
        <div className="flex min-w-0 flex-1 items-center rounded-xl bg-[rgb(var(--rd-ink-rgb)/0.07)] p-[3px]">
          <button type="button" className={stepButton} aria-label="减轻字重"
            disabled={weight <= FONT_WEIGHT_MIN} onClick={() => onPatch({ fontWeight: weight - 100 })}>
            <Minus className="h-4 w-4" />
          </button>
          <output aria-label="字重" className="flex min-w-0 flex-1 items-center justify-center gap-1.5 font-semibold">
            <span aria-hidden className="text-[15px] leading-none" style={preview}>Aa</span>
            <span>{label}</span>
          </output>
          <button type="button" className={stepButton} aria-label="加重字重"
            disabled={weight >= FONT_WEIGHT_MAX} onClick={() => onPatch({ fontWeight: weight + 100 })}>
            <Plus className="h-4 w-4" />
          </button>
        </div>
      </div>
    );
  }

  function choices<T extends string | number>(
    label: string, options: readonly {value:T;label:string;hint?:string}[], current:T, change:(v:T)=>void,
  ) {
    return <div className="type-row" role="group" aria-label={label}>
      <span>{label}</span>
      <div className="type-options">
        {options.map(opt => <button type="button" key={opt.value} title={opt.hint}
          aria-pressed={current === opt.value} onClick={() => change(opt.value)}>{opt.label}</button>)}
      </div>
    </div>;
  }

  function toggle(key: "paragraphIndent" | "bookEdges", label: string) {
    return <button type="button" role="switch" aria-checked={settings[key]} onClick={() => onPatch({[key]: !settings[key]})}
      className="flex min-h-11 w-full items-center justify-between text-[13px]">
      {label}
      <span className={cn("flex h-6 w-10 rounded-full p-1", settings[key] ? "bg-[var(--rd-accent)]" : "bg-[var(--rd-muted)]")}>
        <span className={cn("size-4 rounded-full bg-white transition-transform", settings[key] && "translate-x-4")}/>
      </span>
    </button>;
  }

  return (
    <>
    <AnimatePresence>
      {open && (
        <motion.div key="reader-settings" className="absolute inset-0 z-50 flex items-end justify-center"
          inert={fontOpen} style={{ visibility: fontOpen ? "hidden" : "visible" }}
          onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
          <motion.div ref={fontOpen ? undefined : panelRef} role="dialog" aria-modal="true" aria-label="排版" className="reader-typeset"
            initial={{ y: "100%" }} animate={{ y: 0 }} exit={{ y: "100%" }}
            transition={{ duration: 0.2, ease: "easeOut" }}>
            <header className="flex min-h-12 shrink-0 items-center gap-4">
              {detail ? <button type="button" className="flex h-11 items-center gap-1 text-sm font-semibold"
                onClick={() => setDetail(null)}><ChevronLeft size={18}/>常用</button> :
                <h2 className="text-base font-semibold">排版</h2>}
              {!detail && <button type="button" className="ml-auto flex h-11 items-center gap-1.5 text-[13px]"
                aria-label="更多排版设置" onClick={() => setDetail("文字")}><SlidersHorizontal size={15}/>更多</button>}
              <button type="button" className={cn("h-11 text-sm font-semibold text-[var(--rd-accent)]", detail && "ml-auto")}
                onClick={onClose}>完成</button>
            </header>
            {detail && <div className="type-options mb-3 shrink-0" role="group" aria-label="更多排版设置">
              {(["文字", "边距", "书页"] as const).map(tab =>
                <button type="button" key={tab} aria-pressed={tab === detail} onClick={() => setDetail(tab)}>{tab}</button>)}
            </div>}
            <div key={detail ?? "main"} className="no-scrollbar min-h-0 space-y-2.5 overflow-y-auto overscroll-contain">
              {!detail && <>
                <div role="group" aria-label="翻页动画" className="type-row">
                  <span>翻页动画</span>
                  <div className="type-options type-turns">
                    {pageTurnOptions.map(opt => {
                      const Icon = { slide: ArrowLeftRight, curl: BookOpen, scroll: ChevronsUpDown, none: Zap }[opt.value];
                      return <button type="button" key={opt.value} title={opt.hint} aria-pressed={settings.pageTurn === opt.value}
                        onClick={() => {
                          if (opt.value !== settings.pageTurn) onPatch({ pageTurn: opt.value });
                          onDemo();
                        }}>
                        <Icon size={18} strokeWidth={1.8}/>{opt.label}
                      </button>;
                    })}
                  </div>
                </div>
                <div className="type-row" role="group" aria-label="排版预设">
                  <span>{preset ? "疏密" : "自定义"}</span>
                  <div className="type-options">
                    {layoutPresets.map(({ label, spacing }, index) =>
                      <button type="button" key={label} aria-pressed={preset === label} onClick={() => onPatch(spacing)}>
                        <span aria-hidden className="flex w-3.5 flex-col" style={{gap: 2 + index * 2}}>
                          {[0,1,2].map(i => <span key={i} className="h-px bg-current"/>)}
                        </span>{label}
                      </button>)}
                  </div>
                </div>
                {renderControl(readingControls[0])}
                <div className="type-row" role="group" aria-label="字体">
                  <span>字体</span>
                  <div className="type-options">
                    {fontOptions.map(opt => <button type="button" key={opt.value}
                      style={{ fontFamily: cssFamilyOf(opt.value, settings.customFonts) }}
                      aria-pressed={settings.fontFamily === opt.value}
                      onClick={() => onPatch({ fontFamily: opt.value })}>{opt.label}</button>)}
                    <button type="button" onClick={() => setFontOpen(true)} aria-label="字体库" aria-pressed={externalFont}
                      style={{ flexGrow: externalFont ? 1.9 : 1 }}>
                      <span className="truncate">{externalFont ? fontLabel(settings.fontFamily, settings.customFonts) : "字体库"}</span>
                      <ChevronRight className="size-3 shrink-0"/>
                    </button>
                  </div>
                </div>
                <div className="type-row" role="group" aria-label="纸色">
                  <span>纸色</span>
                  {autoNight ? <div className="flex min-h-10 items-center text-xs text-[var(--rd-muted)]">夜间配色跟随深色外观</div> :
                    <div className="flex gap-2">
                      {themeOptions.map(opt =>
                        <button className="type-paper" key={opt.value} type="button"
                          style={{backgroundColor: opt.swatch}} aria-pressed={settings.readerTheme === opt.value}
                          onClick={() => onPatch({readerTheme: opt.value})}>
                          {settings.readerTheme === opt.value && <Check size={14}/>} {opt.label}
                        </button>)}
                    </div>}
                </div>
              </>}
              {detail === "文字" && <>
                {renderWeightControl()}
                {readingControls.slice(1).map(renderControl)}
                {choices("对齐", textAlignOptions, settings.textAlign, textAlign => onPatch({ textAlign }))}
                {toggle("paragraphIndent", "首行缩进 2 字")}
              </>}
              {detail === "边距" && <>
                {marginControls.map(renderControl)}
                {pageWidthMatters && choices("版心宽度", PAGE_WIDTH_OPTIONS, Math.min(settings.pageWidth, FULL_WIDTH),
                  pageWidth => onPatch({pageWidth}))}
              </>}
              {detail === "书页" && <>
                {choices("纸张质感", paperTextureOptions, settings.paperTexture, paperTexture => onPatch({paperTexture}))}
                {settings.pageTurn !== "scroll" ? <>
                  {choices("分页布局", dualPageOptions, settings.dualPage, dualPage => onPatch({dualPage}))}
                  {toggle("bookEdges", "书边页叠")}
                </> : <p className="text-xs text-[var(--rd-muted)]">分页布局与书边仅在分页模式下可用</p>}
              </>}
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
    <FontPickerDialog
      panelRef={panelRef}
      open={fontOpen && open}
      settings={settings}
      themeClass={themeClass}
      onClose={() => setFontOpen(false)}
      onApply={fontFamily => { onPatch({ fontFamily }); setFontOpen(false); }}
      onFontsChange={(fonts) => {
        onPatch({ customFonts: fonts });
      }}
    />
    </>
  );
}, (prev, next) => !prev.open && !next.open);
