//! Scoped macOS Keychain secret store for HarborTerm SSH profiles.
//!
//! Security invariants (per SECURITY.md & AGENTS.md Rule #6):
//! - Service name is strictly fixed to `"org.harborterm.desktop"`.
//! - Account key is cryptographically bound to the full backend auth identity:
//!   `profile:<validated_id>:<sha256_16(host|port|username|auth_method|key_path|jump_profile_id)>`.
//!   Any change to target host, port, username, auth_method, key_path, or jump_profile_id
//!   yields a distinct Keychain slot so old secrets can NEVER be sent to a modified identity,
//!   even if Keychain deletion fails or an import overwrites a profile.
//! - Secrets are passed via `/usr/bin/security -i` stdin as hex (`-X`),
//!   NEVER on command-line arguments (invisible to `ps`).
//! - Automated tests NEVER touch the real macOS Keychain.

use crate::storage::{AuthMethodKind, SshProfile};
use sha2::{Digest, Sha256};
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
    Ok(trimmed.to_string())
}

/// Deterministic SHA-256 fingerprint of a profile's complete authentication identity.
pub fn auth_identity_fingerprint(profile: &SshProfile) -> String {
    let auth_tag = match profile.auth_method {
        AuthMethodKind::Password => "password",
        AuthMethodKind::KeyFile => "key_file",
        AuthMethodKind::Agent => "agent",
    };
    let mut hasher = Sha256::new();
    hasher.update(profile.host.trim().to_ascii_lowercase().as_bytes());
    hasher.update([0]);
    hasher.update(profile.port.to_le_bytes());
    hasher.update([0]);
    hasher.update(profile.username.as_bytes());
    hasher.update([0]);
    hasher.update(auth_tag.as_bytes());
    hasher.update([0]);
    hasher.update(profile.key_path.as_deref().unwrap_or("").as_bytes());
    hasher.update([0]);
    hasher.update(profile.jump_profile_id.as_deref().unwrap_or("").as_bytes());
    let digest = hasher.finalize();
    digest[..8].iter().map(|b| format!("{b:02x}")).collect()
}

/// Full identity-bound Keychain account name.
pub fn profile_secret_account(profile: &SshProfile) -> Result<String, String> {
    let id = validate_profile_id(&profile.id)?;
    let fp = auth_identity_fingerprint(profile);
    Ok(format!("profile:{id}:{fp}"))
}

fn encode_hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Strip only the single trailing newline appended by `/usr/bin/security -w`,
/// preserving any intentional trailing CR/LF characters inside the secret itself.
fn strip_security_cli_newline(raw: &str) -> String {
    raw.strip_suffix('\n').unwrap_or(raw).to_string()
}

/// Save or update a profile's password/passphrase in macOS Keychain bound to its full identity.
pub fn save_profile_secret(profile: &SshProfile, secret: &str) -> Result<(), String> {
    let account = profile_secret_account(profile)?;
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

/// Load a profile's password/passphrase from macOS Keychain strictly matching its full identity.
pub fn load_profile_secret(profile: &SshProfile) -> Result<Option<String>, String> {
    let account = profile_secret_account(profile)?;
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
        return Ok(Some(strip_security_cli_newline(&raw)));
    }

    let stderr = String::from_utf8_lossy(&out.stderr);
    if out.status.code() == Some(44) || stderr.contains("could not be found") {
        return Ok(None);
    }
    Err(format!("keychain lookup failed: {}", stderr.trim()))
}

/// Check whether a secret exists in macOS Keychain for this profile's exact identity.
pub fn has_profile_secret(profile: &SshProfile) -> bool {
    let Ok(account) = profile_secret_account(profile) else {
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

fn delete_account(account: &str) -> Result<(), String> {
    let out = Command::new("/usr/bin/security")
        .args([
            "delete-generic-password",
            "-s",
            KEYCHAIN_SERVICE,
            "-a",
            account,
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

/// Delete a profile's saved secret (both current identity-bound slot and legacy slot).
pub fn delete_profile_secret(profile: &SshProfile) -> Result<(), String> {
    let account = profile_secret_account(profile)?;
    delete_account(&account)?;
    let id = validate_profile_id(&profile.id)?;
    let _ = delete_account(&format!("profile:{id}"));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_profile() -> SshProfile {
        SshProfile {
            id: "prof-1".into(),
            name: "Prod".into(),
            group_name: "Default".into(),
            host: "10.0.0.10".into(),
            port: 22,
            username: "ops".into(),
            auth_method: AuthMethodKind::KeyFile,
            key_path: Some("/keys/id_ed25519".into()),
            favorite: false,
            jump_profile_id: None,
            forward_x11: false,
        }
    }

    #[test]
    fn profile_id_validation_rejects_injection_and_spaces() {
        assert_eq!(validate_profile_id("prof-1700_abc.1").unwrap(), "prof-1700_abc.1");
        assert!(validate_profile_id("").is_err());
        assert!(validate_profile_id("bad id").is_err());
        assert!(validate_profile_id("bad;rm -rf").is_err());
        assert!(validate_profile_id("../escape").is_err());
    }

    #[test]
    fn identity_binding_changes_slot_on_any_auth_or_target_field_mutation() {
        let base = sample_profile();
        let base_acct = profile_secret_account(&base).unwrap();

        let mut host_changed = base.clone();
        host_changed.host = "10.0.0.99".into();
        assert_ne!(profile_secret_account(&host_changed).unwrap(), base_acct);

        let mut auth_changed = base.clone();
        auth_changed.auth_method = AuthMethodKind::Password;
        assert_ne!(profile_secret_account(&auth_changed).unwrap(), base_acct);

        let mut key_changed = base.clone();
        key_changed.key_path = Some("/keys/other_key".into());
        assert_ne!(profile_secret_account(&key_changed).unwrap(), base_acct);

        let mut jump_changed = base.clone();
        jump_changed.jump_profile_id = Some("bastion-1".into());
        assert_ne!(profile_secret_account(&jump_changed).unwrap(), base_acct);

        // Non-security metadata (display name, group, favorite) keeps the same slot
        let mut cosmetic = base.clone();
        cosmetic.name = "Renamed".into();
        cosmetic.favorite = true;
        assert_eq!(profile_secret_account(&cosmetic).unwrap(), base_acct);
    }

    #[test]
    fn strip_single_cli_newline_preserves_secret_trailing_whitespace() {
        assert_eq!(strip_security_cli_newline("secret\n"), "secret");
        assert_eq!(strip_security_cli_newline("secret\r\n"), "secret\r");
        assert_eq!(strip_security_cli_newline("secret\n\n"), "secret\n");
    }

    #[test]
    fn hex_encoding_preserves_special_characters() {
        assert_eq!(encode_hex(b"p@ss \"'\n"), "704073732022270a");
    }
}
