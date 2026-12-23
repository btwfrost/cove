//! Embeds the shared SQL migrations from `server/migrations` so the Rust
//! service uses the exact same schema files as the live Node service.
use std::env;
use std::fs;
use std::path::PathBuf;

fn migration_version(name: &str) -> Option<String> {
    let stem = name.strip_suffix(".sql")?;
    let (version, rest) = stem.split_once('_')?;
    if version.len() != 4 || !version.chars().all(|ch| ch.is_ascii_digit()) {
        return None;
    }
    if rest.is_empty()
        || !rest
            .chars()
            .all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '_')
    {
        return None;
    }
    Some(version.to_string())
}

fn main() {
    println!("cargo:rerun-if-changed=../../../server/migrations");
    let dir = PathBuf::from("../../../server/migrations");
    let mut files: Vec<(String, String)> = fs::read_dir(&dir)
        .unwrap_or_else(|error| panic!("could not read {}: {error}", dir.display()))
        .filter_map(|entry| entry.ok())
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().to_string();
            migration_version(&name).map(|version| (version, name))
        })
        .collect();
    files.sort();

    let mut seen = std::collections::HashSet::new();
    for (version, name) in &files {
        if !seen.insert(version.clone()) {
            panic!("Two database migrations use version {version} ({name})");
        }
    }

    let out = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR")).join("migrations.rs");
    let mut code = String::from("pub static MIGRATIONS: &[Migration] = &[\n");
    for (version, name) in &files {
        let absolute = fs::canonicalize(dir.join(name))
            .expect("migration path")
            .to_string_lossy()
            .replace('\\', "/");
        code.push_str(&format!(
            "    Migration {{ version: {:?}, name: {:?}, sql: include_str!({:?}) }},\n",
            version, name, absolute
        ));
    }
    code.push_str("];\n");
    fs::write(&out, code).expect("write migrations.rs");
}
