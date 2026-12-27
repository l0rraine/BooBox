import { create } from "zustand";
import { friendlyToastError } from "@/lib/errorToast";
import type { AppSettings } from "@/lib/types";

export interface ToastDetail {
  label: string;
  description?: string;
}

export interface ToastOptions {
  /** 覆盖该条提示的默认停留时间 */
  durationMs?: number;
  /** 可下拉展开查看的条目列表（如批量更新中失败的书） */
  details?: ToastDetail[];
}

export interface ToastItem {
  id: number;
  kind: "success" | "error" | "info";
  title: string;
  description?: string;
  details?: ToastDetail[];
  durationMs: number;
}

interface ToastState {
  toasts: ToastItem[];
  push: (
    kind: ToastItem["kind"],
    title: string,
    description?: string,
    options?: ToastOptions,
  ) => void;
  dismiss: (id: number) => void;
}

const TOAST_DURATION_MS: Record<ToastItem["kind"], number> = {
  success: 3600,
  info: 3600,
  // 报错需要更多时间读完，稍后手动关闭也可以。
  error: 8000,
};

/** 批量更新失败这类需要展开查看的提示，停留时间再长一些 */
export const FAILURE_TOAST_DURATION_MS = 15_000;

export const useToastStore = create<ToastState>((set) => ({
  toasts: [],
  push: (kind, title, description, options) => {
    const id = Date.now() + Math.floor(Math.random() * 1000);
    // release 里不再把原始异常、堆栈和代码片段直接丢给用户；开发时保留完整信息。
    const safeTitle = kind === "error" ? friendlyToastError(title, import.meta.env.PROD) : title;
    const safeDescription =
      kind === "error" && description
        ? friendlyToastError(description, import.meta.env.PROD)
        : description;
    const safeDetails = options?.details
      ?.filter((detail) => detail.label.trim().length > 0 || detail.description)
      .map((detail) => ({
        label: detail.label.trim(),
        description:
          kind === "error" && detail.description
            ? friendlyToastError(detail.description, import.meta.env.PROD)
            : detail.description,
      }));
    set((s) => ({
      toasts: [
        ...s.toasts.slice(-3),
        {
          id,
          kind,
          title: safeTitle,
          description: safeDescription && safeDescription !== safeTitle ? safeDescription : undefined,
          details: safeDetails && safeDetails.length > 0 ? safeDetails : undefined,
          durationMs: options?.durationMs ?? TOAST_DURATION_MS[kind],
        },
      ],
    }));
  },
  dismiss: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
}));

export const toast = {
  success: (title: string, description?: string) =>
    useToastStore.getState().push("success", title, description),
  error: (title: string, description?: string, options?: ToastOptions) =>
    useToastStore.getState().push("error", title, description, options),
  info: (title: string, description?: string, options?: ToastOptions) =>
    useToastStore.getState().push("info", title, description, options),
};

export const defaultSettings: AppSettings = {
  theme: "light",
  readerTheme: "paper",
  fontFamily: "serif",
  fontSize: 27,
  lineHeight: 1.6,
  pageWidth: 1200,
  paragraphGap: 0.6,
  pageTurn: "slide",
  customFonts: [],
  timeoutMs: 30000,
  maxRetries: 0,
  engineMode: "balanced",
  prefetchChapters: 3,
  fontWeight: 500,
  letterSpacing: 0.1,
  paragraphIndent: true,
  textAlign: "justify",
  dualPage: "auto",
  bookEdges: false,
  paperTexture: "paper",
  pageMarginTop: 24,
  pageMarginBottom: 16,
  pageMarginLeft: 12,
  pageMarginRight: 12,
  guardDetectors: [],
  customDetectors: [],
  guardSiteRules: {},
  ttsProvider: "system",
  ttsVoice: "",
  ttsSpeed: 1,
  ttsSpeeds: {},
  ttsMimoKey: "",
  ttsStyle: "",
  ttsHighlight: true,
  ttsWaveStyle: "wave",

  shelfGroups: [],
  globalGuardMode: "auto",
  ttsPitch: 1,
  ttsKeepAlive: true,
  ttsVoices: {},
  prefetchWifiOnly: true,
  lastBackupAt: 0,
  lastAutoBackupAt: 0,
  backupDir: "",
  webdavAutoBackup: false,
  webdavMobileSync: true,
  localBackupKeepDays: 0,
  webdavUrl: "",
  webdavUser: "",
  webdavPass: "",
};
