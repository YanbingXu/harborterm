//! Scoped macOS Keychain secret store for HarborTerm SSH profiles.
//!
//! Security invariants (per SECURITY.md & AGENTS.md Rule #6):
//! - Service name is strictly fixed to `"org.harborterm.desktop"`.
//! - Account key is strictly scoped to `"profile:<validated_profile_id>"`.
//! - Never accepts arbitrary service/account names from frontend IPC.
//! - Secrets are passed via `/usr/bin/security -i` stdin as hex (`-X`),
//!   NEVER on command-line arguments (invisible to `ps`).
//! - Automated tests NEVER touch the real macOS Keychain.

use std::io::Write;
use std::process::{Command, Stdio};

const KEYCHAIN_SERVICE: &str = "org.harborterm.desktop";

pub fn validate_profile_id(profile_id: &str) -> Result<String, String> {
    let trimmed = profile_id.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return Err("invalid profile_id length".into());
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
    {
        return Err("profile_id contains disallowed characters".into());
    }
    Ok(format!("profile:{trimmed}"))
}

fn encode_hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Save or update a profile's password/passphrase in macOS Keychain.
pub fn save_profile_secret(profile_id: &str, secret: &str) -> Result<(), String> {
    let account = validate_profile_id(profile_id)?;
    let hex_secret = encode_hex(secret.as_bytes());
    let mut child = Command::new("/usr/bin/security")
        .arg("-i")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("failed to launch /usr/bin/security: {e}"))?;

    if let Some(mut stdin) = child.stdin.take() {
        let cmd_line = format!(
            "add-generic-password -U -s {KEYCHAIN_SERVICE} -a {account} -X {hex_secret}\n"
        );
        stdin
            .write_all(cmd_line.as_bytes())
            .map_err(|e| format!("failed to write to security stdin: {e}"))?;
    }

    let out = child
        .wait_with_output()
        .map_err(|e| format!("security wait failed: {e}"))?;
    if !out.status.success() {
        return Err(format!(
            "keychain save failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    Ok(())
}

/// Load a profile's password/passphrase from macOS Keychain if present.
pub fn load_profile_secret(profile_id: &str) -> Result<Option<String>, String> {
    let account = validate_profile_id(profile_id)?;
    let out = Command::new("/usr/bin/security")
        .args([
            "find-generic-password",
            "-s",
            KEYCHAIN_SERVICE,
            "-a",
            &account,
            "-w",
        ])
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("failed to launch /usr/bin/security: {e}"))?;

    if out.status.success() {
        let raw = String::from_utf8(out.stdout)
            .map_err(|_| "keychain secret is not valid UTF-8".to_string())?;
        let trimmed = raw.trim_end_matches(['\r', '\n']).to_string();
        return Ok(Some(trimmed));
    }

    let stderr = String::from_utf8_lossy(&out.stderr);
    // Exit code 44 = errSecItemNotFound on macOS security CLI
    if out.status.code() == Some(44) || stderr.contains("could not be found") {
        return Ok(None);
    }
    Err(format!("keychain lookup failed: {}", stderr.trim()))
}

/// Check whether a secret exists in macOS Keychain for this profile (without returning it).
pub fn has_profile_secret(profile_id: &str) -> bool {
    let Ok(account) = validate_profile_id(profile_id) else {
        return false;
    };
    Command::new("/usr/bin/security")
        .args(["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", &account])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

/// Delete a profile's saved secret from macOS Keychain (idempotent if absent).
pub fn delete_profile_secret(profile_id: &str) -> Result<(), String> {
    let account = validate_profile_id(profile_id)?;
    let out = Command::new("/usr/bin/security")
        .args([
            "delete-generic-password",
            "-s",
            KEYCHAIN_SERVICE,
            "-a",
            &account,
        ])
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("failed to launch /usr/bin/security: {e}"))?;

    if out.status.success() || out.status.code() == Some(44) {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&out.stderr);
    if stderr.contains("could not be found") {
        return Ok(());
    }
    Err(format!("keychain delete failed: {}", stderr.trim()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn profile_id_validation_rejects_injection_and_spaces() {
        assert_eq!(
            validate_profile_id("prof-1700_abc.1").unwrap(),
            "profile:prof-1700_abc.1"
        );
        assert!(validate_profile_id("").is_err());
        assert!(validate_profile_id("bad id").is_err());
        assert!(validate_profile_id("bad;rm -rf").is_err());
        assert!(validate_profile_id("../escape").is_err());
    }

    #[test]
    fn hex_encoding_preserves_special_characters() {
        assert_eq!(encode_hex(b"p@ss \"'\n"), "704073732022270a");
    }
}
