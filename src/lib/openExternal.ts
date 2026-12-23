import { invoke } from "@tauri-apps/api/core";
import { isAndroid, openUrlOnAndroid } from "./android";

/**
 * 用系统浏览器打开外部链接。
 *
 * - Android：走 MainActivity 注入的 `__BBAndroidUi.openUrl`，Intent.ACTION_VIEW；
 * - Windows / macOS / Linux：调用 Rust 命令 `open_external_url`；
 * 只允许 http / https，避免被拼接成其它 scheme 交给系统处理。
 */
export async function openExternalUrl(url: string): Promise<boolean> {
  if (!/^https?:\/\//i.test(url)) return false;
  if (openUrlOnAndroid(url)) return true;
  if (isAndroid()) return false;
  try {
    await invoke("open_external_url", { url });
    return true;
  } catch {
    return false;
  }
}
