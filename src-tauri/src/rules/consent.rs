//! Only native prompts can grant access. The frontend can list or revoke existing decisions.
use super::engine::VerificationWait;
use crate::{
    db::{source_access::revision, Db},
    models::BookSource,
};
use std::sync::Arc;
use tauri::Emitter;
use tauri_plugin_dialog::{
    DialogExt, MessageDialogButtons, MessageDialogKind, MessageDialogResult,
};
use tokio::sync::{oneshot, Mutex, OnceCell};

/// 仅用于判断书源是否需要跨站授权。Cookie、私有请求头和 POST 转发仍按真实 origin 处理。
pub(super) fn same_source_site(site: &url::Url, target: &url::Url) -> bool {
    if !matches!(site.scheme(), "http" | "https")
        || site.scheme() != target.scheme()
        || site.port_or_known_default() != target.port_or_known_default()
        || [site, target].iter().any(|u| !u.username().is_empty() || u.password().is_some())
    {
        return false;
    }
    if site.host() == target.host() {
        return true;
    }
    let (Some(a), Some(b)) = (site.domain(), target.domain()) else {
        return false;
    };
    fn www_alias(host: &str, bare: &str) -> bool {
        bare.contains('.') && !bare.starts_with("www.") && host.strip_prefix("www.") == Some(bare)
    }
    www_alias(a, b) || www_alias(b, a)
}

static DIALOG: Mutex<()> = Mutex::const_new(());
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Step {
    /// 跨站请求：同意此地址 / 同意所有地址 / 拒绝
    Request,
    /// 脚本补充请求：同意此地址 / 同意所有地址 / 拒绝
    Supplement,
    /// 一次性确认（转发敏感数据、保存本地地址）：允许 / 取消
    Confirm,
}
/// 一次脚本补充请求（java.ajax 等）的可披露信息。只含请求头名称，不含地址路径、查询值和头值。
pub(super) struct ScriptAccess<'a> {
    pub origin: &'a str,
    pub method: &'a str,
    /// 需在弹窗中逐条列出的附加请求头：(显示名, 是否属于需单独授权的敏感头)
    pub headers: &'a [(String, bool)],
    pub body: bool,
    pub insecure: bool,
    pub same_site: bool,
}

// Only unit tests run authored HTTP fixtures on a loopback port.
pub(super) fn test_loopback(origin: &str) -> bool {
    cfg!(test) && origin.starts_with("http://127.0.0.1:")
}

fn header_notice(name: &str) -> &'static str {
    match name.to_ascii_lowercase().as_str() {
        "cookie" => "可能含登录状态或设备标识",
        "authorization" | "proxy-authorization" => "可能含登录凭据",
        "referer" | "origin" => "会告知来源页面地址",
        "x-forwarded-for" | "x-real-ip" | "forwarded" => "可能暴露本机网络信息",
        _ => "自定义字段，可能含令牌、账号或设备信息",
    }
}

fn summarize(names: &[&str]) -> String {
    match names {
        [] => String::new(),
        [one] => one.to_string(),
        [first, second] => format!("{first}、{second}"),
        [first, second, ..] => format!("{first}、{second} 等"),
    }
}

const GRANT_NOTICE: &str = "· 授权范围：「同意此地址」始终允许当前书源版本访问该站点。「同意所有地址」始终允许当前书源版本访问任意站点并替换已有的单站授权，包括今后新增的公网地址。\n· 两种选择都允许普通阅读、脚本联网、POST 和 HTTPS 认证头，搜索、校验和后台预读共享授权。脚本可能向授权站点发送账号令牌。仅对可信书源授权。脚本更新后需重新确认，可在书源详情撤销。";

/// 弹窗第一段是问题，`\n\n` 之后是完整展示的逐条风险说明（无折叠、无「更多」）。
fn script_warning(access: &ScriptAccess<'_>, source: &str) -> String {
    let credential: Vec<&str> = access
        .headers
        .iter()
        .filter(|(_, sensitive)| *sensitive)
        .map(|(name, _)| name.as_str())
        .collect();
    let mut question = format!(
        "是否允许书源脚本向 {} 发起 {} 请求",
        access.origin, access.method
    );
    if !credential.is_empty() {
        question.push_str(&format!("，并附带 {} 请求头", summarize(&credential)));
    } else if access.body {
        question.push_str("，并提交请求正文");
    }
    if access.insecure {
        question.push_str("（未加密连接）");
    }
    question.push('？');

    let site = url::Url::parse(source)
        .ok()
        .map(|u| u.origin().ascii_serialization())
        .unwrap_or_else(|| "名称型书源，无固定站点".to_string());
    let target_line = if access.same_site {
        format!("· 目标站点：{}（属于书源站点）", access.origin)
    } else {
        format!("· 目标站点：{}（书源站点为 {site}，属于站外额外联网）", access.origin)
    };
    let method_line = match (access.method, access.body) {
        ("POST", true) => "· 请求方式：POST，会提交请求正文，正文可能含搜索词、账号或设备信息".to_string(),
        ("POST", false) => "· 请求方式：POST，提交数据".to_string(),
        ("HEAD", _) => "· 请求方式：HEAD，检查站点是否可用".to_string(),
        (method, _) => format!("· 请求方式：{method}，获取数据"),
    };
    let headers_line = if access.headers.is_empty() {
        "· 附带请求头：无额外请求头".to_string()
    } else {
        let list = access
            .headers
            .iter()
            .map(|(name, _)| format!("{name}（{}）", header_notice(name)))
            .collect::<Vec<_>>()
            .join("、");
        format!("· 附带请求头：{list}")
    };
    let mut lines = vec![target_line, method_line, headers_line];
    if access.insecure {
        lines.push("· 连接方式：未加密的 HTTP，传输内容可能被截获或篡改".into());
    }
    lines.push(format!("· 发起方：书源脚本（java.ajax 等），每个脚本会话最多 {} 次补充请求", super::script::MAX_SCRIPT_REQUESTS));
    lines.push("· 数据去向：目标站点会收到本次请求内容，可能包括搜索词、书籍标识、账号或设备信息".into());
    format!("{question}\n\n{}", lines.join("\n"))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Choice {
    Primary,
    Other,
    Deny,
}
type Prompt = dyn Fn(String, Step, oneshot::Sender<Choice>) + Send + Sync;

struct Binding {
    db: Db,
    id: String,
    site: String,
    revision: String,
}

#[derive(Clone, Default)]
pub(crate) struct Consent {
    prompt: Option<Arc<Prompt>>,
    binding: Option<Arc<Binding>>,
    changed: Option<Arc<dyn Fn(&str) + Send + Sync>>,
    local_addresses: Arc<OnceCell<bool>>,
    pub(super) blocked: Option<Arc<dyn Fn(&str, &str) + Send + Sync>>,
    #[cfg(test)]
    pub(super) fixture_scope: Option<Arc<FixtureScope>>,
}

#[cfg(test)]
#[derive(Default)]
pub(super) struct FixtureScope {
    pub domains: Vec<String>,
    stopped: std::sync::atomic::AtomicBool,
}

#[cfg(test)]
impl FixtureScope {
    pub fn new(domains: Vec<String>) -> Self { Self { domains, ..Default::default() } }
    pub fn check(&self, target: &url::Url) -> Result<(), String> {
        if self.stopped.load(std::sync::atomic::Ordering::SeqCst) { return Err("FIXTURE_STOPPED".into()); }
        if target.scheme() == "https" && target.port_or_known_default() == Some(443)
            && target.username().is_empty() && target.password().is_none()
            && target.domain().is_some_and(|h| self.domains.iter().any(|d|
                !d.is_empty() && (h == d || h.strip_suffix(d.as_str()).is_some_and(|p| p.ends_with('.'))))) {
            Ok(())
        } else { Err("FIXTURE_SCOPE_DENIED".into()) }
    }
    pub fn observe(&self, status: u16) {
        println!("sample HTTP {status}");
        if matches!(status, 401 | 403 | 407 | 429) {
            self.stopped.store(true, std::sync::atomic::Ordering::SeqCst);
        }
    }
}

impl Consent {
    pub fn bind(mut self, db: Option<&Db>, rule: &BookSource) -> Self {
        if let Some(db) = db {
            self.binding = Some(Arc::new(Binding {
                db: db.clone(),
                id: rule.id.clone(),
                site: rule.url.clone(),
                revision: revision(rule),
            }));
        }
        self
    }

    pub fn foreground(app: &tauri::AppHandle, name: &str) -> Self {
        let events = app.clone();
        let app = app.clone();
        let name: String = name
            .chars()
            .filter(|c| {
                !c.is_control() && !matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
            })
            .take(60)
            .collect();
        Self {
            changed: Some(Arc::new(move |id| {
                let _ = events.emit_to("main", "source-access-changed", id);
            })),
            prompt: Some(Arc::new(move |warning, step, reply| {
                // 只提供两种长期授权：始终允许单个地址、始终允许所有地址；不再提供一次性放行。
                let (primary, other) = match step {
                    Step::Request | Step::Supplement => ("同意此地址", Some("同意所有地址")),
                    Step::Confirm => ("允许", None),
                };
                let buttons = match other {
                    Some(label) => MessageDialogButtons::YesNoCancelCustom(
                        primary.into(),
                        label.into(),
                        "拒绝".into(),
                    ),
                    None => MessageDialogButtons::OkCancelCustom(primary.into(), "取消".into()),
                };
                app.dialog()
                    .message(warning)
                    .title(format!("书源「{name}」"))
                    .kind(MessageDialogKind::Info)
                    .buttons(buttons)
                    .show_with_result(move |result| {
                        let answer = match result {
                            MessageDialogResult::Custom(s) if s == primary => Choice::Primary,
                            MessageDialogResult::Custom(s) if Some(s.as_str()) == other => {
                                Choice::Other
                            }
                            MessageDialogResult::Ok | MessageDialogResult::Yes
                                if other.is_none() =>
                            {
                                Choice::Primary
                            }
                            _ => Choice::Deny,
                        };
                        let _ = reply.send(answer);
                    });
            })),
            ..Default::default()
        }
    }

    async fn question(&self, step: Step, warning: String) -> Choice {
        let Some(prompt) = &self.prompt else {
            return Choice::Deny;
        };
        let (tx, rx) = oneshot::channel();
        prompt(warning, step, tx);
        rx.await.unwrap_or(Choice::Deny)
    }

    async fn ask(&self, warning: String) -> bool {
        if self.prompt.is_none() {
            return false;
        }
        let _wait = VerificationWait::waiting_for("书源授权");
        let _guard = DIALOG.lock().await;
        self.question(Step::Confirm, warning).await == Choice::Primary
    }

    async fn authorize(
        &self,
        binding: &Binding,
        target: &str,
        step: Step,
        permitted: impl Fn() -> bool,
        warning: impl FnOnce() -> String,
    ) -> Result<bool, String> {
        if permitted() {
            return Ok(true);
        }
        if self.prompt.is_none() {
            if let Some(report) = &self.blocked {
                report(target, if step == Step::Supplement { "脚本联网未授权" } else { "站点未授权" });
            }
            return Ok(false);
        }
        let _wait = VerificationWait::waiting_for("书源授权");
        let _guard = DIALOG.lock().await;
        // An earlier prompt may have authorized this request while it waited.
        if permitted() {
            return Ok(true);
        }
        let text = format!("{}\n{GRANT_NOTICE}", warning());
        let origin = match self.question(step, text).await {
            Choice::Primary => Some(target),
            Choice::Other => None,
            Choice::Deny => return Ok(false),
        };
        binding
            .db
            .trust_script(&binding.id, &binding.revision, origin)?;
        if let Some(changed) = &self.changed {
            changed(&binding.id)
        }
        Ok(true)
    }

    pub(super) fn request_allowed(&self, target: &str, method: &str, sensitive: bool) -> bool {
        self.binding.as_ref().is_some_and(|b| {
            b.db
                .permits_request(&b.id, &b.revision, target, method, sensitive)
        })
    }

    // Only called after validation of the destination, method, body and headers.
    // true means this request relies on a revocable saved grant.
    pub(super) async fn request_permission(
        &self,
        source: &str,
        access: &ScriptAccess<'_>,
    ) -> Result<bool, String> {
        let denied = "未允许此次访问";
        if self.binding.as_ref().is_some_and(|b| b.site != source) {
            return Err(denied.into());
        }
        let sensitive = access.headers.iter().any(|(_, sensitive)| *sensitive);
        let target = access.origin;
        if sensitive && (access.insecure || !target.starts_with("https:")) && !test_loopback(target) {
            return Err("禁止通过 HTTP 发送脚本凭据，请使用 HTTPS".into());
        }
        let method = access.method;
        #[cfg(test)]
        if let Some(scope) = &self.fixture_scope {
            scope.check(&url::Url::parse(target).map_err(|_| denied)?)?;
            return Ok(false);
        }
        let Some(binding) = self.binding.as_deref() else {
            // 无本地书源记录时不能写入长期授权。
            let warning = script_warning(access, source);
            return if self.ask(format!("{warning}\n仅允许本次操作，不会保存授权。")).await {
                Ok(false)
            } else {
                Err(denied.into())
            };
        };
        let allowed = self.authorize(
            binding,
            target,
            Step::Supplement,
            || self.request_allowed(target, method, sensitive),
            || script_warning(access, source),
        ).await?;
        if allowed { Ok(true) } else { Err(denied.into()) }
    }

    /// Only the scheme, domain and effective port are shown, never paths, query values or headers.
    pub async fn network(
        &self,
        source: &str,
        raw: &str,
        method: &str,
        purpose: &str,
        force: bool,
    ) -> Result<(), String> {
        let origin = |url: &str| {
            url::Url::parse(url)
                .ok()
                .filter(|u| {
                    matches!(u.scheme(), "http" | "https")
                        && u.username().is_empty()
                        && u.password().is_none()
                })
        };
        let target = origin(raw).ok_or("脚本目标地址无效，无法确认")?;
        #[cfg(test)]
        if let Some(scope) = &self.fixture_scope {
            if force || !matches!(method, "GET" | "POST" | "HEAD") { return Err("FIXTURE_SCOPE_DENIED".into()); }
            return scope.check(&target);
        }
        let site = origin(source);
        if !force && site.as_ref().is_some_and(|u| same_source_site(u, &target)) {
            return Ok(());
        }
        let target = target.origin().ascii_serialization();
        let site = site.map(|u| u.origin().ascii_serialization());
        let site = site.as_deref().unwrap_or("名称型书源，无默认站点");
        let transport = if target.starts_with("http:") {
            "连接未加密，传输内容可能被截获。\n"
        } else {
            ""
        };
        let action = if force && method == "POST" {
            format!("向 {target} 转发可能含登录信息的数据")
        } else if purpose.contains("封面") {
            format!("从 {target} 加载封面")
        } else if matches!(method, "浏览器" | "WebView") {
            format!("打开 {target} 的网页")
        } else if method == "POST" {
            format!("向 {target} 提交数据")
        } else {
            format!("访问 {target}")
        };
        let warning = format!("是否允许书源{action}？\n\n{purpose}\n原站为 {site}，请求方式为 {method}。{transport}目标站点可能收到搜索词、书籍标识或账号信息。");
        let allowed = match &self.binding {
            Some(binding) if binding.site != source => {
                return Err("书源地址已变化，请重新发起请求".into())
            }
            Some(binding) if !force => self.authorize(
                binding,
                &target,
                Step::Request,
                || binding.db.permits_site(&binding.id, &binding.revision, &target),
                || warning,
            ).await?,
            _ => {
                if let Some(report) = &self.blocked {
                    report(&target, "需要前台单独确认");
                }
                self.ask(format!("{warning}\n仅允许本次操作，不会保存授权。")).await
            }
        };
        if allowed {
            Ok(())
        } else {
            Err(format!(
                "SCRIPT_ORIGIN_CONFIRMATION_REQUIRED 未获许可访问 {method} {target}"
            ))
        }
    }

    pub async fn local(&self, action: &str) -> bool {
        *self.local_addresses.get_or_init(|| self.ask(format!(
            "是否允许保存和同步可能含登录信息的{action}地址？\n\n允许后，本次操作中的这类地址可能随搜索缓存、书架、目录或备份保存和同步。取得这些数据的人可能使用你的登录身份。\n\n取消会跳过有风险的搜索结果，或停止当前书籍操作。"
        ))).await
    }

    #[cfg(test)]
    pub fn simulated(yes: bool) -> Self {
        Self {
            prompt: Some(Arc::new(move |_, _, reply| {
                let _ = reply.send(if yes { Choice::Primary } else { Choice::Deny });
            })),
            ..Default::default()
        }
    }

    /// 测试用：绑定数据库并统计弹窗次数；answers 逐次应答，true 为「同意此地址」，缺省为拒绝。
    #[cfg(test)]
    pub(super) fn counted(
        db: &Db,
        rule: &BookSource,
        answers: Vec<bool>,
        prompts: Arc<std::sync::atomic::AtomicUsize>,
    ) -> Self {
        let answers = std::sync::Mutex::new(answers.into_iter());
        Self {
            prompt: Some(Arc::new(move |_, _, reply| {
                prompts.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                let yes = answers.lock().unwrap().next().unwrap_or(false);
                let _ = reply.send(if yes { Choice::Primary } else { Choice::Deny });
            })),
            ..Default::default()
        }
        .bind(Some(db), rule)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> (tempfile::TempDir, Db, BookSource) {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::open(&dir.path().join("test.db")).unwrap();
        let raw = serde_json::json!({
            "bookSourceName":"demo","bookSourceUrl":"https://example.org","searchUrl":"@js:'/s'"
        });
        let (rule, report) = crate::rules::legado::convert_legado(&raw).unwrap();
        db.save_source(&rule, &report, &raw).unwrap();
        (dir, db, rule)
    }

    fn scripted(db: &Db, rule: &BookSource, choices: Vec<(Step, Choice)>) -> Consent {
        let steps = std::sync::Mutex::new(choices.into_iter());
        Consent {
            prompt: Some(Arc::new(move |msg, step, reply| {
                assert!(!msg.contains("PRIVATE"));
                let (expected, answer) = steps.lock().unwrap().next().expect("unexpected question");
                assert_eq!(step, expected);
                if step != Step::Confirm {
                    assert!(msg.contains(GRANT_NOTICE));
                }
                let _ = reply.send(answer);
            })),
            ..Default::default()
        }
        .bind(Some(db), rule)
    }

    const TARGET: &str = "https://api.example.org/PRIVATE?token=PRIVATE";
    async fn visit(c: &Consent, target: &str) -> bool {
        c.network("https://example.org", target, "GET", "test", false)
            .await
            .is_ok()
    }

    #[tokio::test]
    async fn www_alias_needs_no_site_grant_but_forced_post_still_does() {
        let c = Consent::default();
        let bare = "https://suduguu.com";
        let www = "https://WWW.suduguu.com:443/book";
        for (source, target) in [(bare, www), (www, bare)] {
            for method in ["GET", "WebView", "浏览器"] {
                assert!(c.network(source, target, method, "test", false).await.is_ok());
            }
            assert!(c.network(source, target, "POST", "转发", true).await.is_err());
        }
        for target in [
            "http://www.suduguu.com", "https://www.suduguu.com:8443",
            "https://m.suduguu.com", "https://www.suduguu.com.example.org",
            "https://www.www.suduguu.com", "https://user@www.suduguu.com",
        ] {
            assert!(c.network(bare, target, "GET", "test", false).await.is_err());
        }
    }

    fn access<'a>(origin: &'a str, method: &'a str, headers: &'a [(String, bool)]) -> ScriptAccess<'a> {
        ScriptAccess {
            origin,
            method,
            headers,
            body: method == "POST",
            insecure: false,
            same_site: false,
        }
    }

    #[test]
    fn isolated_acceptance_scope_rejects_other_sites_and_stops_on_auth() {
        let scope = FixtureScope::new(vec!["example.org".into()]);
        let valid = url::Url::parse("https://api.example.org/path").unwrap();
        assert!(scope.check(&valid).is_ok());
        for target in ["http://example.org", "https://notexample.org", "https://example.org.evil.test", "https://example.org:9443"] {
            assert!(scope.check(&url::Url::parse(target).unwrap()).is_err());
        }
        scope.observe(401);
        assert!(scope.check(&valid).is_err());
    }

    #[tokio::test]
    async fn http_credentials_are_denied_even_with_global_trust() {
        let (_dir, db, rule) = fixture();
        db.trust_script(&rule.id, &revision(&rule), None).unwrap();
        let bg = Consent::default().bind(Some(&db), &rule);
        let headers = [("Authorization".to_owned(), true)];
        assert!(bg.request_permission(&rule.url, &access("http://api.example.org", "GET", &headers)).await.is_err());
        assert!(bg.request_permission(&rule.url, &access("https://api.example.org", "GET", &headers)).await.unwrap());
        db.revoke_access(&rule.id, None).unwrap();
        assert!(!bg.request_allowed("https://api.example.org", "GET", true));
    }

    #[tokio::test]
    async fn request_consent_is_scoped_and_revocable() {
        let (_dir, db, rule) = fixture();
        let target = "https://example.org";
        let empty: [(String, bool); 0] = [];
        let c = scripted(
            &db,
            &rule,
            vec![
                (Step::Supplement, Choice::Deny),
                (Step::Supplement, Choice::Primary),
            ],
        );
        assert!(c
            .request_permission(&rule.url, &access(target, "GET", &empty))
            .await
            .is_err());
        // 同意此地址：始终允许当前书源版本访问该站点，之后该站点的脚本补充请求不再询问
        assert!(c
            .request_permission(&rule.url, &access(target, "GET", &empty))
            .await
            .unwrap());
        let bg = Consent::default().bind(Some(&db), &rule);
        assert!(bg
            .request_permission(&rule.url, &access(target, "POST", &empty))
            .await
            .unwrap());
        assert!(bg.request_allowed(target, "POST", false));
        assert!(bg.request_allowed(target, "GET", true));
        assert!(bg
            .request_permission(&rule.url, &access("https://other.example", "GET", &empty))
            .await
            .is_err());
        db.revoke_access(&rule.id, Some(target)).unwrap();
        assert!(!c.request_allowed(target, "GET", false));
    }

    #[tokio::test]
    async fn all_addresses_grant_covers_every_origin_without_more_prompts() {
        let (_dir, db, rule) = fixture();
        let empty: [(String, bool); 0] = [];
        let c = scripted(&db, &rule, vec![(Step::Supplement, Choice::Other)]);
        // 同意所有地址：一次授权后该源访问 v1/v2/v3 等任何地址都不再弹窗
        assert!(c
            .request_permission(&rule.url, &access("https://v1.example", "GET", &empty))
            .await
            .unwrap());
        assert!(db.source_access(&rule.id).unwrap().all_script_sites);
        let bg = Consent::default().bind(Some(&db), &rule);
        for origin in [
            "https://v2.example",
            "https://v3.example",
            "http://v4.example",
            "https://api.example.org",
        ] {
            assert!(bg
                .request_permission(&rule.url, &access(origin, "POST", &empty))
                .await
                .unwrap());
        }
    }

    #[tokio::test]
    async fn script_warning_lists_each_risk_and_grants_site_wide() {
        let (_dir, db, rule) = fixture();
        let target = "https://api.example.org";
        let headers = vec![
            ("Cookie".to_string(), true),
            ("X-Token".to_string(), true),
            ("Referer".to_string(), false),
        ];
        let seen = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let log = seen.clone();
        let steps = std::sync::Mutex::new([(Step::Supplement, Choice::Primary)].into_iter());
        let c = Consent {
            prompt: Some(Arc::new(move |msg, step, reply| {
                assert!(!msg.contains("PRIVATE"));
                log.lock().unwrap().push(msg.clone());
                let (expected, answer) = steps.lock().unwrap().next().expect("unexpected question");
                assert_eq!(step, expected);
                if step != Step::Confirm {
                    assert!(msg.contains(GRANT_NOTICE));
                }
                let _ = reply.send(answer);
            })),
            ..Default::default()
        }
        .bind(Some(&db), &rule);
        let access = ScriptAccess {
            origin: target,
            method: "POST",
            headers: &headers,
            body: true,
            insecure: false,
            same_site: false,
        };
        let sensitive = c
            .request_permission(&rule.url, &access)
            .await
            .unwrap();
        assert!(sensitive);
        let texts = seen.lock().unwrap().clone();
        assert_eq!(texts.len(), 1, "所有风险和选项应在一次弹窗内说完");
        let details = &texts[0];
        assert!(details.starts_with(
            "是否允许书源脚本向 https://api.example.org 发起 POST 请求，并附带 Cookie、X-Token 请求头？\n\n· 目标站点："
        ));
        for line in [
            "· 目标站点：https://api.example.org（书源站点为 https://example.org，属于站外额外联网）",
            "· 请求方式：POST，会提交请求正文",
            "· 附带请求头：Cookie（可能含登录状态或设备标识）、X-Token（自定义字段，可能含令牌、账号或设备信息）、Referer（会告知来源页面地址）",
            "· 发起方：书源脚本（java.ajax 等），每个脚本会话最多 16 次补充请求",
            "· 授权范围：「同意此地址」始终允许当前书源版本访问该站点",
            "「同意所有地址」始终允许当前书源版本访问任意站点并替换已有的单站授权",
        ] {
            assert!(details.contains(line), "missing {line:?} in:\n{details}");
        }
        let rev = revision(&rule);
        assert!(db.permits_request(&rule.id, &rev, target, "POST", true));
        assert!(db.permits_request(&rule.id, &rev, target, "POST", false));
        assert!(db.permits_request(&rule.id, &rev, target, "GET", true));
        // 不带敏感头的长期授权不能放行后来携带 Cookie 的请求
        let plain = ScriptAccess {
            origin: "https://plain.example",
            method: "GET",
            headers: &[],
            body: false,
            insecure: false,
            same_site: false,
        };
        db.allow_request(&rule.id, &rev, "https://plain.example", "GET", false)
            .unwrap();
        let cookie = vec![("Cookie".to_string(), true)];
        let with_cookie = ScriptAccess {
            headers: &cookie,
            ..plain
        };
        let bg = Consent::default().bind(Some(&db), &rule);
        assert!(bg.request_permission(&rule.url, &plain).await.unwrap());
        assert!(bg.request_permission(&rule.url, &with_cookie).await.is_err());
        db.revoke_access(&rule.id, Some(target)).unwrap();
        assert!(!db.permits_request(&rule.id, &rev, target, "POST", true));
    }

    #[tokio::test]
    async fn old_read_grant_requires_explicit_upgrade_and_prefetch_reports_only_origin() {
        let (_dir, db, rule) = fixture();
        let origin = "https://api.example.org";
        let scheduler = crate::rules::scheduler::HostScheduler::new(Some(db.clone()));
        let bg = scheduler.prefetch(&rule);
        assert!(!visit(&bg.consent, TARGET).await);
        assert_eq!(scheduler.last_prefetch_denial(&rule.id).unwrap(), "https://api.example.org（站点未授权）");
        db.allow_site(&rule.id, &revision(&rule), Some(origin)).unwrap();
        assert!(visit(&bg.consent, TARGET).await);
        let headers = [("Authorization".to_string(), true)];
        let request = access(origin, "POST", &headers);
        assert!(bg.consent.request_permission(&rule.url, &request).await.is_err());
        assert_eq!(scheduler.last_prefetch_denial(&rule.id).unwrap(), "https://api.example.org（脚本联网未授权）");
        let fg = scripted(&db, &rule, vec![(Step::Supplement, Choice::Primary)]);
        assert!(fg.request_permission(&rule.url, &request).await.unwrap());
        assert!(bg.consent.request_permission(&rule.url, &request).await.unwrap());
        scheduler.forget_source(&rule.id);
        assert!(scheduler.last_prefetch_denial(&rule.id).is_none());
    }

    #[tokio::test]
    async fn reading_and_script_prompts_share_one_decision() {
        let (_dir, db, rule) = fixture();
        let c = scripted(&db, &rule, vec![(Step::Request, Choice::Primary)]);
        let request = access("https://api.example.org", "POST", &[]);
        let (read, script) = tokio::join!(biased; visit(&c, TARGET), c.request_permission(&rule.url, &request));
        assert!(read && script.unwrap());
        let fresh = scripted(&db, &rule, vec![]);
        assert!(fresh.request_permission(&rule.url, &request).await.unwrap());
        assert!(visit(&fresh, TARGET).await);
    }

    #[tokio::test]
    async fn exact_site_survives_restart_and_revocation_is_immediate() {
        let (dir, db, rule) = fixture();
        let c = scripted(&db, &rule, vec![(Step::Request, Choice::Primary)]);
        assert!(visit(&c, TARGET).await);
        assert!(c
            .network(
                &rule.url,
                "https://API.example.org:443/another",
                "POST",
                "test",
                false
            )
            .await
            .is_ok());
        drop(c);
        drop(db);
        let db = Db::open(&dir.path().join("test.db")).unwrap();
        let c = Consent::default().bind(Some(&db), &rule);
        assert!(visit(&c, TARGET).await);
        assert!(c.request_allowed("https://api.example.org", "POST", true));
        for url in [
            "https://api.example.org:8443",
            "http://api.example.org",
            "https://sub.api.example.org",
            "https://api.example.org.evil.invalid",
        ] {
            assert!(!visit(&c, url).await);
            assert!(!c.request_allowed(url, "GET", false));
        }
        let access = db.source_access(&rule.id).unwrap();
        assert_eq!(
            access.script_sites.into_iter().collect::<Vec<_>>(),
            vec!["https://api.example.org"]
        );
        db.revoke_access(&rule.id, Some("https://api.example.org"))
            .unwrap();
        assert!(!visit(&c, TARGET).await);
        assert!(!c.request_allowed("https://api.example.org", "POST", true));
    }

    #[tokio::test]
    async fn all_sites_grant_covers_unknown_and_insecure_sites_and_preserves_other_guards() {
        let (_dir, db, rule) = fixture();
        for answer in [Choice::Deny, Choice::Other] {
            let c = scripted(&db, &rule, vec![(Step::Request, answer)]);
            assert_eq!(visit(&c, TARGET).await, answer == Choice::Other);
            assert_eq!(
                db.source_access(&rule.id).unwrap().all_script_sites,
                answer == Choice::Other
            );
        }
        let c = Consent::default().bind(Some(&db), &rule);
        assert!(visit(&c, "http://new.example.org").await);
        assert!(!c.local("书籍").await);
        assert!(c
            .network(&rule.url, TARGET, "POST", "转发", true)
            .await
            .is_err());
        let mut other = rule.clone();
        other.id.push('2');
        assert!(!visit(&Consent::default().bind(Some(&db), &other), TARGET).await);
        let scheduler =
            crate::rules::scheduler::HostScheduler::new(Some(db.clone())).background(&rule);
        assert!(scheduler.consent.request_allowed("https://new.example.org", "POST", true));
        assert!(scheduler.consent.request_allowed("https://api.example.org", "GET", false));
        // 客户端统一授权不改变无界面内核的预置授权
        assert!(!scheduler.script_permitted(&rule.id, &rule.url, &url::Url::parse(TARGET).unwrap(), "GET"));
        assert!(visit(&scheduler.consent, TARGET).await);
        db.revoke_access(&rule.id, None).unwrap();
        assert!(!visit(&c, TARGET).await);
    }

    #[tokio::test]
    async fn denial_and_cancellation_never_persist() {
        let (_dir, db, rule) = fixture();
        let c = scripted(
            &db,
            &rule,
            vec![(Step::Request, Choice::Deny), (Step::Request, Choice::Deny)],
        );
        assert!(!visit(&c, TARGET).await);
        assert!(!visit(&c, TARGET).await);
        assert!(!visit(&Consent::default().bind(Some(&db), &rule), TARGET).await);
        assert_eq!(db.source_access(&rule.id).unwrap(), Default::default());
    }

    #[test]
    fn backup_does_not_transfer_grants_or_revive_old_script_permissions() {
        let (dir, db, rule) = fixture();
        let rev = revision(&rule);
        let backup = dir.path().join("shelf.db.gz");
        db.allow_site(&rule.id, &rev, None).unwrap();
        db.export_to(&backup).unwrap();
        // Even another database in the same folder must have its own permissions.
        let second = Db::open(&dir.path().join("test.other")).unwrap();
        second.import_from(&backup).unwrap();
        assert!(second.get_source(&rule.id).unwrap().is_some());
        assert_eq!(second.source_access(&rule.id).unwrap(), Default::default());
        let mut changed = rule.clone();
        changed.scripts.as_mut().unwrap().library.push_str("2;");
        let next = revision(&changed);
        second.update_source_rule(&rule.id, &changed).unwrap();
        second.allow_site(&rule.id, &next, None).unwrap();
        second.import_from(&backup).unwrap();
        second.update_source_rule(&rule.id, &changed).unwrap();
        assert!(!second.permits_site(&rule.id, &next, "https://api.example.org"));
        assert!(db.permits_site(&rule.id, &rev, "https://api.example.org"));
    }

    #[tokio::test]
    async fn changed_scripts_invalidate_permission_and_stale_prompts() {
        let (_dir, db, rule) = fixture();
        let rev = revision(&rule);
        db.allow_site(&rule.id, &rev, None).unwrap();
        let mut updated = rule.clone();
        updated.name.push('2');
        updated.timeout_ms = Some(12000);
        db.update_source_rule(&rule.id, &updated).unwrap();
        assert!(db.permits_site(&rule.id, &rev, "https://example.net"));
        updated.scripts.as_mut().unwrap().library.push_str("1;");
        db.update_source_rule(&rule.id, &updated).unwrap();
        assert!(!db.permits_site(&rule.id, &rev, "https://example.net"));
        assert!(db.allow_site(&rule.id, &rev, None).is_err());
        db.update_source_rule(&rule.id, &rule).unwrap();
        assert!(!db.permits_site(&rule.id, &rev, "https://example.net"));
        let mut login = rule.clone();
        login.login = Some(crate::models::SourceLogin {
            script: "login()".into(),
            ..Default::default()
        });
        assert_ne!(revision(&login), rev);
        let mut patch = rule.clone();
        patch
            .runtime
            .get_or_insert_with(Default::default)
            .patches
            .push(super::super::primitives::RuntimePatch {
                id: "demo".into(),
                code: "1".into(),
            });
        assert_ne!(revision(&patch), rev);
        db.allow_site(&rule.id, &rev, None).unwrap();
        db.delete_source(&rule.id).unwrap();
        assert!(!db.permits_site(&rule.id, &rev, "https://example.net"));
    }

    #[tokio::test]
    async fn network_checks_each_exact_origin_without_disclosing_query_or_path() {
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = calls.clone();
        let consent = Consent {
            prompt: Some(Arc::new(move |msg, _, reply| {
                assert!(!msg.contains("PRIVATE"));
                assert!(msg.contains("GET") && msg.contains("example.org"));
                counter.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                let _ = reply.send(Choice::Primary);
            })),
            ..Default::default()
        };
        let site = "https://example.org/PRIVATE";
        consent
            .network(site, "https://EXAMPLE.org:443/a", "GET", "test", false)
            .await
            .unwrap();
        assert_eq!(calls.load(std::sync::atomic::Ordering::Relaxed), 0);
        for (base, target) in [
            (site, "https://api.example.org/PRIVATE?token=PRIVATE"),
            (site, "https://example.org:9443/"),
            (site, "http://example.org/"),
            ("名称型", site),
            (site, "https://example.org.evil.invalid/"),
            ("名称型", site),
        ] {
            let err = Consent::default()
                .network(base, target, "GET", "test", false)
                .await
                .unwrap_err();
            assert!(!err.contains("PRIVATE"));
            consent
                .network(base, target, "GET", "test", false)
                .await
                .unwrap();
        }
        assert_eq!(calls.load(std::sync::atomic::Ordering::Relaxed), 6);
    }

    #[tokio::test]
    async fn local_decision_expires_with_operation_and_dismissal_is_not_consent() {
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = calls.clone();
        let consent = Consent {
            prompt: Some(Arc::new(move |msg, _, reply| {
                counter.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                assert!(msg.contains("10 条") && msg.contains("备份"));
                let _ = reply.send(Choice::Primary);
            })),
            ..Default::default()
        };
        assert!(consent.local("10 条搜索结果").await);
        assert!(consent.clone().local("目录").await);
        assert_eq!(calls.load(std::sync::atomic::Ordering::Relaxed), 1);
        assert!(!Consent::default().local("书籍").await);
        let closed = Consent {
            prompt: Some(Arc::new(|_, _, _| {})),
            ..Default::default()
        };
        assert!(!closed.local("书籍").await);
    }
}
