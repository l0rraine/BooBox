function pollChapter(options) {
  const pending = message => ({pending: message});
  const fail = error => ({ok:false, error});
  if (!document.body || location.protocol === "about:") return pending("页面尚未就绪");
  if (document.querySelector('input[type=password], iframe[src*="captcha"], #challenge-form'))
    return fail("页面要求登录或验证，请在网站完成后重试");
  const state = window.__booChapterState ||= {};
  let nodes;
  try { nodes = Array.from(document.querySelectorAll(options.waitFor)); }
  catch { return fail("waitFor 选择器无效"); }
  const text = nodes.map(n => n.innerText ?? n.textContent).join("\n").trim();
  const height = document.documentElement.scrollHeight;
  if (!nodes.length || !text) {
    state.since = null;
    return pending(!nodes.length ? "正文选择器未匹配" : "已匹配但正文为空");
  }
  const lines = text.split(/\n/).map(s => s.trim()).filter(Boolean);
  const loading = /^(?:正在加载(?:章节内容|正文)?|(?:正文|章节)?加载中|请稍候|loading)[.。…！!\s]*$/i;
  if (nodes.some(n => n.querySelector?.(".error")) &&
      lines.some(s => /^(获取章节内容失败|解析章节内容失败|区块加载失败|加载失败)/.test(s))) {
    const detail = nodes.flatMap(n => Array.from(n.querySelectorAll?.(".error") ?? []))
      .map(n => (n.innerText ?? n.textContent ?? "").replace(/\s+/g, " ").trim())
      .filter(Boolean).join("；").slice(0, 160);
    return fail(detail ? "网页报告章节加载失败：" + detail : "网页报告章节加载失败，请在网页检查访问状态");
  }
  if (options.autoScroll && window.scrollY + window.innerHeight < height - 2) {
    window.scrollBy(0, Math.max(100, Math.floor(window.innerHeight * 0.8)));
    state.since = null;
    return pending("正在滚动加载后续内容");
  }
  const waiting = lines.some(line => loading.test(line)) ||
    nodes.some(n => Array.from(n.querySelectorAll?.(".loading,.placeholder") ?? [])
      .some(p => loading.test((p.innerText ?? p.textContent).trim())));
  if (waiting || text.length < options.minTextLength) {
    state.since = null;
    return pending(waiting ? "仍有分块正在加载" : "正文过短（" + text.length + " 字）");
  }
  const now = performance.now();
  if (state.text !== text || state.height !== height || state.since == null) {
    Object.assign(state, {text, height, since:now});
  }
  if (now - state.since < options.stableMs) return pending("正文仍在变化");
  const html = document.documentElement.outerHTML;
  if (html.length > 4000000) return fail("渲染页面过大");
  return {ok:true, status:200, url:location.href, text:html};
}
