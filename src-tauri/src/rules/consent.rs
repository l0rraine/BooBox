//! Foreground consent belongs to one operation on one source. Never saved to settings.
use super::engine::VerificationWait;
use std::sync::Arc;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tokio::sync::{oneshot, Mutex, OnceCell};

static DIALOG: Mutex<()> = Mutex::const_new(());
type Prompt = dyn Fn(String, oneshot::Sender<bool>) + Send + Sync;

#[derive(Clone, Default)]
pub(crate) struct Consent {
    prompt: Option<Arc<Prompt>>,
    local_addresses: Arc<OnceCell<bool>>,
}

impl Consent {
    pub fn foreground(app: &tauri::AppHandle, name: &str) -> Self {
        let app = app.clone();
        let name: String = name.chars().filter(|c| !c.is_control()).take(60).collect();
        Self {
            prompt: Some(Arc::new(move |warning, reply| {
                app.dialog()
                    .message(format!(
                        "书源「{name}」\n\n{warning}\n\n仅在信任该书源时允许。"
                    ))
                    .title("书源风险确认")
                    .kind(MessageDialogKind::Warning)
                    .buttons(MessageDialogButtons::OkCancelCustom(
                        "本次允许".into(),
                        "取消".into(),
                    ))
                    .show(move |yes| {
                        let _ = reply.send(yes);
                    });
            })),
            ..Default::default()
        }
    }

    async fn ask(&self, warning: String) -> bool {
        let Some(prompt) = &self.prompt else {
            return false;
        };
        let _wait = VerificationWait::waiting_for("书源授权");
        let _guard = DIALOG.lock().await;
        let (tx, rx) = oneshot::channel();
        prompt(warning, tx);
        rx.await.unwrap_or(false)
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
                .map(|u| u.origin().ascii_serialization())
        };
        let target = origin(raw).ok_or("脚本目标地址无效，无法确认")?;
        let site = origin(source);
        if !force && site.as_ref() == Some(&target) {
            return Ok(());
        }
        let site = site.as_deref().unwrap_or("名称型书源，无默认站点");
        let transport = if target.starts_with("http:") {
            "连接未加密，传输内容可能被截获。\n"
        } else {
            ""
        };
        let warning = format!("{purpose}\n书源原站　{site}\n访问目标　{target}\n操作　{method}\n\n{transport}目标站点可能收到搜索词、书籍标识、脚本参数或账号信息。只允许本次访问，不会永久授权。");
        if self.ask(warning).await {
            Ok(())
        } else {
            Err(format!(
                "SCRIPT_ORIGIN_CONFIRMATION_REQUIRED 未获许可访问 {method} {target}"
            ))
        }
    }

    pub async fn local(&self, action: &str) -> bool {
        *self.local_addresses.get_or_init(|| self.ask(format!(
            "{action}的本地地址可能含登录凭据。允许后，本次操作中的这类地址可能随搜索缓存、书架、目录或备份保存和同步。取得这些数据的人可能使用你的登录身份。\n\n取消会跳过有风险的搜索结果，或停止当前书籍操作。"
        ))).await
    }

    #[cfg(test)]
    pub fn simulated(yes: bool) -> Self {
        Self {
            prompt: Some(Arc::new(move |_, reply| {
                let _ = reply.send(yes);
            })),
            ..Default::default()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn network_checks_each_exact_origin_without_disclosing_query_or_path() {
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = calls.clone();
        let consent = Consent {
            prompt: Some(Arc::new(move |msg, reply| {
                assert!(!msg.contains("PRIVATE"));
                assert!(msg.contains("GET") && msg.contains("example.org"));
                counter.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                let _ = reply.send(true);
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
            prompt: Some(Arc::new(move |msg, reply| {
                counter.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                assert!(msg.contains("10 条") && msg.contains("备份"));
                let _ = reply.send(true);
            })),
            ..Default::default()
        };
        assert!(consent.local("10 条搜索结果").await);
        assert!(consent.clone().local("目录").await);
        assert_eq!(calls.load(std::sync::atomic::Ordering::Relaxed), 1);
        assert!(!Consent::default().local("书籍").await);
        let closed = Consent {
            prompt: Some(Arc::new(|_, _| {})),
            ..Default::default()
        };
        assert!(!closed.local("书籍").await);
    }
}
