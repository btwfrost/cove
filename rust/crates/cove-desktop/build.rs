fn main() {
    println!("cargo:rerun-if-changed=tauri.conf.json");
    println!("cargo:rerun-if-changed=capabilities");
    println!("cargo:rerun-if-changed=permissions");
    println!("cargo:rerun-if-changed=icons");
    #[cfg(windows)]
    if std::env::var_os("CARGO_FEATURE_GUI").is_some() {
        tauri_build::try_build(
            tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new()),
        )
        .expect("failed to run tauri build");
    }
}
