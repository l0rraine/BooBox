//! `__bb.text` 原语：基于 OpenCC 词表（字符 + 词组，最长匹配）的简繁转换。
//!
//! 数据来自 OpenCC 的 STCharacters / TSCharacters / STPhrases / TSPhrases（Apache-2.0），
//! 压缩为 `runtime/cjk-dicts.txt.gz` 随内核内置，首次调用时才解压建表。

use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use std::sync::OnceLock;

const DICT_GZ: &[u8] = include_bytes!("runtime/cjk-dicts.txt.gz");

struct Dicts {
    st_char: HashMap<char, char>,
    ts_char: HashMap<char, char>,
    st_phrase: HashMap<String, String>,
    ts_phrase: HashMap<String, String>,
    max_phrase: usize,
}

fn dicts() -> &'static Dicts {
    static DICTS: OnceLock<Dicts> = OnceLock::new();
    DICTS.get_or_init(|| {
        let mut st_char = HashMap::new();
        let mut ts_char = HashMap::new();
        let mut st_phrase = HashMap::new();
        let mut ts_phrase = HashMap::new();
        let mut max_phrase = 2usize;
        let decoder = flate2::read::GzDecoder::new(DICT_GZ);
        let reader = BufReader::new(decoder);
        for line in reader.lines().map_while(Result::ok) {
            let mut parts = line.splitn(3, '\t');
            let (Some(tag), Some(key), Some(value)) = (parts.next(), parts.next(), parts.next())
            else {
                continue;
            };
            match tag {
                "STC" => {
                    if let (Some(k), Some(v)) = (key.chars().next(), value.chars().next()) {
                        if key.chars().count() == 1 {
                            st_char.insert(k, v);
                        }
                    }
                }
                "TSC" => {
                    if let (Some(k), Some(v)) = (key.chars().next(), value.chars().next()) {
                        if key.chars().count() == 1 {
                            ts_char.insert(k, v);
                        }
                    }
                }
                "STP" => {
                    max_phrase = max_phrase.max(key.chars().count());
                    st_phrase.insert(key.to_string(), value.to_string());
                }
                "TSP" => {
                    max_phrase = max_phrase.max(key.chars().count());
                    ts_phrase.insert(key.to_string(), value.to_string());
                }
                _ => {}
            }
        }
        Dicts { st_char, ts_char, st_phrase, ts_phrase, max_phrase }
    })
}

fn convert_with(
    input: &str,
    chars: &HashMap<char, char>,
    phrases: &HashMap<String, String>,
    max_phrase: usize,
) -> String {
    let src: Vec<char> = input.chars().collect();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < src.len() {
        // 最长词组匹配优先
        let mut matched = false;
        let max_len = max_phrase.min(src.len() - i);
        if max_len >= 2 {
            let mut len = max_len;
            while len >= 2 {
                let candidate: String = src[i..i + len].iter().collect();
                if let Some(replacement) = phrases.get(&candidate) {
                    out.push_str(replacement);
                    i += len;
                    matched = true;
                    break;
                }
                len -= 1;
            }
        }
        if !matched {
            let c = src[i];
            match chars.get(&c) {
                Some(&v) => out.push(v),
                None => out.push(c),
            }
            i += 1;
        }
    }
    out
}

/// `op`：`s2t` 简转繁、`t2s` 繁转简；未知 op 原样返回。
pub fn convert(op: &str, input: &str) -> String {
    let d = dicts();
    match op {
        "s2t" => convert_with(input, &d.st_char, &d.st_phrase, d.max_phrase),
        "t2s" => convert_with(input, &d.ts_char, &d.ts_phrase, d.max_phrase),
        _ => input.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_characters_and_prefers_phrases() {
        assert_eq!(convert("s2t", "汉字"), "漢字");
        assert_eq!(convert("t2s", "漢字"), "汉字");
        // 词组优先于逐字：头发 -> 頭髮（发不直接等 發）
        assert_eq!(convert("s2t", "头发"), "頭髮");
        assert_eq!(convert("s2t", "干净"), "乾淨");
        assert_eq!(convert("s2t", "这里后面"), "這裏後面");
        assert_eq!(convert("t2s", "電腦軟件"), "电脑软件");
        assert_eq!(convert("t2s", "頭髮"), "头发");
        // 混合文本与无映射字符原样保留
        assert_eq!(convert("s2t", "abc 汉字 123"), "abc 漢字 123");
        assert_eq!(convert("s2t", "，。！"), "，。！");
        assert_eq!(convert("unknown", "汉字"), "汉字");
    }
}
