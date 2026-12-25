//! Verifies a Tauri updater `.sig` against an installer, public key and version.
//!
//! The public key is the content of the `.key.pub` file from
//! `tauri signer generate`, or a path to that file. Pass it in
//! `TAURI_SIGNING_PUBLIC_KEY` or `--public-key`.
//!
//! Example:
//!   TAURI_SIGNING_PUBLIC_KEY=<key.pub content> cargo run --quiet \
//!     -p cove-desktop --example verify-tauri-signature -- \
//!     --file Cove-1.0.20-setup.exe --signature Cove-1.0.20-setup.exe.sig \
//!     --version 1.0.20

use base64::Engine;
use minisign_verify::{PublicKey, Signature};
use std::env;
use std::fs;
use std::path::PathBuf;
use std::process::ExitCode;

fn main() -> ExitCode {
    match run() {
        Ok(message) => {
            println!("{message}");
            ExitCode::SUCCESS
        }
        Err(message) => {
            eprintln!("error: {message}");
            ExitCode::FAILURE
        }
    }
}

fn run() -> Result<String, String> {
    let mut file = None;
    let mut signature_path = None;
    let mut version = None;
    let mut public_key_arg = None;
    let mut args = env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--file" => file = Some(PathBuf::from(next_arg(&mut args, "--file")?)),
            "--signature" => {
                signature_path = Some(PathBuf::from(next_arg(&mut args, "--signature")?));
            }
            "--version" => version = Some(next_arg(&mut args, "--version")?),
            "--public-key" => public_key_arg = Some(next_arg(&mut args, "--public-key")?),
            other => return Err(format!("unknown argument: {other}")),
        }
    }

    let file = file.ok_or("missing --file")?;
    let signature_path = signature_path.ok_or("missing --signature")?;
    let expected_version = version.ok_or("missing --version")?;
    let public_key_raw = public_key_arg.or_else(|| env::var("TAURI_SIGNING_PUBLIC_KEY").ok());
    let public_key_raw = match public_key_raw {
        Some(value) if !value.trim().is_empty() => value,
        _ => return Err("TAURI_SIGNING_PUBLIC_KEY or --public-key is required".to_string()),
    };
    let public_key_raw = if PathBuf::from(&public_key_raw).is_file() {
        fs::read_to_string(&public_key_raw)
            .map_err(|error| format!("could not read public key file: {error}"))?
    } else {
        public_key_raw
    };
    let public_key_text = decode_base64_text(&public_key_raw, "public key")?;
    let public_key = parse_public_key(&public_key_text)?;

    let signature_raw = fs::read_to_string(&signature_path).map_err(|error| {
        format!(
            "could not read signature {}: {error}",
            signature_path.display()
        )
    })?;
    let signature_text = decode_base64_text(&signature_raw, "signature")?;
    let signature = Signature::decode(&signature_text)
        .map_err(|error| format!("could not parse Tauri signature: {error}"))?;

    let bytes = fs::read(&file)
        .map_err(|error| format!("could not read file {}: {error}", file.display()))?;
    public_key
        .verify(&bytes, &signature, true)
        .map_err(|error| format!("Tauri signature verification failed: {error}"))?;

    let file_name = file
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or("file name is not valid UTF-8")?;
    check_trusted_comment(signature.trusted_comment(), file_name, &expected_version)?;

    Ok(format!(
        "Tauri signature is valid for {file_name} (key, file name and trusted comment match)."
    ))
}

fn check_trusted_comment(
    trusted_comment: &str,
    file_name: &str,
    expected_version: &str,
) -> Result<(), String> {
    let signed_file = single_field(trusted_comment, "file:")?;
    if signed_file != file_name {
        return Err(format!("signature is for {signed_file}, not {file_name}"));
    }
    let signed_version = single_field(trusted_comment, "version:")?;
    if signed_version != expected_version {
        return Err(format!(
            "signature version {signed_version} does not match expected {expected_version}"
        ));
    }
    Ok(())
}

fn next_arg(args: &mut impl Iterator<Item = String>, name: &str) -> Result<String, String> {
    args.next()
        .ok_or_else(|| format!("missing value for {name}"))
}

fn parse_public_key(text: &str) -> Result<PublicKey, String> {
    let key_line = text
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty() && !line.starts_with("untrusted comment:"))
        .ok_or("public key has no key line")?;
    PublicKey::from_base64(key_line)
        .map_err(|error| format!("could not parse Tauri public key: {error}"))
}

fn decode_base64_text(raw: &str, label: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(trimmed)
        .map_err(|error| format!("invalid base64 in {label}: {error}"))?;
    String::from_utf8(bytes).map_err(|error| format!("{label} is not UTF-8: {error}"))
}

fn single_field<'a>(trusted_comment: &'a str, prefix: &str) -> Result<&'a str, String> {
    let mut values = trusted_comment
        .split('\t')
        .filter_map(|field| field.strip_prefix(prefix));
    let value = values
        .next()
        .ok_or_else(|| format!("trusted comment has no {prefix} field"))?;
    if values.next().is_some() {
        return Err(format!("trusted comment has more than one {prefix} field"));
    }
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    const VALID: &str = "timestamp:1\tfile:Cove-1.0.20-setup.exe\tversion:1.0.20";

    #[test]
    fn trusted_comment_accepts_matching_file_and_version() {
        assert!(check_trusted_comment(VALID, "Cove-1.0.20-setup.exe", "1.0.20").is_ok());
    }

    #[test]
    fn trusted_comment_rejects_renamed_file() {
        let error = check_trusted_comment(VALID, "renamed-setup.exe", "1.0.20").unwrap_err();
        assert!(error.contains("signature is for Cove-1.0.20-setup.exe"));
    }

    #[test]
    fn trusted_comment_rejects_wrong_version() {
        let error = check_trusted_comment(VALID, "Cove-1.0.20-setup.exe", "1.0.21").unwrap_err();
        assert!(error.contains("does not match expected 1.0.21"));
    }

    #[test]
    fn trusted_comment_rejects_missing_and_duplicate_fields() {
        let missing = "timestamp:1\tfile:Cove-1.0.20-setup.exe";
        assert!(
            check_trusted_comment(missing, "Cove-1.0.20-setup.exe", "1.0.20")
                .unwrap_err()
                .contains("no version: field")
        );
        let duplicate = "file:a\texe\tfile:Cove-1.0.20-setup.exe\tversion:1.0.20\tversion:1.0.20";
        assert!(
            check_trusted_comment(duplicate, "Cove-1.0.20-setup.exe", "1.0.20")
                .unwrap_err()
                .contains("more than one file: field")
        );
        let duplicate_version = "file:Cove-1.0.20-setup.exe\tversion:1.0.20\tversion:1.0.20";
        assert!(
            check_trusted_comment(duplicate_version, "Cove-1.0.20-setup.exe", "1.0.20")
                .unwrap_err()
                .contains("more than one version: field")
        );
    }

    #[test]
    fn parsing_errors_are_clear() {
        assert!(decode_base64_text("not base64!!", "public key")
            .unwrap_err()
            .contains("invalid base64 in public key"));
        assert!(parse_public_key("untrusted comment: no key line")
            .unwrap_err()
            .contains("no key line"));
        assert!(parse_public_key("untrusted comment: x\nnot-a-key")
            .unwrap_err()
            .contains("could not parse Tauri public key"));
    }
}
