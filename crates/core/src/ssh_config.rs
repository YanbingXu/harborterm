//! Strict allowlist ~/.ssh/config importer (per SECURITY.md §4 & acceptance B24).
//!
//! NEVER invokes `ssh -G` or any shell. NEVER executes Match exec, ProxyCommand,
//! LocalCommand, KnownHostsCommand, Include, RemoteCommand, or port forwards.

use crate::storage::{AuthMethodKind, SshProfile};
use serde::Serialize;
use std::path::Path;

#[derive(Debug, Clone, Serialize)]
pub struct SshConfigImportReport {
    pub imported: Vec<SshProfile>,
    pub skipped_directives: Vec<String>,
    pub warnings: Vec<String>,
}

const FORBIDDEN_OR_UNSUPPORTED: &[&str] = &[
    "match",
    "proxycommand",
    "localcommand",
    "knownhostscommand",
    "include",
    "remotecommand",
    "identityagent",
    "pkcs11provider",
    "securitykeyprovider",
    "localforward",
    "remoteforward",
    "dynamicforward",
    "forwardagent",
    "forwardx11",
    "forwardx11trusted",
];

fn expand_tilde(raw: &str, home: Option<&str>) -> String {
    if let Some(rest) = raw.strip_prefix("~/") {
        if let Some(h) = home {
            return format!("{h}/{rest}");
        }
    }
    raw.to_string()
}

/// Pure, side-effect-free allowlist parser for OpenSSH config text.
pub fn parse_ssh_config(content: &str, home_dir: Option<&str>) -> SshConfigImportReport {
    let mut imported: Vec<SshProfile> = Vec::new();
    let mut skipped_directives: Vec<String> = Vec::new();
    let mut warnings: Vec<String> = Vec::new();

    struct PendingHost {
        alias: String,
        hostname: Option<String>,
        user: Option<String>,
        port: u16,
        identity_file: Option<String>,
        proxy_jump: Option<String>,
    }

    let mut current_hosts: Vec<PendingHost> = Vec::new();
    let mut in_ignored_block = false;

    let flush = |hosts: &mut Vec<PendingHost>, out: &mut Vec<SshProfile>| {
        for h in hosts.drain(..) {
            let host_addr = h.hostname.unwrap_or_else(|| h.alias.clone());
            let username = h
                .user
                .or_else(|| std::env::var("USER").ok())
                .unwrap_or_else(|| "root".to_string());
            let auth_method = if h.identity_file.is_some() {
                AuthMethodKind::KeyFile
            } else {
                AuthMethodKind::Agent
            };
            let id = alias_to_profile_id(&h.alias);
            out.push(SshProfile {
                id,
                name: h.alias,
                group_name: "Imported (~/.ssh/config)".to_string(),
                host: host_addr,
                port: h.port,
                username,
                auth_method,
                key_path: h.identity_file,
                favorite: false,
                jump_profile_id: h.proxy_jump.map(|j| alias_to_profile_id(&j)),
                forward_x11: false,
            });
        }
    };

    for (line_no, raw_line) in content.lines().enumerate() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        // Strip inline comment only when preceded by whitespace
        let line = trimmed.split(" #").next().unwrap_or(trimmed).trim();
        let mut parts = line.splitn(2, |c: char| c.is_whitespace() || c == '=');
        let key_raw = parts.next().unwrap_or("").trim();
        let val_raw = parts.next().unwrap_or("").trim().trim_start_matches('=').trim();
        let key = key_raw.to_ascii_lowercase();

        if key == "match" {
            flush(&mut current_hosts, &mut imported);
            in_ignored_block = true;
            skipped_directives.push(format!("line {}: Match (blocked by security policy)", line_no + 1));
            continue;
        }

        if key == "host" {
            flush(&mut current_hosts, &mut imported);
            in_ignored_block = false;
            for token in val_raw.split_whitespace() {
                if token.contains('*') || token.contains('?') || token.starts_with('!') {
                    warnings.push(format!("line {}: skipped wildcard/negated Host '{}'", line_no + 1, token));
                    continue;
                }
                current_hosts.push(PendingHost {
                    alias: token.to_string(),
                    hostname: None,
                    user: None,
                    port: 22,
                    identity_file: None,
                    proxy_jump: None,
                });
            }
            continue;
        }

        if in_ignored_block {
            continue;
        }

        if FORBIDDEN_OR_UNSUPPORTED.contains(&key.as_str()) {
            skipped_directives.push(format!("line {}: {} (ignored/blocked)", line_no + 1, key_raw));
            continue;
        }

        if current_hosts.is_empty() {
            continue;
        }

        match key.as_str() {
            "hostname" => {
                for h in &mut current_hosts {
                    if h.hostname.is_none() {
                        h.hostname = Some(val_raw.to_string());
                    }
                }
            }
            "user" => {
                for h in &mut current_hosts {
                    if h.user.is_none() {
                        h.user = Some(val_raw.to_string());
                    }
                }
            }
            "port" => {
                if let Ok(p) = val_raw.parse::<u16>() {
                    if p > 0 {
                        for h in &mut current_hosts {
                            h.port = p;
                        }
                    }
                }
            }
            "identityfile" => {
                let unquoted = val_raw.trim_matches('"').trim_matches('\'');
                let expanded = expand_tilde(unquoted, home_dir);
                for h in &mut current_hosts {
                    if h.identity_file.is_none() {
                        h.identity_file = Some(expanded.clone());
                    }
                }
            }
            "proxyjump" => {
                if val_raw.contains(',') {
                    warnings.push(format!(
                        "line {}: multi-hop ProxyJump '{}' skipped (V1 supports single-hop only)",
                        line_no + 1,
                        val_raw
                    ));
                } else if !val_raw.is_empty() && !val_raw.eq_ignore_ascii_case("none") {
                    for h in &mut current_hosts {
                        if h.proxy_jump.is_none() {
                            h.proxy_jump = Some(val_raw.to_string());
                        }
                    }
                }
            }
            "identitiesonly" | "serveraliveinterval" | "serveralivecountmax" => {
                // Recognized safe directive; defaults applied by HarborTerm
            }
            _ => {
                skipped_directives.push(format!("line {}: {} (unknown)", line_no + 1, key_raw));
            }
        }
    }

    flush(&mut current_hosts, &mut imported);
    SshConfigImportReport {
        imported,
        skipped_directives,
        warnings,
    }
}

pub fn parse_ssh_config_file(path: &Path, home_dir: Option<&str>) -> Result<SshConfigImportReport, String> {
    let content = std::fs::read_to_string(path)
        .map_err(|e| format!("failed to read {}: {e}", path.display()))?;
    Ok(parse_ssh_config(&content, home_dir))
}

fn alias_to_profile_id(alias: &str) -> String {
    // H11: Append a deterministic FNV-1a 64-bit hash of the exact alias so
    // distinct aliases like `lab.a` and `lab_a` never collide on the same ID
    // while remaining idempotent across repeated imports and ProxyJump links.
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for b in alias.as_bytes() {
        hash ^= u64::from(*b);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    let slug: String = alias
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    format!("sshcfg-{slug}-{hash:08x}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn b24_allowlist_blocks_exec_and_forwards_while_importing_safe_hosts() {
        let malicious_cfg = r#"
Include ~/.ssh/other_config

Match exec "touch /tmp/SHOULD_NEVER_EXECUTE"
  User pwned

Host *
  ForwardAgent yes
  ServerAliveInterval 30

Host bastion
  HostName 10.0.0.1
  User ops
  Port 2222
  IdentityFile ~/.ssh/id_bastion
  LocalCommand rm -rf /nonexistent

Host prod-db
  HostName 10.0.1.50
  User dbadmin
  ProxyJump bastion
  ProxyCommand nc %h %p
  LocalForward 5432 localhost:5432
"#;
        let report = parse_ssh_config(malicious_cfg, Some("/Users/tester"));
        assert_eq!(report.imported.len(), 2);

        let bastion = &report.imported[0];
        assert_eq!(bastion.name, "bastion");
        assert_eq!(bastion.host, "10.0.0.1");
        assert_eq!(bastion.port, 2222);
        assert_eq!(bastion.username, "ops");
        assert_eq!(bastion.key_path.as_deref(), Some("/Users/tester/.ssh/id_bastion"));

        let db = &report.imported[1];
        assert_eq!(db.name, "prod-db");
        assert_eq!(db.host, "10.0.1.50");
        assert_eq!(db.jump_profile_id.as_deref(), Some(bastion.id.as_str()));

        // Verify dangerous directives were explicitly reported as skipped/blocked
        let joined = report.skipped_directives.join("\n");
        assert!(joined.contains("Include"));
        assert!(joined.contains("Match"));
        assert!(joined.contains("LocalCommand"));
        assert!(joined.contains("ProxyCommand"));
        assert!(joined.contains("LocalForward"));
    }

    #[test]
    fn h11_distinct_aliases_with_punctuation_never_collide() {
        let cfg = r#"
Host lab.a
  HostName 10.1.1.1
  User alice

Host lab_a
  HostName 10.1.1.2
  User bob
  ProxyJump lab.a
"#;
        let report = parse_ssh_config(cfg, Some("/Users/tester"));
        assert_eq!(report.imported.len(), 2);
        let a = &report.imported[0];
        let b = &report.imported[1];
        assert_ne!(a.id, b.id, "lab.a and lab_a must not collide on profile id");
        assert_eq!(b.jump_profile_id.as_deref(), Some(a.id.as_str()));
    }
}
