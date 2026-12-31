use crate::{
    models::{BookSource, ConversionReport},
    rules::{legado, primitives},
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::HashMap, time::Duration};

pub const ENGINE: &str = "legado-rule-converter/v1";

// Shared application credential. Only use it with the fixed public endpoint.
const PUBLIC_BASE: &str = "https://rule.1jia.life";
const PUBLIC_TOKEN: &str = "7771159bb026fc9c5081f8fd3c0b89a48bc955bfc514849356c6d2fb8daee9bd";

#[derive(Clone, Deserialize, serde::Serialize)]
pub struct Server {
    #[serde(default)]
    public: bool,
    enabled: bool,
    base: String,
    #[serde(default)]
    token: String,
}

type Converted = Result<(BookSource, ConversionReport), String>;

fn identity(raw: &Value) -> Option<(&str, &str)> {
    let name = raw.get("bookSourceName")?.as_str()?.trim();
    let url = raw.get("bookSourceUrl")?.as_str()?.trim();
    (!name.is_empty() && !url.is_empty()).then_some((name, url))
}

fn anonymous(raw: &Value) -> Value {
    let mut item = raw.clone();
    if let Some(map) = item.as_object_mut() {
        let safe = |key: &str| {
            !matches!(
                key.to_ascii_lowercase().as_str(),
                "cookie"
                    | "cookies"
                    | "authorization"
                    | "proxy-authorization"
                    | "token"
                    | "password"
                    | "logininfo"
                    | "x-api-key"
            )
        };
        map.retain(|k, _| safe(k));
        if let Some(header) = map.get_mut("header") {
            let string = header.is_string();
            let mut parsed = if let Some(s) = header.as_str() {
                serde_json::from_str(s).unwrap_or(Value::Null)
            } else {
                header.take()
            };
            if let Some(headers) = parsed.as_object_mut() {
                headers.retain(|k, _| safe(k));
                *header = if string {
                    Value::String(parsed.to_string())
                } else {
                    parsed
                };
            } else {
                map.remove("header");
            }
        }
    }
    item
}

fn decode(raw: &Value, mut item: Value) -> Converted {
    let (name, url) = identity(raw).ok_or("缺少书源名称或网址")?;
    match item["verdict"].as_str() {
        Some("converted") => (),
        Some("conversion_incomplete") => {
            return Err("服务器未能完整转换规则，请检查原书源或关闭服务器后在本机转换".into())
        }
        _ => return Err("服务器未返回可用的转换结果".into()),
    }
    let mut rule: BookSource = serde_json::from_value(item["rule"].take())
        .map_err(|e| format!("服务器规则格式不兼容：{e}"))?;
    if rule.format != "boobox/v1"
        || rule.name != name
        || rule.url.trim_end_matches('/') != url.trim_end_matches('/')
    {
        return Err("服务器返回的书源与原始书源不匹配".into());
    }
    rule.id = legado::make_source_id(name, url);
    rule.url = url.trim_end_matches('/').into();
    rule.cookies.clear();
    let mut report: ConversionReport = serde_json::from_value(item["report"].take())
        .map_err(|e| format!("服务器转换报告格式不兼容：{e}"))?;
    report.source_name = name.into();
    report.engine = ENGINE.into();
    report
        .summary
        .insert(0, "服务器已完成静态转换，实际可读性请在本机校验".into());
    Ok((rule, report))
}

impl Server {
    fn endpoint(&self) -> Result<reqwest::Url, String> {
        let mut url =
            reqwest::Url::parse(self.base.trim()).map_err(|_| "请填写有效的书源校验服务器地址")?;
        if url.scheme() != "https"
            || url.host_str().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err("请填写不含账号、参数和片段的 HTTPS 服务地址".into());
        }
        url.path_segments_mut()
            .map_err(|_| "服务器地址无效")?
            .pop_if_empty()
            .extend(["api", "v1", "convert"]);
        Ok(url)
    }

    pub async fn convert(
        &self,
        list: &[(usize, Value)],
        allow_fallback: bool,
    ) -> Result<(HashMap<usize, Converted>, bool), String> {
        let entries: Vec<_> = list
            .iter()
            .filter(|(_, v)| !crate::is_boobox_source(v) && identity(v).is_some())
            .collect();
        let mut results = HashMap::new();
        if entries.is_empty() {
            return Ok((results, false));
        }
        let url = self.endpoint()?;
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(45))
            .build()
            .map_err(|_| "无法初始化书源校验连接")?;
        for batch in entries.chunks(25) {
            let content: Vec<_> = batch.iter().map(|(_, v)| anonymous(v)).collect();
            let mut req = client
                .post(url.clone())
                .json(&json!({"content":content,"options":{"targetAbi":primitives::ABI_VERSION}}));
            if !self.token.trim().is_empty() {
                req = req.bearer_auth(self.token.trim());
            }
            let fallback = self.public && allow_fallback;
            let mut response = match req.try_clone().ok_or("无法构建转换请求")?.send().await
            {
                Ok(res) => res,
                Err(_) if fallback => return Ok((results, true)),
                Err(e) if e.is_timeout() => return Err("书源校验服务器响应超时".into()),
                Err(_) => return Err("无法连接书源校验服务器，请检查地址、证书和网络".into()),
            };
            if fallback && response.status().as_u16() == 429 {
                let delay = response
                    .headers()
                    .get("retry-after")
                    .and_then(|h| h.to_str().ok())
                    .and_then(|v| v.parse::<u64>().ok());
                if let Some(seconds @ 1..=5) = delay {
                    tokio::time::sleep(Duration::from_secs(seconds)).await;
                    response = match req.send().await {
                        Ok(res) => res,
                        Err(_) => return Ok((results, true)),
                    };
                }
            }
            match response.status().as_u16() {
                200 => (),
                413 | 429 | 500..=599 if fallback => return Ok((results, true)),
                401 | 403 => return Err("书源校验服务器认证失败，请检查 API Token".into()),
                429 => return Err("书源服务器请求过于频繁，请稍后重试或切回本机转换".into()),
                502..=504 => return Err("书源服务器暂时繁忙，请稍后重试或切回本机转换".into()),
                code => return Err(format!("书源校验服务器请求失败（HTTP {code}）")),
            }
            let mut bytes = Vec::new();
            while let Some(chunk) = response.chunk().await.map_err(|_| "读取转换结果失败")?
            {
                if bytes.len() + chunk.len() > 32 * 1024 * 1024 {
                    return Err("转换结果过大，请分批导入".into());
                }
                bytes.extend_from_slice(&chunk);
            }
            let mut body: Value =
                serde_json::from_slice(&bytes).map_err(|_| "书源校验服务器未返回 JSON")?;
            let Some(Value::Array(items)) = body.pointer_mut("/data/items").map(Value::take) else {
                return Err("服务器缺少转换结果".into());
            };
            if items.len() != batch.len() {
                return Err("服务器返回的书源数量不匹配".into());
            }
            for ((idx, raw), item) in batch.iter().zip(items) {
                results.insert(*idx, decode(raw, item));
            }
        }
        Ok((results, false))
    }
}

async fn test_source_server(server: &Server) -> Result<(), String> {
    let sample = json!({"bookSourceName":"Demo","bookSourceUrl":"https://example.org/","searchUrl":"/search?q={{key}}","ruleSearch":{"bookList":"a","name":"text","bookUrl":"href"}});
    server
        .convert(&[(0, sample)], false)
        .await?
        .0
        .remove(&0)
        .ok_or("服务器未返回测试书源")??;
    Ok(())
}

fn path(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    use tauri::Manager;
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|_| "无法定位应用目录")?
        .join("source-server.json"))
}

fn read(app: &tauri::AppHandle) -> Result<Server, String> {
    match std::fs::read(path(app)?) {
        Ok(data) => {
            let mut server: Server =
                serde_json::from_slice(&data).map_err(|_| "书源服务器配置损坏，请重新保存")?;
            // Recognize the original preset without changing other custom servers.
            if matches!(server.base.as_str(), PUBLIC_BASE | "https://1jia.life:8787")
                && server.token == PUBLIC_TOKEN
            {
                server.public = true;
                server.base.clear();
                server.token.clear();
            }
            Ok(server)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Server {
            enabled: false,
            public: true,
            base: String::new(),
            token: String::new(),
        }),
        Err(_) => Err("无法读取书源服务器配置".into()),
    }
}

pub fn active(app: &tauri::AppHandle) -> Result<Option<Server>, String> {
    let server = read(app)?;
    Ok(server.enabled.then(|| server.resolved()))
}

impl Server {
    fn resolved(&self) -> Self {
        if self.public {
            Self {
                public: true,
                enabled: self.enabled,
                base: PUBLIC_BASE.into(),
                token: PUBLIC_TOKEN.into(),
            }
        } else {
            self.clone()
        }
    }

    fn public_settings(&self) -> Value {
        json!({"enabled": self.enabled, "public": self.public, "publicBase": PUBLIC_BASE,
            "base": self.base, "hasToken": !self.token.is_empty()})
    }
}

#[tauri::command]
pub fn source_server_settings(app: tauri::AppHandle) -> Result<Value, String> {
    Ok(read(&app)?.public_settings())
}

#[tauri::command]
pub async fn save_source_server(
    app: tauri::AppHandle,
    enabled: bool,
    public: bool,
    base: String,
    token: Option<String>,
) -> Result<Value, String> {
    let base = base.trim().trim_end_matches('/').to_owned();
    let token = match token {
        Some(s) => s.trim().to_owned(),
        None => read(&app)?.token_for(&base),
    };
    let server = Server {
        public,
        enabled,
        base,
        token,
    };
    if enabled {
        test_source_server(&server.resolved()).await?;
    }
    let dest = path(&app)?;
    let mut tmp = tempfile::NamedTempFile::new_in(dest.parent().ok_or("应用目录无效")?)
        .map_err(|_| "无法创建配置文件")?;
    serde_json::to_writer(&mut tmp, &server).map_err(|_| "无法写入配置")?;
    tmp.persist(dest).map_err(|_| "无法保存书源服务器配置")?;
    Ok(server.public_settings())
}

impl Server {
    fn token_for(self, base: &str) -> String {
        if self.base == base {
            self.token
        } else {
            String::new()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn sample_server() -> Server {
        Server {
            enabled: true,
            public: false,
            base: "https://example.org/path/".into(),
            token: "secret".into(),
        }
    }

    #[test]
    fn protects_credentials() {
        let mut server = sample_server();
        assert_eq!(
            server.endpoint().unwrap().as_str(),
            "https://example.org/path/api/v1/convert"
        );
        assert!(!server.public_settings().to_string().contains("secret"));
        assert!(sample_server().token_for("https://other.test").is_empty());
        for invalid in [
            "http://example.org",
            "https://user@example.org",
            "https://example.org/?key=1",
        ] {
            server.base = invalid.into();
            assert!(server.endpoint().is_err());
        }
        let raw = json!({"cookies":["secret"],"header":r#"{"Cookie":"secret","authorization":"secret","Accept":"text/html"}"#});
        let cleaned = anonymous(&raw).to_string();
        assert!(!cleaned.contains("secret"));
        assert!(cleaned.contains("text/html"));
    }

    #[test]
    fn checks_source_identity_and_verdict() {
        let raw = json!({"bookSourceName":"Demo","bookSourceUrl":"https://example.org/"});
        let mut item = json!({"verdict":"converted","report":ConversionReport::default(),
            "rule":{"format":"boobox/v1","id":"foreign","name":"Demo","url":"https://example.org","search":{"url":"/","list":"a","name":{"kind":"css","expr":""},"bookUrl":{"kind":"css","expr":"","attr":"href"}}}});
        let (rule, report) = decode(&raw, item.clone()).unwrap();
        assert_eq!(
            rule.id,
            legado::make_source_id("Demo", "https://example.org/")
        );
        assert_eq!(report.engine, ENGINE);
        item["rule"]["url"] = json!("https://other.test");
        assert!(decode(&raw, item.clone()).is_err());
        item["verdict"] = json!("conversion_incomplete");
        assert!(decode(&raw, item).unwrap_err().contains("完整转换"));
    }

    #[test]
    fn public_mode_is_pinned_and_preserves_custom_settings() {
        let mut config = sample_server();
        config.public = true;
        let public = config.resolved();
        assert_eq!(public.base, PUBLIC_BASE);
        assert!(public.token == PUBLIC_TOKEN && !public.token.is_empty());
        assert!(!config.public_settings().to_string().contains(PUBLIC_TOKEN));
        config.public = false;
        assert_eq!(config.resolved().token, "secret");
        assert_eq!(config.resolved().base, "https://example.org/path/");
    }

    #[tokio::test]
    #[ignore = "requires access to the public server"]
    async fn live_conversion() {
        let mut config = sample_server();
        config.public = true;
        test_source_server(&config.resolved()).await.unwrap();
    }
}
