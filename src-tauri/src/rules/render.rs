use super::{engine::FetchedPage, siteguard};
use crate::models::{BookSource, ExtractKind, RenderOptions};
use url::Url;

pub fn diagnose(source: &BookSource, html: &str) -> String {
    let rule = &source.content.content;
    if rule.expr.is_empty() {
        return "正文规则为空，可能包含未支持的脚本或 XPath".into();
    }
    if rule.kind != ExtractKind::Css {
        return "正文未提取到数据，请核对数据格式与字段路径".into();
    }
    let doc = scraper::Html::parse_document(html);
    let nodes = super::extract::select_list(&doc, &rule.expr);
    let reason = if nodes.is_empty() {
        "正文选择器未匹配"
    } else if nodes.iter().any(|n| n.text().any(|t| !t.trim().is_empty())) {
        "正文节点有文本，提取或清洗后为空"
    } else if source.content.render.is_some() {
        "动态渲染后正文节点仍为空"
    } else {
        "正文节点已匹配但为空，疑似动态加载，请检查 content.render"
    };
    format!("{reason}（规则：{}）", rule.expr)
}

/// Only use the visible page indicator, never a scripted navigation URL.
pub(super) fn page_numbers(html: &str, selector: &str) -> Result<(usize, usize), String> {
    static PAGE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"第\s*(\d+)\s*/\s*(\d+)\s*页").unwrap()
    });
    let doc = scraper::Html::parse_document(html);
    let text = super::extract::select_list(&doc, selector).first()
        .map(|n|n.text().collect::<String>()).unwrap_or_default();
    let pair = PAGE.captures(&text).and_then(|m| Some((m[1].parse().ok()?,m[2].parse().ok()?)));
    pair.filter(|(page,total)| *page > 0 && page <= total)
        .ok_or_else(|| "无法确认正文当前页和总页数，未保存不完整章节".to_owned())
}

pub(super) fn page_url(raw: &str, page: usize) -> Result<String,String> {
    let mut url = Url::parse(raw).map_err(|_|"章节地址无效")?;
    let rest: Vec<_> = url.query_pairs().filter(|(k,_)| k!="page").map(|(k,v)|(k.into_owned(),v.into_owned())).collect();
    url.set_fragment(None);
    url.set_query(None);
    url.query_pairs_mut().extend_pairs(rest).append_pair("page",&page.to_string());
    Ok(url.into())
}

/// 校验首页页码并列出同一章节的后续页地址。任何异常都在保存正文前报错。
pub(super) fn chapter_pages(
    final_url: &str,
    html: &str,
    selector: &str,
    max_pages: usize,
) -> Result<(usize, Vec<String>), String> {
    let (start, total) = page_numbers(html, selector)?;
    if start != 1 || total > max_pages {
        return Err(format!("正文页码异常（第 {start}/{total} 页），未保存不完整章节"));
    }
    let urls = (2..=total)
        .map(|page| page_url(final_url, page))
        .collect::<Result<Vec<_>, _>>()?;
    Ok((total, urls))
}

/// 后续页必须仍显示同一章节的期望页码，避免站点返回重复页、缺页或串章。
pub(super) fn verify_page(html: &str, selector: &str, expected: usize, total: usize) -> Result<(), String> {
    if page_numbers(html, selector)? != (expected, total) {
        return Err(format!("正文第 {expected}/{total} 页返回的页码不符，未保存不完整章节"));
    }
    Ok(())
}

pub(super) struct RenderTarget(Url);

pub(super) async fn target(
    source: &BookSource,
    raw: &str,
    consent: &super::consent::Consent,
) -> Result<RenderTarget, String> {
    let url = Url::parse(raw).map_err(|_| "动态页面地址无效")?;
    if !matches!(url.scheme(), "https" | "http")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("动态页面地址无效".into());
    }
    if source.scripts.is_some() {
        consent
            .network(
                &source.url,
                url.as_str(),
                "WebView",
                "脚本申请加载动态页面",
                false,
            )
            .await?;
    } else if !Url::parse(&source.url).is_ok_and(|base| super::consent::same_source_site(&base, &url)) {
        return Err("动态章节必须与书源同源".into());
    }
    Ok(RenderTarget(url))
}

pub(super) async fn load(
    source: &BookSource,
    raw: RenderTarget,
    options: &RenderOptions,
) -> Result<FetchedPage, String> {
    load_inner(source, raw, options, None, true).await
}

/// Render a non-content rule page (search, detail or directory) in the same
/// isolated WebView used for chapters. Only the engine's own polling script
/// runs in the page; no book-source JavaScript is injected.
pub(super) async fn load_stage(
    source: &BookSource,
    raw: RenderTarget,
    options: &RenderOptions,
    fallback_wait: &str,
) -> Result<FetchedPage, String> {
    load_inner(source, raw, options, Some(fallback_wait), false).await
}

fn stage_wait_for(selector: &str) -> String {
    let first = selector.split("||").next().unwrap_or(selector).trim();
    let first = first.split(":contains(").next().unwrap_or(first);
    let first = first.split(":eq(").next().unwrap_or(first).trim();
    if !first.is_empty() && scraper::Selector::parse(first).is_ok() {
        first.to_string()
    } else {
        "body".into()
    }
}

async fn load_inner(
    source: &BookSource,
    RenderTarget(url): RenderTarget,
    options: &RenderOptions,
    fallback_wait: Option<&str>,
    content_stage: bool,
) -> Result<FetchedPage, String> {
    let raw = url.as_str();
    let scripted = source.scripts.as_ref().is_some_and(|p|p.fields.contains_key("ruleContent.content"));
    if options.mode != "webview"
        || (content_stage && source.content.content.kind != ExtractKind::Css && !scripted)
    {
        return Err("动态正文仅支持 webview 模式与 CSS 提取".into());
    }
    let mut cfg = options.clone();
    if content_stage
        && cfg.wait_for.trim().is_empty()
        && scripted
        && source.content.content.expr.is_empty()
    {
        return Err("脚本提取动态正文需要指定 render.waitFor".into());
    }
    if cfg.wait_for.trim().is_empty() {
        cfg.wait_for = if content_stage {
            source
                .content
                .content
                .expr
                .split("||")
                .map(|v| v.split(":eq(").next().unwrap_or(v))
                .collect::<Vec<_>>()
                .join(",")
        } else {
            stage_wait_for(fallback_wait.unwrap_or("body"))
        };
    }
    scraper::Selector::parse(&cfg.wait_for)
        .map_err(|_| "动态正文 waitFor 必须为有效 CSS 选择器")?;
    cfg.timeout_ms = cfg.timeout_ms.clamp(1000, 300000);
    cfg.stable_ms = cfg.stable_ms.clamp(250, cfg.timeout_ms - 250);
    cfg.min_text_length = cfg.min_text_length.max(1);
    let script = format!(
        "({})({})",
        include_str!("render.js"),
        serde_json::to_string(&cfg).unwrap()
    );
    let started = std::time::Instant::now();
    let result = siteguard::render_chapter(raw, &script, cfg.timeout_ms).await?;
    if Url::parse(&result.final_url).map(|u| u.origin()).ok() != Some(url.origin())
        || result.text.is_empty()
    {
        return Err("动态正文地址改变或未返回页面".into());
    }
    Ok(FetchedPage {
        final_url: result.final_url,
        text: result.text,
        status: result.status,
        attempts: 1,
        ms: started.elapsed().as_millis() as u64,
        headers: Default::default(),
    })
}

#[cfg(desktop)]
pub async fn desktop(
    app: &tauri::AppHandle,
    raw: &str,
    script: &str,
    timeout: u64,
) -> Result<siteguard::BrowserFetchOutcome, String> {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::time::{sleep, Duration};
    static SEQ: AtomicUsize = AtomicUsize::new(0);
    struct Window(tauri::WebviewWindow);
    impl Drop for Window {
        fn drop(&mut self) {
            let _ = self.0.destroy();
        }
    }
    let url = Url::parse(raw).map_err(|_| "章节地址无效")?;
    let origin = url.origin();
    let builder = tauri::WebviewWindowBuilder::new(
        app,
        format!("chapter-{}", SEQ.fetch_add(1, Ordering::Relaxed)),
        tauri::WebviewUrl::External(url),
    );
    // WebView2 requires identical browser flags for all windows in a profile.
    #[cfg(windows)]
    let builder = {
        use tauri::Manager;
        let profile = if cfg!(test) {
            // Never contend with a running app's WebView2 browser process in tests.
            std::env::temp_dir().join(format!("boobox-test-webview-{}", std::process::id()))
        } else {
            app.path()
                .app_local_data_dir()
                .map_err(|e| e.to_string())?
                .join("chapter-webview")
        };
        builder.data_directory(profile)
    };
    let win = Window(
        builder
            .visible(false)
            .focused(false)
            .skip_taskbar(true)
            .inner_size(900., 800.)
            .on_navigation(move |u| u.origin() == origin)
            .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
            .build()
            .map_err(|e| format!("创建正文 WebView 失败：{e}"))?,
    );
    let mut last = String::from("页面尚未就绪");
    let result = tokio::time::timeout(Duration::from_millis(timeout), async {
        loop {
            sleep(Duration::from_millis(250)).await;
            let (tx, mut rx) = tokio::sync::mpsc::channel(1);
            if let Err(error) = win.0
                .eval_with_callback(script.to_owned(), move |v| {
                    let _ = tx.try_send(v);
                })
            {
                // A newly created WebView can briefly refuse script messages
                // while its browser process is still starting. Keep polling
                // until the overall deadline instead of failing on that race.
                last = format!("等待正文页面就绪：{error}");
                continue;
            }
            let raw = rx.recv().await.ok_or("渲染窗口已关闭")?;
            let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) else {
                continue;
            };
            if let Some(msg) = v["pending"].as_str() {
                last = msg.to_owned();
                continue;
            }
            if v.is_object() {
                return siteguard::decode_browser_fetch_payload(&v);
            }
        }
    })
    .await;
    result.unwrap_or_else(|_| Err(format!("动态正文渲染超时：{last}")))
}

#[test]
fn rendered_page_numbers_are_checked() {
    assert_eq!(page_numbers("<h1>标题(第2/5页)</h1>","h1").unwrap(),(2,5));
    assert!(page_numbers("<h1>标题(第/页)</h1>","h1").is_err());
    assert!(page_numbers("<h1>标题(第4/3页)</h1>","h1").is_err());
    assert_eq!(page_url("https://example.org/chapter?lang=zh&page=2#p",3).unwrap(),
        "https://example.org/chapter?lang=zh&page=3");
}

#[test]
fn chapter_pages_follow_same_chapter_and_reject_gaps_or_cross_chapter() {
    let first = r#"<h1 class="pt10">第12章 初遇（第1/3页）</h1>"#;
    let (total, pages) = chapter_pages(
        "https://www.deqixss.com/book/123/456.html?lang=zh&page=1#top",
        first,
        "h1.pt10",
        8,
    )
    .unwrap();
    assert_eq!(total, 3);
    assert_eq!(
        pages,
        vec![
            "https://www.deqixss.com/book/123/456.html?lang=zh&page=2",
            "https://www.deqixss.com/book/123/456.html?lang=zh&page=3",
        ]
    );
    // 单页章节不产生额外请求。
    assert_eq!(
        chapter_pages("https://www.deqixss.com/book/123/456.html", r#"<h1 class="pt10">第12章（第1/1页）</h1>"#, "h1.pt10", 8).unwrap().1.len(),
        0
    );
    // 从第 2 页开始、超出页数上限或没有页码都拒绝整章。
    assert!(chapter_pages("https://www.deqixss.com/c/1.html", r#"<h1 class="pt10">（第2/3页）</h1>"#, "h1.pt10", 8).is_err());
    assert!(chapter_pages("https://www.deqixss.com/c/1.html", first, "h1.pt10", 2).is_err());
    assert!(chapter_pages("https://www.deqixss.com/c/1.html", r#"<h1 class="pt10">第12章</h1>"#, "h1.pt10", 8).is_err());

    // 后续页重复首页、跳到下一页、总页数变化或缺失页码都不能拼进正文。
    assert!(verify_page(first, "h1.pt10", 2, 3).is_err());
    assert!(verify_page(r#"<h1 class="pt10">（第3/3页）</h1>"#, "h1.pt10", 2, 3).is_err());
    assert!(verify_page(r#"<h1 class="pt10">（第2/4页）</h1>"#, "h1.pt10", 2, 3).is_err());
    assert!(verify_page(r#"<h1 class="pt10">（第2/3页）</h1>"#, "h1.pt10", 3, 3).is_err());
    assert!(verify_page(r#"<h1 class="pt10">（第2/3页）</h1>"#, "h1.pt10", 2, 3).is_ok());
}

#[test]
fn stage_wait_for_removes_engine_only_filters() {
    assert_eq!(stage_wait_for("#list > li[data-id]:contains(下一页)"), "#list > li[data-id]");
    assert_eq!(stage_wait_for("#first||#second"), "#first");
    assert_eq!(stage_wait_for("li:eq(2)"), "li");
    assert_eq!(stage_wait_for(""), "body");
}

#[test]
#[cfg(windows)]
#[ignore = "uses a real WebView2 on a local fixture"]
fn webview_scroll_fixture() {
    use std::io::{Read, Write};
    let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/chapter", server.local_addr().unwrap());
    std::thread::spawn(move || {
        for mut socket in server.incoming().take(2).flatten() {
            let mut buffer = [0; 2048];
            let _ = socket.read(&mut buffer);
            let body = r#"<html><body><div id="chapter"></div><script>
              const node = document.querySelector('#chapter');
              setTimeout(()=>{node.innerText='first'; node.style.height='2200px'},300);
              addEventListener('scroll',()=>{setTimeout(()=>{node.innerText='first and last'},300)}, {once:true});
            </script></body></html>"#;
            let _ = write!(socket,"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(),body);
        }
    });
    let mut ctx = tauri::generate_context!();
    ctx.config_mut().app.windows.clear();
    let (tx, rx) = std::sync::mpsc::channel();
    let app = tauri::Builder::default()
        .any_thread()
        .setup(move |app| {
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let script = format!(
                    "({})({})",
                    include_str!("render.js"),
                    serde_json::json!({
                        "waitFor":"#chapter","stableMs":800,"autoScroll":true,"minTextLength":1
                    })
                );
                let result = desktop(&handle, &url, &script, 10000).await.map(|v| v.text);
                let _ = tx.send(result);
                handle.exit(0);
            });
            Ok(())
        })
        .build(ctx)
        .unwrap();
    app.run_return(|_, _| {});
    let html = rx
        .recv_timeout(std::time::Duration::from_secs(2))
        .unwrap()
        .unwrap();
    assert!(html.contains(">first and last</div>"));
}
