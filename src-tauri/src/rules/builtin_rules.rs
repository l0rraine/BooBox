//! 内置新版书源规则与旧版记录的一次性升级。
//!
//! 普通导入不会再按站名或选择器片段自动改写规则：新版规则本身是可独立导入的
//! Legado JSON。这里仅保留两类旧版兼容职责：
//! 1. 对旧版内置适配生成、当前仍有效的存量记录，把修正写回 `raw_json`（幂等）；
//! 2. 对直接导入旧版失效规则的样本，在转换报告中给出更新提示。

use serde_json::Value;

pub const QIDIAN_RULE: &str = include_str!("qidian.json");
pub const DEQI_RULE: &str = include_str!("deqi.json");
pub const WASHAI_RULE: &str = include_str!("washai.json");

pub fn rule_value(text: &str) -> Value {
    serde_json::from_str(text).expect("内置书源规则格式错误")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LegacyRule {
    Qidian,
    Deqi,
    Washai,
}

impl LegacyRule {
    pub fn label(self) -> &'static str {
        match self {
            Self::Qidian => "起点",
            Self::Deqi => "得奇",
            Self::Washai => "书海阁",
        }
    }

    pub fn warning(self) -> &'static str {
        match self {
            Self::Qidian => "检测到旧版起点规则，内置自动修正已移除；请在书源详情重新导入内置起点规则（src-tauri/src/rules/qidian.json）",
            Self::Deqi => "检测到旧版得奇规则，内置自动修正已移除；请在书源详情重新导入内置得奇规则（src-tauri/src/rules/deqi.json）",
            Self::Washai => "检测到未声明 frontGuard 的旧版书海阁规则；旧版自动适配已移除，需要该协议请在书源中显式声明 frontGuard 或重新导入内置书海阁规则（src-tauri/src/rules/washai.json）",
        }
    }
}

pub struct LegacyUpgrade {
    pub kind: LegacyRule,
    pub raw: Value,
}

/// 与旧版自动适配完全一致的匹配条件：只有曾被旧构建处理过的布局。
fn legacy_kind(raw: &Value) -> Option<LegacyRule> {
    let url = raw.get("bookSourceUrl")?.as_str()?.trim_end_matches('/');
    // 旧版书海阁按域名无条件启用 FrontGuard，与正文是否带 render 无关。
    if washai_host(url) && !has_explicit_front_guard(raw) {
        return Some(LegacyRule::Washai);
    }
    let search = raw.get("ruleSearch")?;
    let toc = raw.get("ruleToc")?;
    let content = raw.get("ruleContent")?;
    if content.get("render").is_some() {
        return None;
    }
    match url {
        "https://m.qidian.com"
            if search["bookList"] == r#"//*[@class="y-list__item"]"#
                && search["bookUrl"] == r"{{@@a.0@href##chapter##book}}##\/0\/##.html"
                && toc["chapterList"] == ".y-list__item@a"
                && content["content"] == ".content@p@textNodes" =>
        {
            Some(LegacyRule::Qidian)
        }
        "https://www.deqixss.com"
            if search["bookList"] == "class.bookbox"
                && search["bookUrl"] == "class.bookname@a@href"
                && toc["chapterList"] == "#list-chapterAll@dd@a"
                && content["content"]
                    .as_str()
                    .is_some_and(|value| value.contains("/scripts/chapter.js.php"))
                && raw["searchUrl"]
                    .as_str()
                    .is_some_and(|value| value.starts_with("https://www.deqixss.com/modules/article/search.php,")) =>
        {
            let (_, opts) = super::legado::strip_legado_options(raw["searchUrl"].as_str()?);
            let opts = opts?;
            if opts["method"] == "POST" && opts["body"] == "searchkey={{key}}&searchtype=all" {
                Some(LegacyRule::Deqi)
            } else {
                None
            }
        }
        _ => None,
    }
}

fn washai_host(url: &str) -> bool {
    url::Url::parse(url)
        .ok()
        .and_then(|parsed| parsed.host_str().map(|host| host.to_ascii_lowercase()))
        .is_some_and(|host| host == "washai.net" || host.ends_with(".washai.net"))
}

fn has_explicit_front_guard(raw: &Value) -> bool {
    raw.get("frontGuard").is_some_and(|value| value.is_object())
}

/// 旧版书海阁自动适配按域名启用；显式声明 frontGuard 的新规则不再算旧布局。
fn legacy_kind_for_import(raw: &Value) -> Option<LegacyRule> {
    if has_explicit_front_guard(raw) {
        return None;
    }
    legacy_kind(raw)
}

pub fn deprecated_warning(raw: &Value) -> Option<&'static str> {
    legacy_kind_for_import(raw).map(LegacyRule::warning)
}

/// 生成升级后的 raw_json：保留原书源其余字段，只写入新版内置规则对应的规则字段。
pub fn legacy_upgrade(raw: &Value) -> Option<LegacyUpgrade> {
    if has_explicit_front_guard(raw) {
        return None;
    }
    let kind = legacy_kind(raw)?;
    let mut upgraded = raw.clone();
    match kind {
        LegacyRule::Qidian | LegacyRule::Deqi => {
            let builtin = rule_value(match kind {
                LegacyRule::Qidian => QIDIAN_RULE,
                LegacyRule::Deqi => DEQI_RULE,
                LegacyRule::Washai => unreachable!(),
            });
            for key in ["searchUrl", "ruleSearch", "ruleBookInfo", "ruleToc", "ruleContent"] {
                if let Some(value) = builtin.get(key) {
                    upgraded[key] = value.clone();
                }
            }
        }
        LegacyRule::Washai => {
            let builtin = rule_value(WASHAI_RULE);
            if let Some(content) = builtin.get("ruleContent") {
                upgraded["ruleContent"] = content.clone();
            }
            if let Some(front_guard) = builtin.get("frontGuard") {
                upgraded["frontGuard"] = front_guard.clone();
            }
        }
    }
    Some(LegacyUpgrade { kind, raw: upgraded })
}
