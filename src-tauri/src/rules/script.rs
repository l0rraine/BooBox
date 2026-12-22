//! One isolated QuickJS context per phase and page. No filesystem or WebView handles.
use super::{engine::FetchedPage, extract, legado, scheduler::HostScheduler};
use crate::models::*;
use rquickjs::{function::Func, Context, Function, Runtime};
use std::{
    cell::RefCell,
    rc::Rc,
    time::{Duration, Instant},
};

const MAX_TEXT: usize = 4 * 1024 * 1024;
const MAX_SCRIPT: usize = 128 * 1024;

pub(super) struct Session<'a> {
    plan: Option<&'a ScriptPlan>,
    context: Option<Context>,
    row: Rc<RefCell<String>>,
    started: Instant,
    waited: Rc<std::cell::Cell<Duration>>,
    network_error: Rc<RefCell<Option<String>>>,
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
        let network_error = Rc::new(RefCell::new(None));
        let mut session = Self {
            network_error: network_error.clone(),
            waited: waited.clone(),
            plan: None,
            context: None,
            row: row.clone(),
            started,
            remaining: std::cell::Cell::new(16 * 1024 * 1024),
        };
        let Some(plan) = source.scripts.as_ref().filter(|_| active) else {
            return Ok(session);
        };
        if plan.library.len() > MAX_SCRIPT
            || plan.fields.values().any(|s| s.code.len() > MAX_SCRIPT)
        {
            return Err("书源脚本超过 128 KiB".into());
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
                g.set(
                    "__select",
                    Func::from(
                        move |selector: String, kind: String| -> rquickjs::Result<String> {
                            if calls.get() >= 4096 || started.elapsed().saturating_sub(select_wait.get()) > Duration::from_secs(2) {
                                return Err(rquickjs::Error::new_from_js_message(
                                    "selector", "text", "limit",
                                ));
                            }
                            calls.set(calls.get() + 1);
                            Ok(lookup(&row.borrow(), &selector, &kind))
                        },
                    ),
                )?;
                if let Some((scheduler,mut stop))=network.filter(|(s,_)|s.allows_script_get(&source.id)){
                    let site=source.url.clone();
                    let id=source.id.clone();
                    let base=page.final_url.clone();
                    let mut requests=0u8;
                    let callback=rquickjs::function::MutFn::from(move |url:String|->rquickjs::Result<String>{
                        if requests>=2 || network_error.borrow().is_some(){
                            return Err(rquickjs::Error::new_from_js_message("GET","text","request limit"));
                        }
                        requests+=1;
                        let before=Instant::now();
                        let read=tokio::runtime::Handle::current().block_on(async{
                            tokio::select!{
                                biased;
                                _=stop.changed()=>Err("已取消".into()),
                                result=tokio::time::timeout(Duration::from_secs(8),super::script_get::read(&scheduler,&id,&site,&base,&url))=>result.unwrap_or_else(|_|Err("脚本补充请求超时".into())),
                            }
                        });
                        waited.set(waited.get()+before.elapsed());
                        read.map_err(|msg|{
                            network_error.replace(Some(msg));
                            rquickjs::Error::new_from_js_message("GET","text","request failed")
                        })
                    });
                    g.set("__getPublic",Func::from(callback))?;
                }
                ctx.eval::<(), _>(include_str!("script.js"))?;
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
        let output = ctx
            .with(|ctx| {
                let run: Function = ctx.globals().get("__bbRun")?;
                run.call::<_, String>((path, step.code.as_str(), input.as_str()))
            })
            .map_err(|_| {
                if let Some(reason) = self.network_error.borrow().as_ref() {
                    return format!("{path} {reason}");
                }
                let reason = if self.started.elapsed().saturating_sub(self.waited.get())
                    >= Duration::from_secs(2)
                {
                    "超时"
                } else if step.code.contains("java.ajax") {
                    "补充请求需在书源详情开启，仅支持本站匿名 HTTPS GET"
                } else if ["java.post", "java.connect", "java.webView"]
                    .iter()
                    .any(|v| step.code.contains(v))
                {
                    "需要未开放的脚本网络或网页接口"
                } else {
                    "执行失败，请检查语法、接口或内存上限"
                };
                format!("{path} JS {reason}")
            })?;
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
            "undefined,undefined,undefined,undefined,hello"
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
        assert!(err.contains("开启"), "{err}");
        let mut settings = AppSettings::default();
        settings.script_get_sources.push(source.id.clone());
        scheduler.apply_settings(&settings);
        let (_, page) = sample("");
        let err = parse(&scheduler, &source, "searchUrl", page, "", run)
            .await
            .err()
            .unwrap();
        assert!(err.contains("本站"), "{err}");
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
}
