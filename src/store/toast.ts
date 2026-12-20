import { create } from "zustand";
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

export const useToastStore = create<ToastState>((set) => ({
  toasts: [],
  push: (kind, title, description) => {
    const id = Date.now() + Math.floor(Math.random() * 1000);
    set((s) => ({ toasts: [...s.toasts.slice(-3), { id, kind, title, description }] }));
    window.setTimeout(() => {
      set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
    }, 3600);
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
  hideStatusBar: false,
  ttsProvider: "",
  ttsVoice: "",
  ttsSpeed: 1,
  ttsMimoKey: "",
  ttsStyle: "",
  ttsHighlight: true,
  ttsPowerMwh: 0,
  ttsPowerSecs: 0,
  readPowerMwh: 0,
  readPowerSecs: 0,
  powerUpdatedAt: 0,
  shelfGroups: [],
  globalGuardMode: "auto",
  ttsPitch: 1,
  ttsKeepAlive: true,
  ttsVoices: {},
  prefetchWifiOnly: true,
  lastBackupAt: 0,
  backupDir: "",
  webdavAutoBackup: false,
  webdavUrl: "",
  webdavUser: "",
  webdavPass: "",
};