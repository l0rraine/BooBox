//! 对称加密原语（`__bb.codec('cipher'|'decode'|'unzip')` 的 Rust 实现）。
//!
//! 支持 AES（128/192/256）与 DES / DESede 的 ECB、CBC、CTR、GCM、CFB、OFB 模式，
//! 填充支持 PKCS5/PKCS7 与 NoPadding（GCM/CTR/CFB/OFB 忽略填充）。
//! 不引入系统 OpenSSL：AES 走 RustCrypto，DES 为纯 Rust 实现。

use aes::cipher::{Array, BlockCipherDecrypt, BlockCipherEncrypt, KeyInit};
use aes::{Aes128, Aes192, Aes256};
use aes_gcm::aead::array::typenum::U12;
use aes_gcm::aead::Aead;
use aes_gcm::{Aes128Gcm, Aes256Gcm, Nonce};

type Aes192Gcm = aes_gcm::AesGcm<Aes192, U12>;

use base64::Engine as _;

fn unsupported(detail: &str) -> String {
    format!("LEGADO_API_UNSUPPORTED:codec.cipher.{detail}")
}

enum BlockAlg {
    Aes128(Box<Aes128>),
    Aes192(Box<Aes192>),
    Aes256(Box<Aes256>),
    Des([u8; 8]),
    DesEde([u8; 24]),
}

impl BlockAlg {
    fn new(alg: &str, key: &[u8]) -> Result<Self, String> {
        match alg {
            "AES" => match key.len() {
                16 => Ok(Self::Aes128(Box::new(
                    Aes128::new_from_slice(key).map_err(|_| unsupported("key"))?,
                ))),
                24 => Ok(Self::Aes192(Box::new(
                    Aes192::new_from_slice(key).map_err(|_| unsupported("key"))?,
                ))),
                32 => Ok(Self::Aes256(Box::new(
                    Aes256::new_from_slice(key).map_err(|_| unsupported("key"))?,
                ))),
                n => Err(unsupported(&format!("aes.keylen.{n}"))),
            },
            "DES" => {
                if key.len() == 8 {
                    let mut k = [0u8; 8];
                    k.copy_from_slice(key);
                    Ok(Self::Des(k))
                } else {
                    Err(unsupported("des.keylen"))
                }
            }
            "DESEDE" | "TRIPLEDES" => match key.len() {
                24 => {
                    let mut k = [0u8; 24];
                    k.copy_from_slice(key);
                    Ok(Self::DesEde(k))
                }
                16 => {
                    let mut k = [0u8; 24];
                    k[..16].copy_from_slice(key);
                    k[16..].copy_from_slice(&key[..8]);
                    Ok(Self::DesEde(k))
                }
                _ => Err(unsupported("desede.keylen")),
            },
            other => Err(unsupported(&format!("algorithm.{other}"))),
        }
    }

    fn block_size(&self) -> usize {
        match self {
            Self::Aes128(_) | Self::Aes192(_) | Self::Aes256(_) => 16,
            Self::Des(_) | Self::DesEde(_) => 8,
        }
    }

    fn encrypt_block(&self, block: &mut [u8]) {
        match self {
            Self::Aes128(c) => {
                let mut a = Array::from(<[u8; 16]>::try_from(&block[..16]).unwrap());
                c.encrypt_block(&mut a);
                block[..16].copy_from_slice(&a);
            }
            Self::Aes192(c) => {
                let mut a = Array::from(<[u8; 16]>::try_from(&block[..16]).unwrap());
                c.encrypt_block(&mut a);
                block[..16].copy_from_slice(&a);
            }
            Self::Aes256(c) => {
                let mut a = Array::from(<[u8; 16]>::try_from(&block[..16]).unwrap());
                c.encrypt_block(&mut a);
                block[..16].copy_from_slice(&a);
            }
            Self::Des(k) => {
                let a: [u8; 8] = block[..8].try_into().unwrap();
                block[..8].copy_from_slice(&des_block(k, &a, true));
            }
            Self::DesEde(k) => {
                let a: [u8; 8] = block[..8].try_into().unwrap();
                let k1: [u8; 8] = k[..8].try_into().unwrap();
                let k2: [u8; 8] = k[8..16].try_into().unwrap();
                let k3: [u8; 8] = k[16..24].try_into().unwrap();
                let b = des_block(&k1, &a, true);
                let b = des_block(&k2, &b, false);
                block[..8].copy_from_slice(&des_block(&k3, &b, true));
            }
        }
    }

    fn decrypt_block(&self, block: &mut [u8]) {
        match self {
            Self::Aes128(c) => {
                let mut a = Array::from(<[u8; 16]>::try_from(&block[..16]).unwrap());
                c.decrypt_block(&mut a);
                block[..16].copy_from_slice(&a);
            }
            Self::Aes192(c) => {
                let mut a = Array::from(<[u8; 16]>::try_from(&block[..16]).unwrap());
                c.decrypt_block(&mut a);
                block[..16].copy_from_slice(&a);
            }
            Self::Aes256(c) => {
                let mut a = Array::from(<[u8; 16]>::try_from(&block[..16]).unwrap());
                c.decrypt_block(&mut a);
                block[..16].copy_from_slice(&a);
            }
            Self::Des(k) => {
                let a: [u8; 8] = block[..8].try_into().unwrap();
                block[..8].copy_from_slice(&des_block(k, &a, false));
            }
            Self::DesEde(k) => {
                let a: [u8; 8] = block[..8].try_into().unwrap();
                let k1: [u8; 8] = k[..8].try_into().unwrap();
                let k2: [u8; 8] = k[8..16].try_into().unwrap();
                let k3: [u8; 8] = k[16..24].try_into().unwrap();
                let b = des_block(&k3, &a, false);
                let b = des_block(&k2, &b, true);
                block[..8].copy_from_slice(&des_block(&k1, &b, false));
            }
        }
    }
}

fn pkcs7_pad(data: &[u8], block: usize) -> Vec<u8> {
    let pad = block - data.len() % block;
    let mut out = Vec::with_capacity(data.len() + pad);
    out.extend_from_slice(data);
    out.extend(std::iter::repeat(pad as u8).take(pad));
    out
}

fn pkcs7_unpad(data: Vec<u8>, block: usize) -> Result<Vec<u8>, String> {
    let Some(&last) = data.last() else {
        return Err(unsupported("padding"));
    };
    let pad = last as usize;
    if pad == 0 || pad > block || pad > data.len() {
        return Err(unsupported("padding"));
    }
    if !data[data.len() - pad..].iter().all(|&b| b as usize == pad) {
        return Err(unsupported("padding"));
    }
    Ok(data[..data.len() - pad].to_vec())
}

fn ecb(alg: &BlockAlg, encrypt: bool, input: &[u8], pkcs: bool) -> Result<Vec<u8>, String> {
    let bs = alg.block_size();
    let mut data = if encrypt {
        if pkcs {
            pkcs7_pad(input, bs)
        } else {
            input.to_vec()
        }
    } else {
        input.to_vec()
    };
    if data.is_empty() || data.len() % bs != 0 {
        return Err(unsupported("block.size"));
    }
    for chunk in data.chunks_mut(bs) {
        if encrypt {
            alg.encrypt_block(chunk);
        } else {
            alg.decrypt_block(chunk);
        }
    }
    if !encrypt && pkcs {
        pkcs7_unpad(data, bs)
    } else {
        Ok(data)
    }
}

fn cbc(
    alg: &BlockAlg,
    encrypt: bool,
    input: &[u8],
    iv: &[u8],
    pkcs: bool,
) -> Result<Vec<u8>, String> {
    let bs = alg.block_size();
    if iv.len() != bs {
        return Err(unsupported("iv.length"));
    }
    let mut data = if encrypt {
        if pkcs {
            pkcs7_pad(input, bs)
        } else {
            input.to_vec()
        }
    } else {
        input.to_vec()
    };
    if data.is_empty() || data.len() % bs != 0 {
        return Err(unsupported("block.size"));
    }
    let mut prev = iv.to_vec();
    for chunk in data.chunks_mut(bs) {
        if encrypt {
            for i in 0..bs {
                chunk[i] ^= prev[i];
            }
            alg.encrypt_block(chunk);
            prev.copy_from_slice(chunk);
        } else {
            let mut cipher_block = [0u8; 16];
            cipher_block[..bs].copy_from_slice(chunk);
            alg.decrypt_block(chunk);
            for i in 0..bs {
                chunk[i] ^= prev[i];
            }
            prev.copy_from_slice(&cipher_block[..bs]);
        }
    }
    if !encrypt && pkcs {
        pkcs7_unpad(data, bs)
    } else {
        Ok(data)
    }
}

fn increment_counter(counter: &mut [u8]) {
    for b in counter.iter_mut().rev() {
        *b = b.wrapping_add(1);
        if *b != 0 {
            break;
        }
    }
}

fn ctr(alg: &BlockAlg, input: &[u8], iv: &[u8]) -> Result<Vec<u8>, String> {
    let bs = alg.block_size();
    if iv.len() != bs {
        return Err(unsupported("iv.length"));
    }
    let mut counter = iv.to_vec();
    let mut out = Vec::with_capacity(input.len());
    for chunk in input.chunks(bs) {
        let mut key_block = counter.clone();
        alg.encrypt_block(&mut key_block);
        for (i, &b) in chunk.iter().enumerate() {
            out.push(b ^ key_block[i]);
        }
        increment_counter(&mut counter);
    }
    Ok(out)
}

/// CFB（Java 的 `CFB` 默认按整块分段，即 CFB128/CFB64）。
fn cfb(
    alg: &BlockAlg,
    encrypt: bool,
    input: &[u8],
    iv: &[u8],
) -> Result<Vec<u8>, String> {
    let bs = alg.block_size();
    if iv.len() != bs {
        return Err(unsupported("iv.length"));
    }
    let mut shift = iv.to_vec();
    let mut out = Vec::with_capacity(input.len());
    for chunk in input.chunks(bs) {
        let mut key_block = shift.clone();
        alg.encrypt_block(&mut key_block);
        let mut produced = Vec::with_capacity(chunk.len());
        for (i, &b) in chunk.iter().enumerate() {
            produced.push(b ^ key_block[i]);
        }
        out.extend_from_slice(&produced);
        if encrypt {
            // 反馈的是密文
            shift = [produced.as_slice(), &shift[chunk.len()..]].concat();
        } else {
            shift = [chunk, &shift[chunk.len()..]].concat();
        }
    }
    Ok(out)
}

fn ofb(alg: &BlockAlg, input: &[u8], iv: &[u8]) -> Result<Vec<u8>, String> {
    let bs = alg.block_size();
    if iv.len() != bs {
        return Err(unsupported("iv.length"));
    }
    let mut shift = iv.to_vec();
    let mut out = Vec::with_capacity(input.len());
    for chunk in input.chunks(bs) {
        alg.encrypt_block(&mut shift);
        for (i, &b) in chunk.iter().enumerate() {
            out.push(b ^ shift[i]);
        }
    }
    Ok(out)
}

fn gcm(alg_name: &str, encrypt: bool, key: &[u8], iv: &[u8], input: &[u8]) -> Result<Vec<u8>, String> {
    if iv.len() != 12 {
        return Err(unsupported("gcm.iv.length"));
    }
    let nonce: &Nonce<U12> = iv
        .try_into()
        .map_err(|_| unsupported("gcm.iv.length"))?;
    let result = match alg_name {
        "AES" => match key.len() {
            16 => {
                let c = Aes128Gcm::new_from_slice(key).map_err(|_| unsupported("key"))?;
                if encrypt { c.encrypt(nonce, input) } else { c.decrypt(nonce, input) }
            }
            24 => {
                let c = Aes192Gcm::new_from_slice(key).map_err(|_| unsupported("key"))?;
                if encrypt { c.encrypt(nonce, input) } else { c.decrypt(nonce, input) }
            }
            32 => {
                let c = Aes256Gcm::new_from_slice(key).map_err(|_| unsupported("key"))?;
                if encrypt { c.encrypt(nonce, input) } else { c.decrypt(nonce, input) }
            }
            _ => return Err(unsupported("aes.keylen")),
        },
        _ => return Err(unsupported("gcm.algorithm")),
    };
    result.map_err(|_| unsupported("gcm.auth"))
}

/// 执行一次对称加解密，返回原始字节。`transformation` 形如 `AES/CBC/PKCS5Padding`。
pub fn cipher(
    op: &str,
    transformation: &str,
    key: &[u8],
    iv: &[u8],
    input: &[u8],
) -> Result<Vec<u8>, String> {
    let encrypt = match op {
        "encrypt" => true,
        "decrypt" => false,
        other => return Err(unsupported(&format!("op.{other}"))),
    };
    let mut parts = transformation.trim().split('/');
    let alg_name = parts.next().unwrap_or("").trim().to_ascii_uppercase();
    let mode = parts
        .next()
        .map(|s| s.trim().to_ascii_uppercase())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "ECB".to_string());
    let pad = parts
        .next()
        .map(|s| s.trim().to_ascii_uppercase())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "PKCS5PADDING".to_string());
    let pkcs = pad.starts_with("PKCS5") || pad.starts_with("PKCS7");
    let no_pad = pad.starts_with("NOPADDING");
    if !pkcs && !no_pad {
        return Err(unsupported(&format!("padding.{pad}")));
    }
    let alg_short = if alg_name.starts_with("AES") {
        "AES"
    } else if alg_name == "DES" {
        "DES"
    } else if alg_name == "DESEDE" || alg_name == "TRIPLEDES" {
        "DESEDE"
    } else {
        return Err(unsupported(&format!("algorithm.{alg_name}")));
    };
    if mode == "GCM" {
        return gcm(alg_short, encrypt, key, iv, input);
    }
    let alg = BlockAlg::new(alg_short, key)?;
    match mode.as_str() {
        "ECB" => ecb(&alg, encrypt, input, pkcs),
        "CBC" => cbc(&alg, encrypt, input, iv, pkcs),
        "CTR" => ctr(&alg, input, iv),
        "CFB" => cfb(&alg, encrypt, input, iv),
        "OFB" => ofb(&alg, input, iv),
        other => Err(unsupported(&format!("mode.{other}"))),
    }
}

/// `__bb.codec('decode', { bytes, charset })`：按字符集把字节解码为字符串。
pub fn decode_charset(bytes: &[u8], charset: &str) -> Result<String, String> {
    let label = charset.trim();
    let encoding = encoding_rs::Encoding::for_label(label.as_bytes())
        .ok_or_else(|| format!("LEGADO_API_UNSUPPORTED:codec.decode.{label}"))?;
    let (text, _, _) = encoding.decode(bytes);
    Ok(text.into_owned())
}

/// `__bb.codec('unzip', { data, entry })`：从 zip 字节里读取指定成员文本。
pub fn unzip_entry(data: &[u8], entry: &str) -> Result<String, String> {
    let cursor = std::io::Cursor::new(data);
    let mut archive =
        zip::ZipArchive::new(cursor).map_err(|_| "LEGADO_API_UNSUPPORTED:codec.unzip".to_string())?;
    let mut file = archive
        .by_name(entry)
        .map_err(|_| format!("LEGADO_API_UNSUPPORTED:codec.unzip.entry.{entry}"))?;
    let mut out = String::new();
    use std::io::Read as _;
    file.read_to_string(&mut out)
        .map_err(|_| "LEGADO_API_UNSUPPORTED:codec.unzip.read".to_string())?;
    Ok(out)
}

/// 输入数据的三种形态：`{text}` / `{bytes:[...]}` / `{base64}`。
pub fn parse_codec_input(input: &serde_json::Value) -> Result<Vec<u8>, String> {
    if let Some(b64) = input.get("base64").and_then(|v| v.as_str()) {
        return base64::engine::general_purpose::STANDARD
            .decode(b64.trim())
            .map_err(|_| "LEGADO_API_UNSUPPORTED:codec.input.base64".to_string());
    }
    if let Some(arr) = input.get("bytes").and_then(|v| v.as_array()) {
        return Ok(arr
            .iter()
            .map(|v| (v.as_i64().unwrap_or(0) & 0xff) as u8)
            .collect());
    }
    Ok(input
        .get("text")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .as_bytes()
        .to_vec())
}

/// 密钥 / IV 字段：字符串按 UTF-8 取字节，也容许字节数组。
pub fn parse_codec_bytes(value: Option<&serde_json::Value>) -> Vec<u8> {
    match value {
        Some(serde_json::Value::String(s)) => s.as_bytes().to_vec(),
        Some(serde_json::Value::Array(arr)) => arr
            .iter()
            .map(|v| (v.as_i64().unwrap_or(0) & 0xff) as u8)
            .collect(),
        _ => Vec::new(),
    }
}

// ------------------------------------------------------------------ DES

const IP: [u8; 64] = [
    58, 50, 42, 34, 26, 18, 10, 2, 60, 52, 44, 36, 28, 20, 12, 4, 62, 54, 46, 38, 30, 22, 14, 6,
    64, 56, 48, 40, 32, 24, 16, 8, 57, 49, 41, 33, 25, 17, 9, 1, 59, 51, 43, 35, 27, 19, 11, 3,
    61, 53, 45, 37, 29, 21, 13, 5, 63, 55, 47, 39, 31, 23, 15, 7,
];
const FP: [u8; 64] = [
    40, 8, 48, 16, 56, 24, 64, 32, 39, 7, 47, 15, 55, 23, 63, 31, 38, 6, 46, 14, 54, 22, 62, 30,
    37, 5, 45, 13, 53, 21, 61, 29, 36, 4, 44, 12, 52, 20, 60, 28, 35, 3, 43, 11, 51, 19, 59, 27,
    34, 2, 42, 10, 50, 18, 58, 26, 33, 1, 41, 9, 49, 17, 57, 25,
];
const E: [u8; 48] = [
    32, 1, 2, 3, 4, 5, 4, 5, 6, 7, 8, 9, 8, 9, 10, 11, 12, 13, 12, 13, 14, 15, 16, 17, 16, 17,
    18, 19, 20, 21, 20, 21, 22, 23, 24, 25, 24, 25, 26, 27, 28, 29, 28, 29, 30, 31, 32, 1,
];
const P: [u8; 32] = [
    16, 7, 20, 21, 29, 12, 28, 17, 1, 15, 23, 26, 5, 18, 31, 10, 2, 8, 24, 14, 32, 27, 3, 9, 19,
    13, 30, 6, 22, 11, 4, 25,
];
const PC1: [u8; 56] = [
    57, 49, 41, 33, 25, 17, 9, 1, 58, 50, 42, 34, 26, 18, 10, 2, 59, 51, 43, 35, 27, 19, 11, 3,
    60, 52, 44, 36, 63, 55, 47, 39, 31, 23, 15, 7, 62, 54, 46, 38, 30, 22, 14, 6, 61, 53, 45, 37,
    29, 21, 13, 5, 28, 20, 12, 4,
];
const PC2: [u8; 48] = [
    14, 17, 11, 24, 1, 5, 3, 28, 15, 6, 21, 10, 23, 19, 12, 4, 26, 8, 16, 7, 27, 20, 13, 2, 41,
    52, 31, 37, 47, 55, 30, 40, 51, 45, 33, 48, 44, 49, 39, 56, 34, 53, 46, 42, 50, 36, 29, 32,
];
const SHIFTS: [u32; 16] = [1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1];
const SBOX: [[u8; 64]; 8] = [
    [
        14, 4, 13, 1, 2, 15, 11, 8, 3, 10, 6, 12, 5, 9, 0, 7, 0, 15, 7, 4, 14, 2, 13, 1, 10, 6,
        12, 11, 9, 5, 3, 8, 4, 1, 14, 8, 13, 6, 2, 11, 15, 12, 9, 7, 3, 10, 5, 0, 15, 12, 8, 2,
        4, 9, 1, 7, 5, 11, 3, 14, 10, 0, 6, 13,
    ],
    [
        15, 1, 8, 14, 6, 11, 3, 4, 9, 7, 2, 13, 12, 0, 5, 10, 3, 13, 4, 7, 15, 2, 8, 14, 12, 0,
        1, 10, 6, 9, 11, 5, 0, 14, 7, 11, 10, 4, 13, 1, 5, 8, 12, 6, 9, 3, 2, 15, 13, 8, 10, 1,
        3, 15, 4, 2, 11, 6, 7, 12, 0, 5, 14, 9,
    ],
    [
        10, 0, 9, 14, 6, 3, 15, 5, 1, 13, 12, 7, 11, 4, 2, 8, 13, 7, 0, 9, 3, 4, 6, 10, 2, 8, 5,
        14, 12, 11, 15, 1, 13, 6, 4, 9, 8, 15, 3, 0, 11, 1, 2, 12, 5, 10, 14, 7, 1, 10, 13, 0,
        6, 9, 8, 7, 4, 15, 14, 3, 11, 5, 2, 12,
    ],
    [
        7, 13, 14, 3, 0, 6, 9, 10, 1, 2, 8, 5, 11, 12, 4, 15, 13, 8, 11, 5, 6, 15, 0, 3, 4, 7, 2,
        12, 1, 10, 14, 9, 10, 6, 9, 0, 12, 11, 7, 13, 15, 1, 3, 14, 5, 2, 8, 4, 3, 15, 0, 6, 10,
        1, 13, 8, 9, 4, 5, 11, 12, 7, 2, 14,
    ],
    [
        2, 12, 4, 1, 7, 10, 11, 6, 8, 5, 3, 15, 13, 0, 14, 9, 14, 11, 2, 12, 4, 7, 13, 1, 5, 0,
        15, 10, 3, 9, 8, 6, 4, 2, 1, 11, 10, 13, 7, 8, 15, 9, 12, 5, 6, 3, 0, 14, 11, 8, 12, 7,
        1, 14, 2, 13, 6, 15, 0, 9, 10, 4, 5, 3,
    ],
    [
        12, 1, 10, 15, 9, 2, 6, 8, 0, 13, 3, 4, 14, 7, 5, 11, 10, 15, 4, 2, 7, 12, 9, 5, 6, 1,
        13, 14, 0, 11, 3, 8, 9, 14, 15, 5, 2, 8, 12, 3, 7, 0, 4, 10, 1, 13, 11, 6, 4, 3, 2, 12,
        9, 5, 15, 10, 11, 14, 1, 7, 6, 0, 8, 13,
    ],
    [
        4, 11, 2, 14, 15, 0, 8, 13, 3, 12, 9, 7, 5, 10, 6, 1, 13, 0, 11, 7, 4, 9, 1, 10, 14, 3,
        5, 12, 2, 15, 8, 6, 1, 4, 11, 13, 12, 3, 7, 14, 10, 15, 6, 8, 0, 5, 9, 2, 6, 11, 13, 8,
        1, 4, 10, 7, 9, 5, 0, 15, 14, 2, 3, 12,
    ],
    [
        13, 2, 8, 4, 6, 15, 11, 1, 10, 9, 3, 14, 5, 0, 12, 7, 1, 15, 13, 8, 10, 3, 7, 4, 12, 5,
        6, 11, 0, 14, 9, 2, 7, 11, 4, 1, 9, 12, 14, 2, 0, 6, 10, 13, 15, 3, 5, 8, 2, 1, 14, 7,
        4, 10, 8, 13, 15, 12, 9, 0, 3, 5, 6, 11,
    ],
];

fn permute(input: u64, in_bits: u32, table: &[u8]) -> u64 {
    let mut out = 0u64;
    for &b in table {
        let bit = (input >> (in_bits - b as u32)) & 1;
        out = (out << 1) | bit;
    }
    out
}

fn des_subkeys(key: &[u8; 8]) -> [u64; 16] {
    let k = u64::from_be_bytes(*key);
    let k56 = permute(k, 64, &PC1);
    let mut c = ((k56 >> 28) & 0x0fff_ffff) as u32;
    let mut d = (k56 & 0x0fff_ffff) as u32;
    let mut keys = [0u64; 16];
    for (i, &shift) in SHIFTS.iter().enumerate() {
        c = ((c << shift) | (c >> (28 - shift))) & 0x0fff_ffff;
        d = ((d << shift) | (d >> (28 - shift))) & 0x0fff_ffff;
        let combined = ((c as u64) << 28) | d as u64;
        keys[i] = permute(combined, 56, &PC2);
    }
    keys
}

fn des_feistel(r: u32, subkey: u64) -> u32 {
    let expanded = permute(r as u64, 32, &E) ^ subkey;
    let mut out = 0u32;
    for i in 0..8 {
        let chunk = ((expanded >> (42 - 6 * i)) & 0x3f) as usize;
        let row = ((chunk & 0x20) >> 4) | (chunk & 1);
        let col = (chunk >> 1) & 0x0f;
        let val = SBOX[i][row * 16 + col] as u32;
        out = (out << 4) | val;
    }
    permute(out as u64, 32, &P) as u32
}

fn des_block(key: &[u8; 8], block: &[u8; 8], encrypt: bool) -> [u8; 8] {
    let keys = des_subkeys(key);
    let input = u64::from_be_bytes(*block);
    let permuted = permute(input, 64, &IP);
    let mut left = (permuted >> 32) as u32;
    let mut right = permuted as u32;
    for round in 0..16 {
        let subkey = if encrypt { keys[round] } else { keys[15 - round] };
        let next = left ^ des_feistel(right, subkey);
        left = right;
        right = next;
    }
    let pre = ((right as u64) << 32) | left as u64;
    permute(pre, 64, &FP).to_be_bytes()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex(s: &str) -> Vec<u8> {
        let clean: String = s.chars().filter(|c| c.is_ascii_hexdigit()).collect();
        (0..clean.len() / 2)
            .map(|i| u8::from_str_radix(&clean[i * 2..i * 2 + 2], 16).unwrap())
            .collect()
    }
    fn to_hex(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    #[test]
    fn des_matches_known_vector() {
        let key = [0x13, 0x34, 0x57, 0x79, 0x9b, 0xbc, 0xdf, 0xf1];
        let pt = [0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef];
        let ct = des_block(&key, &pt, true);
        assert_eq!(to_hex(&ct), "85e813540f0ab405");
        assert_eq!(des_block(&key, &ct, false), pt);
    }

    #[test]
    fn aes_cbc_pkcs7_matches_nist_vector() {
        let key = hex("2b7e151628aed2a6abf7158809cf4f3c");
        let iv = hex("000102030405060708090a0b0c0d0e0f");
        let pt = hex("6bc1bee22e409f96e93d7e117393172a");
        // NIST SP 800-38A F.2.1：前两块 = 消息块 + PKCS7 填充块
        let ct = cipher("encrypt", "AES/CBC/PKCS5Padding", &key, &iv, &pt).unwrap();
        assert_eq!(
            to_hex(&ct),
            "7649abac8119b246cee98e9b12e9197d8964e0b149c10b7b682e6e39aaeb731c"
        );
        let back = cipher("decrypt", "AES/CBC/PKCS5Padding", &key, &iv, &ct).unwrap();
        assert_eq!(back, pt);
    }

    #[test]
    fn aes_ecb_no_padding_roundtrip() {
        let key = hex("2b7e151628aed2a6abf7158809cf4f3c");
        let pt = hex("6bc1bee22e409f96e93d7e117393172a");
        let ct = cipher("encrypt", "AES/ECB/NoPadding", &key, &[], &pt).unwrap();
        let back = cipher("decrypt", "AES/ECB/NoPadding", &key, &[], &ct).unwrap();
        assert_eq!(back, pt);
    }

    #[test]
    fn aes_gcm_matches_nist_vector() {
        let key = hex("00000000000000000000000000000000");
        let iv = hex("000000000000000000000000");
        let ct = cipher("encrypt", "AES/GCM/NoPadding", &key, &iv, &[]).unwrap();
        assert_eq!(to_hex(&ct), "58e2fccefa7e3061367f1d57a4e7455a");
        let pt = hex("00000000000000000000000000000000");
        let ct = cipher("encrypt", "AES/GCM/NoPadding", &key, &iv, &pt).unwrap();
        assert_eq!(
            to_hex(&ct),
            "0388dace60b6a392f328c2b971b2fe78ab6e47d42cec13bdf53a67b21257bddf"
        );
        let back = cipher("decrypt", "AES/GCM/NoPadding", &key, &iv, &ct).unwrap();
        assert_eq!(back, pt);
    }

    #[test]
    fn des_cbc_roundtrip() {
        let key = b"KW8Dvm2N";
        let iv = b"1ae2c94b";
        let ct = cipher("encrypt", "DES/CBC/PKCS5Padding", key, iv, b"hello").unwrap();
        let back = cipher("decrypt", "DES/CBC/PKCS5Padding", key, iv, &ct).unwrap();
        assert_eq!(back, b"hello");
    }

    #[test]
    fn decode_and_error_paths() {
        assert_eq!(decode_charset(&[0xba, 0xba, 0xd7, 0xd6], "GBK").unwrap(), "汉字");
        assert!(cipher("encrypt", "AES/CBC/PKCS5Padding", b"short", b"0123456789abcdef", b"x").is_err());
        assert!(cipher("encrypt", "AES/GCM/NoPadding", &[0u8; 16], b"bad", b"x").is_err());
        assert!(cipher("encrypt", "RC4/ECB/NoPadding", &[0u8; 16], &[], b"x").is_err());
    }
}
