//! 朗读（TTS）子系统。
//!
//! 三条供给线：
//!   * `hojo40` —— Hojo-TTS-Light 40M，16 个内置音色，全本地 ONNX 推理；
//!   * `hojo80` —— Hojo-TTS-Light 80M，参考音频零样本克隆，全本地 ONNX 推理；
//!   * `mimo`   —— MiMo-V2.5-TTS 在线接口（OpenAI 兼容 chat/completions）。
//!
//! 统一对外只暴露一组命令：模型清单 / 下载 / 删除 / 合成。前端负责分段与翻页，
//! 后端只保证「给一段文字，回一段 24kHz wav」。

pub mod g2pw;
pub mod hojo40;
pub mod hojo80;
pub mod istft;
pub mod mimo;
pub mod npz;
pub mod onnx_promote;
pub mod sampler;
pub mod text_normalize;
pub mod zonos;

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Instant;
use tauri::{AppHandle, Emitter, Manager, State};

pub const SAMPLE_RATE: u32 = 24_000;

/// 一个可下载模型档位的描述。
pub struct ModelSpec {
    pub id: &'static str,
    pub name: &'static str,
    /// 说明文案（体积 / 音色 / 适用场景）
    pub hint: &'static str,
    /// 预估总字节数，仅用于进度条（按最终落盘体积算）
    pub bytes: u64,
    /// 默认来源 HuggingFace 仓库
    pub repo: &'static str,
    /// 需要下载的文件
    pub files: &'static [ModelFile],
}

/// 档位里的单个文件。
pub struct ModelFile {
    /// 落盘文件名
    pub name: &'static str,
    /// 仓库内源文件名（可与落盘名不同，比如下载 bf16 原始图、本地转换后存 fp32 名）
    pub src: &'static str,
    /// 覆盖档位的默认仓库（None = 用 spec.repo）
    pub repo: Option<&'static str>,
    /// 下载后做 BF16 → FP32 转换（上游 llm.onnx / fine_local.onnx 是 BF16，
    /// ORT CPU EP 没有 bf16 内核，必须提升为 FP32 才能加载）
    pub promote_bf16: bool,
}

pub const MODELS: &[ModelSpec] = &[
    ModelSpec {
        id: "hojo40",
        name: "Hojo 40M（本地 · 中文女声）",
        hint: "约 340MB · 只保留 2 个中文女声 · 速度最快",
        bytes: 341_000_000,
        repo: "HojoAI/Hojo-TTS-Light-40M",
        // 仓库里只有 bf16 的 llm.onnx / fine_local.onnx；下载后在设备上转成 fp32
        // 再落盘（落盘名带 -fp32 后缀，加载时优先用 fp32 版本）。
        files: &[
            ModelFile {
                name: "Hojo-TTS-Light-40M-llm-fp32.onnx",
                src: "Hojo-TTS-Light-40M-llm.onnx",
                repo: None,
                promote_bf16: true,
            },
            ModelFile {
                name: "Hojo-TTS-Light-40M-fine_local-fp32.onnx",
                src: "Hojo-TTS-Light-40M-fine_local.onnx",
                repo: None,
                promote_bf16: true,
            },
            ModelFile {
                name: "Hojo-TTS-Light-40M-decoder.onnx",
                src: "Hojo-TTS-Light-40M-decoder.onnx",
                repo: None,
                promote_bf16: false,
            },
            ModelFile {
                name: "Hojo-TTS-Light-40M-voice.npz",
                src: "Hojo-TTS-Light-40M-voice.npz",
                repo: None,
                promote_bf16: false,
            },
            ModelFile {
                name: "config.json",
                src: "config.json",
                repo: None,
                promote_bf16: false,
            },
            ModelFile {
                name: "tokenizer.json",
                src: "tokenizer.json",
                repo: None,
                promote_bf16: false,
            },
        ],
    },
    ModelSpec {
        id: zonos::ID,
        name: "ZONOS3-Mini（本地 · WebGPU）",
        hint: zonos::HINT,
        bytes: zonos::BYTES,
        repo: zonos::REPO,
        files: &[],
    },
    // 80M 档位不再对外提供：仓库里的 llm.onnx 是 fp16、decoder.onnx 也含 fp16 Gemm，
    // ONNX Runtime CPU EP 无法执行（Where(16)/Gemm(13) 缺实现）。需要先把图
    // bf16/fp16 → fp32 转换，或等上游给 fp32 decoder，才谈得上在手机上跑。
    ModelSpec {
        id: "mimo",
        name: "MiMo V2.5 TTS（在线）",
        hint: "不占存储 · 需要填写 API Key · 音色最自然",
        bytes: 0,
        repo: "",
        files: &[],
    },
];

/// 模型档位（含在线）
#[derive(Serialize, Clone)]
pub struct ModelInfo {
    pub id: String,
    pub name: String,
    pub hint: String,
    pub bytes: u64,
    pub installed: bool,
    pub partial_bytes: u64,
    pub voices: Vec<String>,
}

#[derive(Serialize, Clone)]
pub struct TtsInfo {
    pub provider: String,
    pub models: Vec<ModelInfo>,
    /// 本地引擎已加载的档位（空串表示未加载）
    pub loaded: String,
    /// 运行时不可用时的原因（例如缺少 onnxruntime 动态库）
    pub runtime_error: Option<String>,
}

/// 已加载的本地引擎。加载一次常驻，切档位才重建。
enum Loaded {
    H40 { model: hojo40::Hojo, dir: PathBuf },
    H80 { model: hojo80::Hojo80, dir: PathBuf },
}

pub struct TtsState {
    engine: Mutex<Option<Loaded>>,
    // 合成期间 engine 会持续上锁，设置页只读独立的模型名。
    loaded: Mutex<String>,
}

impl Default for TtsState {
    fn default() -> Self {
        Self {
            engine: Mutex::new(None),
            loaded: Mutex::new(String::new()),
        }
    }
}

impl TtsState {
    pub fn new() -> Self {
        Self::default()
    }
}

// ---------------------------------------------------------------- 目录与运行时

pub fn models_root(app: &AppHandle) -> Result<PathBuf, String> {
    let base = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法定位应用数据目录: {e}"))?;
    Ok(base.join("models"))
}

fn model_dir(root: &Path, id: &str) -> PathBuf {
    root.join(id)
}

/// 模型是否完整（所有文件都在且非空）
fn spec_complete(root: &Path, spec: &ModelSpec) -> bool {
    let dir = model_dir(root, spec.id);
    spec.files
        .iter()
        .all(|f| dir.join(f.name).metadata().map(|m| m.len() > 1024).unwrap_or(false))
}

fn partial_bytes(root: &Path, spec: &ModelSpec) -> u64 {
    let dir = model_dir(root, spec.id);
    spec.files
        .iter()
        .map(|f| std::fs::metadata(dir.join(f.name)).map(|m| m.len()).unwrap_or(0))
        .sum()
}

/// onnxruntime 动态库候选位置。Android 上是打包进 APK 的 `libonnxruntime.so`
/// （系统链接器会从 native library 目录解析裸文件名）；桌面端按环境变量、
/// 程序目录和系统运行库路径依次尝试。
fn ort_candidates() -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if let Ok(v) = std::env::var("ORT_DYLIB") {
        if !v.trim().is_empty() {
            out.push(v);
        }
    }
    if cfg!(target_os = "android") {
        out.push("libonnxruntime.so".to_string());
        return out;
    }
    if cfg!(windows) {
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                out.push(dir.join("onnxruntime.dll").to_string_lossy().to_string());
            }
        }
        out.push("onnxruntime.dll".to_string());
    } else {
        out.push("libonnxruntime.so".to_string());
    }
    out
}

/// 初始化 ORT 运行时（进程内只做一次）。
/// 结果缓存在模块级 OnceLock，`ort_state()` 可以在不触发初始化的前提下读取当前状态。
/// 初始化放独立线程并限时等待：dlopen 卡住时宁可报错，也不能让界面永远停在“准备中”。
static ORT_ONCE: OnceLock<Result<(), String>> = OnceLock::new();

const ORT_INIT_TIMEOUT_SECS: u64 = 25;

fn panic_text(p: Box<dyn std::any::Any + Send>) -> String {
    if let Some(s) = p.downcast_ref::<&str>() {
        (*s).to_string()
    } else if let Some(s) = p.downcast_ref::<String>() {
        s.clone()
    } else {
        "未知 panic".into()
    }
}


#[test]
#[ignore = "requires the deployment runtime selected by ORT_DYLIB"]
fn deployment_runtime_loads() {
    ensure_ort().unwrap();
    let _ = ort::api();
}

/// 绕开 `ort::init_from` 自己注入 OrtApi。
///
/// 实测在 Android（含 MuMu x86_64）上，`ort::init_from` 内部的 dlopen/dlsym/OrtGetApiBase
/// 都是微秒级，却整体挂住 25 秒以上——所以不走它的加载路径，自己 dlopen 后直接
/// `GetApi(ORT_API_VERSION)` 拿到 API 表，用 `ort::set_api` 灌进去。
fn inject_ort_api(cand: &str) -> Result<(), String> {
    let lib = unsafe { libloading::Library::new(cand) }.map_err(|e| format!("dlopen 失败: {e}"))?;
    let get_base = unsafe {
        lib.get::<unsafe extern "C" fn() -> *const ort::sys::OrtApiBase>(b"OrtGetApiBase")
    }
    .map_err(|e| format!("缺少 OrtGetApiBase: {e}"))?;
    let base = unsafe { get_base() };
    if base.is_null() {
        return Err("OrtGetApiBase 返回空指针".into());
    }
    let api_ptr = unsafe { ((*base).GetApi)(ort::sys::ORT_API_VERSION) };
    if api_ptr.is_null() {
        return Err(format!(
            "该 ONNX Runtime 不支持 API 版本 {}（版本过旧）",
            ort::sys::ORT_API_VERSION
        ));
    }
    let api: ort::sys::OrtApi = unsafe { std::ptr::read(api_ptr) };
    let inserted = ort::set_api(api);
    // API 表里全是这个库里的函数指针，库必须常驻到进程结束
    std::mem::forget(lib);
    println!("[tts] inject_ort_api: 注入成功（首次={inserted}）");
    Ok(())
}

/// 尝试加载一个动态库；除了 Err 还会把内部 panic 转成错误文本，
/// 否则 panic 会让命令永远不返回，前端一直停在“准备中”。
fn try_init_ort(cand: &str) -> Result<(), String> {
    // Only load once. Unloading a probe DLL can block Windows loader cleanup.
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| inject_ort_api(cand)))
        .map_err(|p| format!("panic: {}", panic_text(p)))?
}

pub fn ensure_ort() -> Result<(), String> {
    ORT_ONCE
        .get_or_init(|| {
            println!("[tts] ensure_ort: begin");
            let (tx, rx) = std::sync::mpsc::channel::<Result<String, String>>();
            std::thread::spawn(move || {
                let mut tried: Vec<String> = Vec::new();
                for cand in ort_candidates() {
                    println!("[tts] ensure_ort: try {cand}");
                    match try_init_ort(&cand) {
                        Ok(_) => {
                            println!("[tts] ensure_ort: ok via {cand}");
                            let _ = tx.send(Ok(cand));
                            return;
                        }
                        Err(e) => {
                            println!("[tts] ensure_ort: fail {cand}: {e}");
                            tried.push(format!("{cand}: {e}"))
                        }
                    }
                }
                let _ = tx.send(Err(format!(
                    "找不到可用的 onnxruntime 动态库（{}）",
                    tried.join(" | ")
                )));
            });
            match rx.recv_timeout(std::time::Duration::from_secs(ORT_INIT_TIMEOUT_SECS)) {
                Ok(Ok(cand)) => {
                    println!("[tts] ensure_ort: 就绪（{cand}）");
                    Ok(())
                }
                Ok(Err(e)) => Err(e),
                Err(_) => {
                    println!("[tts] ensure_ort: 超时 {}s", ORT_INIT_TIMEOUT_SECS);
                    Err(format!(
                        "ONNX Runtime 初始化超过 {} 秒仍未返回：请检查运行库 {} 的版本和依赖",
                        ORT_INIT_TIMEOUT_SECS, ort_candidates().join(" / ")
                    ))
                }
            }
        })
        .clone()
}

/// 只读取 ORT 的已知状态，不触发初始化（给 tts_info 用，避免界面卡在加载中）。
fn ort_state() -> Option<String> {
    match ORT_ONCE.get() {
        Some(Ok(())) => None,
        Some(Err(e)) => Some(e.clone()),
        None => None,
    }
}

// ---------------------------------------------------------------- wav 输出

/// 16bit PCM 单声道 wav，返回 base64（前端直接塞进 `data:audio/wav;base64,`）。
fn wav_data_url(samples: &[f32], rate: u32) -> String {
    use base64::Engine as _;
    let n = samples.len();
    let mut buf = Vec::with_capacity(44 + n * 2);
    let data_len = (n * 2) as u32;
    buf.extend_from_slice(b"RIFF");
    buf.extend_from_slice(&(36 + data_len).to_le_bytes());
    buf.extend_from_slice(b"WAVEfmt ");
    buf.extend_from_slice(&16u32.to_le_bytes());
    buf.extend_from_slice(&1u16.to_le_bytes()); // PCM
    buf.extend_from_slice(&1u16.to_le_bytes()); // mono
    buf.extend_from_slice(&rate.to_le_bytes());
    buf.extend_from_slice(&(rate * 2).to_le_bytes());
    buf.extend_from_slice(&2u16.to_le_bytes());
    buf.extend_from_slice(&16u16.to_le_bytes());
    buf.extend_from_slice(b"data");
    buf.extend_from_slice(&data_len.to_le_bytes());
    for &s in samples {
        let v = (s.clamp(-1.0, 1.0) * 32767.0) as i16;
        buf.extend_from_slice(&v.to_le_bytes());
    }
    let b64 = base64::engine::general_purpose::STANDARD.encode(&buf);
    format!("data:audio/wav;base64,{b64}")
}

/// 语速：线性重采样（会同时改变音高，本地模型没有原生语速参数）。
/// 1.0 时直接返回原样。
fn apply_speed(samples: Vec<f32>, speed: f64) -> Vec<f32> {
    let s = speed.clamp(0.5, 2.0);
    if (s - 1.0).abs() < 0.01 || samples.len() < 4 {
        return samples;
    }
    let n_out = ((samples.len() as f64) / s).round().max(1.0) as usize;
    let mut out = Vec::with_capacity(n_out);
    let last = samples.len() - 1;
    for i in 0..n_out {
        let pos = (i as f64) * s;
        let i0 = pos.floor() as usize;
        let frac = (pos - i0 as f64) as f32;
        let a = samples[i0.min(last)];
        let b = samples[(i0 + 1).min(last)];
        out.push(a + (b - a) * frac);
    }
    out
}

// ---------------------------------------------------------------- 命令

#[tauri::command]
pub async fn tts_info(app: AppHandle) -> Result<TtsInfo, String> {
    let root = models_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        model_info(&root, &app.state::<TtsState>())
    }).await.map_err(|e| e.to_string())
}

fn model_info(root: &Path, state: &TtsState) -> TtsInfo {
    let loaded = state.loaded.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let mut models = Vec::new();
    for spec in MODELS {
        let dir = model_dir(root, spec.id);
        let installed = if spec.id == "mimo" {
            true
        } else if spec.id == zonos::ID {
            zonos::installed(&dir)
        } else {
            spec_complete(root, spec)
        };
        models.push(ModelInfo {
            id: spec.id.to_string(),
            name: spec.name.to_string(),
            hint: spec.hint.to_string(),
            bytes: spec.bytes,
            installed,
            partial_bytes: if spec.id == "mimo" {
                0
            } else if spec.id == zonos::ID {
                zonos::dir_bytes(&dir)
            } else {
                partial_bytes(root, spec)
            },
            voices: voices_for(root, spec.id),
        });
    }
    TtsInfo {
        provider: String::new(),
        models,
        loaded,
        runtime_error: if cfg!(target_os = "android") || cfg!(windows) {
            ort_state()
        } else {
            None
        },
    }
}

#[test]
fn settings_can_read_models_during_synthesis() {
    let state = TtsState::new();
    let _busy = state.engine.lock().unwrap();
    *state.loaded.lock().unwrap() = "hojo40".into();
    let root = tempfile::tempdir().unwrap();
    assert_eq!(model_info(root.path(), &state).loaded, "hojo40");
}

/// 音色清单：40M 读模型自带 npz 里的 voice_ids；80M 用参考音频目录里的文件；
/// 在线用 MiMo 预置音色。模型未安装时给空列表，前端据此提示先下载。
fn voices_for(root: &Path, id: &str) -> Vec<String> {
    match id {
        "hojo40" => {
            let p = model_dir(root, "hojo40").join("Hojo-TTS-Light-40M-voice.npz");
            if !p.is_file() {
                return vec![];
            }
            match npz::load_npz(&p.to_string_lossy()) {
                Ok(z) => {
                    let n = z
                        .arrays
                        .get("speaker_vecs")
                        .map(|a| *a.shape.first().unwrap_or(&0))
                        .unwrap_or(0);
                    z.raw
                        .get("voice_ids")
                        .map(|raw| npz::scan_strings(raw, b"hojo_", n))
                        .map(|all| {
                            all.into_iter()
                                .filter(|v| hojo40::is_ui_voice(v))
                                .collect()
                        })
                        .unwrap_or_default()
                }
                Err(_) => vec![],
            }
        }
        "hojo80" => hojo80::list_refs(&model_dir(root, "hojo80")),
        "mimo" => mimo::VOICES.iter().map(|v| v.0.to_string()).collect(),
        zonos::ID => zonos::voices(&model_dir(root, zonos::ID)),
        _ => vec![],
    }
}

#[derive(Serialize, Clone)]
struct DownloadProgress {
    model: String,
    file: String,
    done: u64,
    total: u64,
    percent: f64,
}

/// 下载一个档位的全部文件（已存在的跳过）。整体是串行下载，逐个文件推进度。
#[tauri::command]
pub async fn tts_model_download(
    app: AppHandle,
    model: String,
) -> Result<(), String> {
    let spec = MODELS
        .iter()
        .find(|s| s.id == model)
        .ok_or_else(|| "未知模型".to_string())?;
    if spec.id == zonos::ID {
        let root = models_root(&app)?;
        return zonos::download(&app, &root).await;
    }
    if spec.files.is_empty() {
        return Err("在线模型无需下载".into());
    }
    let root = models_root(&app)?;
    let dir = model_dir(&root, spec.id);
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建模型目录失败: {e}"))?;

    let client = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(20))
        .timeout(std::time::Duration::from_secs(900))
        .build()
        .map_err(|e| e.to_string())?;

    // 文件级总量（按最终落盘体积算：bf16 → fp32 转换后体积翻倍，下载时按 2 倍计入进度）
    let total_all: u64 = spec.bytes.max(1);
    let mut done_pre: u64 = 0;
    for f in spec.files {
        done_pre += std::fs::metadata(dir.join(f.name)).map(|m| m.len()).unwrap_or(0);
    }

    for f in spec.files {
        let dest = dir.join(f.name);
        if let Ok(m) = dest.metadata() {
            if m.len() > 1024 {
                continue;
            }
        }
        let repo = f.repo.unwrap_or(spec.repo);
        let tmp = dir.join(format!("{}.part", f.src));
        // 只走 hf-mirror：huggingface.co 在移动网络下直连会被墙，回退过去只会白等超时
        let url = format!("https://hf-mirror.com/{repo}/resolve/main/{}", f.src);
        let scale: u64 = if f.promote_bf16 { 2 } else { 1 };
        let result = download_one(
            &client, &app, spec.id, f.name, &url, &tmp, &dir, done_pre, total_all, scale,
        )
        .await;
        match result {
            Ok(size) => {
                let final_path = if f.promote_bf16 {
                    let conv = dir.join(format!("{}.conv", f.name));
                    let src = tmp.clone();
                    let dst = conv.clone();
                    let converted = tauri::async_runtime::spawn_blocking(move || {
                        onnx_promote::promote_bf16_to_fp32(&src, &dst)
                    })
                    .await
                    .map_err(|e| format!("转换线程异常: {e}"))?;
                    if let Err(e) = converted {
                        let _ = std::fs::remove_file(&tmp);
                        let _ = std::fs::remove_file(&conv);
                        return Err(format!("{} 转换失败：{e}", f.src));
                    }
                    let _ = std::fs::remove_file(&tmp);
                    conv
                } else {
                    tmp.clone()
                };
                std::fs::rename(&final_path, &dest)
                    .map_err(|e| format!("落盘失败（{}）: {e}", f.name))?;
                done_pre += size * scale;
            }
            Err(e) => {
                let _ = std::fs::remove_file(&tmp);
                return Err(format!("下载 {} 失败（{repo} / hf-mirror）：{e}", f.src));
            }
        }
    }
    let _ = app.emit("tts-download-done", spec.id.to_string());
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn download_one(
    client: &reqwest::Client,
    app: &AppHandle,
    model_id: &str,
    file: &str,
    url: &str,
    tmp: &Path,
    _dir: &Path,
    done_pre: u64,
    total_all: u64,
    scale: u64,
) -> Result<u64, String> {
    use futures::StreamExt;
    use std::io::Write;
    let resp = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("请求失败: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status()));
    }
    let total = resp.content_length().unwrap_or(0);
    let mut file_out = std::fs::File::create(tmp).map_err(|e| format!("创建临时文件失败: {e}"))?;
    let mut got: u64 = 0;
    let mut stream = resp.bytes_stream();
    let mut last_emit = Instant::now();
    while let Some(chunk) = stream.next().await {
        let bytes = chunk.map_err(|e| format!("传输中断: {e}"))?;
        file_out
            .write_all(&bytes)
            .map_err(|e| format!("写入失败: {e}"))?;
        got += bytes.len() as u64;
        if last_emit.elapsed().as_millis() > 200 {
            last_emit = Instant::now();
            let done = done_pre + got * scale;
            let percent = if total_all > 0 {
                (done as f64 / total_all as f64 * 100.0).min(99.5)
            } else if total > 0 {
                (got as f64 / total as f64 * 100.0).min(99.5)
            } else {
                0.0
            };
            let _ = app.emit(
                "tts-download",
                DownloadProgress {
                    model: model_id.to_string(),
                    file: file.to_string(),
                    done,
                    total: total_all.max(total * scale),
                    percent,
                },
            );
        }
    }
    file_out.flush().ok();
    Ok(got)
}

/// 删除某个档位的模型文件（前端负责二次确认）。
#[tauri::command]
pub fn tts_model_delete(app: AppHandle, model: String, state: State<'_, TtsState>) -> Result<(), String> {
    let root = models_root(&app)?;
    let dir = model_dir(&root, &model);
    if let Ok(mut g) = state.engine.lock() {
        let same = match g.as_ref() {
            Some(Loaded::H40 { dir: d, .. }) => *d == dir,
            Some(Loaded::H80 { dir: d, .. }) => *d == dir,
            None => false,
        };
        if same {
            *g = None;
            state.loaded.lock().unwrap_or_else(|e| e.into_inner()).clear();
        }
    }
    if dir.exists() {
        std::fs::remove_dir_all(&dir).map_err(|e| format!("删除失败: {e}"))?;
    }
    Ok(())
}

/// 前端 WebGPU 引擎（ZONOS3）不做数字 / 日期 / 符号规范化，合成前复用项目的中文 TN。
#[tauri::command]
pub fn tts_normalize_zh(text: String) -> String {
    let cleaned = text_normalize::clean_symbols(&text);
    text_normalize::normalize_zh(&cleaned)
}

#[derive(Deserialize)]
pub struct SynthArgs {
    pub text: String,
    pub provider: String,
    pub voice: Option<String>,
    #[serde(default = "one")]
    pub speed: f64,
    pub api_key: Option<String>,
    /// 在线接口的风格指令（自然语言，放进 user message）
    pub style: Option<String>,
    /// 本地模型的采样参数（缺省用官方默认）
    #[serde(default)]
    pub params: Option<crate::models::TtsModelParams>,
}

fn one() -> f64 {
    1.0
}

#[derive(Serialize)]
pub struct SynthOut {
    pub data_url: String,
    pub provider: String,
    pub chars: usize,
    pub synth_ms: u64,
    pub audio_ms: u64,
    /// 首字节时间（本地模型是 prefill 耗时，在线是首包耗时）
    pub first_ms: u64,
}

/// 合成一段文字。本地档位第一次调用会加载模型（20 秒量级），前端应给等待提示。
fn has_speakable(text: &str) -> bool {
    text.chars().any(char::is_alphanumeric)
}

/// 把原文整理成一段可直接送给 HOJO 的文本。
/// 实测结论：切碎句子会让单字碎片失去上下文而乱编音；原始省略号 token 也会让模型串话。
/// 因此整句一次合成，句中省略号→逗号、句尾省略号→句号，不做任何波形后处理。
fn hojo_synth_text(raw: &str) -> String {
    raw.lines().map(hojo_line).filter(|s| !s.is_empty()).collect::<Vec<_>>().join("")
}

fn hojo_line(raw: &str) -> String {
    static ELLIPSIS: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"(?:[…⋯]+|(?:\.|．|。){3,})+").unwrap()
    });
    let cleaned = text_normalize::clean_symbols(&text_normalize::hojo_panel(raw));
    let text = text_normalize::normalize_zh(&cleaned);
    if !has_speakable(&text) {
        return String::new();
    }

    let mut out = String::with_capacity(text.len() + 8);
    let mut last = 0usize;
    for m in ELLIPSIS.find_iter(&text) {
        out.push_str(&text[last..m.start()]);
        let rest = text[m.end()..]
            .trim_matches(|c: char| c.is_whitespace() || "”’」』）)】》〉\"'".contains(c));
        if rest.is_empty() {
            // 句尾省略号（含引号后收尾）→ 句号，触发模型正常的句尾收束
            if !out.ends_with('。') {
                while matches!(out.chars().next_back(), Some('，' | ',' | '、')) {
                    out.pop();
                }
                out.push('。');
            }
        } else if !matches!(out.chars().next_back(), Some('，' | '。' | '！' | '？' | '；' | '、' | ',')) {
            out.push('，');
        }
        last = m.end();
    }
    out.push_str(&text[last..]);
    let out = out.trim().to_string();
    let mut out = out.trim_start_matches(|c: char| "，,、—－-".contains(c)).to_string();
    if !has_speakable(&out) {
        return String::new();
    }
    // 末尾引号前确保有句读收尾
    let trimmed_end = out.trim_end_matches(|c: char| "”’」』）)】》〉\"'".contains(c)).to_string();
    let closers = &out[trimmed_end.len()..];
    if !matches!(trimmed_end.chars().next_back(), Some('。' | '！' | '？' | '!' | '?' | '；' | ';' | '，')) {
        out = format!("{trimmed_end}。{closers}");
    }
    out
}

#[test]
#[ignore = "requires ORT_DYLIB and a local HOJO40_DIR"]
fn hojo40_reading_batches() {
    ensure_ort().unwrap();
    let dir = std::env::var("HOJO40_DIR").unwrap();
    let mut model = hojo40::Hojo::new(&dir).unwrap();
    let voice = model.voices()[0].clone();
    for raw in [
        "其实这节目按理来说它是不会轻易表演的，不过嘛，为了刷刷任务，不孬！",
        "随着一名名学生撸完大白猫走出人群，江月也时刻注意着系统任务的上涨。",
        "[出来卖的（2）]",
        "[让1976斜杠2000人摸摸你]",
        "[倒计时：00h：10m：35s]",
        "“走。”\n“嗯。”\n“好！”\n三小只挤在门口，等着他回来。",
        "他推开门，看见三小只正趴在窗台上晒太阳。听见脚步声，它们一齐转过头来，抢着往他怀里钻。",
        "小猫在院子里追着落叶跑了好几圈才发现三小只里面最小的那只已经躲到树下睡着了。",
    ] {
        let text = hojo_synth_text(raw);
        let (samples, stats) = model.synthesize(&text, &voice, 0.9, 0.96, 1.1, 2048, 42).unwrap();
        eprintln!("{} chars, {} ms synthesis, {:.2} s audio, {} tokens",
            text.chars().count(), stats.synth_ms, stats.audio_secs, stats.tokens);
        assert!(stats.audio_secs > 1.0 && samples.iter().all(|s| s.is_finite()));
    }
}

#[test]
fn hojo_synth_text_cases() {
    assert_eq!(
        hojo_synth_text("[出来卖的（2）]\n[让1976斜杠2000人摸摸你]\n[倒计时：00h：10m：35s]"),
        "出来卖的，二。让一千九百七十六斜杠二千人摸摸你。倒计时：十分三十五秒。"
    );
    assert_eq!(hojo_synth_text("[让1976/2000人摸摸你]"), "让一千九百七十六/二千人摸摸你。");
    assert_eq!(hojo_synth_text("【倒计时：00h:00m:00s】"), "倒计时：零秒。");
    assert_eq!(hojo_synth_text("跑了10m\n休息"), "跑了十米。休息。");
    assert_eq!(hojo_synth_text("但…"), "但。");
    assert_eq!(hojo_synth_text("……"), "");
    assert_eq!(hojo_synth_text("【山泽血祀‧送殡纸仙】"), "山泽血祀、送殡纸仙。");
    assert_eq!(hojo_synth_text("“明师、我师⋯铮⋯”"), "“明师、我师，铮。”");
    assert_eq!(
        hojo_synth_text("他愣住……我不知道该说什么。"),
        "他愣住，我不知道该说什么。"
    );
}

#[tauri::command]
pub async fn tts_synth(
    app: AppHandle,
    args: SynthArgs,
) -> Result<SynthOut, String> {
    let text = args.text.trim().to_string();
    if text.is_empty() {
        return Err("没有可朗读的文字".into());
    }
    let chars = text.chars().count();

    if args.provider == zonos::ID {
        return Err("ZONOS3-Mini 由前端 WebGPU 引擎合成".into());
    }

    if args.provider == "mimo" {
        let key = args
            .api_key
            .clone()
            .unwrap_or_default()
            .trim()
            .to_string();
        if key.is_empty() {
            return Err("还没有填写 MiMo API Key".into());
        }
        // MiMo 同样清洗方头括号与特殊分隔符、把单位/数字规范化；省略号保留在完整上下文里交给模型处理。
        static MIMO_ELLIPSIS: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
            regex::Regex::new(r"(?:[…⋯]+|(?:\.|．|。){3,})+").unwrap()
        });
        let cleaned = text_normalize::clean_symbols(&text);
        let cleaned = text_normalize::normalize_zh(&cleaned);
        let cleaned = MIMO_ELLIPSIS.replace_all(&cleaned, "……").to_string();
        if !has_speakable(&cleaned) {
            let silence = vec![0.0f32; SAMPLE_RATE as usize / 2];
            let data_url = wav_data_url(&silence, SAMPLE_RATE);
            return Ok(SynthOut {
                data_url,
                provider: "mimo".into(),
                chars,
                synth_ms: 0,
                audio_ms: 500,
                first_ms: 0,
            });
        }
        let voice = args.voice.clone().unwrap_or_else(|| "mimo_default".into());
        let t0 = Instant::now();
        let (wav_bytes, first_ms) =
            mimo::synthesize(&cleaned, &voice, &key, args.speed, args.style.as_deref()).await?;
        let audio_ms = wav_duration_ms(&wav_bytes);
        use base64::Engine as _;
        let b64 = base64::engine::general_purpose::STANDARD.encode(&wav_bytes);
        return Ok(SynthOut {
            data_url: format!("data:audio/wav;base64,{b64}"),
            provider: "mimo".into(),
            chars,
            synth_ms: t0.elapsed().as_millis() as u64,
            audio_ms,
            first_ms,
        });
    }

    // 本地档位：HOJO 走 hojo_synth_text（内部已做 clean_symbols 与 normalize_zh）。
    let root = models_root(&app)?;
    let spec = MODELS
        .iter()
        .find(|s| s.id == args.provider)
        .ok_or_else(|| format!("未知的朗读引擎：{}", args.provider))?;
    if !spec_complete(&root, spec) {
        return Err(format!("{} 还没下载完", spec.name));
    }
    let dir = model_dir(&root, spec.id);
    let provider = args.provider.clone();
    let voice = args.voice.clone().unwrap_or_default();
    let speed = args.speed;
    // 采样参数走设置里的 per-model 配置，缺省对齐官方 onnx_model.py
    let par = args.params.clone().unwrap_or_default();
    let temperature = par.temperature.clamp(0.05, 2.0);
    let top_p = par.top_p.clamp(0.1, 1.0);
    let rep_penalty = par.repetition_penalty.clamp(1.0, 2.0);
    let max_new = (par.max_new_tokens as usize).clamp(256, 8192);
    let seed = par.seed;

    // 模型加载 + 推理都是重 CPU 活，扔到阻塞线程池；ORT 初始化也在这里做，别占 async 线程
    let app2 = app.clone();
    let out = tauri::async_runtime::spawn_blocking(move || -> Result<SynthOut, String> {
        ensure_ort()?;
        let state = app2.state::<TtsState>();
        let mut guard = state.engine.lock().map_err(|_| "引擎状态锁失败".to_string())?;
        let need_load = match guard.as_ref() {
            Some(Loaded::H40 { dir: d, .. }) if provider == "hojo40" => *d != dir,
            Some(Loaded::H80 { dir: d, .. }) if provider == "hojo80" => *d != dir,
            Some(_) => true,
            None => true,
        };
        if need_load {
            // 先释放旧模型，避免两份同时驻留（80M 体量不小）
            *guard = None;
            state.loaded.lock().unwrap_or_else(|e| e.into_inner()).clear();
            let t_load = Instant::now();
            let _ = app2.emit("tts-model-loading", &provider);
            let loaded = if provider == "hojo40" {
                hojo40::Hojo::new(&dir.to_string_lossy())
                    .map(|model| Loaded::H40 { model, dir: dir.clone() })
                    .map_err(|e| format!("加载 40M 模型失败: {e}"))
            } else {
                hojo80::Hojo80::new(&dir.to_string_lossy())
                    .map(|model| Loaded::H80 { model, dir: dir.clone() })
                    .map_err(|e| format!("加载 80M 模型失败: {e}"))
            };
            let _ = app2.emit("tts-model-loading", "");
            eprintln!("[tts] 加载 {provider} 用时 {}ms", t_load.elapsed().as_millis());
            *guard = Some(loaded?);
            *state.loaded.lock().unwrap_or_else(|e| e.into_inner()) = provider.clone();
        }

        let t0 = Instant::now();
        let hojo_text = hojo_synth_text(&text);
        let mut first_ms = 0;
        let mut samples = if hojo_text.is_empty() {
            Vec::new()
        } else {
            let (part, elapsed) = match guard.as_mut().expect("just loaded") {
                Loaded::H40 { model, .. } => {
                    let voice = if voice.is_empty() {
                        model
                            .voices()
                            .first()
                            .cloned()
                            .ok_or_else(|| "模型里没有可用音色".to_string())?
                    } else {
                        voice.clone()
                    };
                    let (samples, stats) = model
                        .synthesize(&hojo_text, &voice, temperature, top_p, rep_penalty, max_new, seed)
                        .map_err(|e| format!("合成失败: {e}"))?;
                    (samples, stats.prefill_ms as u64)
                }
                Loaded::H80 { model, .. } => {
                    let (samples, first) = model
                        .synthesize(&hojo_text, &voice, temperature, top_p, rep_penalty, max_new, seed)
                        .map_err(|e| format!("合成失败: {e}"))?;
                    (samples, first)
                }
            };
            first_ms = elapsed;
            part
        };
        if samples.is_empty() { samples.resize(SAMPLE_RATE as usize / 5, 0.0); }
        let samples = apply_speed(samples, speed);
        let audio_ms = (samples.len() as u64) * 1000 / SAMPLE_RATE as u64;
        Ok(SynthOut {
            data_url: wav_data_url(&samples, SAMPLE_RATE),
            provider,
            chars,
            synth_ms: t0.elapsed().as_millis() as u64,
            audio_ms,
            first_ms,
        })
    })
    .await
    .map_err(|e| format!("合成线程异常: {e}"))??;
    Ok(out)
}

/// 从 wav 头里读时长（mimo 偶尔返回带扩展 chunk 的 wav，按 data chunk 长度算）。
fn wav_duration_ms(bytes: &[u8]) -> u64 {
    if bytes.len() < 44 {
        return 0;
    }
    let mut i = 12usize;
    let mut byte_rate = 0u32;
    while i + 8 <= bytes.len() {
        let id = &bytes[i..i + 4];
        let size = u32::from_le_bytes([bytes[i + 4], bytes[i + 5], bytes[i + 6], bytes[i + 7]]) as usize;
        if id == b"fmt " && i + 16 <= bytes.len() {
            byte_rate = u32::from_le_bytes([
                bytes[i + 16],
                bytes[i + 17],
                bytes[i + 18],
                bytes[i + 19],
            ]);
        }
        if id == b"data" {
            if byte_rate == 0 {
                return 0;
            }
            return (size as u64) * 1000 / byte_rate as u64;
        }
        i += 8 + size + (size & 1);
    }
    0
}
