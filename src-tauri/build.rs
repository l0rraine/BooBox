fn main() {
    // The Windows resource compiler embeds the ICO when this build script runs.
    println!("cargo:rerun-if-changed=icons/icon.ico");
    println!("cargo:rerun-if-changed=icons/icon.png");
    let attributes = tauri_build::Attributes::new().plugin(
        "bbguard",
        tauri_build::InlinedPlugin::new().commands(&[
            "guard_probe",
            "guard_login_done",
            "guard_fetch_result",
        ]),
    );
    tauri_build::try_build(attributes).expect("failed to run tauri-build");
}
