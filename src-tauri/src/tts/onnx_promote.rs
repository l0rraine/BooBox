//! 把 ONNX 模型里的 BFLOAT16 提升为 FLOAT32（纯 std 实现，无额外依赖）。
//!
//! 上游 Hojo-TTS-Light-40M 的 `fine_local.onnx` 是 BF16 导出：ONNX Runtime 的 CPU EP
//! 没有 bf16 版 Gemm 等内核，加载会报 `NOT_IMPLEMENTED: Could not find an
//! implementation for Gemm(13)`。所以在下载完成后就地做一次转换：
//!   * initializer / Constant 里的 BF16 张量 → FP32；
//!   * `Cast(to=BF16)` → `Cast(to=FLOAT)`；
//!   * 图输入/输出/value_info 的 tensor_type 元素类型 BF16 → FLOAT。
//!
//! 只改这些字段，其余 ONNX 消息按原始 wire 结构透传（不改字段顺序、不丢未知字段）。

use std::path::Path;

const DT_FLOAT: u64 = 1;
const DT_BF16: u64 = 16;

#[derive(Clone, Debug)]
enum Val {
    Var(u64),
    Fixed64([u8; 8]),
    Bytes(Vec<u8>),
    Fixed32([u8; 4]),
}

type Fields = Vec<(u32, Val)>;

struct Reader<'a> {
    b: &'a [u8],
    pos: usize,
}

impl<'a> Reader<'a> {
    fn varint(&mut self) -> Result<u64, String> {
        let mut out: u64 = 0;
        let mut shift = 0u32;
        loop {
            if self.pos >= self.b.len() {
                return Err("protobuf 数据截断".into());
            }
            let byte = self.b[self.pos];
            self.pos += 1;
            if shift >= 64 {
                return Err("protobuf varint 过长".into());
            }
            out |= ((byte & 0x7f) as u64) << shift;
            if byte & 0x80 == 0 {
                return Ok(out);
            }
            shift += 7;
        }
    }

    fn take(&mut self, n: usize) -> Result<&'a [u8], String> {
        if n > self.b.len() - self.pos {
            return Err("protobuf 字段越界".into());
        }
        let s = &self.b[self.pos..self.pos + n];
        self.pos += n;
        Ok(s)
    }
}

fn parse_fields(b: &[u8]) -> Result<Fields, String> {
    let mut r = Reader { b, pos: 0 };
    let mut out = Vec::new();
    while r.pos < b.len() {
        let key = r.varint()?;
        let num = (key >> 3) as u32;
        let wt = (key & 7) as u8;
        if num == 0 {
            return Err("protobuf 字段号为 0".into());
        }
        let val = match wt {
            0 => Val::Var(r.varint()?),
            1 => {
                let mut a = [0u8; 8];
                a.copy_from_slice(r.take(8)?);
                Val::Fixed64(a)
            }
            2 => {
                let n = r.varint()? as usize;
                Val::Bytes(r.take(n)?.to_vec())
            }
            5 => {
                let mut a = [0u8; 4];
                a.copy_from_slice(r.take(4)?);
                Val::Fixed32(a)
            }
            _ => return Err(format!("不支持的 protobuf wire type {wt}")),
        };
        out.push((num, val));
    }
    Ok(out)
}

fn write_varint(out: &mut Vec<u8>, mut v: u64) {
    loop {
        let mut byte = (v & 0x7f) as u8;
        v >>= 7;
        if v != 0 {
            byte |= 0x80;
        }
        out.push(byte);
        if v == 0 {
            break;
        }
    }
}

fn encode_fields(fields: &Fields) -> Vec<u8> {
    let mut out = Vec::new();
    for (num, val) in fields {
        match val {
            Val::Var(v) => {
                write_varint(&mut out, ((*num as u64) << 3) | 0);
                write_varint(&mut out, *v);
            }
            Val::Fixed64(a) => {
                write_varint(&mut out, ((*num as u64) << 3) | 1);
                out.extend_from_slice(a);
            }
            Val::Bytes(b) => {
                write_varint(&mut out, ((*num as u64) << 3) | 2);
                write_varint(&mut out, b.len() as u64);
                out.extend_from_slice(b);
            }
            Val::Fixed32(a) => {
                write_varint(&mut out, ((*num as u64) << 3) | 5);
                out.extend_from_slice(a);
            }
        }
    }
    out
}

fn utf8(b: &[u8]) -> String {
    String::from_utf8_lossy(b).to_string()
}

/// 把 bf16 的 u16 位模式扩展到 f32（低 16 位补 0）。
fn bf16_pair_to_f32(pair: &[u8]) -> [u8; 4] {
    let u = u16::from_le_bytes([pair[0], pair[1]]) as u32;
    (u << 16).to_le_bytes()
}

// ---------------------------------------------------------------- TensorProto

/// TensorProto 里的 dims（field 1，packed 或逐个 varint）连乘。
fn tensor_dims(fields: &Fields) -> Option<u64> {
    let mut n: u64 = 1;
    let mut any = false;
    for (num, val) in fields {
        if *num != 1 {
            continue;
        }
        match val {
            Val::Var(v) => {
                any = true;
                n = n.saturating_mul(*v);
            }
            Val::Bytes(packed) => {
                let mut r = Reader { b: packed, pos: 0 };
                while r.pos < packed.len() {
                    match r.varint() {
                        Ok(v) => {
                            any = true;
                            n = n.saturating_mul(v);
                        }
                        Err(_) => return None,
                    }
                }
            }
            _ => return None,
        }
    }
    if any {
        Some(n)
    } else {
        None
    }
}

fn transform_tensor(bytes: &[u8], changed: &mut bool) -> Result<Vec<u8>, String> {
    let fields = parse_fields(bytes)?;
    let dtype = fields.iter().find_map(|(num, val)| match (num, val) {
        (2, Val::Var(v)) => Some(*v),
        _ => None,
    });
    if dtype != Some(DT_BF16) {
        return Ok(bytes.to_vec());
    }

    let expect = tensor_dims(&fields).unwrap_or(0);
    let mut out: Fields = Vec::with_capacity(fields.len() + 1);
    let mut got_raw = false;
    let mut got_int32 = Vec::<u64>::new(); // int32_data 的原始值（bf16 位模式）
    let mut other = Vec::<Val>::new();

    // 先扫一遍数据字段
    for (num, val) in &fields {
        match (num, val) {
            (9, Val::Bytes(raw)) => {
                got_raw = true;
                if raw.len() % 2 != 0 {
                    return Err("BF16 raw_data 长度为奇数".into());
                }
            }
            (5, Val::Bytes(packed)) => {
                let mut r = Reader { b: packed, pos: 0 };
                while r.pos < packed.len() {
                    got_int32.push(r.varint()?);
                }
            }
            (5, Val::Var(v)) => got_int32.push(*v),
            (4, _) => other.push(val.clone()),
            _ => {}
        }
    }
    if !other.is_empty() {
        return Err("BF16 张量使用了不受支持的 float_data 存储".into());
    }

    // 计算元素个数
    let raw_elems = fields
        .iter()
        .find_map(|(num, val)| match (num, val) {
            (9, Val::Bytes(raw)) => Some((raw.len() / 2) as u64),
            _ => None,
        })
        .unwrap_or(0);
    let n_elems = if expect > 0 { expect } else { raw_elems };

    let mut new_raw: Vec<u8> = Vec::new();
    if got_raw {
        if let Some((_, Val::Bytes(raw))) = fields.iter().find(|(num, _)| *num == 9) {
            new_raw.reserve(raw.len() * 2);
            for ch in raw.chunks_exact(2) {
                new_raw.extend_from_slice(&bf16_pair_to_f32(ch));
            }
        }
    } else if !got_int32.is_empty() {
        new_raw.reserve(got_int32.len() * 4);
        for v in &got_int32 {
            let u = (*v as u32) & 0xffff;
            new_raw.extend_from_slice(&(u << 16).to_le_bytes());
        }
    }
    if new_raw.len() as u64 != n_elems.saturating_mul(4) && n_elems > 0 {
        return Err(format!(
            "BF16 张量数据长度不匹配：期望 {} 个元素，得到 {} 字节",
            n_elems,
            new_raw.len()
        ));
    }

    // 重写字段：data_type → FLOAT；数据统一放进 raw_data(field 9)；去掉 int32_data(field 5)
    let mut raw_written = false;
    for (num, val) in fields {
        match (num, val) {
            (2, Val::Var(_)) => out.push((2, Val::Var(DT_FLOAT))),
            (9, Val::Bytes(_)) => {
                if !raw_written {
                    out.push((9, Val::Bytes(std::mem::take(&mut new_raw))));
                    raw_written = true;
                }
            }
            (5, _) => {} // int32_data 已迁移到 raw_data
            (num, val) => out.push((num, val)),
        }
    }
    if !raw_written && (!new_raw.is_empty() || n_elems == 0) {
        out.push((9, Val::Bytes(std::mem::take(&mut new_raw))));
    }
    // 空张量（0 元素）：bytes 长度为 0 时上面也写了；若没有 dims 的空 raw 保持空也可
    if !raw_written && n_elems == 0 {
        out.push((9, Val::Bytes(Vec::new())));
    }
    *changed = true;
    Ok(encode_fields(&out))
}

// ---------------------------------------------------------------- TypeProto / ValueInfoProto

fn transform_tensor_type(bytes: &[u8], changed: &mut bool) -> Result<Vec<u8>, String> {
    let fields = parse_fields(bytes)?;
    let mut out = Vec::with_capacity(fields.len());
    for (num, val) in fields {
        match (num, val) {
            (1, Val::Var(t)) if t == DT_BF16 => {
                out.push((1, Val::Var(DT_FLOAT)));
                *changed = true;
            }
            other => out.push(other),
        }
    }
    Ok(encode_fields(&out))
}

fn transform_type_proto(bytes: &[u8], changed: &mut bool) -> Result<Vec<u8>, String> {
    let fields = parse_fields(bytes)?;
    let mut out = Vec::with_capacity(fields.len());
    for (num, val) in fields {
        match (num, val) {
            (1, Val::Bytes(b)) => {
                out.push((1, Val::Bytes(transform_tensor_type(&b, changed)?)));
            }
            // sequence_type(4): elem_type = field 1 TypeProto；optional_type(9): elem_type = field 1 TypeProto
            (4, Val::Bytes(b)) | (9, Val::Bytes(b)) => {
                let sub = parse_fields(&b)?;
                let mut sub_out = Vec::with_capacity(sub.len());
                for (sn, sv) in sub {
                    match (sn, sv) {
                        (1, Val::Bytes(tp)) => {
                            sub_out.push((1, Val::Bytes(transform_type_proto(&tp, changed)?)));
                        }
                        other => sub_out.push(other),
                    }
                }
                out.push((num, Val::Bytes(encode_fields(&sub_out))));
            }
            // map_type(5): key_type(1 varint) / value_type(2 TypeProto)
            (5, Val::Bytes(b)) => {
                let sub = parse_fields(&b)?;
                let mut sub_out = Vec::with_capacity(sub.len());
                for (sn, sv) in sub {
                    match (sn, sv) {
                        (1, Val::Var(t)) if t == DT_BF16 => {
                            sub_out.push((1, Val::Var(DT_FLOAT)));
                            *changed = true;
                        }
                        (2, Val::Bytes(tp)) => {
                            sub_out.push((2, Val::Bytes(transform_type_proto(&tp, changed)?)));
                        }
                        other => sub_out.push(other),
                    }
                }
                out.push((5, Val::Bytes(encode_fields(&sub_out))));
            }
            other => out.push(other),
        }
    }
    Ok(encode_fields(&out))
}

fn transform_value_info(bytes: &[u8], changed: &mut bool) -> Result<Vec<u8>, String> {
    let fields = parse_fields(bytes)?;
    let mut out = Vec::with_capacity(fields.len());
    for (num, val) in fields {
        match (num, val) {
            (2, Val::Bytes(b)) => {
                out.push((2, Val::Bytes(transform_type_proto(&b, changed)?)));
            }
            other => out.push(other),
        }
    }
    Ok(encode_fields(&out))
}

// ---------------------------------------------------------------- NodeProto / AttributeProto

fn transform_attr(bytes: &[u8], op_type: &str, changed: &mut bool) -> Result<Vec<u8>, String> {
    let fields = parse_fields(bytes)?;
    let name = fields
        .iter()
        .find_map(|(num, val)| match (num, val) {
            (1, Val::Bytes(b)) => Some(utf8(b)),
            _ => None,
        })
        .unwrap_or_default();
    let is_cast_to = op_type == "Cast" && name == "to";

    let mut out = Vec::with_capacity(fields.len());
    for (num, val) in fields {
        match (num, val) {
            (3, Val::Var(t)) if is_cast_to && t == DT_BF16 => {
                out.push((3, Val::Var(DT_FLOAT)));
                *changed = true;
            }
            (5, Val::Bytes(b)) => {
                // AttributeProto.t（TENSOR）
                out.push((5, Val::Bytes(transform_tensor(&b, changed)?)));
            }
            (10, Val::Bytes(b)) => {
                // AttributeProto.tensors（TENSORS）
                out.push((10, Val::Bytes(transform_tensor(&b, changed)?)));
            }
            other => out.push(other),
        }
    }
    Ok(encode_fields(&out))
}

fn transform_node(bytes: &[u8], changed: &mut bool) -> Result<Vec<u8>, String> {
    let fields = parse_fields(bytes)?;
    let op_type = fields
        .iter()
        .find_map(|(num, val)| match (num, val) {
            (4, Val::Bytes(b)) => Some(utf8(b)),
            _ => None,
        })
        .unwrap_or_default();
    let mut out = Vec::with_capacity(fields.len());
    for (num, val) in fields {
        match (num, val) {
            (5, Val::Bytes(b)) => {
                out.push((5, Val::Bytes(transform_attr(&b, &op_type, changed)?)));
            }
            // 子图属性（If/Loop 等）递归处理
            (6, Val::Bytes(b)) => {
                let sub = parse_fields(&b)?;
                let mut sub_out = Vec::with_capacity(sub.len());
                for (sn, sv) in sub {
                    match (sn, sv) {
                        (7, Val::Bytes(g)) => {
                            sub_out.push((7, Val::Bytes(transform_graph(&g, changed)?)));
                        }
                        other => sub_out.push(other),
                    }
                }
                out.push((6, Val::Bytes(encode_fields(&sub_out))));
            }
            (11, Val::Bytes(b)) => {
                out.push((11, Val::Bytes(transform_graph(&b, changed)?)));
            }
            other => out.push(other),
        }
    }
    Ok(encode_fields(&out))
}

// ---------------------------------------------------------------- GraphProto / ModelProto

fn transform_graph(bytes: &[u8], changed: &mut bool) -> Result<Vec<u8>, String> {
    let fields = parse_fields(bytes)?;
    let mut out = Vec::with_capacity(fields.len());
    for (num, val) in fields {
        match (num, val) {
            (1, Val::Bytes(b)) => {
                out.push((1, Val::Bytes(transform_node(&b, changed)?)));
            }
            (5, Val::Bytes(b)) => {
                out.push((5, Val::Bytes(transform_tensor(&b, changed)?)));
            }
            // input / output / value_info
            (11 | 12 | 13, Val::Bytes(b)) => {
                out.push((num, Val::Bytes(transform_value_info(&b, changed)?)));
            }
            other => out.push(other),
        }
    }
    Ok(encode_fields(&out))
}

fn transform_model(bytes: &[u8], changed: &mut bool) -> Result<Vec<u8>, String> {
    let fields = parse_fields(bytes)?;
    let mut out = Vec::with_capacity(fields.len());
    for (num, val) in fields {
        match (num, val) {
            // ModelProto.graph = 7
            (7, Val::Bytes(g)) => {
                out.push((7, Val::Bytes(transform_graph(&g, changed)?)));
            }
            other => out.push(other),
        }
    }
    Ok(encode_fields(&out))
}

/// 模型里是否存在 BF16 张量（只看 initializer 的 data_type 与输入输出类型，做快速判断）。
fn looks_bf16(bytes: &[u8]) -> bool {
    let Ok(fields) = parse_fields(bytes) else {
        return false;
    };
    let Some(graph) = fields.iter().find_map(|(num, val)| match (num, val) {
        (7, Val::Bytes(g)) => Some(g),
        _ => None,
    }) else {
        return false;
    };
    let Ok(gf) = parse_fields(graph) else {
        return false;
    };
    for (num, val) in &gf {
        if let (5, Val::Bytes(t)) = (num, val) {
            if let Ok(tf) = parse_fields(t) {
                if tf
                    .iter()
                    .any(|(n, v)| *n == 2 && matches!(v, Val::Var(16)))
                {
                    return true;
                }
            }
        }
        if let (11 | 12, Val::Bytes(vi)) = (num, val) {
            if let Ok(vf) = parse_fields(vi) {
                for (n, v) in &vf {
                    if *n == 2 {
                        if let Val::Bytes(tp) = v {
                            if let Ok(tpf) = parse_fields(tp) {
                                for (tn, tv) in &tpf {
                                    if *tn == 1 {
                                        if let Val::Bytes(tt) = tv {
                                            if let Ok(ttf) = parse_fields(tt) {
                                                if ttf.iter().any(|(en, ev)| {
                                                    *en == 1 && matches!(ev, Val::Var(16))
                                                }) {
                                                    return true;
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    false
}

/// 把 src 的 BF16 权重提升为 FP32 写到 dst。返回是否发生了转换。
/// 未发现 BF16 时直接把 dst 写为原内容的拷贝。
pub fn promote_bf16_to_fp32(src: &Path, dst: &Path) -> Result<bool, String> {
    let bytes = std::fs::read(src).map_err(|e| format!("读取模型失败: {e}"))?;
    if !looks_bf16(&bytes) {
        std::fs::write(dst, &bytes).map_err(|e| format!("写入模型失败: {e}"))?;
        return Ok(false);
    }
    let mut changed = false;
    let out = transform_model(&bytes, &mut changed).map_err(|e| format!("BF16→FP32 转换失败: {e}"))?;
    std::fs::write(dst, &out).map_err(|e| format!("写入模型失败: {e}"))?;
    Ok(changed)
}