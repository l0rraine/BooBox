//! Request options produced by searchUrl are valid for one search only.
use super::local_data::is_local_data;
use serde_json::Value;
use std::collections::BTreeMap;
use url::Url;

const INVALID: &str = "SCRIPT_SEARCH_ADDRESS 搜索请求选项无效或不受支持";
const BLOCKED: &str = "SCRIPT_SEARCH_ADDRESS 动态搜索不能传入凭据或受限请求头";

#[derive(Default, Debug)]
pub(super) struct Options {
    pub method: Option<String>,
    pub body: Option<String>,
    pub headers: BTreeMap<String, String>,
}

pub(super) fn headers(input: &Value) -> Result<BTreeMap<String, String>, String> {
    let decoded;
    let v = if let Some(text) = input.as_str() {
        decoded = serde_json::from_str::<Value>(text).map_err(|_| INVALID)?;
        &decoded
    } else {
        input
    };
    let obj = v.as_object().ok_or(INVALID)?;
    if obj.len() > 24 {
        return Err(INVALID.into());
    }
    let mut result = BTreeMap::new();
    for (name, value) in obj {
        let key = name.to_ascii_lowercase();
        if key == "cookie"
            && (value.is_null() || value.as_str().is_some_and(|v| v.trim().is_empty()))
        {
            continue;
        }
        let text = match value {
            Value::String(s) => s.clone(),
            Value::Number(_) | Value::Bool(_) => value.to_string(),
            _ => return Err(INVALID.into()),
        };
        if result.contains_key(&key)
            || text.len() > 2048
            || !text.bytes().all(|c| (32..=126).contains(&c))
        {
            return Err(INVALID.into());
        }
        result.insert(key, text);
    }
    Ok(result)
}

impl Options {
    pub fn split(raw: &str) -> Result<(&str, Self), String> {
        if is_local_data(raw) {
            return Ok((raw, Self::default()));
        }
        if raw.len() > 65536 {
            return Err(INVALID.into());
        }
        // Split at the first object, even when a JSON body contains further ",{".
        let Some((at, _)) = raw.match_indices(',').find(|(i, _)| {
            let rest = raw[*i + 1..].trim_start();
            rest.starts_with('{') && !rest.starts_with("{{")
        }) else {
            return Ok((raw, Self::default()));
        };
        let address = raw[..at].trim();
        let value: Value = serde_json::from_str(&raw[at + 1..]).map_err(|_| INVALID)?;
        let opts = value.as_object().ok_or(INVALID)?;
        if address.is_empty()
            || opts
                .keys()
                .any(|k| !matches!(k.as_str(), "method" | "body" | "headers"))
        {
            return Err(INVALID.into());
        }
        let method = opts
            .get("method")
            .map(|m| {
                m.as_str()
                    .map(|s| s.trim().to_ascii_uppercase())
                    .ok_or(INVALID)
            })
            .transpose()?;
        if !matches!(method.as_deref(), None | Some("GET" | "POST")) {
            return Err(INVALID.into());
        }
        let body = opts
            .get("body")
            .map(|b| b.as_str().map(str::to_owned).ok_or(INVALID))
            .transpose()?;
        let headers = opts
            .get("headers")
            .map(headers)
            .transpose()?
            .unwrap_or_default();
        if headers.keys().any(|k| {
            !matches!(
                k.as_str(),
                "accept" | "accept-language" | "content-type" | "user-agent"
            )
        }) {
            return Err(BLOCKED.into());
        }
        Ok((
            address,
            Self {
                method,
                body,
                headers,
            },
        ))
    }

    pub fn check(
        &self,
        site: &str,
        target: &str,
        method: &str,
        render: bool,
    ) -> Result<(), String> {
        if is_local_data(target) {
            return if method == "GET" && !render && self.body.is_none() {
                Ok(())
            } else {
                Err(INVALID.into())
            };
        }
        let target = Url::parse(target).map_err(|_| INVALID)?;
        if !matches!(target.scheme(), "http" | "https")
            || !target.username().is_empty()
            || target.password().is_some()
            || (render && !self.headers.is_empty())
            || (self.body.is_some() && method != "POST")
        {
            return Err(INVALID.into());
        }
        if method == "POST" && !Url::parse(site).is_ok_and(|u| u.origin() == target.origin()) {
            return Err("SCRIPT_SEARCH_ADDRESS 动态 POST 搜索仅允许书源原站".into());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn search_options_are_bounded_and_never_echo_values() {
        for raw in [
            r#"/q,{"method":"DELETE"}"#,
            r#"/q,{"body":{"a":1}}"#,
            r#"/q,{"headers":{"Authorization":"private"}}"#,
            r#"/q,{"headers":{"cookie":"private"}}"#,
            r#"/q,{"headers":{"Host":"private"}}"#,
            r#"/q,{"headers":{"Accept":"a","accept":"b"}}"#,
            r#"/q,{"headers":{"user-agent":"a\r\nprivate"}}"#,
            r#"/q,{"js":"private"}"#,
            r#"/q,{"body":"private""#,
        ] {
            assert!(!Options::split(raw).unwrap_err().contains("private"));
        }
        let (url,opts)=Options::split(r#"/q, {"method":"post","headers":"{\"Cookie\":\"\",\"Accept\":\"application/json\"}","body":"[{},{}]"}"#).unwrap();
        assert_eq!(url, "/q");
        assert_eq!(opts.headers.len(), 1);
        assert_eq!(opts.body.as_deref(), Some("[{},{}]"));
        let site = "https://books.example";
        assert!(opts
            .check(site, "https://books.example/search", "POST", false)
            .is_ok());
        for target in [
            "http://books.example",
            "https://books.example:9443",
            "https://user@books.example",
            "https://other.example",
        ] {
            assert!(opts.check(site, target, "POST", false).is_err());
        }
        assert!(opts.check(site, site, "GET", false).is_err());
        assert!(opts.check("名称型", site, "POST", false).is_err());
        let data = r#"data:;base64,e30=,{"type":"local"}"#;
        assert_eq!(Options::split(data).unwrap().0, data);
    }
}
