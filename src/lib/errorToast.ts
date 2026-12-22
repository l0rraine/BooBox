const FALLBACK = "操作失败，请稍后重试";
const MAX_LENGTH = 96;

/** 出现这些内容时，说明错误不是一句能直接给用户看的话。 */
const TECHNICAL =
  /https?:\/\/|www\.|\b(?:error|exception|panic|failed|failure|fatal|stack|trace|undefined|null|nan|timeout|sqlite|sql|json|javascript|js|https?|fetch|eval|syntax|typeerror|referenceerror|rangeerror|os error|errno)\b|[{}\[\]<>`\\]|=>|::/i;

function rawText(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (raw instanceof Error) return raw.message;
  if (raw && typeof raw === "object" && "message" in raw) {
    return String((raw as { message?: unknown }).message ?? "");
  }
  return raw == null ? "" : String(raw);
}

/** 只保留第一条有意义的错误，丢掉堆栈、空行和其它调试输出。 */
function firstLine(raw: unknown): string {
  const text = rawText(raw)
    .replace(/\u001b\[[0-9;]*m/g, "")
    .replace(/\r\n?/g, "\n")
    .trim();
  if (!text) return "";
  const line =
    text
      .split("\n")
      .map((item) => item.trim())
      .find((item) => item && !/^at\s/.test(item) && !/^caused by:\s*$/i.test(item)) ?? "";
  return line.replace(/^(?:uncaught\s+)?(?:error|exception):\s*/i, "").trim();
}

function clampText(text: string): string {
  const chars = Array.from(text);
  if (chars.length <= MAX_LENGTH) return text;
  return chars.slice(0, MAX_LENGTH - 1).join("").trimEnd() + "…";
}

/** 已经是简短中文说明的错误，原样保留。 */
function looksFriendly(text: string): boolean {
  return (
    text.length > 0 &&
    /[\u3400-\u9fff]/.test(text) &&
    !TECHNICAL.test(text)
  );
}

/** 保留“更新分类「玄幻」：”这类上下文前缀，只清洗冒号后面的报错。 */
function splitPrefix(text: string): { prefix: string; body: string } {
  // 前缀只接受“章节正文抓取失败”“第 3 本书”这类短说明；
  // 带括号或 URL 的“请求失败（https://…）：…”不算前缀，否则会把网址截断后当正文。
  const match = text.match(/^([\u3400-\u9fff][^：:（）()]{0,23})[：:]\s*(.+)$/);
  if (!match || TECHNICAL.test(match[1])) return { prefix: "", body: text };
  return { prefix: match[1].trim(), body: match[2].trim() };
}

function stripCode(text: string): string {
  return text
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<\/?[a-z][^>]*>/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** 把常见技术报错换成用户能看懂的一句话。 */
function classifyTechnical(text: string): string | null {
  if (/人机验证|captcha|cloudflare|challenge/i.test(text)) {
    return "站点需要人机验证，请按提示完成验证后重试";
  }
  if (/module script|dynamically imported module|chunk(?:load)?error|loading chunk|failed to fetch dynamically/i.test(text)) {
    return "页面资源加载失败，请重新打开应用";
  }
  if (/timeout|timed out|deadline|超时/i.test(text)) {
    return "请求超时，请检查网络后重试";
  }
  if (
    /error sending request|error trying to connect|failed to fetch|dns error|failed to lookup|connection (?:refused|reset|closed|aborted)|network is unreachable|unexpected eof|broken pipe|network error|网络请求失败|网络连接失败|网络异常|网络不可用/i.test(
      text,
    )
  ) {
    return "网络连接失败，请检查网络后重试";
  }
  const status =
    text.match(/HTTP\s*(\d{3})\b/i) ??
    text.match(/(?:状态码|status(?: code)?)\s*[：:=]?\s*(\d{3})\b/i);
  if (status) {
    const code = Number(status[1]);
    if (code === 401 || code === 403) return `站点拒绝访问（HTTP ${code}），请稍后重试`;
    if (code === 404) return "内容不存在或已下架（HTTP 404）";
    if (code === 429) return "请求过于频繁（HTTP 429），请稍后再试";
    if (code >= 500) return `站点暂时不可用（HTTP ${code}），请稍后重试`;
    return `站点返回异常（HTTP ${code}），请稍后重试`;
  }
  if (/no space left|os error 28\b|disk full|存储空间不足|磁盘空间不足/i.test(text)) {
    return "设备存储空间不足，请清理后重试";
  }
  if (/permission denied|access (?:is )?denied|os error (?:5|13)\b|权限不足|拒绝访问|没有权限/i.test(text)) {
    return "没有访问权限，请检查系统设置";
  }
  if (/no such file|os error 2\b|ENOENT|找不到文件|文件不存在|文件已不存在|已被移动/i.test(text)) {
    return "文件不存在或已被移动，请重新选择";
  }
  if (/database is locked|SQLITE_|UNIQUE constraint|FOREIGN KEY constraint|no such table|sqlite/i.test(text)) {
    return "本地数据读写失败，请稍后重试";
  }
  if (/invalid zip|not a zip|zip archive|压缩包.*(?:损坏|无效)/i.test(text)) {
    return "备份文件已损坏或格式不正确";
  }
  if (
    /search\.list|toc\.list|bookInfo|ruleContent|jsLib|JavaScript|(?:\bJS\b[^。]{0,8}(?:执行|失败|超时))|(?:脚本|书源规则)[^。]{0,8}(?:失败|异常|超时)/i.test(
      text,
    )
  ) {
    return "书源脚本执行失败，书源规则可能已失效";
  }
  if (/\b(?:TypeError|ReferenceError|SyntaxError|RangeError|EvalError|URIError)\b|is not a function|cannot read propert/i.test(text)) {
    return "内容处理失败，请稍后重试";
  }
  if (/\bJSON\b|eof while parsing|expected value|invalid (?:type|value)|unexpected token|while parsing|解析失败|格式异常/i.test(text)) {
    return "返回内容格式异常，请稍后重试";
  }
  if (/<(?:!doctype|html|head|body|script|style|div|span|meta)\b/i.test(text)) {
    return "站点返回了异常页面，请稍后重试";
  }
  return null;
}

/**
 * 生成提供给 toast 的错误文案。
 * release 下隐藏堆栈 / HTML / 技术堆料，保留能指导用户操作的一句话；
 * 开发环境保留原始信息，方便排查。
 */
export function friendlyToastError(raw: unknown, release = true): string {
  const text = firstLine(raw);
  if (!text) return FALLBACK;
  if (!release) return text;
  if (looksFriendly(text)) return clampText(text);

  const { prefix, body } = splitPrefix(text);
  const classified = classifyTechnical(body);
  if (classified) return prefix ? `${prefix}：${classified}` : classified;

  const cleaned = stripCode(body);
  if (looksFriendly(cleaned)) {
    const message = clampText(cleaned);
    return prefix ? `${prefix}：${message}` : message;
  }
  return FALLBACK;
}
