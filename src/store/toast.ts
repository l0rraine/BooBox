import { create } from "zustand";
import { friendlyToastError } from "@/lib/errorToast";
import type { AppSettings } from "@/lib/types";

interface ToastItem {
  id: number;
  kind: "success" | "error" | "info";
  title: string;
  description?: string;
}

interface ToastState {
  toasts: ToastItem[];
  push: (kind: ToastItem["kind"], title: string, description?: string) => void;
  dismiss: (id: number) => void;
}

const TOAST_DURATION_MS: Record<ToastItem["kind"], number> = {
  success: 3600,
  info: 3600,
  // 报错需要更多时间读完，稍后手动关闭也可以。
  error: 8000,
};

export const useToastStore = create<ToastState>((set) => ({
  toasts: [],
  push: (kind, title, description) => {
    const id = Date.now() + Math.floor(Math.random() * 1000);
    // release 里不再把原始异常、堆栈和代码片段直接丢给用户；开发时保留完整信息。
    const safeTitle = kind === "error" ? friendlyToastError(title, import.meta.env.PROD) : title;
    const safeDescription =
      kind === "error" && description
        ? friendlyToastError(description, import.meta.env.PROD)
        : description;
    set((s) => ({
      toasts: [
        ...s.toasts.slice(-3),
        {
          id,
          kind,
          title: safeTitle,
          description: safeDescription && safeDescription !== safeTitle ? safeDescription : undefined,
        },
      ],
    }));
    window.setTimeout(() => {
      set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
    }, TOAST_DURATION_MS[kind]);
  },
  dismiss: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
}));

export const toast = {
  success: (title: string, description?: string) =>
    useToastStore.getState().push("success", title, description),
  error: (title: string, description?: string) =>
    useToastStore.getState().push("error", title, description),
  info: (title: string, description?: string) =>
    useToastStore.getState().push("info", title, description),
};

export const defaultSettings: AppSettings = {
  theme: "light",
  readerTheme: "paper",
  fontFamily: "serif",
  fontSize: 19,
  lineHeight: 1.85,
  pageWidth: 1200,
  paragraphGap: 0.95,
  pageTurn: "slide",
  customFonts: [],
  timeoutMs: 30000,
  maxRetries: 0,
  engineMode: "balanced",
  prefetchChapters: 3,
  fontWeight: 400,
  letterSpacing: 0.01,
  paragraphIndent: true,
  textAlign: "justify",
  dualPage: "auto",
  bookEdges: false,
  paperTexture: "paper",
  pageMarginTop: 0,
  pageMarginBottom: 0,
  pageMarginLeft: 0,
  pageMarginRight: 0,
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
  webdavUrl: "",
  webdavUser: "",
  webdavPass: "",
};
