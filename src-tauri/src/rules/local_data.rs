//! Legado `data:` 本地 JSON 交接地址：阶段之间通过内存 JSON 传递（不出网）。
//! 兼容服务端运行时 `src/runtime/local-data.ts` 的格式与限制。

use super::engine::FetchedPage;
use base64::Engine as _;

pub fn is_local_data(url: &str) -> bool {
    let t = url.trim_start();
    t.len() >= 5 && t[..5].eq_ignore_ascii_case("data:")
}

const INVALID: &str = "LOCAL_DATA_INVALID 本地地址需要有效的 Base64 UTF-8 JSON 对象或数组";

fn invalid() -> String {
    INVALID.to_string()
}

/// 解析 `data:[<type>];base64,<payload>[,{"type":"hint"}]` 为本地页面（status 200，final_url 保留原地址）。
pub fn local_page(url: &str) -> Result<FetchedPage, String> {
    let input = url.trim();
    if input.len() > 360_000 {
        return Err("LOCAL_DATA_LIMIT 本地数据超过大小限制".into());
    }
    let comma = input.find(',').ok_or_else(invalid)?;
    let header = input[..comma].to_ascii_lowercase();
    if !matches!(
        header.as_str(),
        "data:;base64"
            | "data:application/json;base64"
            | "data:detailsurl;base64"
            | "data:catalogurl;base64"
            | "data:contenturl;base64"
    ) {
        return Err("LOCAL_DATA_UNSUPPORTED 不支持该本地数据类型".into());
    }
    let body = &input[comma + 1..];
    let (payload, opts) = match body.find(',') {
        Some(i) => (&body[..i], Some(&body[i + 1..])),
        None => (body, None),
    };
    if let Some(opts) = opts {
        // 尾部对象只是路由/脚本提示（如 {"type":"gycontent","js":"..."}），不执行、不参与网络请求
        if opts.len() > 4096 {
            return Err("LOCAL_DATA_UNSUPPORTED 本地地址元数据过大".into());
        }
        let v: serde_json::Value = serde_json::from_str(opts).map_err(|_| invalid())?;
        let obj = v.as_object().ok_or_else(invalid)?;
        if let Some(t) = obj.get("type") {
            let ok_type = t.as_str().is_some_and(|t| {
                !t.is_empty()
                    && t.len() <= 64
                    && t.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
            });
            if !ok_type {
                return Err("LOCAL_DATA_UNSUPPORTED 本地地址 type 标记非法".into());
            }
        }
    }
    if payload.is_empty() {
        return Err(invalid());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(payload)
        .map_err(|_| invalid())?;
    if bytes.len() > 256 * 1024 {
        return Err("LOCAL_DATA_LIMIT 本地数据超过大小限制".into());
    }
    let text = String::from_utf8(bytes).map_err(|_| invalid())?;
    let json: serde_json::Value = serde_json::from_str(&text).map_err(|_| invalid())?;
    if !(json.is_object() || json.is_array()) {
        return Err(invalid());
    }
    Ok(FetchedPage {
        final_url: input.to_string(),
        text,
        status: 200,
        attempts: 0,
        ms: 0,
        headers: Default::default(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_local_json_payload_with_type_hint() {
        let payload = base64::engine::general_purpose::STANDARD.encode(r#"{"key":"k"}"#);
        let url = format!("data:;base64,{payload},{{\"type\":\"gysearch\"}}");
        assert!(is_local_data(&url));
        let page = local_page(&url).unwrap();
        assert_eq!(page.status, 200);
        assert_eq!(page.text, r#"{"key":"k"}"#);
        assert_eq!(page.final_url, url);

        let url = format!("data:detailsUrl;base64,{payload}");
        assert_eq!(local_page(&url).unwrap().text, r#"{"key":"k"}"#);
    }

    #[test]
    fn rejects_invalid_or_oversized_payloads() {
        for bad in [
            "data:text/plain;base64,eyJhIjoxfQ==",
            "data:;base64,not-base64!!",
            "data:;base64,eyJhIjoxfQ==,{\"type\":\"a b\"}",
            "data:;base64,MTIz",
            "https://example.org/x",
            "data:;base64,",
        ] {
            assert!(local_page(bad).is_err(), "{bad}");
        }
    }
}
