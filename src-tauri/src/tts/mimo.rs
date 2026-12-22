//! MiMo-V2.5-TTS 在线合成。
//!
//! 接口是 OpenAI 兼容的 `chat/completions`：待合成文本放 `assistant` 消息，
//! 风格指令放 `user` 消息，音色等在顶层 `audio` 字段里。非流式返回
//! `choices[0].message.audio.data`（base64 wav）。

use base64::Engine as _;
use serde_json::json;
use std::time::Instant;

const ENDPOINT: &str = "https://api.xiaomimimo.com/v1/chat/completions";

/// 预置音色（中文四个 + 英文四个）
pub const VOICES: &[(&str, &str)] = &[
    ("mimo_default", "默认"),
    ("冰糖", "中文 · 女"),
    ("茉莉", "中文 · 女"),
    ("苏打", "中文 · 男"),
    ("白桦", "中文 · 男"),
    ("Mia", "英文 · 女"),
    ("Chloe", "英文 · 女"),
    ("Milo", "英文 · 男"),
    ("Dean", "英文 · 男"),
];

fn style_text(speed: f64, extra: Option<&str>) -> String {
    let pace = if speed < 0.85 {
        "语速偏慢，停顿自然，像睡前讲故事。"
    } else if speed < 1.05 {
        "语速自然，吐字清晰。"
    } else if speed < 1.3 {
        "语速稍快，节奏连贯但不要赶。"
    } else {
        "语速较快，像急着把话说完。"
    };
    match extra.map(|s| s.trim()).filter(|s| !s.is_empty()) {
        Some(s) => format!("{s}{pace}"),
        None => format!("请以平实、清晰的小说朗读语气念下面这段正文。{pace}"),
    }
}

/// 返回 (wav 字节, 首包毫秒)。首包用整段耗时近似（非流式）。
pub async fn synthesize(
    text: &str,
    voice: &str,
    api_key: &str,
    speed: f64,
    style: Option<&str>,
) -> Result<(Vec<u8>, u64), String> {
    let body = json!({
        "model": "mimo-v2.5-tts",
        "messages": [
            { "role": "user", "content": style_text(speed, style) },
            { "role": "assistant", "content": text }
        ],
        "audio": { "format": "wav", "voice": voice },
        "stream": false
    });

    let client = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(8))
        .timeout(std::time::Duration::from_secs(35))
        .build()
        .map_err(|e| format!("网络初始化失败: {e}"))?;

    let t0 = Instant::now();
    let resp = client
        .post(ENDPOINT)
        .bearer_auth(api_key)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("请求 MiMo 失败: {e}"))?;
    let status = resp.status();
    let raw = resp
        .text()
        .await
        .map_err(|e| format!("读取响应失败: {e}"))?;
    let first_ms = t0.elapsed().as_millis() as u64;

    if !status.is_success() {
        return Err(format!(
            "MiMo 接口 {}：{}",
            status.as_u16(),
            truncate(&raw, 300)
        ));
    }

    let v: serde_json::Value =
        serde_json::from_str(&raw).map_err(|e| format!("响应不是合法 JSON: {e}"))?;
    let data = v["choices"][0]["message"]["audio"]["data"]
        .as_str()
        .ok_or_else(|| {
            format!(
                "响应里没有音频数据：{}",
                truncate(&v.to_string(), 300)
            )
        })?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|e| format!("音频 base64 解析失败: {e}"))?;
    if bytes.len() < 44 {
        return Err("返回的音频为空".into());
    }
    Ok((bytes, first_ms))
}

fn truncate(s: &str, n: usize) -> String {
    let t: String = s.chars().take(n).collect();
    if s.chars().count() > n {
        format!("{t}…")
    } else {
        t
    }
}
