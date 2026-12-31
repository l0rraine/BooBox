//! 站点验证检测器注册表。
//!
//! 检测器分两类，判定逻辑完全一致，只是来源不同：
//! - **内置**：下面的 [`DETECTORS`] 静态注册表，新增判断方法在这里加一项即可。
//! - **自定义**：用户在设置页手动添加（关键词 / 响应头 / 状态码），持久化在 [`AppSettings::custom_detectors`]。
//!
//! 判定入口是 [`detect`]：先问内置、再问自定义，命中即返回。
//! 引擎只在「该出内容的地方没出内容」时才调用它，避免正常页面被误判。
//!
//! 生效范围分两层：
//! - 全局开关（`AppSettings::guard_detectors`）决定哪些检测器可用；
//! - 站点规则（`AppSettings::guard_site_rules`）按网站 host 决定该站实际用哪几个。

use reqwest::header::HeaderMap;
use serde::{Deserialize, Serialize};

/// 交给检测器判断的一次响应。
pub struct Probe<'a> {
    /// 请求地址（当前检测器未用到，保留给后续按站点特征判断的新检测器）
    #[allow(dead_code)]
    pub url: &'a str,
    pub status: u16,
    pub headers: &'a HeaderMap,
    pub body: &'a str,
    /// 本次请求期望拿到列表或正文（用于「响应体过短」判定）。
    pub expects_content: bool,
}

/// 单个内置检测器：id 稳定不变（配置里按 id 记录开关），name/desc 给用户看。
pub struct Detector {
    pub id: &'static str,
    pub name: &'static str,
    pub desc: &'static str,
    /// 命中时返回理由，用于日志与提示；未命中返回 None。
    pub check: fn(&Probe) -> Option<String>,
}

/// 用户在设置页手动添加的检测器。
///
/// `kind` 决定 `value` 的含义：
/// - `body`：响应体包含 `value`（不区分大小写）
/// - `header`：`value` 形如 `头名:期望值`，响应头存在且值包含期望值（省略期望值则只判断头存在）
/// - `status`：`value` 是状态码列表，逗号分隔，如 `403,429`
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomDetector {
    /// 前端生成的稳定 id（`custom:` 前缀 + 随机串），删除后重新添加会换新 id
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub desc: String,
    pub kind: CustomKind,
    pub value: String,
}

/// 自定义检测器的匹配方式。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CustomKind {
    Body,
    Header,
    Status,
}

/// 命中结果。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Verdict {
    pub detector_id: String,
    pub detector_name: String,
    pub reason: String,
}

/// 给前端展示用的检测器描述（内置与自定义统一结构）。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectorInfo {
    pub id: String,
    pub name: String,
    pub desc: String,
    /// true 为内置注册表项，false 为用户手动添加
    pub builtin: bool,
    /// 自定义检测器的匹配方式（内置项为 None）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<CustomKind>,
    /// 自定义检测器的匹配值（内置项为 None）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
}

fn header_value(headers: &HeaderMap, name: &str) -> String {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase()
}

/// Cloudflare 边缘直接下发的拦截文案。
const CF_INTERSTITIAL: &[&str] = &[
    "just a moment",
    "checking your browser",
    "attention required",
    "verify you are human",
    "enable javascript and cookies",
    "请稍候",
    "正在进行安全验证",
];

/// 通用人机验证关键词（不区分大小写匹配前先转小写）。
const CAPTCHA_KEYWORDS: &[&str] = &[
    "captcha",
    "captcharequired",
    "人机验证",
    "安全验证",
    "滑动验证",
    "滑块验证",
    "请完成验证",
    "verify you are human",
];

/// 检测器注册表。新增判断方法在这里加一项即可。
pub static DETECTORS: &[Detector] = &[
    Detector {
        id: "cf-mitigated",
        name: "Cloudflare 挑战响应头",
        desc: "响应头含 cf-mitigated: challenge，Cloudflare 明确告知本次请求被挑战拦截",
        check: |p| {
            let v = header_value(p.headers, "cf-mitigated");
            if v.contains("challenge") {
                Some("响应头 cf-mitigated: challenge".into())
            } else {
                None
            }
        },
    },
    Detector {
        id: "cf-interstitial",
        name: "Cloudflare 拦截页文案",
        desc: "页面出现 Just a moment / 请稍候 / Checking your browser 等 Cloudflare 拦截提示",
        check: |p| {
            let lower = p.body.to_ascii_lowercase();
            let hit = CF_INTERSTITIAL
                .iter()
                .find(|m| lower.contains(&m.to_ascii_lowercase()) || p.body.contains(*m))?;
            Some(format!("页面含 Cloudflare 拦截文案「{}」", hit))
        },
    },
    Detector {
        id: "turnstile-gate",
        name: "Turnstile 门禁页",
        desc: "页面加载 Turnstile 脚本且带验证后回跳特征（verify.php / turnstile.render）",
        check: |p| {
            let lower = p.body.to_ascii_lowercase();
            if !lower.contains("challenges.cloudflare.com/turnstile") {
                return None;
            }
            if p.body.contains("verify.php")
                || lower.contains("onloadturnstilecallback")
                || lower.contains("turnstile.render")
            {
                Some("页面含 Turnstile 门禁挂件".into())
            } else {
                None
            }
        },
    },
    Detector {
        id: "http-status",
        name: "拦截状态码",
        desc: "HTTP 401 / 403 / 429 / 503，站点可能以风控状态码代替验证页",
        check: |p| match p.status {
            401 | 403 | 429 | 503 => Some(format!("HTTP {}", p.status)),
            _ => None,
        },
    },
    Detector {
        id: "captcha-keyword",
        name: "验证码关键词",
        desc: "响应体出现 captcha / 人机验证 / 安全验证 / 滑块验证 等字样",
        check: |p| {
            let lower = p.body.to_ascii_lowercase();
            let hit = CAPTCHA_KEYWORDS
                .iter()
                .find(|k| lower.contains(&k.to_ascii_lowercase()) || p.body.contains(*k))?;
            Some(format!("响应体含「{}」", hit))
        },
    },
    Detector {
        id: "captcha-json",
        name: "captchaRequired 字段",
        desc: "JSON 响应里带 captchaRequired: true（自建验证接口的典型返回）",
        check: |p| {
            let trimmed = p.body.trim_start();
            if !trimmed.starts_with('{') {
                return None;
            }
            let v: serde_json::Value = serde_json::from_str(trimmed).ok()?;
            if v.get("captchaRequired").and_then(|b| b.as_bool()) == Some(true) {
                Some("JSON 含 captchaRequired: true".into())
            } else {
                None
            }
        },
    },
    Detector {
        id: "renew-header",
        name: "x-browser-renew 响应头",
        desc: "响应头要求重新签发浏览器凭证（自建 FrontGuard 类站点的续期信号）",
        check: |p| {
            let v = header_value(p.headers, "x-browser-renew");
            if v.is_empty() || v == "0" || v == "false" {
                None
            } else {
                Some(format!("响应头 x-browser-renew: {}", v))
            }
        },
    },
    Detector {
        id: "short-body",
        name: "响应体过短",
        desc: "期望拿到列表或正文，响应体却不足 512 字节（边缘直接返回的短拦截页）",
        check: |p| {
            let trimmed = p.body.trim();
            let len = trimmed.len();
            // JSON 接口的小响应（空搜索结果、短错误对象等）是正常数据，不是边缘拦截页。
            if p.expects_content
                && len < 512
                && !(matches!(trimmed.as_bytes().first(), Some(b'{') | Some(b'['))
                    && serde_json::from_str::<serde_json::Value>(trimmed).is_ok())
            {
                Some(format!("响应体仅 {} 字节", len))
            } else {
                None
            }
        },
    },
];

/// 所有内置检测器 id（设置页默认值、配置校验用）。
pub fn builtin_ids() -> Vec<String> {
    DETECTORS.iter().map(|d| d.id.to_string()).collect()
}

/// 内置 + 自定义检测器的统一清单（设置页与书源规则选择弹窗渲染用）。
pub fn list_detectors(custom: &[CustomDetector]) -> Vec<DetectorInfo> {
    let mut out: Vec<DetectorInfo> = DETECTORS
        .iter()
        .map(|d| DetectorInfo {
            id: d.id.to_string(),
            name: d.name.to_string(),
            desc: d.desc.to_string(),
            builtin: true,
            kind: None,
            value: None,
        })
        .collect();
    out.extend(custom.iter().map(|c| DetectorInfo {
        id: c.id.clone(),
        name: c.name.clone(),
        desc: if c.desc.trim().is_empty() {
            describe_custom(c)
        } else {
            c.desc.clone()
        },
        builtin: false,
        kind: Some(c.kind),
        value: Some(c.value.clone()),
    }));
    out
}

/// 自定义检测器没写说明时，自动生成一句可读描述。
fn describe_custom(c: &CustomDetector) -> String {
    match c.kind {
        CustomKind::Body => format!("响应体包含「{}」", c.value),
        CustomKind::Header => format!("响应头 {} 命中", c.value),
        CustomKind::Status => format!("HTTP 状态码为 {}", c.value),
    }
}

/// 校验自定义检测器：id / name / value 不能为空，id 不能与内置冲突。
pub fn validate_custom(c: &CustomDetector) -> Result<(), String> {
    if c.id.trim().is_empty() || !c.id.starts_with("custom:") {
        return Err("检测器 id 必须以 custom: 开头".into());
    }
    if c.name.trim().is_empty() {
        return Err("请填写检测器名称".into());
    }
    if c.value.trim().is_empty() {
        return Err("请填写匹配内容".into());
    }
    if DETECTORS.iter().any(|d| d.id == c.id) {
        return Err("检测器 id 与内置项冲突".into());
    }
    if c.kind == CustomKind::Status {
        let ok = c
            .value
            .split(|ch: char| ch == ',' || ch == '，' || ch.is_whitespace())
            .filter(|s| !s.trim().is_empty())
            .all(|s| s.trim().parse::<u16>().is_ok());
        if !ok {
            return Err("状态码必须是数字，多个用逗号分隔".into());
        }
    }
    if c.kind == CustomKind::Header && c.value.split(':').next().unwrap_or("").trim().is_empty() {
        return Err("响应头格式应为「头名」或「头名:期望值」".into());
    }
    Ok(())
}

/// 单个自定义检测器的判定。
fn check_custom(c: &CustomDetector, p: &Probe) -> Option<String> {
    let value = c.value.trim();
    match c.kind {
        CustomKind::Body => {
            let needle = value.to_ascii_lowercase();
            if p.body.to_ascii_lowercase().contains(&needle) {
                Some(format!("响应体含「{}」", value))
            } else {
                None
            }
        }
        CustomKind::Header => {
            let (name, expect) = match value.split_once(':') {
                Some((n, v)) => (n.trim(), Some(v.trim())),
                None => (value, None),
            };
            if name.is_empty() {
                return None;
            }
            let actual = p.headers.get(name).and_then(|v| v.to_str().ok()).unwrap_or("");
            match expect {
                Some(want) if !want.is_empty() => {
                    if actual.to_ascii_lowercase().contains(&want.to_ascii_lowercase()) {
                        Some(format!("响应头 {} 含「{}」", name, want))
                    } else {
                        None
                    }
                }
                _ => {
                    if actual.is_empty() {
                        None
                    } else {
                        Some(format!("响应头存在 {}", name))
                    }
                }
            }
        }
        CustomKind::Status => {
            let hit = value
                .split(|ch: char| ch == ',' || ch == '，' || ch.is_whitespace())
                .filter_map(|s| s.trim().parse::<u16>().ok())
                .any(|code| code == p.status);
            if hit {
                Some(format!("HTTP {}", p.status))
            } else {
                None
            }
        }
    }
}

/// 按注册表顺序询问内置检测器，再询问自定义检测器，命中即返回。
///
/// `enabled` 是本次实际生效的检测器 id 列表：先与全局开关求交，再按站点规则收窄。
/// 空列表表示一个检测器都不用（不会误判成「全部启用」）。
pub fn detect(p: &Probe, enabled: &[String], custom: &[CustomDetector]) -> Option<Verdict> {
    for d in DETECTORS {
        if !enabled.iter().any(|e| e == d.id) {
            continue;
        }
        if let Some(reason) = (d.check)(p) {
            return Some(Verdict {
                detector_id: d.id.to_string(),
                detector_name: d.name.to_string(),
                reason,
            });
        }
    }
    for c in custom {
        if !enabled.iter().any(|e| *e == c.id) {
            continue;
        }
        if let Some(reason) = check_custom(c, p) {
            return Some(Verdict {
                detector_id: c.id.clone(),
                detector_name: c.name.clone(),
                reason,
            });
        }
    }
    None
}

/// 解析某站点实际生效的检测器 id 列表。
///
/// - 全局开关 `global_enabled` 为空表示全部可用（未配置过的旧设置）。
/// - 站点规则 `site_rule` 为 None 表示该站未单独配置，沿用全局开关。
/// - 站点规则为空数组表示该站明确「一个都不用」。
pub fn resolve_enabled(
    global_enabled: &[String],
    site_rule: Option<&Vec<String>>,
    custom: &[CustomDetector],
) -> Vec<String> {
    let all: Vec<String> = DETECTORS
        .iter()
        .map(|d| d.id.to_string())
        .chain(custom.iter().map(|c| c.id.clone()))
        .collect();
    let global: Vec<String> = if global_enabled.is_empty() {
        all
    } else {
        all.into_iter()
            .filter(|id| global_enabled.iter().any(|e| e == id))
            .collect()
    };
    match site_rule {
        None => global,
        Some(rule) => global
            .into_iter()
            .filter(|id| rule.iter().any(|r| r == id))
            .collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headers(pairs: &[(&str, &str)]) -> HeaderMap {
        let mut h = HeaderMap::new();
        for (k, v) in pairs {
            h.insert(
                reqwest::header::HeaderName::from_bytes(k.as_bytes()).unwrap(),
                reqwest::header::HeaderValue::from_str(v).unwrap(),
            );
        }
        h
    }

    fn probe<'a>(status: u16, h: &'a HeaderMap, body: &'a str) -> Probe<'a> {
        Probe {
            url: "https://example.com/search",
            status,
            headers: h,
            body,
            expects_content: true,
        }
    }

    /// 全部内置检测器 id（等价于「全局全开」）。
    fn all() -> Vec<String> {
        builtin_ids()
    }

    fn custom(id: &str, name: &str, kind: CustomKind, value: &str) -> CustomDetector {
        CustomDetector {
            id: format!("custom:{}", id),
            name: name.into(),
            desc: String::new(),
            kind,
            value: value.into(),
        }
    }

    #[test]
    fn detects_cf_mitigated_header() {
        let h = headers(&[("cf-mitigated", "challenge")]);
        let v = detect(&probe(200, &h, "<html>ok</html>"), &all(), &[]).unwrap();
        assert_eq!(v.detector_id, "cf-mitigated");
    }

    #[test]
    fn detects_cf_interstitial_text() {
        let h = headers(&[]);
        let v = detect(&probe(200, &h, "<title>Just a moment...</title>"), &all(), &[]).unwrap();
        assert_eq!(v.detector_id, "cf-interstitial");
    }

    #[test]
    fn detects_turnstile_gate_but_not_plain_script() {
        let h = headers(&[]);
        let gate = r##"<script src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script><script>turnstile.render("#cfts",{});fetch("/verify.php",{method:"POST"})</script>"##;
        assert_eq!(
            detect(&probe(200, &h, gate), &all(), &[]).unwrap().detector_id,
            "turnstile-gate"
        );

        // 正常页面只引用了 Turnstile 脚本，没有门禁回跳特征，不应误判
        let normal = r#"<script src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script><div>正文内容</div>"#;
        let v = detect(&probe(200, &h, normal), &["turnstile-gate".to_string()], &[]);
        assert!(v.is_none(), "正常页面被误判：{:?}", v);
    }

    #[test]
    fn detects_blocking_status_codes() {
        let h = headers(&[]);
        let long = "x".repeat(2000);
        for status in [401u16, 403, 429, 503] {
            let v = detect(&probe(status, &h, &long), &all(), &[]).unwrap();
            assert_eq!(v.detector_id, "http-status", "status {}", status);
        }
        // 200 + 足够长的正常正文不应命中任何检测器
        assert!(detect(&probe(200, &h, &long), &all(), &[]).is_none());
    }

    #[test]
    fn detects_captcha_required_json() {
        let h = headers(&[]);
        let body = r#"{"captchaRequired":true,"captchaUrl":"/browser/captcha/slide","code":403,"msg":"验证未通过，请重试"}"#;
        let v = detect(&probe(200, &h, body), &all(), &[]).unwrap();
        assert!(v.detector_id == "captcha-keyword" || v.detector_id == "captcha-json");
    }

    #[test]
    fn captcha_json_alone_is_enough() {
        let h = headers(&[]);
        let body = r#"{"captchaRequired":true}"#;
        let v = detect(&probe(200, &h, body), &["captcha-json".to_string()], &[]).unwrap();
        assert_eq!(v.detector_id, "captcha-json");
    }

    #[test]
    fn detects_renew_header() {
        let h = headers(&[("x-browser-renew", "1")]);
        let long = "x".repeat(2000);
        let v = detect(&probe(200, &h, &long), &["renew-header".to_string()], &[]).unwrap();
        assert_eq!(v.detector_id, "renew-header");

        let off = headers(&[("x-browser-renew", "0")]);
        assert!(detect(&probe(200, &off, &long), &["renew-header".to_string()], &[]).is_none());
    }

    #[test]
    fn detects_short_body_only_when_content_expected() {
        let h = headers(&[]);
        let mut p = probe(200, &h, "page not found");
        p.expects_content = true;
        assert_eq!(
            detect(&p, &["short-body".to_string()], &[]).unwrap().detector_id,
            "short-body"
        );

        p.expects_content = false;
        assert!(detect(&p, &["short-body".to_string()], &[]).is_none());

        // JSON 接口的小响应不是拦截页，尤其是书源内部 data: JSON 交接页（常常只有一两百字节）
        let mut json = probe(200, &h, r#"{"source":"番茄小说","tab":"novel","book_id":"1"}"#);
        json.expects_content = true;
        assert!(detect(&json, &["short-body".to_string()], &[]).is_none());
        let mut tiny_array = probe(200, &h, "[]");
        tiny_array.expects_content = true;
        assert!(detect(&tiny_array, &["short-body".to_string()], &[]).is_none());
        // 看起来像 JSON 但解析失败的短拦截页仍要命中
        let mut broken = probe(200, &h, "{bad json");
        broken.expects_content = true;
        assert_eq!(
            detect(&broken, &["short-body".to_string()], &[]).unwrap().detector_id,
            "short-body"
        );
    }

    #[test]
    fn disabled_detectors_are_skipped() {
        let h = headers(&[("cf-mitigated", "challenge")]);
        assert!(detect(&probe(200, &h, "<html>ok</html>"), &["http-status".to_string()], &[]).is_none());
        assert!(detect(&probe(200, &h, "<html>ok</html>"), &all(), &[]).is_some());
    }

    #[test]
    fn empty_enabled_list_means_none_enabled() {
        let h = headers(&[("cf-mitigated", "challenge")]);
        assert!(detect(&probe(200, &h, "ok"), &[], &[]).is_none());
    }

    #[test]
    fn registry_ids_are_unique_and_non_empty() {
        let mut seen = std::collections::HashSet::new();
        for d in DETECTORS {
            assert!(!d.id.is_empty(), "检测器 id 不能为空");
            assert!(!d.name.is_empty(), "检测器 {} 缺少名称", d.id);
            assert!(!d.desc.is_empty(), "检测器 {} 缺少说明", d.id);
            assert!(seen.insert(d.id), "检测器 id 重复：{}", d.id);
        }
        assert_eq!(builtin_ids().len(), DETECTORS.len());
        assert_eq!(list_detectors(&[]).len(), DETECTORS.len());
    }

    // ---------- 自定义检测器 ----------

    #[test]
    fn custom_body_detector_matches_case_insensitively() {
        let h = headers(&[]);
        let c = custom("a", "站点标记", CustomKind::Body, "ACCESS-DENIED");
        let v = detect(
            &probe(200, &h, "<div>access-denied</div>"),
            &["custom:a".to_string()],
            &[c.clone()],
        )
        .unwrap();
        assert_eq!(v.detector_id, "custom:a");
        assert_eq!(v.detector_name, "站点标记");

        // 没启用就不该问它
        assert!(detect(&probe(200, &h, "access-denied"), &[], &[c]).is_none());
    }

    #[test]
    fn custom_header_detector_supports_name_only_and_name_value() {
        let h = headers(&[("x-blocked", "yes"), ("x-ok", "0")]);
        let name_only = custom("h1", "拦截头", CustomKind::Header, "x-blocked");
        let with_value = custom("h2", "拦截头带值", CustomKind::Header, "x-blocked:YES");
        let missing = custom("h3", "不存在的头", CustomKind::Header, "x-nope");
        let wrong_value = custom("h4", "值不符", CustomKind::Header, "x-ok:1");

        let ids = vec![
            "custom:h1".to_string(),
            "custom:h2".to_string(),
            "custom:h3".to_string(),
            "custom:h4".to_string(),
        ];
        let list = vec![name_only, with_value, missing, wrong_value];
        let v = detect(&probe(200, &h, "ok"), &ids, &list).unwrap();
        // h1 排在最前，先命中
        assert_eq!(v.detector_id, "custom:h1");

        assert!(detect(&probe(200, &h, "ok"), &["custom:h3".to_string()], &list).is_none());
        assert!(detect(&probe(200, &h, "ok"), &["custom:h4".to_string()], &list).is_none());
    }

    #[test]
    fn custom_status_detector_parses_multiple_codes() {
        let h = headers(&[]);
        let c = custom("s", "风控码", CustomKind::Status, "403, 429");
        let ids = vec!["custom:s".to_string()];
        assert!(detect(&probe(403, &h, "x"), &ids, &[c.clone()]).is_some());
        assert!(detect(&probe(429, &h, "x"), &ids, &[c.clone()]).is_some());
        assert!(detect(&probe(200, &h, "x"), &ids, &[c]).is_none());
    }

    #[test]
    fn validate_custom_rejects_bad_input() {
        let ok = custom("a", "名称", CustomKind::Body, "kw");
        assert!(validate_custom(&ok).is_ok());

        let no_prefix = CustomDetector { id: "a".into(), ..ok.clone() };
        assert!(validate_custom(&no_prefix).is_err());

        let no_name = CustomDetector { name: " ".into(), ..ok.clone() };
        assert!(validate_custom(&no_name).is_err());

        let no_value = CustomDetector { value: " ".into(), ..ok.clone() };
        assert!(validate_custom(&no_value).is_err());

        let bad_status = custom("b", "状态", CustomKind::Status, "403,abc");
        assert!(validate_custom(&bad_status).is_err());

        let bad_header = custom("c", "头", CustomKind::Header, ":value");
        assert!(validate_custom(&bad_header).is_err());

        let conflict = CustomDetector { id: "cf-mitigated".into(), ..ok };
        assert!(validate_custom(&conflict).is_err());
    }

    #[test]
    fn list_detectors_merges_builtin_and_custom() {
        let c = custom("a", "自定义项", CustomKind::Body, "kw");
        let list = list_detectors(&[c]);
        assert_eq!(list.len(), DETECTORS.len() + 1);
        assert!(list.iter().all(|d| d.builtin == (d.id != "custom:a")));
        let mine = list.iter().find(|d| d.id == "custom:a").unwrap();
        assert_eq!(mine.kind, Some(CustomKind::Body));
        // 没写说明时自动生成可读描述
        assert!(mine.desc.contains("kw"));
    }

    // ---------- 生效范围解析 ----------

    #[test]
    fn resolve_enabled_without_site_rule_uses_global() {
        let all = resolve_enabled(&[], None, &[]);
        assert_eq!(all.len(), DETECTORS.len());

        let only = resolve_enabled(&["http-status".to_string()], None, &[]);
        assert_eq!(only, vec!["http-status".to_string()]);
    }

    #[test]
    fn resolve_enabled_narrows_by_site_rule() {
        let rule = vec!["cf-mitigated".to_string(), "http-status".to_string()];
        let got = resolve_enabled(&[], Some(&rule), &[]);
        assert_eq!(got, rule);
    }

    #[test]
    fn resolve_enabled_site_rule_cannot_reenable_globally_disabled() {
        let global = vec!["http-status".to_string()];
        let rule = vec!["http-status".to_string(), "cf-mitigated".to_string()];
        let got = resolve_enabled(&global, Some(&rule), &[]);
        assert_eq!(got, vec!["http-status".to_string()]);
    }

    #[test]
    fn resolve_enabled_empty_site_rule_means_none() {
        let rule: Vec<String> = Vec::new();
        assert!(resolve_enabled(&[], Some(&rule), &[]).is_empty());
    }

    #[test]
    fn resolve_enabled_includes_custom_detectors() {
        let c = custom("a", "自定义", CustomKind::Body, "kw");
        let all = resolve_enabled(&[], None, &[c.clone()]);
        assert!(all.contains(&"custom:a".to_string()));

        let global = vec!["http-status".to_string()];
        assert!(!resolve_enabled(&global, None, &[c]).contains(&"custom:a".to_string()));
    }

    #[test]
    fn resolve_enabled_drops_unknown_ids() {
        let rule = vec!["http-status".to_string(), "no-such-detector".to_string()];
        let got = resolve_enabled(&[], Some(&rule), &[]);
        assert_eq!(got, vec!["http-status".to_string()]);
    }
}
