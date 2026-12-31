//! Headless 内核入口：用与客户端完全相同的 `rules` 引擎执行书源验证。
//!
//! 命令行 `boobox-kernel` 通过 [`handle_request`] 调用：
//! stdin 一段 JSON，stdout 一段 JSON。协议：
//!
//! 请求：
//! - `{"op":"verify","rule":{...boobox/v1...},"keyword":"...","compat":"1.0.0","interactive":false}`
//! - `{"op":"runtime-check","rule":{...},"compat":"1.0.0"}`
//! - `{"op":"login-action","rule":{...},"action":"login(true)","values":{...},"scriptGet":false}`
//! - `{"op":"delivery-check","rule":{...},"compat":"1.0.0"}`
//! - `{"op":"version"}`
//!
//! 响应：
//! - `{"ok":true,"kernel":"0.1.0","compat":"1.0.0","result":SourceTestResult}`
//! - `{"ok":false,"code":"BAD_RULE|KERNEL_TOO_OLD|COMPAT_MISSING|...","error":"..."}`

use crate::models::{AppSettings, BookSource};
use crate::rules::engine::{self, EngineContext};
use crate::rules::front_guard::GuardState;
use crate::rules::primitives::{check_runtime, RuntimeSpec, ABI_VERSION, SUPPORTED_PRIMITIVES};
use crate::rules::scheduler::HostScheduler;
use crate::rules::shim;
use reqwest::cookie::Jar;
use serde::Deserialize;
use std::sync::Arc;

pub const KERNEL_VERSION: &str = env!("CARGO_PKG_VERSION");

/// 从目录加载已校验的兼容垫片缓存（boobox-kernel CLI 用；未调用时默认内置垫片）。
pub fn init_runtime_shim(dir: &std::path::Path) {
    crate::rules::shim::init_from_dir(dir);
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct KernelRequest {
    #[serde(default)]
    op: String,
    #[serde(default)]
    rule: Option<serde_json::Value>,
    #[serde(default)]
    keyword: Option<String>,
    /// 转换端发布版的兼容垫片版本；缺省使用内核内置版本
    #[serde(default)]
    compat: Option<String>,
    /// 是否允许交互（默认 false：无头验证）
    #[serde(default)]
    interactive: bool,
    /// 是否给该源开启脚本补充请求（对应客户端「书源详情开启脚本联网」）
    #[serde(default)]
    script_get: bool,
    /// 仅由受信的 CLI 调用方提供，仅授予已配置的精确 GET 目标。
    #[serde(default)]
    script_get_origins: Vec<String>,
    /// login-action：loginUi 按钮的 action 表达式
    #[serde(default)]
    action: Option<String>,
    /// login-action：登录表单当前值（作为脚本里的 result）
    #[serde(default)]
    values: Option<serde_json::Value>,
}

fn script_settings(req: &KernelRequest, source: &BookSource) -> AppSettings {
    let mut settings = AppSettings::default();
    if req.script_get {
        settings.script_get_sources.push(source.id.clone());
        for origin in &req.script_get_origins {
            settings.script_grants.push(crate::models::ScriptGrant {
                source_id: source.id.clone(), origin: origin.clone(), method: "GET".into(),
            });
        }
    }
    settings
}

fn error_json(code: &str, message: &str) -> String {
    serde_json::json!({
        "ok": false,
        "code": code,
        "error": message,
        "kernel": KERNEL_VERSION,
        "abi": ABI_VERSION,
        "compat": shim::active_version(),
    })
    .to_string()
}

fn runtime_error_code(err: &str) -> &'static str {
    if err.starts_with("KERNEL_TOO_OLD") {
        "KERNEL_TOO_OLD"
    } else if err.starts_with("COMPAT_MISSING") {
        "COMPAT_MISSING"
    } else {
        "RUNTIME_UNSATISFIED"
    }
}

/// 处理一次内核请求：JSON 字符串进，JSON 字符串出。不主动 panic，错误以 `ok:false` 返回。
pub async fn handle_request(input: &str) -> String {
    let req: KernelRequest = match serde_json::from_str(input) {
        Ok(r) => r,
        Err(e) => return error_json("BAD_REQUEST", &e.to_string()),
    };
    match req.op.as_str() {
        "" | "verify" => verify(req).await,
        "runtime-check" => runtime_check(&req),
        "login-action" => login_action(req).await,
        "delivery-check" => delivery_check(&req),
        "version" => serde_json::json!({
            "ok": true,
            "kernel": KERNEL_VERSION,
            "abi": ABI_VERSION,
            "compat": shim::active_version(),
            "primitives": SUPPORTED_PRIMITIVES,
        })
        .to_string(),
        other => error_json("UNKNOWN_OP", other),
    }
}

fn parse_rule(req: &KernelRequest) -> Result<BookSource, String> {
    let value = req
        .rule
        .clone()
        .ok_or_else(|| "缺少 rule".to_string())?;
    let source = serde_json::from_value::<BookSource>(value).map_err(|e| e.to_string())?;
    if req.op != "delivery-check" {
        crate::rules::site_shim::check(&source)?;
    }
    Ok(source)
}

fn runtime_check(req: &KernelRequest) -> String {
    if req.rule.is_none() {
        return error_json("BAD_REQUEST", "缺少 rule");
    }
    let source = match parse_rule(req) {
        Ok(s) => s,
        Err(e) => return error_json("BAD_RULE", &e),
    };
    let spec = source.runtime.clone().unwrap_or_else(RuntimeSpec::default);
    let compat = req.compat.clone().unwrap_or_else(shim::active_version);
    match check_runtime(&spec, &compat) {
        Ok(()) => serde_json::json!({
            "ok": true,
            "kernel": KERNEL_VERSION,
            "abi": ABI_VERSION,
            "compat": compat,
        })
        .to_string(),
        Err(e) => {
            let msg = e.to_string();
            error_json(runtime_error_code(&msg), &msg)
        }
    }
}

/// 按当前内核 ABI 与垫片版本复检规则交付状态（契约 1.3，与客户端 rules::delivery 同一实现）。
fn delivery_check(req: &KernelRequest) -> String {
    if req.rule.is_none() {
        return error_json("BAD_REQUEST", "缺少 rule");
    }
    let source = match parse_rule(req) {
        Ok(s) => s,
        Err(e) => return error_json("BAD_RULE", &e),
    };
    let compat = req.compat.clone().unwrap_or_else(shim::active_version);
    let delivery = crate::rules::delivery::assess(&source, &compat);
    serde_json::json!({
        "ok": true,
        "kernel": KERNEL_VERSION,
        "compat": compat,
        "delivery": delivery,
    })
    .to_string()
}

/// 无头执行登录脚本动作（无 UI：toast/log 忽略，网页交互返回 INTERACTION_REQUIRED）。
async fn login_action(req: KernelRequest) -> String {
    if req.rule.is_none() {
        return error_json("BAD_REQUEST", "缺少 rule");
    }
    let source = match parse_rule(&req) {
        Ok(s) => s,
        Err(e) => return error_json("BAD_RULE", &e),
    };
    let compat = req.compat.clone().unwrap_or_else(shim::active_version);
    if let Some(spec) = source.runtime.as_ref() {
        if let Err(e) = check_runtime(spec, &compat) {
            let msg = e.to_string();
            return error_json(runtime_error_code(&msg), &msg);
        }
    }
    let settings = script_settings(&req, &source);
    let action = req.action.unwrap_or_default();
    let values = req.values.unwrap_or_else(|| serde_json::json!({}));
    let mut scheduler = HostScheduler::new(None);
    scheduler.headless = true;
    scheduler.apply_settings(&settings);
    match crate::rules::script::run_login_action(&scheduler, &source, &action, values, None).await {
        Ok(out) => serde_json::json!({
            "ok": true,
            "kernel": KERNEL_VERSION,
            "compat": compat,
            "result": {"ok": true, "value": out.value, "logs": out.logs},
        })
        .to_string(),
        Err(err) => {
            let code = if err.contains("INTERACTION_REQUIRED") {
                "INTERACTION_REQUIRED"
            } else if err.contains("SCRIPT_AJAX_BLOCKED") {
                "SCRIPT_AJAX_BLOCKED"
            } else if err.contains("SCRIPT_AJAX_LIMIT") {
                "SCRIPT_AJAX_LIMIT"
            } else if err.contains("SCRIPT_AJAX_DISABLED") {
                "SCRIPT_AJAX_DISABLED"
            } else if err.contains("LEGADO_API_UNSUPPORTED") {
                "LEGADO_API_UNSUPPORTED"
            } else if err.contains("KERNEL_TOO_OLD") {
                "KERNEL_TOO_OLD"
            } else if err.contains("COMPAT_MISSING") {
                "COMPAT_MISSING"
            } else {
                "LOGIN_ACTION_FAILED"
            };
            serde_json::json!({
                "ok": false,
                "code": code,
                "error": err,
                "kernel": KERNEL_VERSION,
                "compat": compat,
            })
            .to_string()
        }
    }
}

async fn verify(req: KernelRequest) -> String {
    if req.rule.is_none() {
        return error_json("BAD_REQUEST", "缺少 rule");
    }
    let source = match parse_rule(&req) {
        Ok(s) => s,
        Err(e) => return error_json("BAD_RULE", &e),
    };
    let compat = req.compat.clone().unwrap_or_else(shim::active_version);
    if let Some(spec) = source.runtime.as_ref() {
        if let Err(e) = check_runtime(spec, &compat) {
            let msg = e.to_string();
            return error_json(runtime_error_code(&msg), &msg);
        }
    }
    let settings = script_settings(&req, &source);
    let keyword = req
        .keyword
        .map(|k| k.trim().to_string())
        .filter(|k| !k.is_empty())
        .unwrap_or_else(|| "我的".to_string());
    let jar = Arc::new(Jar::default());
    let client = match engine::make_http_client(jar.clone()) {
        Ok(client) => client,
        Err(e) => return error_json("CLIENT_ERROR", &e),
    };
    let guard = GuardState::new(jar);
    let mut scheduler = HostScheduler::new(None);
    scheduler.headless = true;
    scheduler.apply_settings(&settings);
    let ctx = EngineContext {
        client: &client,
        guard: &guard,
        settings: &settings,
        scheduler: &scheduler,
    };
    let result = engine::test_with_ui(&ctx, &source, &keyword, req.interactive).await;
    serde_json::json!({
        "ok": true,
        "kernel": KERNEL_VERSION,
        "compat": compat,
        "result": result,
    })
    .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn reports_version_and_abi() {
        let out: serde_json::Value =
            serde_json::from_str(&handle_request("{\"op\":\"version\"}").await).unwrap();
        assert_eq!(out["ok"], true);
        assert_eq!(out["abi"], "1.1");
        assert_eq!(out["compat"], shim::active_version());
        assert_eq!(out["primitives"].as_array().unwrap().len(), 8);
    }

    #[tokio::test]
    async fn rejects_malformed_requests_without_panicking() {
        let out: serde_json::Value = serde_json::from_str(&handle_request("{").await).unwrap();
        assert_eq!(out["ok"], false);
        assert_eq!(out["code"], "BAD_REQUEST");

        let out: serde_json::Value =
            serde_json::from_str(&handle_request("{\"op\":\"nope\"}").await).unwrap();
        assert_eq!(out["code"], "UNKNOWN_OP");

        let out: serde_json::Value =
            serde_json::from_str(&handle_request("{\"op\":\"verify\"}").await).unwrap();
        assert_eq!(out["code"], "BAD_REQUEST");
    }

    fn minimal_rule(runtime: serde_json::Value) -> serde_json::Value {
        serde_json::json!({
            "id": "s1",
            "name": "s",
            "url": "https://example.org",
            "search": {
                "url": "https://example.org/search?q={{key}}",
                "list": "class.item@tag.li",
                "name": {"expr": "tag.a@text"},
                "bookUrl": {"expr": "tag.a@href"}
            },
            "runtime": runtime
        })
    }

    #[tokio::test]
    async fn runtime_check_reports_kernel_too_old_and_compat_missing() {
        let rule = minimal_rule(serde_json::json!({
            "abi": "1.0", "compat": ">=1.0 <2", "primitives": ["native.java"], "patches": []
        }));
        let input = serde_json::json!({"op": "runtime-check", "rule": rule, "compat": "1.0.0"}).to_string();
        let out: serde_json::Value = serde_json::from_str(&handle_request(&input).await).unwrap();
        assert_eq!(out["ok"], false, "{out}");
        assert_eq!(out["code"], "KERNEL_TOO_OLD");
        assert!(out["error"].as_str().unwrap().contains("native.java"));

        let rule = minimal_rule(serde_json::json!({"compat": ">=2.0"}));
        let input = serde_json::json!({"op": "runtime-check", "rule": rule, "compat": "1.2.0"}).to_string();
        let out: serde_json::Value = serde_json::from_str(&handle_request(&input).await).unwrap();
        assert_eq!(out["code"], "COMPAT_MISSING", "{out}");

        let ok_rule = minimal_rule(serde_json::json!({"abi": "1.0", "compat": ">=1.0 <2", "primitives": ["net.request"]}));
        let input = serde_json::json!({"op": "runtime-check", "rule": ok_rule, "compat": "1.0.0"}).to_string();
        let out: serde_json::Value = serde_json::from_str(&handle_request(&input).await).unwrap();
        assert_eq!(out["ok"], true, "{out}");
    }

    #[tokio::test]
    async fn verify_refuses_rule_with_unsatisfied_runtime_before_network() {
        let rule = minimal_rule(serde_json::json!({"primitives": ["native.java"]}));
        let input = serde_json::json!({"op": "verify", "rule": rule, "keyword": "测试"}).to_string();
        let out: serde_json::Value = serde_json::from_str(&handle_request(&input).await).unwrap();
        assert_eq!(out["ok"], false, "{out}");
        assert_eq!(out["code"], "KERNEL_TOO_OLD");
    }
}
