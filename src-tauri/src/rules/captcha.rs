use base64::Engine;
use rand::Rng;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SlideshowPayload {
    pub id: String,
    pub x: i64,
    pub y: i64,
    pub duration_ms: i64,
    pub book_id: String,
    pub purpose: String,
    pub points: Vec<SlidePoint>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SlidePoint {
    pub x: i64,
    pub y: i64,
    pub t: i64,
}

fn decode_data_url(data: &str) -> Result<Vec<u8>, String> {
    let data = data.trim();
    let b64 = if let Some(idx) = data.find(',') {
        &data[idx + 1..]
    } else {
        data
    };
    base64::engine::general_purpose::STANDARD
        .decode(b64.trim())
        .map_err(|e| format!("验证码图片 base64 解码失败: {}", e))
}

/// 根据 master 灰度图与 tile alpha 区域（及环带）求拼图缺口 x 坐标。
pub fn solve_slide(master_data_url: &str, tile_data_url: &str, tile_y: f64) -> Result<i64, String> {
    let master_bytes = decode_data_url(master_data_url)?;
    let tile_bytes = decode_data_url(tile_data_url)?;
    let master_img = image::load_from_memory(&master_bytes)
        .map_err(|e| format!("master 图片解码失败: {}", e))?
        .to_rgba8();
    let tile_img = image::load_from_memory(&tile_bytes)
        .map_err(|e| format!("tile 图片解码失败: {}", e))?
        .to_rgba8();
    let (mw_u, mh_u) = master_img.dimensions();
    let (tw_u, th_u) = tile_img.dimensions();
    let (mw, mh, tw, th) = (mw_u as i32, mh_u as i32, tw_u as i32, th_u as i32);
    if mw <= 0 || mh <= 0 || tw <= 0 || th <= 0 {
        return Err("验证码图片尺寸为空".into());
    }
    let mb = master_img.as_raw();
    let tb = tile_img.as_raw();
    let mut gray = vec![0f32; (mw * mh) as usize];
    for y in 0..mh {
        for x in 0..mw {
            let idx = ((y * mw + x) * 4) as usize;
            gray[(y * mw + x) as usize] =
                0.299 * mb[idx] as f32 + 0.587 * mb[idx + 1] as f32 + 0.114 * mb[idx + 2] as f32;
        }
    }
    let mut inside: Vec<(i32, i32)> = Vec::new();
    let (mut cx0, mut cx1, mut cy0, mut cy1) = (tw, -1, th, -1);
    for y in 0..th {
        for x in 0..tw {
            let idx = ((y * tw + x) * 4 + 3) as usize;
            if tb[idx] > 128 {
                inside.push((x, y));
                if x < cx0 {
                    cx0 = x;
                }
                if x > cx1 {
                    cx1 = x;
                }
                if y < cy0 {
                    cy0 = y;
                }
                if y > cy1 {
                    cy1 = y;
                }
            }
        }
    }
    let fallback = mw / 3;
    if inside.len() < 50 || cx1 < 0 {
        return Ok(fallback as i64);
    }
    let mut ring: Vec<(i32, i32)> = Vec::new();
    for ry in (cy0 - 10).max(0)..=(cy1 + 10).min(th - 1) {
        for rx in (cx0 - 10).max(0)..=(cx1 + 10).min(tw - 1) {
            let ddx = if rx < cx0 {
                cx0 - rx
            } else if rx > cx1 {
                rx - cx1
            } else {
                0
            };
            let ddy = if ry < cy0 {
                cy0 - ry
            } else if ry > cy1 {
                ry - cy1
            } else {
                0
            };
            let dd = ddx.max(ddy);
            if (3..=10).contains(&dd) {
                ring.push((rx, ry));
            }
        }
    }
    let ni = inside.len() as f32;
    let nr = ring.len().max(1) as f32;
    let ty = tile_y.round() as i32;
    let min_my = (ty - 3).max(0);
    let max_my = (ty + 8).min(mh - th).max(min_my);
    let mut best_score = f32::NEG_INFINITY;
    let mut best_x = fallback;
    for my in min_my..=max_my {
        for mx in 0..=(mw - tw) {
            let mut s_in = 0f32;
            for &(x, y) in &inside {
                let gx = mx + x;
                let gy = my + y;
                if gx >= 0 && gx < mw && gy >= 0 && gy < mh {
                    s_in += gray[(gy * mw + gx) as usize];
                }
            }
            let mut s_ring = 0f32;
            for &(x, y) in &ring {
                let gx = mx + x;
                let gy = my + y;
                if gx >= 0 && gx < mw && gy >= 0 && gy < mh {
                    s_ring += gray[(gy * mw + gx) as usize];
                }
            }
            let score = s_ring / nr - s_in / ni;
            if score > best_score {
                best_score = score;
                best_x = mx;
            }
        }
    }
    Ok(best_x as i64)
}

/// 构造接近真人滑动的轨迹点并返回提交负载。
pub fn build_payload(id: &str, target_x: i64, tile_y: f64) -> SlideshowPayload {
    build_payload_with(id, target_x, tile_y, "", "")
}

/// `book_id` / `purpose` 必须回传服务端在滑块 challenge 里下发的绑定值：
/// 站点 JS 提交的是 `state.challenge.bookId || ""` 与调用方传入的 `purpose`，
/// 留空会被判为验证未通过（403）。
pub fn build_payload_with(
    id: &str,
    target_x: i64,
    tile_y: f64,
    book_id: &str,
    purpose: &str,
) -> SlideshowPayload {
    let ty = tile_y.round() as i64;
    let mut rng = rand::thread_rng();
    let duration: i64 = 760 + rng.gen_range(0..380);
    let n: i64 = 22;
    let mut points = vec![SlidePoint { x: 0, y: ty, t: 0 }];
    let (mut last_x, mut last_t) = (0i64, 0i64);
    for q in 1..=n {
        let u = q as f64 / n as f64;
        let e = 1.0 - (1.0 - u).powi(3);
        let wobble = (u * 6.2).sin() * 1.4 * (1.0 - u);
        let mut px = (target_x as f64 * e + wobble).round() as i64;
        if px < last_x {
            px = last_x;
        }
        if px > target_x {
            px = target_x;
        }
        if q == n {
            px = target_x;
        }
        let mut py = ty + ((u * 8.5).sin() * 1.1).round() as i64;
        if q == n {
            py = ty;
        }
        let mut pt = (duration as f64 * u).round() as i64;
        if pt <= last_t {
            pt = last_t + 5;
        }
        points.push(SlidePoint { x: px, y: py, t: pt });
        last_x = px;
        last_t = pt;
    }
    if let Some(last) = points.last_mut() {
        last.t = duration;
    }
    SlideshowPayload {
        id: id.to_string(),
        x: target_x,
        y: ty,
        duration_ms: duration,
        book_id: book_id.to_string(),
        purpose: purpose.to_string(),
        points,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn payload_carries_server_binding() {
        // 服务端在滑块 challenge 里下发的 bookId / 调用方给的 purpose 必须原样回传，
        // 留空会被 verify 判为验证未通过（HTTP 403）。
        let p = build_payload_with("cid", 67, 97.0, "1234567890123456789", "renew");
        assert_eq!(p.id, "cid");
        assert_eq!(p.x, 67);
        assert_eq!(p.y, 97);
        assert_eq!(p.book_id, "1234567890123456789");
        assert_eq!(p.purpose, "renew");

        let json = serde_json::to_value(&p).unwrap();
        assert_eq!(json["bookId"], "1234567890123456789");
        assert_eq!(json["purpose"], "renew");
        assert_eq!(json["durationMs"], p.duration_ms);
        // bookId 是长整型 ID，必须保持字符串，不能被序列化成数字
        assert!(json["bookId"].is_string());

        // 旧入口仍可用，绑定值为空
        let d = build_payload("cid", 67, 97.0);
        assert_eq!(d.book_id, "");
        assert_eq!(d.purpose, "");
    }

    #[test]
    fn builds_monotonic_track() {
        let p = build_payload("abc", 137, 42.0);
        assert_eq!(p.x, 137);
        assert_eq!(p.y, 42);
        assert_eq!(p.points.len(), 23);
        assert_eq!(p.points.first().unwrap().t, 0);
        assert_eq!(p.points.last().unwrap().x, 137);
        assert_eq!(p.points.last().unwrap().t, p.duration_ms);
        let mut last_x = -1;
        let mut last_t = -1;
        for pt in &p.points {
            assert!(pt.x >= last_x);
            assert!(pt.t > last_t);
            last_x = pt.x;
            last_t = pt.t;
        }
    }
}