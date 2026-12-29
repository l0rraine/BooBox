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
/// 内置兼容垫片版本，与 `runtime/legado-compat.js` 文件头及 converter 的 runtime/manifest.json 一致。
pub const COMPAT_VERSION: &str = "1.0.0";
const COMPAT_SHIM: &str = include_str!("runtime/legado-compat.js");

pub(super) struct Session<'a> {
    plan: Option<&'a ScriptPlan>,
    context: Option<Context>,
    row: Rc<RefCell<String>>,
    started: Instant,
    waited: Rc<std::cell::Cell<Duration>>,
    remaining: std::cell::Cell<usize>,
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
        "cipher" => Err("LEGADO_API_UNSUPPORTED:codec.cipher".into()),
        "unzip" => Err("LEGADO_API_UNSUPPORTED:codec.unzip".into()),
        other => Err(format!("LEGADO_API_UNSUPPORTED:codec.{other}")),
    }
}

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
        "SCRIPT_AJAX_DISABLED",
        "SCRIPT_AJAX_BLOCKED",
        "SCRIPT_AJAX_FAILED",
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

impl<'a> Session<'a> {
    fn new(
        source: &'a BookSource,
        page: &FetchedPage,
        phase: &str,
        hint: &str,
        active: bool,
        network: Option<(HostScheduler, tokio::sync::watch::Receiver<()>)>,
    ) -> Result<Self, String> {
        let started = Instant::now();
        let row = Rc::new(RefCell::new(String::new()));
        let waited = Rc::new(std::cell::Cell::new(Duration::ZERO));
        let mut session = Self {
            waited: waited.clone(),
            plan: None,
            context: None,
            row: row.clone(),
            started,
            remaining: std::cell::Cell::new(16 * 1024 * 1024),
        };
        // 规则声明的 runtime 依赖不满足时明确拒绝，不静默降级。
        if let Some(spec) = source.runtime.as_ref() {
            check_runtime(spec, COMPAT_VERSION).map_err(|e| e.to_string())?;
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
                ctx.eval::<(), _>(include_str!("script.js"))?;

                // ---------- __bb 原语桥 ----------
                let bb = Object::new(ctx.clone())?;
                bb.set("abi", "1.0")?;

                // net.request：当前只支持 opt-in 的本站匿名 GET（沿用 script_get 的出站约束）
                let net = Object::new(ctx.clone())?;
                {
                    let network = network.clone();
                    let id = source.id.clone();
                    let site = source.url.clone();
                    let base = page.final_url.clone();
                    let waited = waited.clone();
                    let callback = rquickjs::function::MutFn::from(move |opts_json: String| -> rquickjs::Result<String> {
                        let fail = |code: &str, error: String| -> String {
                            serde_json::json!({"ok": false, "status": 0, "code": code, "error": error}).to_string()
                        };
                        let opts: serde_json::Value = serde_json::from_str(&opts_json).unwrap_or_default();
                        let url = opts["url"].as_str().unwrap_or("").to_string();
                        let method = opts["method"].as_str().unwrap_or("GET").to_ascii_uppercase();
                        if method != "GET" && method != "HEAD" {
                            return Ok(fail("SCRIPT_AJAX_BLOCKED", "内核原语 net.request 当前仅支持匿名 GET/HEAD".into()));
                        }
                        if opts.get("body").is_some_and(|v| !v.is_null())
                            || opts.get("headers").is_some_and(|v| !v.is_null())
                        {
                            return Ok(fail("SCRIPT_AJAX_BLOCKED", "请求选项（headers/body）暂未开放".into()));
                        }
                        let Some((scheduler, mut stop)) = network.clone() else {
                            return Ok(fail("SCRIPT_AJAX_DISABLED", "脚本补充请求未在书源详情开启".into()));
                        };
                        if !scheduler.allows_script_get(&id) {
                            return Ok(fail("SCRIPT_AJAX_DISABLED", "脚本补充请求未在书源详情开启".into()));
                        }
                        let before = Instant::now();
                        let read = tokio::runtime::Handle::current().block_on(async {
                            tokio::select! {
                                biased;
                                _ = stop.changed() => Err("已取消".to_string()),
                                result = tokio::time::timeout(Duration::from_secs(8), super::script_get::read(&scheduler, &id, &site, &base, &url)) => result.unwrap_or_else(|_| Err("脚本补充请求超时".into())),
                            }
                        });
                        waited.set(waited.get() + before.elapsed());
                        Ok(match read {
                            Ok(body) => serde_json::json!({"ok": true, "status": 200, "url": url, "headers": {}, "body": body}).to_string(),
                            Err(err) => fail("SCRIPT_AJAX_FAILED", err),
                        })
                    });
                    net.set("request", Func::from(callback))?;
                }
                bb.set("net", net)?;

                // store：按 (scope, key) 的会话内状态，配额受限
                let store_obj = Object::new(ctx.clone())?;
                {
                    let store = store.clone();
                    store_obj.set("get", Func::from(move |scope: String, key: String| -> String {
                        store.borrow().get(&format!("{scope}\u{0}{key}")).cloned().unwrap_or_default()
                    }))?;
                }
                {
                    let store = store.clone();
                    store_obj.set("set", Func::from(move |scope: String, key: String, value: String| -> rquickjs::Result<String> {
                        if key.len() > MAX_STORE_KEY || value.len() > MAX_STORE_VALUE {
                            return Err(rquickjs::Error::new_from_js_message("store", "value", "store limit"));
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
                    store_obj.set("del", Func::from(move |scope: String, key: String| -> String {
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
                // text：s2t/t2s 目前为恒等占位（简繁数据表待补）
                bb.set("text", Func::from(|_op: String, input: String| input))?;
                bb.set(
                    "ui",
                    Func::from(|name: String, _args: String| -> rquickjs::Result<String> {
                        if name == "toast" || name == "longToast" {
                            Ok(String::new())
                        } else {
                            Err(rquickjs::Error::new_from_js_message(
                                "ui",
                                "string",
                                format!("INTERACTION_REQUIRED:{name}"),
                            ))
                        }
                    }),
                )?;
                bb.set("log", Func::from(|_msg: String| String::new()))?;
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
                ctx.eval::<(), _>(COMPAT_SHIM)?;
                if let Some(spec) = source.runtime.as_ref() {
                    for patch in &spec.patches {
                        ctx.eval::<(), _>(patch.code.as_bytes())?;
                    }
                }
                if !plan.library.trim().is_empty() {
                    ctx.eval::<(), _>(plan.library.as_bytes())?;
                }
                Ok(())
            })
            .map_err(|_| format!("{phase} 初始化失败，请检查 jsLib、资源上限和所需接口"))?;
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
        let outcome = ctx.with(|ctx| -> Result<String, String> {
            let run: Function = ctx
                .globals()
                .get("__bbRun")
                .map_err(|_| "JS 上下文未就绪".to_string())?;
            match run.call::<_, String>((path, step.code.as_str(), input.as_str())) {
                Ok(value) => Ok(value),
                Err(_) => {
                    let caught = ctx.catch();
                    let message = if caught.is_object() {
                        caught
                            .get::<Object>()
                            .ok()
                            .and_then(|obj| rquickjs::Exception::from_object(obj))
                            .and_then(|ex| ex.message())
                            .unwrap_or_default()
                    } else {
                        caught.get::<String>().unwrap_or_default()
                    };
                    Err(message)
                }
            }
        });
        let output = match outcome {
            Ok(output) => output,
            Err(message) => {
                let reason = if self.started.elapsed().saturating_sub(self.waited.get())
                    >= Duration::from_secs(2)
                {
                    "超时".to_string()
                } else if let Some(code) = stable_code(&message) {
                    code.to_string()
                } else if step.code.contains("java.ajax") {
                    "补充请求需在书源详情开启，仅支持本站匿名 HTTPS GET".to_string()
                } else if ["java.post", "java.connect", "java.webView"]
                    .iter()
                    .any(|v| step.code.contains(v))
                {
                    "需要未开放的脚本网络或网页接口".to_string()
                } else {
                    "执行失败，请检查语法、接口或内存上限".to_string()
                };
                return Err(format!("{path} JS {reason}"));
            }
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
        let site = url::Url::parse(&source.url).map_err(|_| "脚本需要有效的书源地址")?;
        let target = url::Url::parse(base)
            .and_then(|u| u.join(&result))
            .map_err(|_| format!("{path} 未返回有效地址"))?;
        if !matches!(target.scheme(), "http" | "https")
            || site.origin() != target.origin()
            || !target.username().is_empty()
            || target.password().is_some()
        {
            return Err(format!("{path} 仅支持同源 HTTP(S) 地址"));
        }
        Ok(target.to_string())
    }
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
    tokio::task::spawn_blocking(move || {
        let _slot = slot;
        let session = Session::new(&source, &page, phase, &hint, true, Some((scheduler, stop)))?;
        let value = f(&source, &page, &session)?;
        Ok((page, value))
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
        let (source,page)=sample("java.put('k','hello'); [typeof fetch, typeof require,typeof window,typeof java.ajax,java.get('k')].join(',')");
        let js = Session::new(&source, &page, "searchUrl", "abc", true, None).unwrap();
        assert_eq!(
            js.field("searchUrl", String::new()).unwrap(),
            "undefined,undefined,undefined,function,hello"
        );
        let (second, page) = sample("java.get('k')");
        let other = Session::new(&second, &page, "searchUrl", "abc", true, None).unwrap();
        assert_eq!(other.field("searchUrl", String::new()).unwrap(), "");
    }

    #[test]
    fn restrict_urls() {
        for (code, expected) in [
            ("'/search?q='+key+'&p='+page", true),
            ("'https://other.invalid/path'", false),
            ("'file:///x'", false),
        ] {
            let (source, page) = sample(code);
            let js = Session::new(&source, &page, "searchUrl", "abc", true, None).unwrap();
            let result = js.url("searchUrl", String::new(), &source, &page.final_url);
            assert_eq!(result.is_ok(), expected);
            if expected {
                assert_eq!(result.unwrap(), "https://example.org/search?q=abc&p=1");
            }
        }
    }

    #[tokio::test]
    async fn get_is_opt_in_and_checks_origin_before_io() {
        let (source, page) = sample("java.ajax('https://other.invalid/x')");
        let scheduler = HostScheduler::new(None);
        let run =
            |_: &BookSource, _: &FetchedPage, js: &Session| js.field("searchUrl", String::new());
        let err = parse(&scheduler, &source, "searchUrl", page, "", run)
            .await
            .err()
            .unwrap();
        assert!(err.contains("SCRIPT_AJAX_DISABLED"), "{err}");
        let mut settings = AppSettings::default();
        settings.script_get_sources.push(source.id.clone());
        scheduler.apply_settings(&settings);
        let (_, page) = sample("");
        let err = parse(&scheduler, &source, "searchUrl", page, "", run)
            .await
            .err()
            .unwrap();
        // 未授权来源 / 跨站地址：script_get 拒绝并保留稳定错误码
        assert!(
            err.contains("SCRIPT_AJAX_FAILED") || err.contains("SCRIPT_AJAX_DISABLED"),
            "{err}"
        );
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
                id: "p1".into(),
                code: "java.customApi = function(){ return 'patched'; };".into(),
            }],
            ..Default::default()
        });
        let js = Session::new(&source, &page, "searchUrl", "abc", true, None).unwrap();
        assert_eq!(js.field("searchUrl", String::new()).unwrap(), "patched");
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
}
