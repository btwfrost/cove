fn main() {
    println!("cargo:rerun-if-changed=tauri.conf.json");
    println!("cargo:rerun-if-changed=capabilities");
    println!("cargo:rerun-if-changed=icons");
    if std::env::var_os("CARGO_FEATURE_GUI").is_some() && cfg!(target_os = "windows") {
        tauri_build::build();
    }
}
