import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { initStatusBar } from "./lib/android";
import "./index.css";

// Android 状态栏默认显示：启动时先按原生上报的高度把根节点留白量写好。
// 阅读页打开「隐藏状态栏」后由 Reader 自己切换，离开时复位。
initStatusBar();

// 禁用 WebView 内的右键菜单与文件拖拽，贴近原生应用体验。
// 输入框和可复制的目录项/阅读文字保留系统复制菜单。
window.addEventListener("contextmenu", (e) => {
  const target = e.target as HTMLElement | null;
  if (target?.closest("input, textarea, [contenteditable='true'], .copyable")) return;
  e.preventDefault();
});

window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", (e) => e.preventDefault());

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
