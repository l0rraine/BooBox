//! boobox-kernel — 无头内核命令行：stdin JSON → stdout JSON。
//! 构建：cargo build --bin boobox-kernel --features kernel-cli
//! 协议见 src/kernel.rs。
use std::io::{Read, Write};

fn main() {
    // 可选：从目录加载已下载缓存的兼容垫片（与客户端 runtime/ 目录结构一致），默认使用内置垫片
    if let Ok(dir) = std::env::var("BOOBOX_RUNTIME_DIR") {
        let dir = dir.trim();
        if !dir.is_empty() {
            boobox_lib::kernel::init_runtime_shim(std::path::Path::new(dir));
        }
    }
    let mut input = String::new();
    if let Err(e) = std::io::stdin().read_to_string(&mut input) {
        eprintln!("读取 stdin 失败: {e}");
        std::process::exit(2);
    }
    let rt = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(e) => {
            eprintln!("初始化运行时失败: {e}");
            std::process::exit(2);
        }
    };
    let out = rt.block_on(boobox_lib::kernel::handle_request(&input));
    let stdout = std::io::stdout();
    let mut lock = stdout.lock();
    let _ = lock.write_all(out.as_bytes());
    let _ = lock.write_all(b"\n");
}
