//! 客户端交付复检（契约 1.3）：规则导入或检查时按当前内核 ABI 与兼容垫片复检。
//!
//! 与转换器 `src/core/standard.ts::assessDelivery` 同一套语义，但面向已反序列化的
//! `BookSource`：结构、脚本大小与字段名、`runtime` 与当前 ABI/垫片版本、登录表单。
//! 不执行脚本、不访问网络；`delivery` 在联网之前得出。

use crate::models::{
    BookSource, Delivery, DeliveryReason, ExtractKind, FieldRule,
};
use crate::rules::primitives::{check_runtime, RuntimeError};

pub const PROFILE: &str = "boobox/v1";
pub const DELIVERY_VERSION: &str = "1.3.0";
/// 与 1.3 Schema 对齐的大小上限
const MAX_LIBRARY_CHARS: usize = 262_144;
const MAX_FIELD_CHARS: usize = 65_536;
const MAX_SCRIPT_FIELDS: usize = 64;
const MAX_LOGIN_UI: usize = 64;
const MAX_LOGIN_ACTION_CHARS: usize = 4_096;
const MAX_LOGIN_SCRIPT_CHARS: usize = 262_144;
const MAX_LOGIN_CHECK_CHARS: usize = 65_536;

/// 登记的脚本字段名（与转换器 1.3 契约一致）。
fn valid_script_field(key: &str) -> bool {
    if matches!(key, "searchUrl" | "header") {
        return true;
    }
    let Some((group, name)) = key.split_once('.') else {
        return false;
    };
    match group {
        "ruleSearch" => matches!(
            name,
            "name" | "author" | "bookUrl" | "intro" | "wordCount" | "kind" | "lastChapter" | "coverUrl" | "bookList"
        ),
        "ruleBookInfo" => matches!(
            name,
            "init" | "name" | "author" | "kind" | "wordCount" | "lastChapter" | "intro" | "coverUrl" | "tocUrl"
        ),
        "ruleToc" => matches!(name, "chapterName" | "chapterUrl" | "chapterList" | "nextTocUrl"),
        "ruleContent" => matches!(name, "content" | "title" | "nextContentUrl"),
        _ => false,
    }
}

fn has_inline_js(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("@js:") || lower.contains("<js") || (lower.contains("data:") && lower.contains("base64,"))
}

fn field_has_inline_js(rule: &FieldRule) -> bool {
    has_inline_js(&rule.expr)
        || rule.attr.as_deref().is_some_and(has_inline_js)
        || rule.regex.as_deref().is_some_and(has_inline_js)
        || rule.parts.iter().any(field_has_inline_js)
}

/// 字段是否为空占位。`row_self` 表示空 CSS 表达式取「行自身文本」；`needs_attr`
/// 表示该字段为空 CSS 表达式时必须有属性名（href/src 之类）。
fn field_empty(rule: &FieldRule, row_self: bool, needs_attr: bool) -> bool {
    if rule.kind.is_group() {
        return rule.parts.is_empty()
            || rule.parts.iter().all(|p| field_empty(p, row_self, needs_attr));
    }
    if matches!(rule.kind, ExtractKind::Css) && rule.expr.trim().is_empty() {
        if needs_attr {
            return rule.attr.as_deref().unwrap_or("").trim().is_empty();
        }
        return !row_self;
    }
    rule.expr.trim().is_empty()
}

/// 按当前内核 ABI 与生效的兼容垫片版本复检书源规则。
pub fn assess(source: &BookSource, compat: &str) -> Delivery {
    let mut unsupported = false;
    let mut reasons: Vec<DeliveryReason> = Vec::new();
    let mut minimum = "1.0.0";
    let mut flag = |code: &str, field: &str, hard: bool| {
        unsupported |= hard;
        if !reasons.iter().any(|r| r.code == code && r.field == field) {
            reasons.push(DeliveryReason {
                code: code.to_string(),
                field: field.to_string(),
            });
        }
    };

    if source.format != "boobox/v1" {
        flag("SCHEMA", "format", true);
    }
    if source.id.trim().is_empty() {
        flag("SCHEMA", "id", true);
    }
    if source.name.trim().is_empty() {
        flag("SCHEMA", "name", true);
    }
    if source.url.trim().is_empty() {
        flag("SCHEMA", "url", true);
    }

    let has_scripts = source
        .scripts
        .as_ref()
        .is_some_and(|plan| !plan.library.trim().is_empty() || !plan.fields.is_empty());
    let dynamic = has_scripts
        || source.runtime.is_some()
        || source.login.is_some()
        || source.login_url.is_some()
        || source.front_guard.is_some();
    if dynamic {
        minimum = "1.3.0";
    }

    // 运行时声明
    if dynamic && source.runtime.is_none() {
        flag("RUNTIME_UNDECLARED", "runtime", true);
    }
    if let Some(spec) = &source.runtime {
        if spec.abi.trim().is_empty() { flag("RUNTIME_UNDECLARED", "runtime.abi", true); }
        if spec.compat.trim().is_empty() { flag("RUNTIME_UNDECLARED", "runtime.compat", true); }
        if super::site_shim::check(source).is_err() {
            flag("SITE_SHIM_INVALID", "runtime.patches", true);
        } else if !spec.patches.is_empty() {
            flag("SITE_SHIM", "runtime.patches", false);
        }
        if let Err(err) = check_runtime(spec, compat) {
            match err {
                RuntimeError::KernelTooOld(_) => flag("KERNEL_TOO_OLD", "runtime", true),
                RuntimeError::CompatMissing(_) => flag("COMPAT_MISSING", "runtime", true),
            }
        }
    }

    // 脚本大小与字段名
    if let Some(plan) = &source.scripts {
        if plan.library.chars().count() > MAX_LIBRARY_CHARS {
            flag("SCRIPT_TOO_LARGE", "scripts.library", true);
        }
        if plan.fields.len() > MAX_SCRIPT_FIELDS {
            flag("SCRIPT_TOO_LARGE", "scripts.fields", true);
        }
        for (key, step) in &plan.fields {
            if !valid_script_field(key) {
                flag("SCRIPT_FIELD_UNKNOWN", &format!("scripts.fields.{key}"), true);
            }
            if step.code.chars().count() > MAX_FIELD_CHARS {
                flag("SCRIPT_TOO_LARGE", &format!("scripts.fields.{key}"), true);
            }
        }
    }
    let has_script = |key: &str| {
        source
            .scripts
            .as_ref()
            .is_some_and(|plan| plan.fields.contains_key(key))
    };

    // 静态请求头：凭据不进规则；动态请求头只能走 scripts.fields.header
    for (key, value) in &source.header {
        if key.eq_ignore_ascii_case("referer") {
            minimum = "1.3.0";
            let valid = url::Url::parse(&source.url).is_ok_and(|url| {
                url.scheme() == "https" && url.username().is_empty() && url.password().is_none()
                    && *value == format!("{}/", url.origin().ascii_serialization())
            });
            if !valid { flag("SCHEMA", &format!("header.{key}"), true); }
        }
        if key.eq_ignore_ascii_case("cookie") || key.eq_ignore_ascii_case("authorization") {
            if !value.trim().is_empty() {
                flag("AUTH", &format!("header.{key}"), true);
            }
        }
        if has_inline_js(value) {
            flag("RUNTIME", &format!("header.{key}"), true);
        }
    }

    // 源地址与同源搜索
    let url_text = source.url.trim();
    let url_http = url_text.starts_with("http://") || url_text.starts_with("https://");
    if !dynamic && !url_http {
        flag("INVALID_URL", "url", true);
    }
    let search_url = source.search.url.trim();
    if url_http && !search_url.is_empty() {
        if let Ok(base) = url::Url::parse(url_text) {
            let target = url::Url::parse(search_url).or_else(|_| base.join(search_url));
            if let Ok(target) = target {
                if !base.username().is_empty()
                    || base.password().is_some()
                    || !target.username().is_empty()
                    || target.password().is_some()
                    || !super::consent::same_source_site(&base, &target)
                {
                    flag("CHECK_ORIGIN", "search.url", false);
                }
            }
        }
    }

    // 必填字段：空占位必须由对应脚本兜底
    let missing = |field: &str, empty: bool, script: &str, flag: &mut dyn FnMut(&str, &str, bool)| {
        if empty && !has_script(script) {
            flag("MISSING_FIELD", field, true);
        }
    };
    if search_url.is_empty() && !has_script("searchUrl") {
        flag("MISSING_FIELD", "search.url", true);
    }
    if source.search.list.trim().is_empty() && !has_script("ruleSearch.bookList") {
        flag("MISSING_FIELD", "search.list", true);
    }
    if field_empty(&source.search.name, true, false) && !has_script("ruleSearch.name") {
        flag("MISSING_FIELD", "search.name", true);
    }
    if field_empty(&source.search.book_url, false, true) && !has_script("ruleSearch.bookUrl") {
        flag("MISSING_FIELD", "search.bookUrl", true);
    }
    if source.toc.list.trim().is_empty() && !has_script("ruleToc.chapterList") {
        flag("MISSING_FIELD", "toc.list", true);
    }
    if field_empty(&source.toc.name, true, false) && !has_script("ruleToc.chapterName") {
        flag("MISSING_FIELD", "toc.name", true);
    }
    if let Some(url_rule) = &source.toc.url {
        if field_empty(url_rule, false, true) && !has_script("ruleToc.chapterUrl") {
            flag("MISSING_FIELD", "toc.url", true);
        }
    } else if !has_script("ruleToc.chapterUrl") {
        flag("MISSING_FIELD", "toc.url", true);
    }
    if field_empty(&source.content.content, false, false) && !has_script("ruleContent.content") {
        flag("MISSING_FIELD", "content.content", true);
    }

    // 动态规则：已出现的空字段占位同样必须有脚本兜底
    if dynamic {
        let empty_search: [(&str, Option<&FieldRule>, bool); 6] = [
            ("search.author", source.search.author.as_ref(), true),
            ("search.intro", source.search.intro.as_ref(), true),
            ("search.wordCount", source.search.word_count.as_ref(), true),
            ("search.kind", source.search.kind.as_ref(), true),
            ("search.coverUrl", source.search.cover_url.as_ref(), true),
            ("search.lastChapter", source.search.last_chapter.as_ref(), true),
        ];
        for (label, rule, row_self) in empty_search {
            let Some(rule) = rule else { continue };
            let name = label.split_once('.').map(|(_, n)| n).unwrap_or("");
            let script = format!("ruleSearch.{name}");
            missing(label, field_empty(rule, row_self, false), &script, &mut flag);
        }
        let empty_info: [(&str, Option<&FieldRule>); 8] = [
            ("bookInfo.name", source.book_info.name.as_ref()),
            ("bookInfo.author", source.book_info.author.as_ref()),
            ("bookInfo.kind", source.book_info.kind.as_ref()),
            ("bookInfo.wordCount", source.book_info.word_count.as_ref()),
            ("bookInfo.lastChapter", source.book_info.last_chapter.as_ref()),
            ("bookInfo.intro", source.book_info.intro.as_ref()),
            ("bookInfo.coverUrl", source.book_info.cover_url.as_ref()),
            ("bookInfo.tocUrl", source.book_info.toc_url.as_ref()),
        ];
        for (label, rule) in empty_info {
            let Some(rule) = rule else { continue };
            let name = label.split_once('.').map(|(_, n)| n).unwrap_or("");
            let script = format!("ruleBookInfo.{name}");
            missing(label, field_empty(rule, false, false), &script, &mut flag);
        }
        if let Some(next) = &source.toc.next_url {
            missing(
                "toc.nextUrl",
                field_empty(next, false, true),
                "ruleToc.nextTocUrl",
                &mut flag,
            );
        }
        if let Some(title) = &source.content.title {
            missing(
                "content.title",
                field_empty(title, false, false),
                "ruleContent.title",
                &mut flag,
            );
        }
        if let Some(next) = &source.content.next_url {
            missing(
                "content.nextUrl",
                field_empty(next, false, true),
                "ruleContent.nextContentUrl",
                &mut flag,
            );
        }
    }

    // 阶段字段里的内联 JS 不允许直接留在规则里（1.3 走 scripts.fields）
    let mut check_inline = |label: &str, rule: &FieldRule| {
        if field_has_inline_js(rule) {
            flag("RUNTIME", label, true);
        }
    };
    check_inline("search.name", &source.search.name);
    check_inline("search.bookUrl", &source.search.book_url);
    for (label, rule) in [
        ("search.author", &source.search.author),
        ("search.intro", &source.search.intro),
        ("search.wordCount", &source.search.word_count),
        ("search.kind", &source.search.kind),
        ("search.coverUrl", &source.search.cover_url),
        ("search.lastChapter", &source.search.last_chapter),
        ("bookInfo.name", &source.book_info.name),
        ("bookInfo.author", &source.book_info.author),
        ("bookInfo.kind", &source.book_info.kind),
        ("bookInfo.wordCount", &source.book_info.word_count),
        ("bookInfo.lastChapter", &source.book_info.last_chapter),
        ("bookInfo.intro", &source.book_info.intro),
        ("bookInfo.coverUrl", &source.book_info.cover_url),
        ("bookInfo.tocUrl", &source.book_info.toc_url),
        ("toc.url", &source.toc.url),
        ("toc.nextUrl", &source.toc.next_url),
        ("content.title", &source.content.title),
        ("content.nextUrl", &source.content.next_url),
    ] {
        if let Some(rule) = rule {
            check_inline(label, rule);
        }
    }
    check_inline("toc.name", &source.toc.name);
    check_inline("content.content", &source.content.content);
    if let Some(init) = &source.book_info.init {
        if has_inline_js(init) {
            flag("RUNTIME", "bookInfo.init", true);
        } else if init.trim().starts_with("json:") {
            // 1.2 详情定位语法
            if minimum == "1.3.0" {
                // 1.3 已包含 1.2
            } else {
                minimum = "1.2.0";
            }
        }
    }

    // 登录配置：表单与脚本随规则下发，只做结构与大小检查
    if let Some(login) = &source.login {
        if login.ui.len() > MAX_LOGIN_UI {
            flag("LOGIN_INVALID", "login.ui", true);
        }
        for (i, item) in login.ui.iter().enumerate() {
            if item.name.trim().is_empty() || item.kind.trim().is_empty() {
                flag("LOGIN_INVALID", &format!("login.ui.{i}"), true);
            }
            if item
                .action
                .as_deref()
                .is_some_and(|a| a.chars().count() > MAX_LOGIN_ACTION_CHARS)
            {
                flag("LOGIN_INVALID", &format!("login.ui.{i}.action"), true);
            }
        }
        if login.script.chars().count() > MAX_LOGIN_SCRIPT_CHARS {
            flag("LOGIN_INVALID", "login.script", true);
        }
        if login.check_script.chars().count() > MAX_LOGIN_CHECK_CHARS {
            flag("LOGIN_INVALID", "login.checkScript", true);
        }
    }
    if let Some(login_url) = &source.login_url {
        let trimmed = login_url.trim();
        if !trimmed.is_empty() && super::extract::source_address(url_text, trimmed).is_none() {
            flag("LOGIN_INVALID", "loginUrl", true);
        }
    }

    let status = if unsupported {
        "unsupported"
    } else if !reasons.is_empty() {
        "review"
    } else {
        "candidate"
    };
    Delivery {
        profile: PROFILE.to_string(),
        version: DELIVERY_VERSION.to_string(),
        minimum_version: minimum.to_string(),
        status: status.to_string(),
        reasons,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rule(json: serde_json::Value) -> BookSource {
        serde_json::from_value(json).expect("rule")
    }

    fn static_rule() -> BookSource {
        rule(serde_json::json!({
            "format": "boobox/v1",
            "id": "src_static",
            "name": "static",
            "url": "https://example.org",
            "enabled": true,
            "search": {
                "url": "/s?q={{key}}",
                "list": "li",
                "name": { "kind": "css", "expr": "a@text" },
                "bookUrl": { "kind": "css", "expr": "a", "attr": "href" }
            },
            "toc": {
                "list": "li",
                "name": { "kind": "css", "expr": "" },
                "url": { "kind": "css", "expr": "", "attr": "href" }
            },
            "content": { "content": { "kind": "css", "expr": "main" } }
        }))
    }

    fn dynamic_rule() -> BookSource {
        rule(serde_json::json!({
            "format": "boobox/v1",
            "id": "src_dynamic",
            "name": "dynamic",
            "url": "光遇聚合",
            "enabled": true,
            "search": {
                "url": "",
                "list": "",
                "name": { "kind": "json", "expr": "title" },
                "bookUrl": { "kind": "const", "expr": "" }
            },
            "toc": {
                "list": "",
                "name": { "kind": "json", "expr": "title" },
                "url": { "kind": "const", "expr": "" }
            },
            "content": { "content": { "kind": "const", "expr": "" } },
            "scripts": {
                "library": "function helper() { return 1; }",
                "fields": {
                    "searchUrl": { "code": "\"/search?q=\" + key", "useRaw": false },
                    "ruleSearch.bookList": { "code": "JSON.parse(result).list", "useRaw": false },
                    "ruleSearch.bookUrl": { "code": "result.id", "useRaw": false },
                    "ruleToc.chapterList": { "code": "JSON.parse(result)", "useRaw": false },
                    "ruleToc.chapterUrl": { "code": "result.id", "useRaw": false },
                    "ruleContent.content": { "code": "result.body", "useRaw": false }
                }
            },
            "runtime": {
                "abi": "1.0",
                "compat": ">=1.0 <2",
                "primitives": ["net.request", "store"],
                "patches": []
            },
            "login": {
                "ui": [{ "name": "账号", "type": "text" }, { "name": "登录", "type": "button", "action": "login(true)" }],
                "script": "function login(){ java.longToast('ok'); return true }"
            }
        }))
    }

    #[test]
    fn static_rule_is_candidate_without_dynamic_version() {
        let d = assess(&static_rule(), "1.1.0");
        assert_eq!(d.status, "candidate", "{:?}", d.reasons);
        assert_eq!(d.minimum_version, "1.0.0");
        assert_eq!(d.profile, PROFILE);
        assert_eq!(d.version, DELIVERY_VERSION);
        assert!(d.reasons.is_empty());
    }

    #[test]
    fn dynamic_rule_with_declared_runtime_is_candidate() {
        let d = assess(&dynamic_rule(), "1.1.0");
        assert_eq!(d.status, "candidate", "{:?}", d.reasons);
        assert_eq!(d.minimum_version, "1.3.0");
    }

    #[test]
    fn undeclared_runtime_cannot_pass_delivery() {
        let mut r = dynamic_rule();
        r.runtime = None;
        let d = assess(&r, "1.1.0");
        assert_eq!(d.status, "unsupported");
        assert!(d.reasons.iter().any(|x| x.code == "RUNTIME_UNDECLARED" && x.field == "runtime"));
    }

    #[test]
    fn runtime_requirements_are_checked_against_current_kernel_and_shim() {
        let mut r = dynamic_rule();
        r.runtime = Some(serde_json::from_value(serde_json::json!({
            "abi": "1.0", "compat": ">=2.0", "primitives": [], "patches": []
        })).unwrap());
        let d = assess(&r, "1.1.0");
        assert_eq!(d.status, "unsupported");
        assert!(d.reasons.iter().any(|x| x.code == "COMPAT_MISSING"), "{:?}", d.reasons);

        let mut r = dynamic_rule();
        r.runtime = Some(serde_json::from_value(serde_json::json!({
            "abi": "1.0", "compat": ">=1.0 <2", "primitives": ["gpu"], "patches": []
        })).unwrap());
        let d = assess(&r, "1.1.0");
        assert_eq!(d.status, "unsupported");
        assert!(d.reasons.iter().any(|x| x.code == "KERNEL_TOO_OLD"), "{:?}", d.reasons);
    }

    #[test]
    fn script_size_field_names_and_missing_backing_are_rejected() {
        let mut r = dynamic_rule();
        r.scripts.as_mut().unwrap().fields.insert(
            "ruleSearch.bogus".into(),
            crate::models::ScriptStep { code: "x".into(), use_raw: false, path: None },
        );
        let d = assess(&r, "1.1.0");
        assert_eq!(d.status, "unsupported");
        assert!(d.reasons.iter().any(|x| x.code == "SCRIPT_FIELD_UNKNOWN"));
        assert_eq!(crate::rules::primitives::ABI_VERSION, "1.1");

        let mut r = dynamic_rule();
        r.scripts.as_mut().unwrap().fields.get_mut("ruleContent.content").unwrap().code = "x".repeat(MAX_FIELD_CHARS + 1);
        let d = assess(&r, "1.1.0");
        assert_eq!(d.status, "unsupported");
        assert!(d.reasons.iter().any(|x| x.code == "SCRIPT_TOO_LARGE"));

        let mut r = dynamic_rule();
        r.scripts.as_mut().unwrap().fields.remove("ruleContent.content");
        let d = assess(&r, "1.1.0");
        assert_eq!(d.status, "unsupported");
        assert!(d.reasons.iter().any(|x| x.code == "MISSING_FIELD" && x.field == "content.content"));
    }

    #[test]
    fn static_referer_must_be_the_source_https_root() {
        let mut r = static_rule();
        for url in ["https://example.org/", "https://other.org/", "https://example.org/?secret", "http://example.org/"] {
            r.header.insert("Referer".into(), url.into());
            let d = assess(&r, "1.1.0");
            assert_eq!(d.reasons.iter().any(|x| x.field == "header.Referer"), url != "https://example.org/");
        }
    }

    #[test]
    fn inline_js_headers_and_invalid_login_are_rejected() {
        let mut r = static_rule();
        r.header.insert("User-Agent".into(), "@js:return 'x'".into());
        let d = assess(&r, "1.1.0");
        assert_eq!(d.status, "unsupported");
        assert!(d.reasons.iter().any(|x| x.code == "RUNTIME" && x.field == "header.User-Agent"));

        let mut r = static_rule();
        r.header.insert("Cookie".into(), "sid=1".into());
        let d = assess(&r, "1.1.0");
        assert_eq!(d.status, "unsupported");
        assert!(d.reasons.iter().any(|x| x.code == "AUTH"));

        let mut r = dynamic_rule();
        r.login.as_mut().unwrap().ui.push(crate::models::LoginUiItem::default());
        let d = assess(&r, "1.1.0");
        assert_eq!(d.status, "unsupported");
        assert!(d.reasons.iter().any(|x| x.code == "LOGIN_INVALID"));
    }

    #[test]
    fn static_rule_requires_http_origin_and_same_origin_search() {
        let mut r = static_rule();
        r.search.url = "https://other.example/r?q={{key}}".into();
        let d = assess(&r, "1.1.0");
        assert_eq!(d.status, "review");
        assert!(d.reasons.iter().any(|x| x.code == "CHECK_ORIGIN"));

        let mut r = static_rule();
        r.url = "光遇聚合".into();
        let d = assess(&r, "1.1.0");
        assert_eq!(d.status, "unsupported");
        assert!(d.reasons.iter().any(|x| x.code == "INVALID_URL"));
    }
}
