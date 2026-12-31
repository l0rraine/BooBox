//! Legado `data:` 本地 JSON 交接地址：阶段之间通过内存 JSON 传递（不出网）。
//! 兼容服务端运行时 `src/runtime/local-data.ts` 的格式与限制。

use super::engine::FetchedPage;
use base64::Engine as _;

pub fn is_local_data(url: &str) -> bool {
    let t = url.trim_start();
    t.get(..5).is_some_and(|s| s.eq_ignore_ascii_case("data:"))
}

const INVALID: &str = "LOCAL_DATA_INVALID 本地地址需要有效的 Base64 UTF-8 JSON 对象或数组";

fn invalid() -> String {
    INVALID.to_string()
}

/// 解析 `data:[<type>];base64,<payload>[,{"type":"hint"}]` 为本地页面（status 200，final_url 保留原地址）。
pub fn local_page(url: &str) -> Result<FetchedPage, String> {
    let (text, _, _) = decode(url.trim())?;
    Ok(FetchedPage {
        final_url: url.trim().to_owned(),
        text,
        status: 200,
        attempts: 0,
        ms: 0,
        headers: Default::default(),
    })
}

fn decode(input: &str) -> Result<(String, serde_json::Value, Option<String>), String> {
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
    let mut hint = None;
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
                    && t.chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
            });
            hint = t.as_str().map(str::to_owned);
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
    Ok((text, json, hint))
}

// 只拦截已知凭据字段。书源不得把会话值嵌入可备份的书址或章节地址。
pub(super) fn credential_key(name: &str) -> bool {
    let key = name.to_ascii_lowercase().replace(['-', '_'], "");
    [
        "cookie",
        "token",
        "password",
        "authorization",
        "sessionid",
        "logininfo",
        "loginheader",
        "apikey",
        "secret",
        "passwd",
        "pwd",
        "session",
        "authkey",
    ]
    .iter()
    .any(|suffix| key.ends_with(suffix))
}

pub(super) fn has_credentials(data: &serde_json::Value) -> bool {
    use serde_json::Value;
    match data {
        Value::Object(map) => map
            .iter()
            .any(|(key, val)| credential_key(key) || has_credentials(val)),
        Value::Array(rows) => rows.iter().any(has_credentials),
        Value::String(s) if s.contains('?') => url::Url::parse(s)
            .is_ok_and(|url| url.query_pairs().any(|(key, _)| credential_key(&key))),
        _ => false,
    }
}

/// 本地路由进入搜索缓存或书架前验证。保留 type，其余选项（包括 js）不落盘。
pub(super) fn prepare_url(raw: String) -> Result<(String, bool), String> {
    if !is_local_data(&raw) {
        return Ok((raw, false));
    }
    let input = raw.trim();
    let (_, json, hint) = decode(input)?;
    let sensitive = has_credentials(&json);
    let mut address = input.splitn(3, ',').take(2).collect::<Vec<_>>().join(",");
    if let Some(t) = hint {
        address.push_str(&format!(r#",{{"type":"{t}"}}"#));
    }
    Ok((address, sensitive))
}

pub(super) const NEEDS_CONSENT: &str =
    "LOCAL_DATA_CONFIRMATION_REQUIRED 本地地址可能含登录凭据，未获本次许可";

pub(super) async fn storage_url(
    raw: String,
    consent: &super::consent::Consent,
    action: &str,
) -> Result<String, String> {
    let (address, sensitive) = prepare_url(raw)?;
    if sensitive && !consent.local(action).await {
        return Err(NEEDS_CONSENT.into());
    }
    Ok(address)
}

pub fn diagnostic_url(url: &str) -> &str {
    if is_local_data(url) {
        "本地 JSON（内容已隐藏）"
    } else {
        url
    }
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

    #[tokio::test]
    async fn reader_addresses_preserve_only_valid_route_hints() {
        use crate::rules::consent::Consent;
        let off = Consent::default();
        let reader_book_url = |s: &str| crate::rules::legado::reader_book_url(s.to_owned(), &off);
        let address = |text: &str| {
            format!(
                "data:detailsUrl;base64,{}",
                base64::engine::general_purpose::STANDARD.encode(text)
            )
        };
        let base = address(r#"{"book_id":"22","source":"甲"}"#);
        let url = format!(r#"{base},{{"type":"detail","js":"ignored"}}"#);
        let expected = format!(r#"{base},{{"type":"detail"}}"#);
        assert_eq!(reader_book_url(&url).await.unwrap(), expected);
        assert_eq!(reader_book_url(&expected).await.unwrap(), expected);
        assert!(!diagnostic_url(&url).contains(&base));
        for input in [
            "中文书名",
            "javascript:1",
            "data:text/html;base64,e30=",
            "data:;base64,!!!",
            "data:contentUrl;base64,e30=",
            "data:catalogUrl;base64,e30=",
        ] {
            assert!(reader_book_url(input).await.is_err());
        }
        for data in [
            r#"{"a":[{"Cookie":"dummy"}]}"#,
            r#"{"access_token":"dummy"}"#,
            r#"{"url":"https://example.org/?session_id=dummy"}"#,
        ] {
            assert_eq!(
                crate::rules::legado::reader_book_url(address(data), &Consent::simulated(true))
                    .await
                    .unwrap(),
                address(data)
            );
            assert!(!reader_book_url(&address(data))
                .await
                .unwrap_err()
                .contains("dummy"));
        }
        assert_eq!(
            reader_book_url(r#"https://example.org/b,{"webView":true}"#)
                .await
                .unwrap(),
            "https://example.org/b"
        );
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
