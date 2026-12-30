//! 内核原语 ABI v1 与规则运行时的加载骨架。
//!
//! 规范见 `legado-rule-converter/manifest/v1/legado-js.md`：
//! 内核只提供这里登记的原语（按能力命名），Legado JS API 名称（`java.*`、`Packages.*`、
//! `source`/`cookie`/`cache`/`book`）全部由网站发布的兼容垫片与单源补丁在沙箱内实现。
//! 规则通过 `runtime` 字段声明 ABI、兼容垫片范围和所需原语；不满足时明确拒绝，不静默降级。

use serde::{Deserialize, Serialize};
use std::fmt;

pub const ABI_VERSION: &str = "1.1";

pub const PRIMITIVE_NET_REQUEST: &str = "net.request";
pub const PRIMITIVE_STORE: &str = "store";
pub const PRIMITIVE_CODEC: &str = "codec";
pub const PRIMITIVE_DEVICE: &str = "device";
pub const PRIMITIVE_TEXT: &str = "text";
pub const PRIMITIVE_UI: &str = "ui";
pub const PRIMITIVE_RENDER: &str = "render";
pub const PRIMITIVE_LOG: &str = "log";

/// 内核 ABI v1 提供的全部原语，与 converter 的 `compat-registry.json` 保持一致。
pub const SUPPORTED_PRIMITIVES: &[&str] = &[
    PRIMITIVE_NET_REQUEST,
    PRIMITIVE_STORE,
    PRIMITIVE_CODEC,
    PRIMITIVE_DEVICE,
    PRIMITIVE_TEXT,
    PRIMITIVE_UI,
    PRIMITIVE_RENDER,
    PRIMITIVE_LOG,
];

pub fn abi_supports(primitive: &str) -> bool {
    SUPPORTED_PRIMITIVES.contains(&primitive)
}

/// 规则包里的 `runtime` 声明。
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct RuntimeSpec {
    /// 所需内核 ABI，如 "1.0"；缺省按当前 ABI 处理。
    pub abi: String,
    /// 兼容垫片范围，如 ">=1.2 <2" 或 "1.0.0"；缺省不限制。
    pub compat: String,
    /// 所需原语 id 列表。
    pub primitives: Vec<String>,
    /// 单源补丁，按顺序在兼容垫片之后、jsLib 之前执行。
    pub patches: Vec<RuntimePatch>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct RuntimePatch {
    pub id: String,
    pub code: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RuntimeError {
    /// 需要当前内核没有的原语或更高 ABI：只能随 APP 发版解决。
    KernelTooOld(String),
    /// 需要更高版本的兼容垫片：客户端拉取新垫片即可解决。
    CompatMissing(String),
}

impl fmt::Display for RuntimeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            RuntimeError::KernelTooOld(detail) => write!(f, "KERNEL_TOO_OLD:{detail}"),
            RuntimeError::CompatMissing(detail) => write!(f, "COMPAT_MISSING:{detail}"),
        }
    }
}

/// 校验规则声明的运行时依赖。`available_compat` 是客户端可用的兼容垫片版本（如 "1.2.0"）。
pub fn check_runtime(spec: &RuntimeSpec, available_compat: &str) -> Result<(), RuntimeError> {
    if !spec.abi.trim().is_empty() && !abi_compatible(&spec.abi, ABI_VERSION) {
        return Err(RuntimeError::KernelTooOld(format!("abi {}", spec.abi)));
    }
    for primitive in &spec.primitives {
        if !abi_supports(primitive) {
            return Err(RuntimeError::KernelTooOld(primitive.clone()));
        }
    }
    if !spec.compat.trim().is_empty() && !compat_satisfies(&spec.compat, available_compat) {
        let need = spec.compat.trim();
        return Err(RuntimeError::CompatMissing(if available_compat.trim().is_empty() {
            need.to_string()
        } else {
            format!("{need} (have {available_compat})")
        }));
    }
    Ok(())
}

pub fn parse_version(raw: &str) -> Option<[u32; 3]> {
    let s = raw.trim().strip_prefix("legado-compat@").unwrap_or(raw.trim());
    let mut parts = s.split('.');
    let mut out = [0u32; 3];
    for slot in &mut out {
        match parts.next() {
            Some(p) if !p.is_empty() => *slot = p.parse().ok()?,
            Some(_) => return None,
            None => break,
        }
    }
    if parts.next().is_some() {
        return None;
    }
    Some(out)
}

pub fn abi_compatible(required: &str, current: &str) -> bool {
    match (parse_version(required), parse_version(current)) {
        (Some(req), Some(cur)) => req[0] == cur[0] && req[1] <= cur[1],
        _ => false,
    }
}

fn cmp_version(a: [u32; 3], b: [u32; 3]) -> std::cmp::Ordering {
    a.cmp(&b)
}

/// 兼容垫片版本约束：支持空格分隔的多个条件（AND），如 ">=1.2 <2"、"^1.2"、"~1.2.3"、"1.4.0"。
pub fn compat_satisfies(required: &str, available: &str) -> bool {
    let raw = required.trim();
    if raw.is_empty() || raw == "*" {
        return true;
    }
    let Some(avail) = parse_version(available) else {
        return false;
    };
    for token in raw.split_whitespace() {
        let (op, ver) = if let Some(rest) = token.strip_prefix(">=") {
            (">=", rest)
        } else if let Some(rest) = token.strip_prefix("<=") {
            ("<=", rest)
        } else if let Some(rest) = token.strip_prefix('>') {
            (">", rest)
        } else if let Some(rest) = token.strip_prefix('<') {
            ("<", rest)
        } else if let Some(rest) = token.strip_prefix('^') {
            ("^", rest)
        } else if let Some(rest) = token.strip_prefix('~') {
            ("~", rest)
        } else if let Some(rest) = token.strip_prefix('=') {
            ("==", rest)
        } else {
            ("==", token)
        };
        let Some(want) = parse_version(ver) else {
            return false;
        };
        let ord = cmp_version(avail, want);
        let ok = match op {
            ">=" => ord != std::cmp::Ordering::Less,
            ">" => ord == std::cmp::Ordering::Greater,
            "<=" => ord != std::cmp::Ordering::Greater,
            "<" => ord == std::cmp::Ordering::Less,
            "^" => avail[0] == want[0] && ord != std::cmp::Ordering::Less,
            "~" => avail[0] == want[0] && avail[1] == want[1] && ord != std::cmp::Ordering::Less,
            _ => ord == std::cmp::Ordering::Equal,
        };
        if !ok {
            return false;
        }
    }
    true
}

/// 沙箱装载顺序：兼容垫片 → 单源补丁（按声明顺序）→ jsLib → 当前字段脚本。
/// 各段用换行分隔，由加载器在同一个 JS 上下文内依次求值。
pub fn compose_program(
    compat: &str,
    patches: &[RuntimePatch],
    library: &str,
    field_script: &str,
) -> String {
    let mut parts: Vec<&str> = Vec::with_capacity(3 + patches.len());
    parts.push(compat);
    for patch in patches {
        parts.push(patch.code.as_str());
    }
    parts.push(library);
    parts.push(field_script);
    parts
        .into_iter()
        .filter(|part| !part.trim().is_empty())
        .collect::<Vec<_>>()
        .join("\n;\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn abi_lists_the_eight_primitives() {
        assert_eq!(SUPPORTED_PRIMITIVES.len(), 8);
        for id in [
            "net.request", "store", "codec", "device", "text", "ui", "render", "log",
        ] {
            assert!(abi_supports(id), "missing primitive {id}");
        }
        assert!(!abi_supports("java.ajax"));
    }

    #[test]
    fn accepts_an_empty_or_supported_requirement() {
        assert_eq!(check_runtime(&RuntimeSpec::default(), "1.0.0"), Ok(()));
        let spec = RuntimeSpec {
            abi: "1.0".into(),
            compat: ">=1.0 <2".into(),
            primitives: vec!["net.request".into(), "store".into()],
            patches: vec![],
        };
        assert_eq!(check_runtime(&spec, "1.2.0"), Ok(()));
    }

    #[test]
    fn reports_missing_primitive_or_abi_as_kernel_too_old() {
        let spec = RuntimeSpec {
            primitives: vec!["net.request".into(), "native.java".into()],
            ..Default::default()
        };
        assert_eq!(
            check_runtime(&spec, "1.0.0"),
            Err(RuntimeError::KernelTooOld("native.java".into()))
        );
        let abi = RuntimeSpec {
            abi: "2.0".into(),
            ..Default::default()
        };
        assert_eq!(
            check_runtime(&abi, "1.0.0"),
            Err(RuntimeError::KernelTooOld("abi 2.0".into()))
        );
        assert_eq!(RuntimeError::KernelTooOld("abi 2.0".into()).to_string(), "KERNEL_TOO_OLD:abi 2.0");
    }

    #[test]
    fn reports_missing_compat_separately() {
        let spec = RuntimeSpec {
            compat: ">=2.0".into(),
            ..Default::default()
        };
        assert_eq!(
            check_runtime(&spec, "1.4.0"),
            Err(RuntimeError::CompatMissing(">=2.0 (have 1.4.0)".into()))
        );
        assert!(matches!(
            check_runtime(&spec, ""),
            Err(RuntimeError::CompatMissing(_))
        ));
    }

    #[test]
    fn evaluates_compat_ranges() {
        assert!(compat_satisfies(">=1.2 <2", "1.4.0"));
        assert!(compat_satisfies(">=1.2 <2", "2.0.0") == false);
        assert!(compat_satisfies("^1.2", "1.9.0"));
        assert!(!compat_satisfies("^1.2", "2.0.0"));
        assert!(compat_satisfies("~1.2.3", "1.2.9"));
        assert!(!compat_satisfies("~1.2.3", "1.3.0"));
        assert!(compat_satisfies("legado-compat@1.0.0", "1.0.0"));
        assert!(compat_satisfies("", ""));
        assert!(!compat_satisfies(">=1.0", ""));
    }

    #[test]
    fn composes_compat_patches_library_and_field_in_order() {
        let patches = vec![RuntimePatch {
            id: "p1".into(),
            code: "/*patch*/".into(),
        }];
        let program = compose_program("/*compat*/", &patches, "/*lib*/", "/*field*/");
        let positions: Vec<_> = ["/*compat*/", "/*patch*/", "/*lib*/", "/*field*/"]
            .iter()
            .map(|mark| program.find(mark).expect(mark))
            .collect();
        assert!(positions.windows(2).all(|w| w[0] < w[1]), "{program}");
        assert_eq!(compose_program("", &[], "", ""), "");
    }
}
