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
    Request,
    RequestDetails,
    Scope,
    AllSites,
    Once,
    Supplement,
    SupplementDetails,
    OnceDetails,
    AllDetails,
}

impl Step {
    fn message(self, text: &str) -> &str {
        match self {
            Self::Request | Self::Once | Self::Supplement | Self::AllSites => text
                .split_once("\n\n")
                .map_or(text, |(question, _)| question),
            _ => text,
        }
    }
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
}

impl Consent {
    pub fn bind(mut self, db: Option<&Db>, rule: &BookSource) -> Self {
        if let Some(db) = db.filter(|_| rule.scripts.is_some() || rule.login.is_some()) {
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
                let (primary, other) = match step {
                    Step::Request | Step::Supplement => ("允许一次", Some("？ 更多")),
                    Step::Once => ("允许一次", Some("？")),
                    Step::RequestDetails => ("允许一次", Some("始终允许…")),
                    Step::Scope => ("始终允许该站", Some("所有站点…")),
                    Step::AllSites => ("允许所有站点", Some("？")),
                    Step::AllDetails => ("允许所有站点", None),
                    Step::OnceDetails => ("允许一次", None),
                    Step::SupplementDetails => ("允许一次", Some("始终允许")),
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
                    .message(step.message(&warning).to_owned())
                    .title(format!("书源「{name}」"))
                    .kind(if matches!(step, Step::AllSites | Step::AllDetails) {
                        MessageDialogKind::Warning
                    } else {
                        MessageDialogKind::Info
                    })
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
        match self.question(Step::Once, warning.clone()).await {
            Choice::Primary => true,
            Choice::Other => self.question(Step::OnceDetails, warning).await == Choice::Primary,
            Choice::Deny => false,
        }
    }

    async fn authorize(
        &self,
        binding: &Binding,
        target: &str,
        warning: String,
    ) -> Result<bool, String> {
        let permitted = || {
            binding
                .db
                .permits_site(&binding.id, &binding.revision, target)
        };
        if permitted() {
            return Ok(true);
        }
        if self.prompt.is_none() {
            return Ok(false);
        }
        let _wait = VerificationWait::waiting_for("书源授权");
        let _guard = DIALOG.lock().await;
        // An earlier prompt may have authorized this request while it waited.
        if permitted() {
            return Ok(true);
        }
        match self.question(Step::Request, warning.clone()).await {
            Choice::Primary => return Ok(true),
            Choice::Deny => return Ok(false),
            Choice::Other => {}
        }
        match self.question(Step::RequestDetails, warning).await {
            Choice::Primary => return Ok(true),
            Choice::Deny => return Ok(false),
            Choice::Other => {}
        }
        let scope = format!("是否始终允许此书源访问 {target}？");
        let origin = match self.question(Step::Scope, scope).await {
            Choice::Deny => return Ok(false),
            Choice::Primary => Some(target),
            Choice::Other => {
                let warning = format!("是否始终允许此书源访问任意站点并发送可能含账号信息的数据？\n\n当前站点为 {target}。此设置也允许后台访问新站点和未加密地址，会替换已有的单站授权。");
                let choice = self.question(Step::AllSites, warning.clone()).await;
                if choice != Choice::Primary
                    && !(choice == Choice::Other
                        && self.question(Step::AllDetails, warning).await == Choice::Primary)
                {
                    return Ok(false);
                }
                None
            }
        };
        binding
            .db
            .allow_site(&binding.id, &binding.revision, origin)?;
        if let Some(changed) = &self.changed {
            changed(&binding.id)
        }
        Ok(true)
    }

    pub(super) fn site_allowed(&self, target: &str) -> bool {
        self.binding
            .as_ref()
            .is_some_and(|b| b.db.permits_site(&b.id, &b.revision, target))
    }

    pub(super) fn request_allowed(&self, target: &str, method: &str) -> bool {
        self.binding
            .as_ref()
            .is_some_and(|b| b.db.permits_request(&b.id, &b.revision, target, method))
    }

    // Only called after validation of the destination, method, body and headers.
    // true means this request relies on a revocable saved grant.
    pub(super) async fn request_permission(
        &self,
        source: &str,
        target: &str,
        method: &str,
    ) -> Result<bool, String> {
        let denied = "未允许此次访问";
        if self.binding.as_ref().is_some_and(|b| b.site != source) {
            return Err(denied.into());
        }
        if self.request_allowed(target, method) {
            return Ok(true);
        }
        if self.prompt.is_none() {
            return Err(denied.into());
        }
        let _wait = VerificationWait::waiting_for("书源授权");
        let _guard = DIALOG.lock().await;
        if self.request_allowed(target, method) {
            return Ok(true);
        }
        let action = match method {
            "POST" => format!("向 {target} 提交数据"),
            "HEAD" => format!("检查 {target} 是否可用"),
            _ => format!("从 {target} 获取数据"),
        };
        let text = format!("是否允许书源{action}？\n\n书源需要额外联网（{method}），可能发送搜索词、书名等信息。始终允许仅适用于该站点的此类操作，包括后台请求。可在书源详情撤销。");
        match self.question(Step::Supplement, text.clone()).await {
            Choice::Primary => return Ok(false),
            Choice::Deny => return Err(denied.into()),
            Choice::Other => {}
        }
        match self.question(Step::SupplementDetails, text).await {
            Choice::Primary => return Ok(false),
            Choice::Deny => return Err(denied.into()),
            Choice::Other => {}
        }
        let binding = self.binding.as_ref().ok_or(denied)?;
        binding
            .db
            .allow_request(&binding.id, &binding.revision, target, method)?;
        if let Some(changed) = &self.changed {
            changed(&binding.id);
        }
        Ok(true)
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
        let warning = format!("是否允许书源{action}？\n\n{purpose}\n原站为 {site}，请求方式为 {method}。{transport}目标站点可能收到搜索词、书籍标识或账号信息。长期授权也适用于后台和其他请求方式，可在书源详情撤销。");
        let allowed = match &self.binding {
            Some(binding) if binding.site != source => {
                return Err("书源地址已变化，请重新发起请求".into())
            }
            Some(binding) if !force => self.authorize(binding, &target, warning).await?,
            _ => self.ask(warning).await,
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
                if step == Step::AllSites {
                    assert!(msg.contains("任意站点") && msg.contains("账号信息"));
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

    #[tokio::test]
    async fn request_consent_is_scoped_and_revocable() {
        let (_dir, db, rule) = fixture();
        let target = "https://example.org";
        let c = scripted(
            &db,
            &rule,
            vec![
                (Step::Supplement, Choice::Deny),
                (Step::Supplement, Choice::Primary),
                (Step::Supplement, Choice::Other),
                (Step::SupplementDetails, Choice::Other),
            ],
        );
        assert!(c
            .request_permission(&rule.url, target, "GET")
            .await
            .is_err());
        assert!(!c
            .request_permission(&rule.url, target, "GET")
            .await
            .unwrap());
        assert!(!c.request_allowed(target, "GET"));
        assert!(c
            .request_permission(&rule.url, target, "GET")
            .await
            .unwrap());
        let bg = Consent::default().bind(Some(&db), &rule);
        assert!(bg
            .request_permission(&rule.url, target, "GET")
            .await
            .unwrap());
        assert!(!bg.request_allowed(target, "POST"));
        assert!(!bg.site_allowed(target));
        assert!(bg
            .request_permission(&rule.url, "https://other.example", "GET")
            .await
            .is_err());
        db.revoke_access(&rule.id, Some(target)).unwrap();
        assert!(!c.request_allowed(target, "GET"));
    }

    #[test]
    fn details_are_hidden_until_requested() {
        let text = "是否允许访问 example.org？\n\n详细说明";
        for step in [Step::Request, Step::Once, Step::Supplement, Step::AllSites] {
            assert_eq!(step.message(text), "是否允许访问 example.org？");
        }
        assert_eq!(Step::SupplementDetails.message(text), text);
    }

    #[tokio::test]
    async fn exact_site_survives_restart_and_revocation_is_immediate() {
        let (dir, db, rule) = fixture();
        let c = scripted(
            &db,
            &rule,
            vec![
                (Step::Request, Choice::Other),
                (Step::RequestDetails, Choice::Other),
                (Step::Scope, Choice::Primary),
            ],
        );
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
        for url in [
            "https://api.example.org:8443",
            "http://api.example.org",
            "https://sub.api.example.org",
            "https://api.example.org.evil.invalid",
        ] {
            assert!(!visit(&c, url).await);
        }
        let access = db.source_access(&rule.id).unwrap();
        assert_eq!(
            access.origins.into_iter().collect::<Vec<_>>(),
            vec!["https://api.example.org"]
        );
        db.revoke_access(&rule.id, Some("https://api.example.org"))
            .unwrap();
        assert!(!visit(&c, TARGET).await);
    }

    #[tokio::test]
    async fn all_sites_needs_extra_confirmation_and_preserves_other_guards() {
        let (_dir, db, rule) = fixture();
        for answer in [Choice::Deny, Choice::Primary] {
            let c = scripted(
                &db,
                &rule,
                vec![
                    (Step::Request, Choice::Other),
                    (Step::RequestDetails, Choice::Other),
                    (Step::Scope, Choice::Other),
                    (Step::AllSites, answer),
                ],
            );
            assert_eq!(visit(&c, TARGET).await, answer == Choice::Primary);
            assert_eq!(
                db.source_access(&rule.id).unwrap().all_sites,
                answer == Choice::Primary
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
        assert!(!scheduler.allows_script_get(&rule.id));
        assert!(visit(&scheduler.consent, TARGET).await);
        db.revoke_access(&rule.id, None).unwrap();
        assert!(!visit(&c, TARGET).await);
    }

    #[tokio::test]
    async fn one_time_denial_and_cancellation_never_persist() {
        let (_dir, db, rule) = fixture();
        let c = scripted(
            &db,
            &rule,
            vec![
                (Step::Request, Choice::Primary),
                (Step::Request, Choice::Deny),
                (Step::Request, Choice::Other),
                (Step::RequestDetails, Choice::Other),
                (Step::Scope, Choice::Deny),
            ],
        );
        assert!(visit(&c, TARGET).await);
        assert!(!visit(&c, TARGET).await);
        assert!(!visit(&c, TARGET).await);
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
