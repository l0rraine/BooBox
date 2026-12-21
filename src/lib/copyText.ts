export async function copyText(text: string) {
  try { await navigator.clipboard.writeText(text); return; } catch { /* 旧版 WebView */ }
  const box = document.createElement("textarea");
  box.value = text;
  box.readOnly = true;
  box.style.cssText = "position:fixed;top:0;opacity:0";
  document.body.append(box);
  try {
    box.select();
    box.setSelectionRange(0, text.length);
    if (!document.execCommand("copy")) throw new Error("复制失败");
  } finally { box.remove(); }
}
