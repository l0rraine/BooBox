fn main() {
    let attributes = tauri_build::Attributes::new().plugin(
        "bbguard",
        tauri_build::InlinedPlugin::new().commands(&["guard_probe", "guard_fetch_result"]),
    );
    tauri_build::try_build(attributes).expect("failed to run tauri-build");
}