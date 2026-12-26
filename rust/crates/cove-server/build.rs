//! Reads the root version.json so the Rust server uses the same release
//! versions as the Node site and both desktop shells.

use std::env;
use std::fs;
use std::path::PathBuf;

fn valid_version(value: &str) -> bool {
    let parts: Vec<&str> = value.split('.').collect();
    (2..=4).contains(&parts.len())
        && parts
            .iter()
            .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
}

fn main() {
    let manifest_dir =
        PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR is set"));
    let file = manifest_dir.join("../../../version.json");
    println!("cargo:rerun-if-changed={}", file.display());
    let text = fs::read_to_string(&file)
        .unwrap_or_else(|error| panic!("read {}: {error}", file.display()));
    let json: serde_json::Value = serde_json::from_str(&text)
        .unwrap_or_else(|error| panic!("parse {}: {error}", file.display()));
    let desktop = json
        .get("desktop")
        .and_then(serde_json::Value::as_str)
        .filter(|value| valid_version(value))
        .unwrap_or_else(|| panic!("{} desktop must be a dotted version", file.display()));
    let rust_desktop = json
        .get("rustDesktop")
        .and_then(serde_json::Value::as_str)
        .filter(|value| valid_version(value))
        .unwrap_or_else(|| panic!("{} rustDesktop must be a dotted version", file.display()));
    println!("cargo:rustc-env=COVE_DESKTOP_VERSION={desktop}");
    println!("cargo:rustc-env=COVE_RUST_DESKTOP_VERSION={rust_desktop}");
}
