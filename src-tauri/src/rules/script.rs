//! One isolated QuickJS context per phase and page. No filesystem or WebView handles.
//! 内核只提供 `__bb` 原语；Legado 兼容接口由 `runtime/legado-compat.js` 垫片实现。
use super::primitives::check_runtime;
use super::{engine::FetchedPage, extract, legado, scheduler::HostScheduler};
use crate::models::*;
use rquickjs::{function::Func, Context, Function, Object, Runtime};
use std::{
    cell::RefCell,
    collections::HashMap,
    rc::Rc,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

const MAX_TEXT: usize = 4 * 1024 * 1024;
/// 字段脚本上限
const MAX_SCRIPT: usize = 128 * 1024;
/// jsLib 单独上限（与字段脚本分开计算）
const MAX_LIBRARY: usize = 512 * 1024;
const MAX_STORE_KEY: usize = 256;
const MAX_STORE_VALUE: usize = 64 * 1024;
const MAX_STORE_ENTRIES: usize = 512;
/// 内置兼容垫片版本（= `shim::BUILTIN_VERSION`）；运行时实际生效版本见 `shim::active_version`。
pub const COMPAT_VERSION: &str = super::shim::BUILTIN_VERSION;

/// 交互原语 `__bb.ui` 的宿主处理器：`name` 为动作名，`args` 为 JSON 数组字符串。
/// 返回原语响应（多数动作为空串；`startBrowserAwait`/`reLoginView` 返回响应 JSON）。
pub type UiHandler = Arc<dyn Fn(&str, &str) -> Result<String, String> + Send + Sync>;

tokio::task_local! {
    /// 当前异步任务作用域内的交互处理器（阅读/校验/搜索由客户端注入）；未设置时为无头语义。
    static UI_BRIDGE: Option<UiHandler>;
}

/// 在指定交互处理器作用域内运行异步任务：作用域内经 `script::parse` 执行的阶段脚本
/// 会把该处理器注入沙箱，供 `java.toast/longToast/startBrowserAwait/...` 使用。
/// `None` 与未设置作用域一致：toast/log 忽略，其余交互返回 `INTERACTION_REQUIRED:<name>`。
pub async fn with_ui<F: std::future::Future>(ui: Option<UiHandler>, fut: F) -> F::Output {
    UI_BRIDGE.scope(ui, fut).await
}

fn current_ui() -> Option<UiHandler> {
    UI_BRIDGE.try_with(|v| v.clone()).ok().flatten()
}

pub(super) struct Session<'a> {
    plan: Option<&'a ScriptPlan>,
    context: Option<Context>,
    row: Rc<RefCell<String>>,
    /// 当前 row 是否为 JSON 对象/数组（搜索/目录行、详情容器），此时脚本里的 result 是对象
    row_json: Rc<std::cell::Cell<bool>>,
    started: Instant,
    waited: Rc<std::cell::Cell<Duration>>,
    remaining: std::cell::Cell<usize>,
    // 仅保存当前字段最后一次补充请求的失败类别，不记录请求或响应内容。
    net_failure: Rc<RefCell<Option<String>>>,
    /// 交互原语处理器；None 时 toast/log 为 no-op，其余交互返回 INTERACTION_REQUIRED（无头验证）
    ui: Option<UiHandler>,
    /// `__bb.log` 收集（登录动作等需要回显日志的场景）
    logs: Arc<Mutex<Vec<String>>>,
}

fn lookup(input: &str, selector: &str, kind: &str) -> String {
    if selector.len() > 1024 || input.len() > MAX_TEXT || selector.contains("@js:") {
        return String::new();
    }
    let mut report = ConversionReport::default();
    let doc = scraper::Html::parse_document(input);
    if kind == "elements" {
        let list = legado::parse_list_selector(selector, "js", &mut report);
        let mut result = Vec::new();
        let mut size = 0;
        for el in extract::select_list(&doc, &list).into_iter().take(5000) {
            let html = el.html();
            size += html.len();
            if size > MAX_TEXT {
                return String::new();
            }
            result.push(html);
        }
        return serde_json::to_string(&result).unwrap_or_default();
    }
    let Some(rule) = legado::parse_field_rule(selector, "js", &mut report) else {
        return String::new();
    };
    if rule.kind == ExtractKind::Json {
        return serde_json::from_str(input)
            .ok()
            .map(|v| extract::extract_from_json(&rule, &v, ""))
            .unwrap_or_default();
    }
    if kind == "list" {
        let parts = extract::chapter_text(&rule, &doc);
        return serde_json::to_string(&parts.lines().collect::<Vec<_>>()).unwrap_or_default();
    }
    extract::extract_from_doc(&rule, &doc, "")
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

/// `__bb.codec` 原语实现：摘要与 HMAC；对称加密（cipher）待补。
fn codec_op(op: &str, payload: &str) -> Result<String, String> {
    use base64::Engine as _;
    use hmac::{Hmac, Mac};
    use md5::Digest as _;
    let p: serde_json::Value = serde_json::from_str(payload)
        .map_err(|_| "LEGADO_API_UNSUPPORTED:codec.payload".to_string())?;
    let encode = |bytes: &[u8]| -> String {
        if p["encoding"].as_str() == Some("base64") {
            base64::engine::general_purpose::STANDARD.encode(bytes)
        } else {
            hex_encode(bytes)
        }
    };
    match op {
        "digest" => {
            let data = p["data"].as_str().unwrap_or("");
            let algo = p["algorithm"]
                .as_str()
                .unwrap_or("md5")
                .to_ascii_lowercase()
                .replace(['-', '_'], "");
            let out = match algo.as_str() {
                "md5" => md5::Md5::digest(data.as_bytes()).to_vec(),
                "sha1" => sha1::Sha1::digest(data.as_bytes()).to_vec(),
                "sha256" => sha2::Sha256::digest(data.as_bytes()).to_vec(),
                "sha512" => sha2::Sha512::digest(data.as_bytes()).to_vec(),
                _ => return Err(format!("LEGADO_API_UNSUPPORTED:codec.digest.{algo}")),
            };
            Ok(encode(&out))
        }
        "hmac" => {
            let data = p["data"].as_str().unwrap_or("");
            let key = p["key"].as_str().unwrap_or("");
            let algo = p["algorithm"]
                .as_str()
                .unwrap_or("HmacMD5")
                .to_ascii_lowercase()
                .replace(['-', '_'], "");
            let algo = algo.strip_prefix("hmac").unwrap_or(&algo);
            let out: Vec<u8> = match algo {
                "md5" => {
                    let mut m = Hmac::<md5::Md5>::new_from_slice(key.as_bytes())
                        .map_err(|_| "LEGADO_API_UNSUPPORTED:codec.hmac.key".to_string())?;
                    m.update(data.as_bytes());
                    m.finalize().into_bytes().to_vec()
                }
                "sha1" => {
                    let mut m = Hmac::<sha1::Sha1>::new_from_slice(key.as_bytes())
                        .map_err(|_| "LEGADO_API_UNSUPPORTED:codec.hmac.key".to_string())?;
                    m.update(data.as_bytes());
                    m.finalize().into_bytes().to_vec()
                }
                "sha256" => {
                    let mut m = Hmac::<sha2::Sha256>::new_from_slice(key.as_bytes())
                        .map_err(|_| "LEGADO_API_UNSUPPORTED:codec.hmac.key".to_string())?;
                    m.update(data.as_bytes());
                    m.finalize().into_bytes().to_vec()
                }
                "sha512" => {
                    let mut m = Hmac::<sha2::Sha512>::new_from_slice(key.as_bytes())
                        .map_err(|_| "LEGADO_API_UNSUPPORTED:codec.hmac.key".to_string())?;
                    m.update(data.as_bytes());
                    m.finalize().into_bytes().to_vec()
                }
                _ => return Err(format!("LEGADO_API_UNSUPPORTED:codec.hmac.{algo}")),
            };
            Ok(encode(&out))
        }
        "cipher" => {
            let transformation = p["transformation"].as_str().unwrap_or("");
            let op = p["op"].as_str().unwrap_or("encrypt");
            let key = crate::rules::crypto::parse_codec_bytes(p.get("key"));
            let iv = crate::rules::crypto::parse_codec_bytes(p.get("iv"));
            let input = crate::rules::crypto::parse_codec_input(&p["input"])?;
            let out = crate::rules::crypto::cipher(op, transformation, &key, &iv, &input)?;
            Ok(base64::engine::general_purpose::STANDARD.encode(out))
        }
        "decode" => {
            let bytes = crate::rules::crypto::parse_codec_input(&p)?;
            let charset = p["charset"].as_str().unwrap_or("UTF-8");
            crate::rules::crypto::decode_charset(&bytes, charset)
        }
        "unzip" => {
            let data: Vec<u8> = match p.get("data") {
                Some(serde_json::Value::Array(arr)) => arr
                    .iter()
                    .map(|v| (v.as_i64().unwrap_or(0) & 0xff) as u8)
                    .collect(),
                Some(serde_json::Value::String(text)) => {
                    base64::engine::general_purpose::STANDARD
                        .decode(text.trim())
                        .map_err(|_| "LEGADO_API_UNSUPPORTED:codec.unzip.data".to_string())?
                }
                _ => Vec::new(),
            };
            let entry = p["entry"].as_str().unwrap_or("");
            crate::rules::crypto::unzip_entry(&data, entry)
        }
        other => Err(format!("LEGADO_API_UNSUPPORTED:codec.{other}")),
    }
}

/// 每个脚本会话允许的补充请求上限（覆盖聚合源的多线路重试与书架同步）。
pub(super) const MAX_SCRIPT_REQUESTS: u8 = 16;

/// `__bb.device` 原语：服务端/验证环境的稳定设备值。
fn device_value(name: &str) -> String {
    match name {
        "androidId" => "boobox0000000000".into(),
        "deviceID" => "boobox-kernel".into(),
        "getWebViewUA" => super::front_guard::DEFAULT_UA.into(),
        "getAppVariant" => "boobox".into(),
        "lang" => "zh".into(),
        "platform" => "boobox".into(),
        "qread" => "false".into(),
        _ => String::new(),
    }
}


/// 从 JS 异常消息中提取稳定错误码（保持 `CODE:detail` 形式），供引擎与转换端判定。
fn stable_code(message: &str) -> Option<&str> {
    const PREFIXES: &[&str] = &[
        "SCRIPT_AJAX_LIMIT",
        "SCRIPT_AJAX_DISABLED",
        "SCRIPT_AJAX_BLOCKED",
        "SCRIPT_AJAX_FAILED",
        "SCRIPT_AJAX_HTTP",
        "SCRIPT_AJAX_TIMEOUT",
        "LEGADO_API_UNSUPPORTED:",
        "KERNEL_TOO_OLD:",
        "INTERACTION_REQUIRED:",
        "COMPAT_MISSING:",
    ];
    for prefix in PREFIXES {
        if let Some(start) = message.find(prefix) {
            let rest = &message[start..];
            let end = rest
                .find(|c: char| c.is_whitespace() || c == '\n' || c == '\r')
                .unwrap_or(rest.len());
            let code = &rest[..end];
            // 不带 detail 的通配前缀（以冒号结尾）必须命中实际 detail
            if prefix.ends_with(':') && code.len() <= prefix.len() {
                continue;
            }
            return Some(code);
        }
    }
    None
}

/// 从 rquickjs 捕获值中提取错误文本（异常对象取 message）。
fn caught_message(caught: rquickjs::Value<'_>) -> String {
    if caught.is_object() {
        caught
            .get::<Object>()
            .ok()
            .and_then(rquickjs::Exception::from_object)
            .and_then(|ex| ex.message())
            .unwrap_or_default()
    } else {
        caught.get::<String>().unwrap_or_default()
    }
}

/// QuickJS 里 Legado 脚本按非严格模式执行（Rhino 默认宽松：裸函数调用 this 指向全局对象）。
fn eval_legacy(
    ctx: &rquickjs::Ctx<'_>,
    source: &[u8],
    err_out: Option<&Rc<RefCell<Option<String>>>>,
) -> rquickjs::Result<()> {
    let mut options = rquickjs::context::EvalOptions::default();
    options.strict = false;
    match ctx.eval_with_options::<(), _>(source, options) {
        Ok(()) => Ok(()),
        Err(_) => {
            let message = caught_message(ctx.catch());
            if let Some(cell) = err_out {
                cell.replace(Some(message.clone()));
            }
            Err(rquickjs::Error::new_from_js_message("eval", "string", message))
        }
    }
}

impl<'a> Session<'a> {
    fn new(
        source: &'a BookSource,
        page: &FetchedPage,
        phase: &str,
        hint: &str,
        active: bool,
        network: Option<(HostScheduler, tokio::sync::watch::Receiver<()>)>,
    ) -> Result<Self, String> {
        super::site_shim::check(source)?;
        Self::new_with(source, page, phase, hint, active, network, None, None)
    }

    fn new_with(
        source: &'a BookSource,
        page: &FetchedPage,
        phase: &str,
        hint: &str,
        active: bool,
        network: Option<(HostScheduler, tokio::sync::watch::Receiver<()>)>,
        ui: Option<UiHandler>,
        logs: Option<Arc<Mutex<Vec<String>>>>,
    ) -> Result<Self, String> {
        let started = Instant::now();
        let row = Rc::new(RefCell::new(String::new()));
        let row_json = Rc::new(std::cell::Cell::new(false));
        let waited = Rc::new(std::cell::Cell::new(Duration::ZERO));
        let logs = logs.unwrap_or_else(|| Arc::new(Mutex::new(Vec::new())));
        let ui_ctx = ui.clone();
        let logs_ctx = logs.clone();
        let mut session = Self {
            waited: waited.clone(),
            plan: None,
            context: None,
            row: row.clone(),
            row_json: row_json.clone(),
            started,
            remaining: std::cell::Cell::new(16 * 1024 * 1024),
            net_failure: Rc::default(),
            ui,
            logs,
        };
        // 规则声明的 runtime 依赖不满足时明确拒绝，不静默降级。
        // 兼容垫片取当前生效版本（下载缓存或内置），种子脚本也随之切换。
        let shim = crate::rules::shim::active();
        if let Some(spec) = source.runtime.as_ref() {
            check_runtime(spec, &shim.version).map_err(|e| e.to_string())?;
        }
        let Some(plan) = source.scripts.as_ref().filter(|_| active) else {
            return Ok(session);
        };
        if plan.library.len() > MAX_LIBRARY {
            return Err("书源 jsLib 超过 512 KiB".into());
        }
        if plan.fields.values().any(|s| s.code.len() > MAX_SCRIPT) {
            return Err("书源字段脚本超过 128 KiB".into());
        }
        if page.text.len() > MAX_TEXT {
            return Err("JS 页面超过 4 MiB".into());
        }
        let rt = Runtime::new().map_err(|_| "无法初始化 QuickJS")?;
        rt.set_memory_limit(32 * 1024 * 1024);
        rt.set_max_stack_size(384 * 1024);
        let wait_clock = waited.clone();
        let cancelled = network.as_ref().map(|(_, stop)| stop.clone());
        rt.set_interrupt_handler(Some(Box::new(move || {
            cancelled
                .as_ref()
                .is_some_and(|stop| stop.has_changed().is_err())
                || started.elapsed().saturating_sub(wait_clock.get()) > Duration::from_secs(2)
        })));
        let context = Context::full(&rt).map_err(|_| "无法初始化 JS 上下文")?;
        let net_failure = session.net_failure.clone();
        let init_error: Rc<RefCell<Option<String>>> = Rc::new(RefCell::new(None));
        let eval_error = init_error.clone();
        row.replace(page.text.clone());
        let select_wait = waited.clone();
        let calls = Rc::new(std::cell::Cell::new(0usize));
        let store: Rc<RefCell<HashMap<String, String>>> = Rc::new(RefCell::new(HashMap::new()));
        context
            .with(|ctx| -> rquickjs::Result<()> {
                let g = ctx.globals();
                g.set("baseUrl", page.final_url.as_str())?;
                g.set(
                    "key",
                    if phase == "searchUrl" || phase == "ruleSearch" {
                        hint
                    } else {
                        ""
                    },
                )?;
                g.set("page", 1)?;
                g.set("sourceUrl", source.url.as_str())?;
                g.set("sourceName", source.name.as_str())?;
                g.set(
                    "chapterTitle",
                    if phase == "ruleContent" { hint } else { "" },
                )?;
                // 内核引导（只定义 __bbRun，不含 Legado API）
                eval_legacy(&ctx, include_str!("script.js").as_bytes(), Some(&eval_error))?;

                // ---------- __bb 原语桥 ----------
                let bb = Object::new(ctx.clone())?;
                bb.set("abi", super::primitives::ABI_VERSION)?;

                // 授权锚定原书源，不能从响应地址或脚本返回值推断。
                let net = Object::new(ctx.clone())?;
                {
                    let network = network.clone();
                    let id = source.id.clone();
                    let base = page.final_url.clone();
                    let site = source.url.clone();
                    let mut remaining = MAX_SCRIPT_REQUESTS;
                    let waited = waited.clone();
                    let callback = rquickjs::function::MutFn::from(move |opts_json: String| -> rquickjs::Result<String> {
                        let fail = |code: &str, error: String| -> String {
                            let category = if code == "SCRIPT_AJAX_HTTP" {
                                format!("{code}:{error}")
                            } else { code.to_owned() };
                            net_failure.replace(Some(category));
                            serde_json::json!({"ok": false, "status": 0, "code": code, "error": error}).to_string()
                        };
                        let opts: serde_json::Value = serde_json::from_str(&opts_json).unwrap_or_default();
                        let mut req = super::script_get::ScriptRequest::default();
                        req.url = opts["url"].as_str().unwrap_or("").trim().to_string();
                        req.method = opts["method"].as_str().unwrap_or("GET").trim().to_string();
                        if !opts["headers"].is_null() {
                            let Ok(headers) = super::search_request::headers(&opts["headers"]) else {
                                return Ok(fail("SCRIPT_AJAX_BLOCKED", "请求头格式无效".into()));
                            };
                            req.headers.extend(headers);
                        }
                        if let Some(body) = opts["body"].as_str() {
                            if !body.is_empty() {
                                req.body = Some(body.to_string());
                            }
                        }
                        let Some((scheduler, mut stop)) = network.clone() else {
                            return Ok(fail("SCRIPT_AJAX_DISABLED", "脚本联网需要授权，请在书源校验时按弹窗提示允许".into()));
                        };
                        if remaining == 0 {
                            return Ok(fail("SCRIPT_AJAX_LIMIT", format!("每个脚本会话最多 {MAX_SCRIPT_REQUESTS} 次补充请求")));
                        }
                        remaining -= 1;
                        let before = Instant::now();
                        let read = tokio::runtime::Handle::current().block_on(async {
                            tokio::select! {
                                biased;
                                _ = stop.changed() => Err("已取消".to_string()),
                                result = super::script_get::request(&scheduler, &id, &site, &base, &req) => result,
                            }
                        });
                        waited.set(waited.get() + before.elapsed());
                        Ok(match read {
                            Ok(response) => {
                                net_failure.take();
                                serde_json::json!({"ok": true, "status": response.status, "url": req.url, "headers": {}, "body": response.body}).to_string()
                            },
                            Err(err) => {
                                if let Some(status) = err.strip_prefix("脚本请求 HTTP ").and_then(|v|v.parse::<u16>().ok()) {
                                    return Ok(fail("SCRIPT_AJAX_HTTP", status.to_string()));
                                }
                                let code = if err.contains("超时") {
                                    "SCRIPT_AJAX_TIMEOUT"
                                } else if err.contains("未获授权")
                                    || err.contains("未开启")
                                    || err.contains("已关闭")
                                {
                                    "SCRIPT_AJAX_DISABLED"
                                } else if err.contains("不允许") || err.contains("仅支持") || err.contains("无效") || err.contains("超过") || err.contains("不支持") || err.contains("缺少主机") {
                                    "SCRIPT_AJAX_BLOCKED"
                                } else {
                                    "SCRIPT_AJAX_FAILED"
                                };
                                fail(code, err)
                            }
                        })
                    });
                    net.set("request", Func::from(callback))?;
                }
                bb.set("net", net)?;

                // store：优先用调度器的共享状态（跨阶段/页面持久化、按书源隔离）；
                // 无调度器（单元测试）时退化为会话内状态。
                let shared_store = network.as_ref().map(|(scheduler, _)| scheduler.clone());
                let store_id = source.id.clone();
                let store_obj = Object::new(ctx.clone())?;
                {
                    let store = store.clone();
                    let shared = shared_store.clone();
                    let id = store_id.clone();
                    store_obj.set("get", Func::from(move |scope: String, key: String| -> String {
                        if let Some(scheduler) = &shared {
                            return scheduler.store_get(&id, &scope, &key);
                        }
                        store.borrow().get(&format!("{scope}\u{0}{key}")).cloned().unwrap_or_default()
                    }))?;
                }
                {
                    let store = store.clone();
                    let shared = shared_store.clone();
                    let id = store_id.clone();
                    store_obj.set("set", Func::from(move |scope: String, key: String, value: String| -> rquickjs::Result<String> {
                        if key.len() > MAX_STORE_KEY || value.len() > MAX_STORE_VALUE {
                            return Err(rquickjs::Error::new_from_js_message("store", "value", "store limit"));
                        }
                        if let Some(scheduler) = &shared {
                            scheduler
                                .store_set(&id, &scope, &key, &value)
                                .map_err(|e| rquickjs::Error::new_from_js_message("store", "value", e))?;
                            return Ok(String::new());
                        }
                        let full = format!("{scope}\u{0}{key}");
                        let mut map = store.borrow_mut();
                        if !map.contains_key(&full) && map.len() >= MAX_STORE_ENTRIES {
                            return Err(rquickjs::Error::new_from_js_message("store", "entries", "store limit"));
                        }
                        map.insert(full, value);
                        Ok(String::new())
                    }))?;
                }
                {
                    let store = store.clone();
                    let shared = shared_store.clone();
                    let id = store_id.clone();
                    store_obj.set("del", Func::from(move |scope: String, key: String| -> String {
                        if let Some(scheduler) = &shared {
                            scheduler.store_del(&id, &scope, &key);
                            return String::new();
                        }
                        store.borrow_mut().remove(&format!("{scope}\u{0}{key}"));
                        String::new()
                    }))?;
                }
                bb.set("store", store_obj)?;

                // codec：digest / hmac；cipher 待补
                bb.set(
                    "codec",
                    Func::from(|op: String, payload: String| -> rquickjs::Result<String> {
                        codec_op(&op, &payload)
                            .map_err(|msg| rquickjs::Error::new_from_js_message("codec", "string", msg))
                    }),
                )?;
                bb.set("device", Func::from(|name: String| device_value(&name)))?;
                // text：s2t/t2s 基于内置 OpenCC 词表
                bb.set(
                    "text",
                    Func::from(|op: String, input: String| -> String {
                        crate::rules::cjk::convert(&op, &input)
                    }),
                )?;
                {
                    let ui_handler = ui_ctx.clone();
                    let ui_waited = waited.clone();
                    bb.set(
                        "ui",
                        Func::from(move |name: String, args: String| -> rquickjs::Result<String> {
                            let outcome = match &ui_handler {
                                Some(handler) => {
                                    // 交互等待不计入 JS 执行超时
                                    let before = Instant::now();
                                    let out = handler(&name, &args);
                                    ui_waited.set(ui_waited.get() + before.elapsed());
                                    out
                                }
                                None if name == "toast" || name == "longToast" => Ok(String::new()),
                                None => Err(format!("INTERACTION_REQUIRED:{name}")),
                            };
                            outcome.map_err(|msg| {
                                rquickjs::Error::new_from_js_message("ui", "string", msg)
                            })
                        }),
                    )?;
                }
                {
                    let logs = logs_ctx.clone();
                    bb.set(
                        "log",
                        Func::from(move |msg: String| -> String {
                            let mut slot = logs.lock().unwrap_or_else(|e| e.into_inner());
                            if slot.len() < 200 {
                                slot.push(msg.chars().take(500).collect());
                            }
                            String::new()
                        }),
                    )?;
                }
                {
                    let waited = waited.clone();
                    bb.set(
                        "sleep",
                        Func::from(move |ms: f64| -> String {
                            let ms = ms.clamp(0.0, 2000.0);
                            let d = Duration::from_millis(ms as u64);
                            std::thread::sleep(d);
                            waited.set(waited.get() + d);
                            String::new()
                        }),
                    )?;
                }
                {
                    let row = row.clone();
                    let select_wait = select_wait.clone();
                    let calls = calls.clone();
                    bb.set(
                        "extract",
                        Func::from(move |rule: String, kind: String| -> rquickjs::Result<String> {
                            if calls.get() >= 4096
                                || started.elapsed().saturating_sub(select_wait.get()) > Duration::from_secs(2)
                            {
                                return Err(rquickjs::Error::new_from_js_message("selector", "text", "limit"));
                            }
                            calls.set(calls.get() + 1);
                            Ok(lookup(&row.borrow(), &rule, &kind))
                        }),
                    )?;
                }
                {
                    let row_get = row.clone();
                    let row_set = row.clone();
                    let content = Object::new(ctx.clone())?;
                    content.set("get", Func::from(move || row_get.borrow().clone()))?;
                    content.set(
                        "set",
                        Func::from(move |text: String| -> String {
                            row_set.replace(text);
                            String::new()
                        }),
                    )?;
                    bb.set("content", content)?;
                }
                g.set("__bb", bb)?;

                // ---------- 装载顺序：兼容垫片 → 单源补丁 → jsLib → 字段脚本（按需 __bbRun） ----------
                eval_legacy(&ctx, shim.code.as_bytes(), Some(&eval_error))?;
                if let Some(spec) = source.runtime.as_ref() {
                    for patch in &spec.patches {
                        eval_legacy(&ctx, patch.code.as_bytes(), Some(&eval_error))?;
                    }
                }
                // 基础兼容层在闭包内持有桥。作者库和字段通过兼容接口调用，不能直接取得宿主对象。
                g.remove("__bb")?;
                if !plan.library.trim().is_empty() {
                    eval_legacy(&ctx, plan.library.as_bytes(), Some(&eval_error))?;
                }
                Ok(())
            })
            .map_err(|_| {
                let detail = init_error.borrow().clone().unwrap_or_default();
                let detail: String = detail.chars().take(200).collect();
                if detail.is_empty() {
                    format!("{phase} 初始化失败，请检查 jsLib、资源上限和所需接口")
                } else {
                    format!("{phase} 初始化失败：{detail}")
                }
            })?;
        session.plan = Some(plan);
        session.context = Some(context);
        Ok(session)
    }

    pub fn raw_input(&self, path: &str) -> bool {
        self.plan
            .and_then(|p| p.fields.get(path))
            .is_some_and(|s| s.use_raw)
    }
    pub fn has(&self, path: &str) -> bool {
        self.plan.is_some_and(|p| p.fields.contains_key(path))
    }
    pub fn active(&self) -> bool {
        self.context.is_some()
    }
    pub fn set_row(&self, input: String) {
        if self.active() {
            self.row_json.set(false);
            self.row.replace(input);
        }
    }
    /// 把 JSON 对象行设为当前 row；脚本里 `result` 会解析为对象而不是字符串
    pub fn set_row_json(&self, input: String) {
        if self.active() {
            self.row_json.set(true);
            self.row.replace(input);
        }
    }
    pub fn field(&self, path: &str, value: String) -> Result<String, String> {
        let Some(step) = self.plan.and_then(|p| p.fields.get(path)) else {
            return Ok(value);
        };
        if self.started.elapsed().saturating_sub(self.waited.get()) > Duration::from_secs(2) {
            return Err(format!("{path} JS 超时"));
        }
        let ctx = self.context.as_ref().ok_or("JS 上下文未就绪")?;
        let input = if step.use_raw && path != "ruleContent.replaceRegex" {
            self.row.borrow().clone()
        } else {
            value
        };
        let as_json = step.use_raw && self.row_json.get();
        self.net_failure.take();
        let outcome = ctx.with(|ctx| -> Result<String, String> {
            let run: Function = ctx
                .globals()
                .get("__bbRun")
                .map_err(|_| "JS 上下文未就绪".to_string())?;
            match run.call::<_, String>((path, step.code.as_str(), input.as_str(), as_json)) {
                Ok(value) => Ok(value),
                Err(_) => Err(caught_message(ctx.catch())),
            }
        });
        // 一些聚合规则 catch 后返回空值，或继续访问 null.data。
        // 只在关键字段未产生结果时补充错误类别，保留有效的备用结果。
        let failure = self.net_failure.take().filter(|_| matches!(path,
            "searchUrl" | "ruleSearch.bookList" | "ruleBookInfo.init" | "ruleToc.chapterList" | "ruleContent.content"));
        let output = match outcome {
            Ok(output) => {
                if let Some(code) = &failure {
                    if matches!(output.trim(), "" | "null" | "undefined") {
                        return Err(format!("{path} JS {code}"));
                    }
                }
                output
            },
            Err(message) => {
                let reason = if self.started.elapsed().saturating_sub(self.waited.get())
                    >= Duration::from_secs(2)
                {
                    "超时".to_string()
                } else if let Some(code) = stable_code(&message).filter(|s| !s.starts_with("SCRIPT_AJAX_")) {
                    code.to_string()
                } else if let Some(code) = failure {
                    code
                } else if let Some(code) = stable_code(&message) {
                    code.to_string()
                } else {
                    let detail = message.lines().next().unwrap_or("").trim();
                    let detail: String = detail.chars().take(200).collect();
                    if !detail.is_empty() {
                        format!("执行失败：{detail}")
                    } else if step.code.contains("java.ajax") {
                        "脚本联网需要授权，请在书源校验时按弹窗提示允许".to_string()
                    } else if ["java.post", "java.connect", "java.webView"]
                        .iter()
                        .any(|v| step.code.contains(v))
                    {
                        "需要未开放的脚本网络或网页接口".to_string()
                    } else {
                        "执行失败，请检查语法、接口或内存上限".to_string()
                    }
                };
                return Err(format!("{path} JS {reason}"));
            }
        };
        // 脚本输出后的 JSONPath 抽取（Legado 的 `</js>$.xxx` 写法）
        let output = if let Some(sel) = step.path.as_deref() {
            let value: serde_json::Value = serde_json::from_str(&output)
                .map_err(|_| format!("{path} 脚本输出不是 JSON，无法应用 {sel}"))?;
            match super::extract::json_path_get(&value, sel) {
                Some(serde_json::Value::String(text)) => text.clone(),
                Some(other) => serde_json::to_string(other).unwrap_or_default(),
                None => {
                    if let Some(code) = failure {
                        return Err(format!("{path} JS {code}（脚本输出未匹配 {sel}）"));
                    }
                    return Err(format!("{path} 脚本输出未匹配 {sel}"));
                },
            }
        } else {
            output
        };
        if output.len() > MAX_TEXT || output.len() > self.remaining.get() {
            return Err(format!("{path} JS 输出过大"));
        }
        self.remaining.set(self.remaining.get() - output.len());
        Ok(output)
    }
    pub fn url(
        &self,
        path: &str,
        value: String,
        source: &BookSource,
        base: &str,
    ) -> Result<String, String> {
        let result = self.field(path, value)?;
        if !self.has(path) || result.is_empty() {
            return Ok(result);
        }
        Self::resolve_target(path, result, source, base)
    }

    pub(super) fn resolve_target(
        path: &str, result: String, source: &BookSource, base: &str,
    ) -> Result<String, String> {
        // data: 本地 JSON 交接地址（阶段间传递参数/目录/正文）直接放行
        if super::local_data::is_local_data(&result) {
            return Ok(result);
        }
        // 这里只解析地址，访问前由引擎统一检查实际目标（含重定向）。
        let target = url::Url::parse(&result)
            .or_else(|_| url::Url::parse(base).and_then(|u| u.join(&result)))
            .or_else(|err| {
                let address = super::extract::source_address(&source.url, &result).ok_or(err)?;
                url::Url::parse(&address)
            })
            .map_err(|_| format!("{path} 未返回有效地址"))?;
        if !matches!(target.scheme(), "http" | "https")
            || !target.username().is_empty() || target.password().is_some()
        {
            return Err(format!("{path} 仅支持无内嵌凭据的 HTTP(S) 地址"));
        }
        Ok(target.to_string())
    }
}

/// 登录面板动作执行结果：`value` 为脚本返回值的字符串形式（无返回值为空串）。
#[derive(Debug, Clone, Default)]
pub struct LoginActionOutcome {
    pub value: String,
    pub logs: Vec<String>,
}

/// 在沙箱内执行书源登录脚本里的一条动作（loginUi 按钮的 `action`，如 `login(true)`）。
/// `values` 是登录表单当前值，作为全局 `result` 暴露（同时支持对象属性与 Map 取值）。
/// `ui` 为 None 时与无头验证一致：toast/log 忽略，网页交互返回 `INTERACTION_REQUIRED:<name>`。
pub async fn run_login_action(
    scheduler: &HostScheduler,
    source: &BookSource,
    action: &str,
    values: serde_json::Value,
    ui: Option<UiHandler>,
) -> Result<LoginActionOutcome, String> {
    let login = source
        .login
        .as_ref()
        .ok_or_else(|| "该书源没有登录配置".to_string())?;
    let action = action.trim();
    if action.is_empty() {
        return Err("登录动作不能为空".to_string());
    }
    if action.len() > 4096 {
        return Err("登录动作过长".to_string());
    }
    if login.script.trim().is_empty() {
        return Err("该书源没有登录脚本，无法执行账号登录".to_string());
    }
    // 按原规则校验，随后才拼接本次登录动作。
    super::site_shim::check(source)?;
    let mut effective = source.clone();
    let plan = effective.scripts.get_or_insert_with(Default::default);
    let mut library = String::with_capacity(plan.library.len() + login.script.len() + 8);
    library.push_str(&plan.library);
    library.push_str("\n;\n");
    library.push_str(&login.script);
    plan.library = library;
    plan.fields.insert(
        "login".into(),
        ScriptStep {
            code: format!(
                "globalThis.result = (typeof __legadoCompat === 'object' && typeof __legadoCompat.formValues === 'function') ? __legadoCompat.formValues(result) : result;\n{action}\n"
            ),
            use_raw: true,
            path: None,
        },
    );
    let page = FetchedPage {
        final_url: source.url.clone(),
        text: String::new(),
        status: 200,
        attempts: 0,
        ms: 0,
        headers: Default::default(),
    };
    let slot = scheduler.js_slot().await;
    let scheduler = scheduler.clone();
    let (_lifetime, stop) = tokio::sync::watch::channel(());
    let values_json = serde_json::to_string(&values).unwrap_or_else(|_| "{}".to_string());
    let logs: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let logs_out = logs.clone();
    tokio::task::spawn_blocking(move || {
        let _slot = slot;
        let session = Session::new_with(
            &effective,
            &page,
            "login",
            "",
            true,
            Some((scheduler, stop)),
            ui,
            Some(logs),
        )?;
        session.set_row_json(values_json);
        let value = session.field("login", String::new())?;
        Ok(LoginActionOutcome {
            value,
            logs: logs_out.lock().unwrap_or_else(|e| e.into_inner()).clone(),
        })
    })
    .await
    .map_err(|_| "登录脚本工作线程退出".to_string())?
}

// JS never runs on the UI or async I/O thread. No runtime allocation on a native-only phase.
pub(super) async fn parse<T: Send + 'static>(
    scheduler: &HostScheduler,
    source: &BookSource,
    phase: &'static str,
    page: FetchedPage,
    hint: &str,
    f: impl FnOnce(&BookSource, &FetchedPage, &Session<'_>) -> Result<T, String> + Send + 'static,
) -> Result<(FetchedPage, T), String> {
    super::site_shim::check(source)?;
    if !source
        .scripts
        .as_ref()
        .is_some_and(|p| p.fields.keys().any(|k| k.starts_with(phase)))
    {
        let value = f(
            source,
            &page,
            &Session::new(source, &page, phase, hint, false, None)?,
        )?;
        return Ok((page, value));
    }
    let slot = scheduler.js_slot().await;
    let scheduler = scheduler.clone();
    let (_lifetime, stop) = tokio::sync::watch::channel(());
    let source = source.clone();
    let hint = hint.to_owned();
    let ui = current_ui();
    // Keep the manual test's wait clock available to synchronous JS callbacks.
    let wait = super::engine::TEST_WAIT.try_with(Clone::clone).ok();
    let run = move || {
        let _slot = slot;
        let session =
            Session::new_with(&source, &page, phase, &hint, true, Some((scheduler, stop)), ui, None)?;
        let value = f(&source, &page, &session)?;
        Ok((page, value))
    };
    tokio::task::spawn_blocking(move || match wait {
        Some(tx) => super::engine::TEST_WAIT.sync_scope(tx, run),
        None => run(),
    })
    .await
    .map_err(|_| "JS 工作线程退出".to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    fn sample(code: &str) -> (BookSource, FetchedPage) {
        let (source,_)=legado::convert_legado(&serde_json::json!({
            "bookSourceName":"sample","bookSourceUrl":"https://example.org","searchUrl":format!("@js:{code}")
        })).unwrap();
        (
            source,
            FetchedPage {
                final_url: "https://example.org/".into(),
                text: "abc".into(),
                status: 200,
                headers: Default::default(),
                attempts: 1,
                ms: 0,
            },
        )
    }

    #[test]
    fn global_capabilities_and_isolation() {
        let (source,page)=sample("java.put('k','hello'); [typeof fetch, typeof require,typeof window,typeof __bb,typeof java.ajax,java.get('k')].join(',')");
        let js = Session::new(&source, &page, "searchUrl", "abc", true, None).unwrap();
        assert_eq!(
            js.field("searchUrl", String::new()).unwrap(),
            "undefined,undefined,undefined,undefined,function,hello"
        );
        let (second, page) = sample("java.get('k')");
        let other = Session::new(&second, &page, "searchUrl", "abc", true, None).unwrap();
        assert_eq!(other.field("searchUrl", String::new()).unwrap(), "");
    }

    #[test]
    fn statement_block_ending_with_branch_returns_mutated_result() {
        let (source, page) = sample("let n = 2; result = 'out:' + result; if (n > 5) { result = 'never'; }");
        let js = Session::new(&source, &page, "searchUrl", "abc", true, None).unwrap();
        assert_eq!(js.field("searchUrl", String::new()).unwrap(), "out:abc");
        let (source, page) = sample("if (false) { java.put('k', 'v'); }");
        let js = Session::new(&source, &page, "searchUrl", "abc", true, None).unwrap();
        assert_eq!(js.field("searchUrl", String::new()).unwrap(), "");
    }

    #[test]
    fn restrict_urls() {
        for (code, expected) in [
            ("'/search?q='+key+'&p='+page", true),
            ("'https://other.invalid/path'", true),
            ("'https://user@other.invalid/path'", false),
            ("'file:///x'", false),
        ] {
            let (source, page) = sample(code);
            let js = Session::new(&source, &page, "searchUrl", "abc", true, None).unwrap();
            let result = js.url("searchUrl", String::new(), &source, &page.final_url);
            assert_eq!(result.is_ok(), expected);
            if expected && code.starts_with("'/") {
                assert_eq!(result.unwrap(), "https://example.org/search?q=abc&p=1");
            }
        }
    }

    #[tokio::test]
    async fn ajax_without_authorization_is_denied_without_io() {
        let (source, page) = sample("java.ajax('https://other.invalid/x')");
        let scheduler = HostScheduler::new(None);
        let run =
            |_: &BookSource, _: &FetchedPage, js: &Session| js.field("searchUrl", String::new());
        let err = parse(&scheduler, &source, "searchUrl", page, "", run)
            .await
            .err()
            .unwrap();
        assert!(err.contains("SCRIPT_AJAX_DISABLED"), "{err}");
        // GET 携带的 body 选项被忽略，不会在授权检查前被判为非法正文
        let (source, page) = sample(
            "java.ajax('https://other.invalid/x,{\"method\":\"GET\",\"body\":\"{}\"}')",
        );
        let err = parse(&scheduler, &source, "searchUrl", page, "", run)
            .await
            .err()
            .unwrap();
        assert!(err.contains("SCRIPT_AJAX_DISABLED"), "{err}");
        // 非公网地址仍直接拦截，不进入授权弹窗
        let (source, page) = sample("java.ajax('https://127.0.0.1/x')");
        let err = parse(&scheduler, &source, "searchUrl", page, "", run)
            .await
            .err()
            .unwrap();
        assert!(err.contains("SCRIPT_AJAX_BLOCKED"), "{err}");
    }

    #[test]
    fn caught_ajax_failure_surfaces_only_when_required_output_fails() {
        for fallback in ["''","null","null.data","'valid'"] {
            let code = format!("try{{java.ajax('https://other.invalid/?private')}}catch(e){{{fallback}}}");
            let (source,page)=sample(&code);
            let session=Session::new(&source,&page,"searchUrl","",true,None).unwrap();
            let value=session.field("searchUrl",String::new());
            if fallback=="'valid'" {
                assert_eq!(value.unwrap(),"valid");
            } else {
                assert_eq!(value.unwrap_err(),"searchUrl JS SCRIPT_AJAX_DISABLED");
            }
        }
    }

    #[test]
    fn missing_path_after_caught_failure_retains_reason() {
        let (mut source, page) = sample("try{java.ajax('/detail')}catch(e){'{}'}");
        source.scripts.as_mut().unwrap().fields.get_mut("searchUrl").unwrap().path = Some("$.data".into());
        let session = Session::new(&source,&page,"searchUrl","",true,None).unwrap();
        let err = session.field("searchUrl",String::new()).unwrap_err();
        assert!(err.contains("SCRIPT_AJAX_DISABLED") && err.contains("$.data"));
    }

    #[tokio::test]
    async fn ajax_sensitive_headers_need_authorization_and_limit_still_applies() {
        let (source, mut page) = sample(r#"
            var endpoint='https://books.invalid/read';
            function run(headers) {
                try {
                    java.ajax(endpoint+','+JSON.stringify({method:'POST',headers:headers,body:'demo'}));
                    return 'unexpected';
                } catch(e) { return e.code; }
            }
            var codes=[run(JSON.stringify({Cookie:'private'})),run({Authorization:'private'})];
            for (var i=2;i<17;i++) codes.push(run({}));
            codes.join('|')
        "#);
        page.final_url="data:;base64,e30=".into();
        let scheduler=HostScheduler::new(None);
        let mut settings=AppSettings::default();
        settings.script_get_sources.push(source.id.clone());
        scheduler.apply_settings(&settings);
        let (_,output) = parse(&scheduler,&source,"searchUrl",page,"",|_,_,js| js.field("searchUrl",String::new())).await.unwrap();
        // 无前台弹窗时带敏感头一律拒绝而不是静默拦截；超出会话上限后返回 LIMIT
        let codes: Vec<&str> = output.split('|').collect();
        assert_eq!(codes.len(), 17);
        assert!(codes[..16].iter().all(|c| *c == "SCRIPT_AJAX_DISABLED"), "{output}");
        assert_eq!(codes[16], "SCRIPT_AJAX_LIMIT");
    }

    #[test]
    fn interrupt_runaway_code() {
        let (source, page) = sample("for (;;) {}");
        let js = Session::new(&source, &page, "searchUrl", "abc", true, None).unwrap();
        assert!(js
            .field("searchUrl", String::new())
            .unwrap_err()
            .contains("超时"));
    }

    #[test]
    fn compat_shim_provides_legado_api_on_top_of_primitives() {
        let (source, page) = sample("java.base64Encode('hello') + '|' + java.digestHex('abc','sha256').slice(0,8)");
        let js = Session::new(&source, &page, "searchUrl", "abc", true, None).unwrap();
        assert_eq!(
            js.field("searchUrl", String::new()).unwrap(),
            "aGVsbG8=|ba7816bf"
        );

        let (source, page) = sample(
            "var l = new Packages.java.util.ArrayList(); l.add('a'); l.add('b'); \
             source.setVariable('k', 'v'); \
             [l.size(), l.get(1), source.getVariable('k'), 'ab'.equals('ab')].join(',')",
        );
        let js = Session::new(&source, &page, "searchUrl", "abc", true, None).unwrap();
        assert_eq!(
            js.field("searchUrl", String::new()).unwrap(),
            "2,b,v,true"
        );
    }

    #[test]
    fn compat_shim_hmac_matches_known_vector() {
        // RFC 4231 Test Case 2: key "secret", data "hello" -> 88aab3ede8d3adf94d26ab90d3bafd4a...
        let (source, page) = sample("java.HMacHex('hello', 'secret', 'HmacSHA256')");
        let js = Session::new(&source, &page, "searchUrl", "abc", true, None).unwrap();
        let out = js.field("searchUrl", String::new()).unwrap();
        assert_eq!(
            out,
            "88aab3ede8d3adf94d26ab90d3bafd4a2083070c3bcce9c014ee04a443847c0b"
        );
    }

    #[test]
    fn runtime_requirements_are_enforced_before_loading() {
        use crate::rules::primitives::{RuntimeSpec, RuntimePatch};
        let (mut source, page) = sample("result");
        source.runtime = Some(RuntimeSpec {
            abi: "1.0".into(),
            compat: ">=1.0 <2".into(),
            primitives: vec!["net.request".into(), "native.java".into()],
            patches: vec![],
        });
        let err = Session::new(&source, &page, "searchUrl", "abc", true, None)
            .err()
            .unwrap();
        assert!(err.contains("KERNEL_TOO_OLD:native.java"), "{err}");

        source.runtime = Some(RuntimeSpec {
            compat: ">=2.0".into(),
            ..Default::default()
        });
        let err = Session::new(&source, &page, "searchUrl", "abc", true, None)
            .err()
            .unwrap();
        assert!(err.contains("COMPAT_MISSING"), "{err}");

        // 单源补丁在垫片之后、jsLib 之前执行
        let (mut source, page) = sample("java.customApi()");
        source.runtime = Some(RuntimeSpec {
            patches: vec![RuntimePatch {
                id: super::super::site_shim::bind(&source, "custom", "java.customApi = function(){ return 'patched'; };"),
                code: "java.customApi = function(){ return 'patched'; };".into(),
            }],
            ..Default::default()
        });
        let js = Session::new(&source, &page, "searchUrl", "abc", true, None).unwrap();
        assert_eq!(js.field("searchUrl", String::new()).unwrap(), "patched");
        let mut another = source.clone();
        another.id.push('2');
        let err = Session::new(&another, &page, "searchUrl", "abc", true, None).err().unwrap();
        assert!(err.starts_with("SITE_SHIM_INVALID"));
    }

    #[test]
    fn relative_script_link_falls_back_to_source_directory_for_local_json() {
        let (mut source, _) = sample("");
        source.url = "https://example.org/books".into();
        for (base, expected) in [
            ("data:application/json,{}", "https://example.org/books/chapter"),
            ("https://example.org/item/index", "https://example.org/item/chapter"),
        ] {
            let target = Session::resolve_target("ruleToc.chapterUrl", "chapter".into(), &source, base);
            assert_eq!(target.unwrap(), expected);
        }
    }

    #[test]
    fn library_limit_is_separate_from_field_scripts() {
        let (mut source, page) = sample("libHelper()");
        // 200 KiB > 旧统一的 128 KiB 上限，但在新的 jsLib 512 KiB 上限内
        source.scripts.as_mut().unwrap().library =
            format!("function libHelper() {{ return 'ok'; }}\n{}", "// pad\n".repeat(30_000));
        let js = Session::new(&source, &page, "searchUrl", "abc", true, None).unwrap();
        assert_eq!(js.field("searchUrl", String::new()).unwrap(), "ok");

        source.scripts.as_mut().unwrap().library = "// pad\n".repeat(40_000); // 280_000 B 仍在 512 KiB 内
        assert!(Session::new(&source, &page, "searchUrl", "abc", true, None).is_ok());

        source.scripts.as_mut().unwrap().library = "// pad\n".repeat(80_000); // 560_000 B 超 512 KiB
        let err = Session::new(&source, &page, "searchUrl", "abc", true, None)
            .err()
            .unwrap();
        assert!(err.contains("jsLib"), "{err}");

        let (mut source, page) = sample("result");
        source.scripts.as_mut().unwrap().library.clear();
        source
            .scripts
            .as_mut()
            .unwrap()
            .fields
            .get_mut("searchUrl")
            .unwrap()
            .code = format!("'{}'", "x".repeat(130 * 1024));
        let err = Session::new(&source, &page, "searchUrl", "abc", true, None)
            .err()
            .unwrap();
        assert!(err.contains("字段脚本"), "{err}");
    }

    #[test]
    fn interactions_and_unknown_apis_fail_without_crashing_the_session() {
        let (source, page) = sample("java.startBrowserAwait('https://example.org/x', 't')");
        let js = Session::new(&source, &page, "searchUrl", "abc", true, None).unwrap();
        assert!(js.field("searchUrl", String::new()).is_err());

        let (source, page) = sample("Packages.io.legato.internal.Thing.work()");
        let js = Session::new(&source, &page, "searchUrl", "abc", true, None).unwrap();
        let err = js.field("searchUrl", String::new()).unwrap_err();
        assert!(err.contains("LEGADO_API_UNSUPPORTED:io.legato.internal.Thing.work"), "{err}");

        let (source, page) = sample("java.startBrowserAwait('https://example.org/x', 't')");
        let js = Session::new(&source, &page, "searchUrl", "abc", true, None).unwrap();
        let err = js.field("searchUrl", String::new()).unwrap_err();
        assert!(err.contains("INTERACTION_REQUIRED:startBrowserAwait"), "{err}");

        let (source, page) = sample("java.toast('hi') + 'ok'");
        let js = Session::new(&source, &page, "searchUrl", "abc", true, None).unwrap();
        assert_eq!(js.field("searchUrl", String::new()).unwrap(), "ok");
    }
    #[test]
    fn compat_crypto_and_text_run_through_kernel_primitives() {
        let (source, page) = sample(
            "var c = java.createSymmetricCrypto('AES/CBC/PKCS5Padding', '0123456789abcdef', 'fedcba9876543210'); \
             var x = c.encryptBase64('hello'); \
             var Cipher = Packages.javax.crypto.Cipher; \
             var ks = new Packages.javax.crypto.spec.SecretKeySpec(java.strToBytes('0123456789abcdef'), 'AES'); \
             var c2 = Cipher.getInstance('AES/CBC/PKCS5Padding'); \
             c2.init(Cipher.ENCRYPT_MODE, ks, new Packages.javax.crypto.spec.IvParameterSpec('fedcba9876543210')); \
             [x, c.decryptStr(x), java.aesBase64DecodeToString(x, '0123456789abcdef', 'AES/CBC/PKCS5Padding', 'fedcba9876543210'), \
              Packages.android.util.Base64.encodeToString(c2.doFinal('hello'), 2)].join('|')",
        );
        let js = Session::new(&source, &page, "searchUrl", "abc", true, None).unwrap();
        assert_eq!(
            js.field("searchUrl", String::new()).unwrap(),
            "e+3OsGVfOJQQaXifNkYgkQ==|hello|hello|e+3OsGVfOJQQaXifNkYgkQ=="
        );

        // AES/GCM 与 Node/OpenSSL 结果一致
        let (source, page) = sample(
            "var g = java.createSymmetricCrypto('AES/GCM/NoPadding', '0123456789abcdef', '123456789012'); \
             var gx = g.encryptBase64('hello'); gx + '|' + g.decryptStr(gx)",
        );
        let js = Session::new(&source, &page, "searchUrl", "abc", true, None).unwrap();
        assert_eq!(
            js.field("searchUrl", String::new()).unwrap(),
            "rjQumYQ5QKqwWJbGIWCAbWpW0qyx|hello"
        );

        // 简繁转换走内置 OpenCC 词表
        let (source, page) = sample("java.s2t('头发') + '|' + java.s2t('汉字') + '|' + java.t2s('電腦')");
        let js = Session::new(&source, &page, "searchUrl", "abc", true, None).unwrap();
        assert_eq!(js.field("searchUrl", String::new()).unwrap(), "頭髮|漢字|电脑");
    }

    #[test]
    fn field_scripts_receive_json_rows_as_objects_and_apply_path_suffix() {
        let (mut source, page) = sample("result");
        let mut plan = source.scripts.take().unwrap();
        plan.fields.insert(
            "ruleSearch.name".into(),
            ScriptStep {
                code: "result.book_name + '|' + typeof result".into(),
                use_raw: true,
                path: None,
            },
        );
        plan.fields.insert(
            "ruleContent.content".into(),
            ScriptStep {
                code: "JSON.stringify({ content: 'ok-' + result })".into(),
                use_raw: true,
                path: Some("$.content".into()),
            },
        );
        source.scripts = Some(plan);
        let js = Session::new(&source, &page, "ruleSearch", "", true, None).unwrap();
        js.set_row_json(r#"{"book_name":"逆旅"}"#.into());
        assert_eq!(
            js.field("ruleSearch.name", String::new()).unwrap(),
            "逆旅|object"
        );
        js.set_row("正文".into());
        assert_eq!(
            js.field("ruleContent.content", String::new()).unwrap(),
            "ok-正文"
        );
    }

    #[tokio::test]
    async fn shared_store_spans_sessions_and_persists_with_db() {
        use crate::db::Db;
        let db = Db::open_memory().unwrap();
        let scheduler = HostScheduler::new(Some(db.clone()));
        let (source, page) = sample(
            "source.setVariable('token', 't1'); cookie.setCookie('', 'sid=abc'); \
             cache.put('k', 'v'); cache.putMemory('m', 'mem'); book.putVariable('b', '1'); \
             source.getVariable('token')",
        );
        let (_tx, rx) = tokio::sync::watch::channel(());
        let js = Session::new(&source, &page, "searchUrl", "abc", true, Some((scheduler.clone(), rx))).unwrap();
        assert_eq!(js.field("searchUrl", String::new()).unwrap(), "t1");
        drop(js);

        // 新会话（新阶段/页面）能读回上一阶段写入的状态
        let read_code = "[source.getVariable('token'), cookie.getCookie(''), cache.get('k'), book.getVariable('b'), cache.getFromMemory('m')].join('|')";
        let (reader, page2) = sample(read_code);
        // 同源（同 id）：新会话能读回上一阶段写入的状态
        let mut reader = reader;
        reader.id = source.id.clone();
        let (_tx2, rx2) = tokio::sync::watch::channel(());
        let js2 = Session::new(&reader, &page2, "ruleContent", "", true, Some((scheduler.clone(), rx2))).unwrap();
        assert_eq!(js2.field("searchUrl", String::new()).unwrap(), "t1|sid=abc|v|1|mem");

        // 换一个调度器（等价于重启进程）后，持久化 scope 仍在，cacheMem 不在
        let scheduler2 = HostScheduler::new(Some(db));
        let (_tx3, rx3) = tokio::sync::watch::channel(());
        let js3 = Session::new(&reader, &page2, "ruleContent", "", true, Some((scheduler2.clone(), rx3))).unwrap();
        assert_eq!(js3.field("searchUrl", String::new()).unwrap(), "t1|sid=abc|v|1|");

        // 按书源隔离
        let (other, _) = legado::convert_legado(&serde_json::json!({
            "bookSourceName": "other", "bookSourceUrl": "https://other.example", "searchUrl": "@js:source.getVariable('token')"
        }))
        .unwrap();
        let (_tx4, rx4) = tokio::sync::watch::channel(());
        let js4 = Session::new(&other, &page, "searchUrl", "x", true, Some((scheduler.clone(), rx4))).unwrap();
        assert_eq!(js4.field("searchUrl", String::new()).unwrap(), "");
    }

    fn login_fixture() -> serde_json::Value {
        serde_json::from_str(include_str!("../../../tests/fixtures/login-source.json")).unwrap()
    }

    fn renamed_login_fixture() -> serde_json::Value {
        let text = include_str!("../../../tests/fixtures/login-source.json")
            .replace("光遇聚合", "改名站点")
            .replace("first.example", "alpha.example")
            .replace("second.example", "beta.example");
        serde_json::from_str(&text).unwrap()
    }

    fn recording_ui(calls: Arc<Mutex<Vec<(String, Vec<serde_json::Value>)>>>) -> UiHandler {
        Arc::new(move |name, args| {
            let args: Vec<serde_json::Value> = serde_json::from_str(args).unwrap_or_default();
            calls.lock().unwrap().push((name.to_string(), args.clone()));
            Ok(match name {
                "startBrowserAwait" | "reLoginView" => serde_json::json!({
                    "ok": true, "code": 200,
                    "url": args.first().and_then(|v| v.as_str()).unwrap_or(""),
                    "headers": {}, "body": ""
                })
                .to_string(),
                _ => String::new(),
            })
        })
    }

    fn login_action(source: &BookSource, name: &str) -> String {
        source
            .login
            .as_ref()
            .unwrap()
            .ui
            .iter()
            .find(|item| item.name == name)
            .and_then(|item| item.action.clone())
            .unwrap_or_else(|| panic!("missing login action {name}"))
    }

    #[test]
    fn login_source_keeps_js_lib_and_actions_without_inferring_static_url() {
        for raw in [login_fixture(), renamed_login_fixture()] {
            let (source, _) = legado::convert_legado(&raw).unwrap();
            let login = source.login.as_ref().expect("login config");
            assert_eq!(login.ui.len(), 8);
            assert_eq!(login.ui[3].action.as_deref(), Some("login(true)"));
            assert!(login.script.contains("function user()"));
            // BaseUrl() + '/user' 属于运行时动态计算，不提取也不猜测固定地址。
            assert!(login.web_url.is_none());
            assert!(source.login_url.is_none());
            // 没有字段脚本时也必须为登录脚本保留 jsLib。
            let scripts = source.scripts.as_ref().expect("jsLib kept for login");
            assert!(scripts.fields.is_empty());
            assert!(scripts.library.contains("function BaseUrl"));
        }
    }

    #[tokio::test]
    async fn login_actions_follow_source_state_and_read_latest_route() {
        let scheduler = HostScheduler::new(None);
        let calls: Arc<Mutex<Vec<(String, Vec<serde_json::Value>)>>> = Arc::new(Mutex::new(Vec::new()));
        let ui = recording_ui(calls.clone());
        let (source, _) = legado::convert_legado(&login_fixture()).unwrap();
        let has_call = |name: &str, text: &str| {
            calls.lock().unwrap().iter().any(|(n, args)| {
                n == name && args.iter().any(|v| v.as_str().is_some_and(|s| s.contains(text)))
            })
        };
        let browser_urls = || -> Vec<String> {
            calls
                .lock()
                .unwrap()
                .iter()
                .filter(|(n, _)| n == "startBrowserAwait")
                .filter_map(|(_, args)| args.first().and_then(|v| v.as_str()).map(str::to_string))
                .collect()
        };

        let out = run_login_action(
            &scheduler, &source, &login_action(&source, "登录账号"),
            serde_json::json!({}), Some(ui.clone()),
        ).await.unwrap();
        assert_eq!(out.value, "false");
        assert!(has_call("longToast", "请先输入账号密码"));

        calls.lock().unwrap().clear();
        let out = run_login_action(
            &scheduler, &source, &login_action(&source, "登录账号"),
            serde_json::json!({"邮箱": "not-an-email", "密码": "pw"}), Some(ui.clone()),
        ).await.unwrap();
        assert_eq!(out.value, "false");
        assert!(has_call("longToast", "请输入正确的邮箱格式"));

        calls.lock().unwrap().clear();
        run_login_action(
            &scheduler, &source, &login_action(&source, "注册账号"),
            serde_json::json!({}), Some(ui.clone()),
        ).await.unwrap();
        assert_eq!(browser_urls(), vec!["https://first.example/register"]);
        assert!(has_call("startBrowserAwait", "光遇看书注册"));

        calls.lock().unwrap().clear();
        run_login_action(
            &scheduler, &source, &login_action(&source, "用户后台"),
            serde_json::json!({}), Some(ui.clone()),
        ).await.unwrap();
        assert!(browser_urls().is_empty());
        assert!(has_call("longToast", "请先登陆"));

        // 模拟已保存令牌：用户后台由原书源动作在点击时按当前线路生成地址。
        scheduler
            .store_set(&source.id, "cookie", "https://first.example", "qttoken=abcdef123456789")
            .unwrap();
        calls.lock().unwrap().clear();
        run_login_action(
            &scheduler, &source, &login_action(&source, "用户后台"),
            serde_json::json!({}), Some(ui.clone()),
        ).await.unwrap();
        assert_eq!(browser_urls(), vec!["https://first.example/user"]);

        // 切线动作写入源变量，下一次动作必须读取最新线路。
        run_login_action(
            &scheduler, &source, &login_action(&source, "切换线路"),
            serde_json::json!({}), Some(ui.clone()),
        ).await.unwrap();
        calls.lock().unwrap().clear();
        run_login_action(
            &scheduler, &source, &login_action(&source, "用户后台"),
            serde_json::json!({}), Some(ui.clone()),
        ).await.unwrap();
        assert_eq!(browser_urls(), vec!["https://second.example/user"]);

        // 注销动作清理脚本 Cookie，之后用户后台不再打开页面。
        run_login_action(
            &scheduler, &source, &login_action(&source, "退出登录"),
            serde_json::json!({}), Some(ui.clone()),
        ).await.unwrap();
        assert_eq!(scheduler.store_get(&source.id, "cookie", "https://first.example"), "");
        assert_eq!(scheduler.store_get(&source.id, "cookie", "https://second.example"), "");
        calls.lock().unwrap().clear();
        run_login_action(
            &scheduler, &source, &login_action(&source, "用户后台"),
            serde_json::json!({}), Some(ui.clone()),
        ).await.unwrap();
        assert!(browser_urls().is_empty());
        assert!(has_call("longToast", "请先登陆"));
    }

    #[tokio::test]
    async fn html_settings_action_cancel_and_apply_update_route() {
        let scheduler = HostScheduler::new(None);
        let (source, _) = legado::convert_legado(&login_fixture()).unwrap();
        let action = login_action(&source, "设置线路");
        let calls: Arc<Mutex<Vec<(String, Vec<serde_json::Value>)>>> = Arc::new(Mutex::new(Vec::new()));
        // 用户取消设置页：保留原线路并提示，不产生半截状态。
        let cancel_calls = calls.clone();
        let cancel: UiHandler = Arc::new(move |name, args| {
            let args: Vec<serde_json::Value> = serde_json::from_str(args).unwrap_or_default();
            cancel_calls.lock().unwrap().push((name.to_string(), args));
            if name == "startBrowserAwait" {
                Err("已取消页面操作".into())
            } else {
                Ok(String::new())
            }
        });
        let out = run_login_action(&scheduler, &source, &action, serde_json::json!({}), Some(cancel))
            .await.unwrap();
        assert_eq!(out.value, "false");
        assert_eq!(scheduler.store_get(&source.id, "source", ""), "");
        assert!(calls.lock().unwrap().iter().any(|(n, args)| n == "longToast" && args.iter().any(|v| v.as_str() == Some("已取消设置"))));

        // 在设置页应用后写入线路，后续动作按新线路生成地址。
        let applied_calls = calls.clone();
        let applied: UiHandler = Arc::new(move |name, args| {
            let args: Vec<serde_json::Value> = serde_json::from_str(args).unwrap_or_default();
            applied_calls.lock().unwrap().push((name.to_string(), args.clone()));
            if name == "startBrowserAwait" {
                return Ok(serde_json::json!({
                    "ok": true, "code": 200, "url": "",
                    "headers": {}, "body": "<html><body><span id=\"routeValue\">https://second.example</span></body></html>"
                }).to_string());
            }
            Ok(String::new())
        });
        let out = run_login_action(&scheduler, &source, &action, serde_json::json!({}), Some(applied))
            .await.unwrap();
        assert_eq!(out.value, "true");
        let data_call = calls.lock().unwrap().iter().find(|(n, _)| n == "startBrowserAwait").cloned().unwrap();
        assert!(data_call.1[0].as_str().unwrap().starts_with("data:text/html;base64,"));
        scheduler.store_set(&source.id, "cookie", "https://first.example", "qttoken=abcdef123456789").unwrap();
        scheduler.store_set(&source.id, "cookie", "https://second.example", "qttoken=abcdef123456789").unwrap();
        calls.lock().unwrap().clear();
        run_login_action(&scheduler, &source, &login_action(&source, "用户后台"), serde_json::json!({}), Some(recording_ui(calls.clone()))).await.unwrap();
        let urls: Vec<_> = calls.lock().unwrap().iter().filter(|(n,_)| n == "startBrowserAwait")
            .filter_map(|(_, args)| args.first().and_then(|v| v.as_str()).map(str::to_string)).collect();
        assert_eq!(urls, vec!["https://second.example/user"]);
    }

    #[tokio::test]
    async fn renamed_login_source_keeps_state_isolated_per_source() {
        let scheduler = HostScheduler::new(Some(crate::db::Db::open_memory().unwrap()));
        let calls: Arc<Mutex<Vec<(String, Vec<serde_json::Value>)>>> = Arc::new(Mutex::new(Vec::new()));
        let ui = recording_ui(calls.clone());
        let (original, _) = legado::convert_legado(&login_fixture()).unwrap();
        let (renamed, _) = legado::convert_legado(&renamed_login_fixture()).unwrap();
        for (source, host) in [(&original, "https://first.example"), (&renamed, "https://alpha.example")] {
            scheduler.store_set(&source.id, "cookie", host, "qttoken=abcdef123456789").unwrap();
        }
        // 只用原书源切线，改名书源的默认线路必须保持自己的第一线路。
        run_login_action(&scheduler, &original, &login_action(&original, "切换线路"), serde_json::json!({}), Some(ui.clone())).await.unwrap();
        for (source, expected) in [(&original, "https://second.example/user"), (&renamed, "https://alpha.example/user")] {
            calls.lock().unwrap().clear();
            run_login_action(&scheduler, source, &login_action(source, "用户后台"), serde_json::json!({}), Some(ui.clone())).await.unwrap();
            let urls: Vec<_> = calls.lock().unwrap().iter().filter(|(n,_)| n == "startBrowserAwait")
                .filter_map(|(_, args)| args.first().and_then(|v| v.as_str()).map(str::to_string)).collect();
            assert_eq!(urls, vec![expected]);
        }
        // 一个书源注销不影响另一个。
        run_login_action(&scheduler, &original, &login_action(&original, "退出登录"), serde_json::json!({}), Some(ui.clone())).await.unwrap();
        assert_eq!(scheduler.store_get(&original.id, "cookie", "https://first.example"), "");
        assert_eq!(scheduler.store_get(&renamed.id, "cookie", "https://alpha.example"), "qttoken=abcdef123456789");
    }

    #[tokio::test]
    async fn login_actions_use_form_values_and_ui_bridge() {
        use std::sync::{Arc, Mutex};
        let raw = serde_json::json!({
            "bookSourceName": "login-ui",
            "bookSourceUrl": "https://example.org",
            "searchUrl": "https://example.org/s?q={{key}}",
            "loginUi": [
                {"name": "邮箱", "type": "text"},
                {"name": "密码", "type": "password"},
                {"name": "登录", "type": "button", "action": "login(true)"},
                {"name": "注册", "type": "button", "action": "register()"}
            ],
            "loginUrl": "function login(flag){ java.longToast('正在登录'); var e = flag ? result.邮箱 : result.get('邮箱'); result.put('备注', 'x'); source.putLoginInfo(JSON.stringify(result)); return e + '|' + result.get('密码') + '|' + result['密码']; }\nfunction register(){ var r = java.startBrowserAwait('https://example.org/register', '注册').body(); return 'reg:' + r; }\nfunction whoami(){ var info = source.getLoginInfoMap(); return info.get('邮箱') + '/' + info['邮箱']; }",
            "ruleSearch": {"bookList": "li", "name": "a@text", "bookUrl": "a@href"}
        });
        let (source, _) = legado::convert_legado(&raw).unwrap();
        let login = source.login.as_ref().expect("login config");
        assert_eq!(login.ui.len(), 4);
        assert_eq!(login.ui[2].action.as_deref(), Some("login(true)"));
        assert!(login.script.contains("function register"));
        let scheduler = HostScheduler::new(None);
        let calls: Arc<Mutex<Vec<(String, String)>>> = Arc::new(Mutex::new(Vec::new()));
        let recorder = calls.clone();
        let ui: UiHandler = Arc::new(move |name: &str, args: &str| {
            recorder.lock().unwrap().push((name.to_string(), args.to_string()));
            if name == "startBrowserAwait" {
                Ok(serde_json::json!({
                    "ok": true, "code": 200, "url": "https://example.org/register",
                    "headers": {}, "body": "<html>注册页</html>"
                })
                .to_string())
            } else {
                Ok(String::new())
            }
        });

        let out = run_login_action(
            &scheduler,
            &source,
            "login(true)",
            serde_json::json!({"邮箱": "a@b.c", "密码": "pw"}),
            Some(ui.clone()),
        )
        .await
        .unwrap();
        assert_eq!(out.value, "a@b.c|pw|pw");
        assert!(calls
            .lock()
            .unwrap()
            .iter()
            .any(|(name, args)| name == "longToast" && args.contains("正在登录")));
        let info = scheduler.store_get(&source.id, "loginInfo", "");
        assert!(info.contains("a@b.c") && info.contains("备注"), "{info}");

        // source.getLoginInfoMap() 同时支持 Map 取值与属性访问
        let out = run_login_action(
            &scheduler,
            &source,
            "whoami()",
            serde_json::json!({}),
            Some(ui.clone()),
        )
        .await
        .unwrap();
        assert_eq!(out.value, "a@b.c/a@b.c");

        // startBrowserAwait 返回 StrResponse 风格对象，桥只记录一次交互
        let out = run_login_action(
            &scheduler,
            &source,
            "register()",
            serde_json::json!({}),
            Some(ui.clone()),
        )
        .await
        .unwrap();
        assert_eq!(out.value, "reg:<html>注册页</html>");
        let last = calls.lock().unwrap().iter().rev().find(|(n, _)| n == "startBrowserAwait").cloned().unwrap();
        assert_eq!(last.1, r#"["https://example.org/register","注册",true]"#);

        // 无头（无 UI 处理器）：网页交互返回 INTERACTION_REQUIRED
        let err = run_login_action(&scheduler, &source, "register()", serde_json::json!({}), None)
            .await
            .unwrap_err();
        assert!(err.contains("INTERACTION_REQUIRED:startBrowserAwait"), "{err}");

        // 无登录配置 / 空动作明确拒绝
        let (plain, _) = legado::convert_legado(&serde_json::json!({
            "bookSourceName": "plain", "bookSourceUrl": "https://example.org",
            "searchUrl": "https://example.org/s?q={{key}}"
        }))
        .unwrap();
        assert!(run_login_action(&scheduler, &plain, "login(true)", serde_json::json!({}), None)
            .await
            .unwrap_err()
            .contains("没有登录配置"));
        assert!(run_login_action(&scheduler, &source, "  ", serde_json::json!({}), None)
            .await
            .unwrap_err()
            .contains("登录动作不能为空"));
    }

    #[tokio::test]
    async fn with_ui_bridge_handles_interactions_and_keeps_headless_default() {
        use std::sync::{Arc, Mutex};
        let (source, page) = sample(
            "java.longToast('正在验证'); java.startBrowserAwait('https://example.org/v', '真人验证', true).body()",
        );
        let scheduler = HostScheduler::new(None);
        let calls: Arc<Mutex<Vec<(String, String)>>> = Arc::new(Mutex::new(Vec::new()));
        let recorder = calls.clone();
        let ui: UiHandler = Arc::new(move |name: &str, args: &str| {
            recorder.lock().unwrap().push((name.to_string(), args.to_string()));
            if name == "startBrowserAwait" {
                Ok(serde_json::json!({
                    "ok": true, "code": 200, "url": "https://example.org/v",
                    "headers": {}, "body": "验证后的页面"
                })
                .to_string())
            } else {
                Ok(String::new())
            }
        });
        let run = |_: &BookSource, _: &FetchedPage, js: &Session| {
            js.field("searchUrl", String::new())
        };
        let (_, value) = with_ui(Some(ui.clone()), parse(&scheduler, &source, "searchUrl", page.clone(), "", run))
            .await
            .unwrap();
        assert_eq!(value, "验证后的页面");
        let seen = calls.lock().unwrap().clone();
        assert!(seen.iter().any(|(name, args)| name == "longToast" && args.contains("正在验证")));
        assert!(seen.iter().any(|(name, args)| name == "startBrowserAwait" && args.contains("真人验证")));

        // 未设置作用域 / None：toast 忽略，网页交互返回 INTERACTION_REQUIRED
        let err = parse(&scheduler, &source, "searchUrl", page.clone(), "", run)
            .await
            .err()
            .unwrap();
        assert!(err.contains("INTERACTION_REQUIRED:startBrowserAwait"), "{err}");
        let err = with_ui(None, parse(&scheduler, &source, "searchUrl", page, "", run))
            .await
            .err()
            .unwrap();
        assert!(err.contains("INTERACTION_REQUIRED:startBrowserAwait"), "{err}");
    }
}
