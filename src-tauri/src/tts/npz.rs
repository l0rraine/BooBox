//! 读取 .npz（zip + npy），支持 f4 数值数组与 object 字符串数组（voice_ids）。

use anyhow::{anyhow, bail, Result};
use std::collections::HashMap;
use std::fs::File;
use std::io::Read;

pub struct NpyArray {
    pub shape: Vec<usize>,
    pub data: Vec<f32>,
}

pub struct NpzFile {
    pub arrays: HashMap<String, NpyArray>,
    pub raw: HashMap<String, Vec<u8>>,
}

pub(super) fn parse_shape(header: &str) -> Result<Vec<usize>> {
    let start = header.find("'shape':").ok_or_else(|| anyhow!("no shape"))? + 8;
    let open = header[start..].find('(').ok_or_else(|| anyhow!("bad shape"))? + start;
    let close = header[open..].find(')').ok_or_else(|| anyhow!("bad shape"))? + open;
    let inner = &header[open + 1..close];
    let mut dims = Vec::new();
    for part in inner.split(',') {
        let p = part.trim();
        if p.is_empty() {
            continue;
        }
        dims.push(p.parse::<usize>()?);
    }
    Ok(dims)
}

pub(super) fn parse_descr(header: &str) -> Result<String> {
    let idx = header.find("'descr':").ok_or_else(|| anyhow!("no descr"))? + 8;
    let rest = &header[idx..];
    let q1 = rest.find('\'').ok_or_else(|| anyhow!("bad descr"))?;
    let q2 = rest[q1 + 1..].find('\'').ok_or_else(|| anyhow!("bad descr"))? + q1 + 1;
    Ok(rest[q1 + 1..q2].to_string())
}

/// 返回 (header, payload 起始偏移)
pub(super) fn split_npy(raw: &[u8]) -> Result<(String, usize)> {
    if raw.len() < 10 || &raw[0..6] != b"\x93NUMPY" {
        bail!("not a npy array");
    }
    let major = raw[6];
    if !(1..=3).contains(&major) || raw[7] != 0 || (major != 1 && raw.len() < 12) {
        bail!("invalid npy version or truncated header");
    }
    let (hlen, start) = if major == 1 {
        (u16::from_le_bytes([raw[8], raw[9]]) as usize, 10usize)
    } else {
        (
            u32::from_le_bytes([raw[8], raw[9], raw[10], raw[11]]) as usize,
            12usize,
        )
    };
    if hlen > raw.len() - start {
        bail!("truncated npy header");
    }
    let header = String::from_utf8_lossy(&raw[start..start + hlen]).to_string();
    Ok((header, start + hlen))
}

pub fn load_npz(path: &str) -> Result<NpzFile> {
    let f = File::open(path)?;
    let mut zip = zip::ZipArchive::new(f)?;
    let mut arrays = HashMap::new();
    let mut raw_map = HashMap::new();
    for i in 0..zip.len() {
        let mut entry = zip.by_index(i)?;
        let name = entry.name()?.to_string();
        if !name.ends_with(".npy") {
            continue;
        }
        let key = name.trim_end_matches(".npy").to_string();
        let mut buf = Vec::new();
        entry.read_to_end(&mut buf)?;
        let (header, payload) = split_npy(&buf)?;
        let descr = parse_descr(&header)?;
        if descr == "O" || descr.starts_with("|O") {
            raw_map.insert(key, buf[payload..].to_vec());
            continue;
        }
        if descr != "<f4" && descr != "f4" {
            // 其它 dtype（如 int32 的 hidden_size）直接跳过
            continue;
        }
        let shape = parse_shape(&header)?;
        let n: usize = shape.iter().product();
        let body = &buf[payload..];
        if body.len() < n * 4 {
            bail!("truncated array {key}");
        }
        let data = (0..n)
            .map(|k| f32::from_le_bytes([body[k * 4], body[k * 4 + 1], body[k * 4 + 2], body[k * 4 + 3]]))
            .collect();
        arrays.insert(key, NpyArray { shape, data });
        let _ = descr;
    }
    Ok(NpzFile { arrays, raw: raw_map })
}

/// 从 pickle 负载中按出现顺序抽取 ASCII 标识符（用于 voice_ids 这样的字符串数组）。
pub fn scan_strings(payload: &[u8], prefix: &[u8], expect: usize) -> Vec<String> {
    let mut out = Vec::new();
    let mut i = 0usize;
    while i + prefix.len() < payload.len() && out.len() < expect {
        if &payload[i..i + prefix.len()] == prefix {
            let mut j = i;
            while j < payload.len()
                && (payload[j].is_ascii_alphanumeric() || payload[j] == b'_' || payload[j] == b'-')
            {
                j += 1;
            }
            if j > i + prefix.len() {
                out.push(String::from_utf8_lossy(&payload[i..j]).to_string());
                i = j;
                continue;
            }
        }
        i += 1;
    }
    out
}
