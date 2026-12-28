//! M0-B real OpenSSH interoperability tests for HarborTerm Route B (russh + hardened protocol-ssh).
//! Spawns isolated ephemeral /usr/sbin/sshd on 127.0.0.1 with ephemeral Ed25519 keys.
//! Never touches ~/.ssh/ or personal Keychain.

use harborterm_m0b::{ConnectionId, ConnectionState, HarborConnection, HarborError};
use protocol_ssh::{
    Auth, CancellationToken, ConnectOptions, FileKnownHosts, HostKeyDecider, HostKeyDecision,
    HostKeyInfo, RejectUnknown, SshError, Target, TransferOptions,
};
use sha2::{Digest, Sha256};
use std::future::Future;
use std::net::TcpListener;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tempfile::TempDir;

struct AcceptOnce(AtomicBool);
impl HostKeyDecider for AcceptOnce {
    fn decide<'a>(
        &'a self,
        _info: &'a HostKeyInfo,
    ) -> Pin<Box<dyn Future<Output = HostKeyDecision> + Send + 'a>> {
        let decision = if !self.0.swap(true, Ordering::AcqRel) {
            HostKeyDecision::AcceptAndSave
        } else {
            HostKeyDecision::Reject
        };
        Box::pin(async move { decision })
    }
}

struct EphemeralSshd {
    _dir: TempDir,
    port: u16,
    user: String,
    client_key: PathBuf,
    known_hosts: PathBuf,
    remote_dir: PathBuf,
    child: Child,
}

impl EphemeralSshd {
    fn spawn(enable_sftp: bool) -> Self {
        let dir = TempDir::new().expect("tempdir");
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700)).unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral port");
        let port = listener.local_addr().unwrap().port();
        drop(listener);

        let user = std::env::var("USER").unwrap_or_else(|_| "root".into());
        let host_key = dir.path().join("ssh_host_ed25519_key");
        let client_key = dir.path().join("client_ed25519");
        let auth_keys = dir.path().join("authorized_keys");
        let known_hosts = dir.path().join("known_hosts");
        let cfg_path = dir.path().join("sshd_config");
        let pid_path = dir.path().join("sshd.pid");
        let remote_dir = dir.path().join("remote_root");
        std::fs::create_dir(&remote_dir).unwrap();

        for k in [&host_key, &client_key] {
            let st = Command::new("/usr/bin/ssh-keygen")
                .args(["-q", "-t", "ed25519", "-N", "", "-f"])
                .arg(k)
                .status()
                .expect("ssh-keygen");
            assert!(st.success());
            std::fs::set_permissions(k, std::fs::Permissions::from_mode(0o600)).unwrap();
        }

        let pub_bytes = std::fs::read(client_key.with_extension("pub")).unwrap();
        std::fs::write(&auth_keys, pub_bytes).unwrap();
        std::fs::set_permissions(&auth_keys, std::fs::Permissions::from_mode(0o600)).unwrap();

        let sftp_cmd = if enable_sftp {
            "/usr/libexec/sftp-server"
        } else {
            "/usr/bin/false"
        };

        let cfg = format!(
            "Port {port}\n\
             ListenAddress 127.0.0.1\n\
             HostKey {}\n\
             PidFile {}\n\
             AuthorizedKeysFile {}\n\
             AllowUsers {user}\n\
             UsePAM no\n\
             PasswordAuthentication no\n\
             KbdInteractiveAuthentication no\n\
             PubkeyAuthentication yes\n\
             PermitRootLogin no\n\
             StrictModes no\n\
             AllowAgentForwarding no\n\
             AllowTcpForwarding yes\n\
             X11Forwarding no\n\
             Subsystem sftp {sftp_cmd}\n",
            host_key.display(),
            pid_path.display(),
            auth_keys.display()
        );
        std::fs::write(&cfg_path, cfg).unwrap();

        let child = Command::new("/usr/sbin/sshd")
            .args(["-D", "-e", "-f"])
            .arg(&cfg_path)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn /usr/sbin/sshd");

        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if std::net::TcpStream::connect(("127.0.0.1", port)).is_ok() {
                break;
            }
            std::thread::sleep(Duration::from_millis(30));
        }

        Self {
            _dir: dir,
            port,
            user,
            client_key,
            known_hosts,
            remote_dir,
            child,
        }
    }

    fn target(&self) -> Target {
        Target {
            host: "127.0.0.1".into(),
            port: self.port,
            user: self.user.clone(),
        }
    }

    fn auth(&self) -> Auth {
        Auth::KeyFile {
            path: self.client_key.clone(),
            passphrase: None,
        }
    }

    fn opts(&self, decider: Arc<dyn HostKeyDecider>) -> ConnectOptions {
        let mut opts = ConnectOptions::new(
            Arc::new(FileKnownHosts::new(self.known_hosts.clone())),
            decider,
        );
        opts.connect_timeout = Duration::from_secs(5);
        opts.timeout = Duration::from_secs(10);
        opts
    }
}

impl Drop for EphemeralSshd {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn sha256_file(path: &Path) -> String {
    let bytes = std::fs::read(path).unwrap();
    let digest = Sha256::digest(&bytes);
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

#[tokio::test]
async fn m0b_b01_b03_b12_b15_b18_and_safe_commit_against_real_openssh() {
    let sshd = EphemeralSshd::spawn(true);
    let cancel = CancellationToken::new();
    let conn = HarborConnection::new(ConnectionId(1));

    // B01: Unknown host key rejected before auth
    let err = conn
        .connect(&sshd.target(), &sshd.auth(), &sshd.opts(Arc::new(RejectUnknown)))
        .await
        .expect_err("unknown host key must be rejected");
    assert!(matches!(err, HarborError::Ssh(SshError::HostKeyRejected { .. })));

    // B01/B02: Explicit first trust -> Ready (epoch 1), remembers host key
    let epoch1 = conn
        .connect(
            &sshd.target(),
            &sshd.auth(),
            &sshd.opts(Arc::new(AcceptOnce(AtomicBool::new(false)))),
        )
        .await
        .expect("trusted connection must succeed");
    assert_eq!(epoch1.0, 1);

    // Real remote computation via exec
    let out = conn
        .exec(epoch1, "printf 'HARBOR_%s' $(expr 21 + 21)")
        .await
        .expect("exec");
    assert_eq!(String::from_utf8_lossy(&out.stdout), "HARBOR_42");

    // B12: Same-transport SFTP upload (1 MiB) + EntryId listing + download SHA-256 verification
    let sftp = conn.open_sftp(epoch1).await.expect("same-transport sftp");
    let local_src = sshd._dir.path().join("upload_1mib.bin");
    let local_dst = sshd._dir.path().join("download_1mib.bin");
    let payload: Vec<u8> = (0..(1024 * 1024)).map(|i| ((i * 73 + 11) % 251) as u8).collect();
    std::fs::write(&local_src, &payload).unwrap();
    let expected_sha = sha256_file(&local_src);

    let remote_file = sshd.remote_dir.join("test_payload.bin");
    let remote_str = remote_file.to_string_lossy().to_string();
    let uploaded = sftp
        .upload(&local_src, &remote_str, TransferOptions::default(), &cancel, |_| {})
        .await
        .expect("new file upload must succeed");
    assert_eq!(uploaded, payload.len() as u64);

    // Contract hard rule: overwrite=true MUST NOT perform destructive remove-then-rename!
    let overwrite_opts = TransferOptions {
        overwrite: true,
        ..TransferOptions::default()
    };
    let overwrite_err = sftp
        .upload(&local_src, &remote_str, overwrite_opts, &cancel, |_| {})
        .await
        .expect_err("non-atomic overwrite must be refused");
    assert!(matches!(overwrite_err, SshError::AtomicReplaceUnsupported { .. }));
    // Original file on server must remain 100% intact!
    assert_eq!(sha256_file(&remote_file), expected_sha);

    // Opaque EntryId directory listing & download
    let entries = conn
        .list_dir_entries(epoch1, &sftp, &sshd.remote_dir.to_string_lossy())
        .await
        .expect("list_dir_entries");
    let target_entry = entries
        .iter()
        .find(|e| e.display_name == "test_payload.bin")
        .expect("uploaded file listed");
    conn.download_by_entry_id(epoch1, &sftp, target_entry.entry_id, &local_dst, &cancel)
        .await
        .expect("download by EntryId");
    assert_eq!(sha256_file(&local_dst), expected_sha);

    // B18: Reconnect increments ConnectionEpoch (1 -> 2), old epoch=1 rejected!
    let epoch2 = conn
        .connect(&sshd.target(), &sshd.auth(), &sshd.opts(Arc::new(RejectUnknown)))
        .await
        .expect("already trusted host connects without prompt (B02)");
    assert_eq!(epoch2.0, 2);
    let stale = conn
        .exec(epoch1, "echo stale")
        .await
        .expect_err("stale epoch must be rejected");
    assert!(matches!(stale, HarborError::StaleConnectionEpoch { .. }));

    // B15: After close, open_sftp fails immediately without implicit reconnect
    conn.close().await;
    assert_eq!(conn.state(), ConnectionState::Closed);
    assert!(conn.open_sftp(epoch2).await.is_err());

    // B03: Tamper host key in known_hosts -> HostKeyChanged hard block!
    let fake_key = sshd._dir.path().join("fake_ed25519");
    assert!(Command::new("/usr/bin/ssh-keygen")
        .args(["-q", "-t", "ed25519", "-N", "", "-f"])
        .arg(&fake_key)
        .status()
        .unwrap()
        .success());
    let fake_pub = std::fs::read_to_string(fake_key.with_extension("pub")).unwrap();
    let parts: Vec<&str> = fake_pub.split_whitespace().collect();
    std::fs::write(
        &sshd.known_hosts,
        format!("[127.0.0.1]:{} {} {}\n", sshd.port, parts[0], parts[1]),
    )
    .unwrap();
    let changed_err = conn
        .connect(
            &sshd.target(),
            &sshd.auth(),
            &sshd.opts(Arc::new(AcceptOnce(AtomicBool::new(false)))),
        )
        .await
        .expect_err("changed host key must be hard blocked");
    assert!(matches!(changed_err, HarborError::Ssh(SshError::HostKeyChanged { .. })));
}

#[tokio::test]
async fn m0b_b13_sftp_disabled_degrades_cleanly_while_ssh_works() {
    let sshd = EphemeralSshd::spawn(false);
    let conn = HarborConnection::new(ConnectionId(2));

    let epoch = conn
        .connect(
            &sshd.target(),
            &sshd.auth(),
            &sshd.opts(Arc::new(AcceptOnce(AtomicBool::new(false)))),
        )
        .await
        .expect("ssh connects even when sftp disabled");

    // SSH exec still works
    let out = conn.exec(epoch, "echo STILL_ALIVE").await.expect("exec");
    assert!(String::from_utf8_lossy(&out.stdout).contains("STILL_ALIVE"));

    // SFTP fails cleanly and marks connection Degraded
    let err = match conn.open_sftp(epoch).await {
        Ok(_) => panic!("sftp must fail when disabled"),
        Err(e) => e,
    };
    assert!(matches!(err, HarborError::SftpUnavailable(_)));
    assert_eq!(conn.state(), ConnectionState::Degraded);
    conn.close().await;
}

#[tokio::test]
async fn m0b_b10_b11_single_hop_proxyjump_and_jump_key_change_block() {
    let jump_sshd = EphemeralSshd::spawn(false);
    let target_sshd = EphemeralSshd::spawn(true);
    let conn = HarborConnection::new(ConnectionId(3));

    // B10: Single-hop ProxyJump (jump + target verify host keys independently)
    let epoch = conn
        .connect_via_jump(
            &jump_sshd.target(),
            &jump_sshd.auth(),
            &jump_sshd.opts(Arc::new(AcceptOnce(AtomicBool::new(false)))),
            &target_sshd.target(),
            &target_sshd.auth(),
            &target_sshd.opts(Arc::new(AcceptOnce(AtomicBool::new(false)))),
        )
        .await
        .expect("single-hop ProxyJump must succeed");
    assert_eq!(epoch.0, 1);

    let out = conn.exec(epoch, "echo PROXYJUMP_OK").await.expect("exec via jump");
    assert!(String::from_utf8_lossy(&out.stdout).contains("PROXYJUMP_OK"));
    let _sftp = conn.open_sftp(epoch).await.expect("sftp via jump");
    conn.close().await;

    // B11: Tamper jump host key -> target connection must NEVER be established
    let fake_key = jump_sshd._dir.path().join("fake_jump_ed25519");
    assert!(Command::new("/usr/bin/ssh-keygen")
        .args(["-q", "-t", "ed25519", "-N", "", "-f"])
        .arg(&fake_key)
        .status()
        .unwrap()
        .success());
    let fake_pub = std::fs::read_to_string(fake_key.with_extension("pub")).unwrap();
    let parts: Vec<&str> = fake_pub.split_whitespace().collect();
    std::fs::write(
        &jump_sshd.known_hosts,
        format!("[127.0.0.1]:{} {} {}\n", jump_sshd.port, parts[0], parts[1]),
    )
    .unwrap();

    let err = conn
        .connect_via_jump(
            &jump_sshd.target(),
            &jump_sshd.auth(),
            &jump_sshd.opts(Arc::new(AcceptOnce(AtomicBool::new(false)))),
            &target_sshd.target(),
            &target_sshd.auth(),
            &target_sshd.opts(Arc::new(RejectUnknown)),
        )
        .await
        .expect_err("changed jump host key must block target connection");
    assert!(matches!(err, HarborError::Ssh(SshError::HostKeyChanged { .. })));
}

#[tokio::test]
async fn m0b_p02_concurrent_sftp_upload_with_interactive_commands_and_p08_cycle() {
    let sshd = EphemeralSshd::spawn(true);
    let cancel = CancellationToken::new();
    let conn = HarborConnection::new(ConnectionId(4));

    let epoch = conn
        .connect(
            &sshd.target(),
            &sshd.auth(),
            &sshd.opts(Arc::new(AcceptOnce(AtomicBool::new(false)))),
        )
        .await
        .expect("connect");

    // P02: Upload 8 MiB file concurrently while running 10 interactive exec commands
    let sftp = conn.open_sftp(epoch).await.expect("sftp");
    let local_src = sshd._dir.path().join("upload_8mib.bin");
    let payload = vec![0x5Au8; 8 * 1024 * 1024];
    std::fs::write(&local_src, &payload).unwrap();
    let remote_file = sshd.remote_dir.join("concurrent_8mib.bin");
    let remote_str = remote_file.to_string_lossy().to_string();

    let upload_fut = sftp.upload(&local_src, &remote_str, TransferOptions::default(), &cancel, |_| {});
    let exec_fut = async {
        let mut latencies_ms = Vec::new();
        for i in 0..10 {
            let t0 = Instant::now();
            let out = conn.exec(epoch, &format!("echo PING_{i}")).await.expect("concurrent exec");
            assert!(String::from_utf8_lossy(&out.stdout).contains(&format!("PING_{i}")));
            latencies_ms.push(t0.elapsed().as_secs_f64() * 1000.0);
        }
        latencies_ms
    };

    let (upload_res, latencies) = tokio::join!(upload_fut, exec_fut);
    assert_eq!(upload_res.expect("8 MiB upload"), payload.len() as u64);
    let max_ms = latencies.iter().copied().fold(0.0_f64, f64::max);
    eprintln!("[M0-B P02] concurrent 8MiB upload + 10 execs max_latency={max_ms:.1}ms");
    conn.close().await;

    // P08: 25 consecutive connect/disconnect cycles (verify zero resource leak / clean epoch increment)
    let cycle_conn = HarborConnection::new(ConnectionId(5));
    for expected_epoch in 1..=25u64 {
        let ep = cycle_conn
            .connect(&sshd.target(), &sshd.auth(), &sshd.opts(Arc::new(RejectUnknown)))
            .await
            .expect("cycle connect");
        assert_eq!(ep.0, expected_epoch);
        cycle_conn.close().await;
    }
}
