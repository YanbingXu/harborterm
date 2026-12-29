//! Production `SshManager` real OpenSSH 9.9p2 interoperability integration tests.
//!
//! Strictly isolated: uses ephemeral throwaway host & user keys in `TempDir`,
//! NEVER reads developer `~/.ssh/`, personal Keychain, or production servers.
//!
//! Covers acceptance gates:
//! - B01 / B02 / B03: First-connect interactive HostKey trust, trusted reconnect without prompt,
//!   and unconditional `HOST_KEY_CHANGED` block with zero SFTP operations.
//! - B10 / B11: Production `SshManager::connect_pane` single-hop `ProxyJump` (independent host key
//!   verification for bastion & target, deterministic cleanup on close, bastion key change blocks target).
//! - B12 / B13 / B18: Same-transport SFTP list/upload/download SHA-256 verification, graceful
//!   `Degraded` SFTP when disabled on remote while shell stays alive, and `STALE_CONNECTION_EPOCH` rejection.

use harborterm_core::flow_control::decode_binary_frame;
use harborterm_core::protocol_ssh::Auth;
use harborterm_core::pty_manager::FrameSink;
use harborterm_core::ssh_manager::{
    HostKeyAnswer, HostKeyPromptSink, JumpHopConfig, ProgressSink, SaveEditOutcome, SshManager,
};
use sha2::{Digest, Sha256};
use std::fmt::Write as _;
use std::io::Read;
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

struct IsolatedSshd {
    dir: tempfile::TempDir,
    port: u16,
    user: String,
    user_key: PathBuf,
    child: Child,
}

impl IsolatedSshd {
    fn start(enable_sftp: bool, allow_tcp_forwarding: bool) -> Self {
        let sshd = PathBuf::from("/usr/sbin/sshd");
        assert!(sshd.is_file(), "/usr/sbin/sshd is required for real OpenSSH tests");

        let dir = tempfile::tempdir().expect("tempdir");
        let d = dir.path();
        let host_key = d.join("host_key");
        let user_key = d.join("user_key");
        keygen(&host_key);
        keygen(&user_key);
        std::fs::copy(d.join("user_key.pub"), d.join("authorized_keys")).expect("authorized_keys");

        let user = std::env::var("USER").expect("USER env");

        for _ in 0..6 {
            let port = TcpListener::bind("127.0.0.1:0")
                .and_then(|l| l.local_addr())
                .map(|a| a.port())
                .expect("free port");

            let mut conf = String::new();
            let _ = writeln!(conf, "Port {port}");
            let _ = writeln!(conf, "ListenAddress 127.0.0.1");
            let _ = writeln!(conf, "HostKey {}", host_key.display());
            let _ = writeln!(conf, "PidFile {}", d.join("sshd.pid").display());
            let _ = writeln!(conf, "AuthorizedKeysFile {}", d.join("authorized_keys").display());
            let _ = writeln!(conf, "StrictModes no");
            let _ = writeln!(conf, "UsePAM no");
            let _ = writeln!(conf, "PasswordAuthentication no");
            let _ = writeln!(conf, "KbdInteractiveAuthentication no");
            let _ = writeln!(conf, "PubkeyAuthentication yes");
            let _ = writeln!(
                conf,
                "AllowTcpForwarding {}",
                if allow_tcp_forwarding { "yes" } else { "no" }
            );
            if enable_sftp {
                let _ = writeln!(conf, "Subsystem sftp internal-sftp");
            }
            let _ = writeln!(conf, "LogLevel VERBOSE");

            let conf_path = d.join("sshd_config");
            std::fs::write(&conf_path, conf).expect("write sshd_config");
            let log_path = d.join("sshd.log");
            let log = std::fs::File::create(&log_path).expect("create sshd.log");

            let mut child = Command::new(&sshd)
                .args(["-D", "-e", "-f"])
                .arg(&conf_path)
                .stdin(Stdio::null())
                .stdout(log.try_clone().expect("clone log"))
                .stderr(log)
                .spawn()
                .expect("spawn sshd");

            if wait_banner(&mut child, port, Duration::from_secs(6)) {
                return Self {
                    dir,
                    port,
                    user,
                    user_key,
                    child,
                };
            }
            let _ = child.kill();
            let _ = child.wait();
        }
        panic!("failed to start isolated sshd");
    }

    fn restart_with_rotated_host_key(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();

        let d = self.dir.path();
        let host_key = d.join("host_key");
        let _ = std::fs::remove_file(&host_key);
        let _ = std::fs::remove_file(d.join("host_key.pub"));
        keygen(&host_key);

        let log_path = d.join("sshd.log");
        let log = std::fs::File::create(&log_path).expect("recreate sshd.log");
        let mut child = Command::new("/usr/sbin/sshd")
            .args(["-D", "-e", "-f"])
            .arg(d.join("sshd_config"))
            .stdin(Stdio::null())
            .stdout(log.try_clone().expect("clone log"))
            .stderr(log)
            .spawn()
            .expect("respawn sshd with rotated key");

        assert!(
            wait_banner(&mut child, self.port, Duration::from_secs(6)),
            "rotated sshd failed to listen on port {}",
            self.port
        );
        self.child = child;
    }
}

impl Drop for IsolatedSshd {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn keygen(path: &Path) {
    let out = Command::new("ssh-keygen")
        .args(["-q", "-t", "ed25519", "-N", "", "-f"])
        .arg(path)
        .stdin(Stdio::null())
        .output()
        .expect("ssh-keygen");
    assert!(out.status.success(), "ssh-keygen failed");
}

fn wait_banner(child: &mut Child, port: u16, timeout: Duration) -> bool {
    let start = Instant::now();
    while start.elapsed() < timeout {
        if !matches!(child.try_wait(), Ok(None)) {
            return false;
        }
        if let Ok(mut s) = TcpStream::connect(("127.0.0.1", port)) {
            let _ = s.set_read_timeout(Some(Duration::from_secs(2)));
            let mut buf = [0u8; 8];
            if s.read_exact(&mut buf).is_ok() && &buf == b"SSH-2.0-" {
                return true;
            }
        }
        std::thread::sleep(Duration::from_millis(30));
    }
    false
}

fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn auto_answer_sink(
    mgr: Arc<SshManager>,
    answer: HostKeyAnswer,
    counter: Arc<AtomicUsize>,
) -> HostKeyPromptSink {
    Arc::new(move |prompt| {
        counter.fetch_add(1, Ordering::SeqCst);
        let mgr_c = mgr.clone();
        std::thread::spawn(move || {
            let _ = mgr_c.answer_host_key(prompt.challenge_id, answer);
        });
    })
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn b01_b02_b03_b12_b18_production_ssh_manager_host_key_sftp_and_epoch() {
    let mut sshd = IsolatedSshd::start(true, false);
    let state_dir = tempfile::tempdir().expect("state dir");
    let mgr = Arc::new(SshManager::new(state_dir.path().join("known_hosts")));

    // B01: Reject unknown host key -> connection must fail
    let reject_prompts = Arc::new(AtomicUsize::new(0));
    let sink_noop: FrameSink = Arc::new(|_| Ok(()));
    let rejected = mgr
        .connect_pane(
            "main",
            "127.0.0.1".into(),
            sshd.port,
            sshd.user.clone(),
            Auth::KeyFile {
                path: sshd.user_key.clone(),
                passphrase: None,
            },
            None,
            false,
            24,
            80,
            auto_answer_sink(mgr.clone(), HostKeyAnswer::Reject, reject_prompts.clone()),
            None,
            sink_noop.clone(),
        )
        .await;
    assert!(rejected.is_err());
    assert!(rejected.unwrap_err().contains("HOST_KEY_REJECTED"));
    assert_eq!(reject_prompts.load(Ordering::SeqCst), 1);

    // B01: Accept & save unknown host key -> shell + SFTP ready
    let accept_prompts = Arc::new(AtomicUsize::new(0));
    let captured_output = Arc::new(Mutex::new(Vec::<u8>::new()));
    let cap_c = captured_output.clone();
    let frame_sink: FrameSink = Arc::new(move |frame| {
        let (_hdr, payload) =
            decode_binary_frame(&frame).ok_or_else(|| "invalid frame".to_string())?;
        cap_c.lock().unwrap().extend_from_slice(payload);
        Ok(())
    });

    let conn = mgr
        .connect_pane(
            "main",
            "127.0.0.1".into(),
            sshd.port,
            sshd.user.clone(),
            Auth::KeyFile {
                path: sshd.user_key.clone(),
                passphrase: None,
            },
            None,
            false,
            24,
            80,
            auto_answer_sink(mgr.clone(), HostKeyAnswer::AcceptAndSave, accept_prompts.clone()),
            None,
            frame_sink,
        )
        .await
        .expect("connect_pane should succeed after AcceptAndSave");
    assert_eq!(accept_prompts.load(Ordering::SeqCst), 1);
    assert!(conn.sftp_ready, "SFTP should be ready on same transport");

    // Verify real interactive shell command over 36B Raw Binary frame stream
    mgr.write_input(
        "main",
        conn.pane_id,
        conn.epoch,
        conn.stream_generation,
        b"echo HARBOR_SSH_OK_$((21*2))\n",
    )
    .await
    .expect("write shell input");

    let deadline = Instant::now() + Duration::from_secs(5);
    let mut saw_marker = false;
    while Instant::now() < deadline {
        let text = String::from_utf8_lossy(&captured_output.lock().unwrap()).to_string();
        if text.contains("HARBOR_SSH_OK_42") {
            saw_marker = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
    assert!(saw_marker, "interactive shell did not echo computed marker");

    // B12: Same-transport SFTP upload -> list -> download -> SHA-256 verify
    let payload_bytes: Vec<u8> = (0..(256 * 1024)).map(|i| (i % 251) as u8).collect();
    let expected_sha = sha256_hex(&payload_bytes);
    let local_src = state_dir.path().join("upload_sample.bin");
    std::fs::write(&local_src, &payload_bytes).expect("write local_src");

    let remote_dir = sshd.dir.path().join("sftp_sandbox");
    std::fs::create_dir_all(&remote_dir).expect("create remote_dir");
    let remote_dir_str = remote_dir.to_string_lossy().to_string();

    let progress_noop: ProgressSink = Arc::new(|_| {});
    let uploaded = mgr
        .sftp_upload(
            "main",
            conn.pane_id,
            conn.epoch,
            &local_src,
            &remote_dir_str,
            false,
            progress_noop.clone(),
        )
        .await
        .expect("sftp_upload");
    assert_eq!(uploaded, payload_bytes.len() as u64);

    // ADR-003 + russh-sftp 4.0.0: overwrite=true uses true posix-rename@openssh.com atomic replacement
    let v2_bytes = b"atomic-posix-rename-v2-payload\n";
    let local_src_v2 = state_dir.path().join("upload_sample.bin");
    std::fs::write(&local_src_v2, v2_bytes).expect("write v2 payload");
    let replaced_bytes = mgr
        .sftp_upload(
            "main",
            conn.pane_id,
            conn.epoch,
            &local_src_v2,
            &remote_dir_str,
            true,
            progress_noop.clone(),
        )
        .await
        .expect("posix-rename atomic overwrite should succeed on OpenSSH 9.9p2");
    assert_eq!(replaced_bytes, v2_bytes.len() as u64);
    assert_eq!(
        std::fs::read(remote_dir.join("upload_sample.bin")).unwrap(),
        v2_bytes
    );

    // Restore original payload for subsequent download check & verify B22 special filenames (spaces/CJK/Emoji)
    std::fs::write(&local_src, &payload_bytes).expect("restore local_src");
    mgr.sftp_upload(
        "main",
        conn.pane_id,
        conn.epoch,
        &local_src,
        &remote_dir_str,
        true,
        progress_noop.clone(),
    )
    .await
    .expect("restore via posix-rename");

    let special_name = "测试 文件 🚀.txt";
    let special_local = state_dir.path().join(special_name);
    std::fs::write(&special_local, b"b22-unicode-ok").unwrap();
    mgr.sftp_upload(
        "main",
        conn.pane_id,
        conn.epoch,
        &special_local,
        &remote_dir_str,
        false,
        progress_noop.clone(),
    )
    .await
    .expect("upload B22 unicode/space/emoji filename");

    let (_canon, entries) = mgr
        .sftp_list("main", conn.pane_id, conn.epoch, &remote_dir_str)
        .await
        .expect("sftp_list");
    let entry = entries
        .iter()
        .find(|e| e.display_name == "upload_sample.bin")
        .expect("uploaded file must appear in sftp_list");

    let local_dst = state_dir.path().join("downloaded_sample.bin");
    let downloaded = mgr
        .sftp_download(
            "main",
            conn.pane_id,
            conn.epoch,
            entry.entry_id,
            &local_dst,
            progress_noop,
        )
        .await
        .expect("sftp_download");
    assert_eq!(downloaded, payload_bytes.len() as u64);
    assert_eq!(sha256_hex(&std::fs::read(&local_dst).unwrap()), expected_sha);

    // SFTP management operations: mkdir -> rename -> delete
    mgr.sftp_mkdir("main", conn.pane_id, conn.epoch, &remote_dir_str, "sub_a")
        .await
        .expect("sftp_mkdir");
    let (_c2, entries2) = mgr
        .sftp_list("main", conn.pane_id, conn.epoch, &remote_dir_str)
        .await
        .expect("sftp_list after mkdir");
    let sub_a = entries2
        .iter()
        .find(|e| e.display_name == "sub_a" && e.kind == "dir")
        .expect("sub_a dir present");
    mgr.sftp_rename("main", conn.pane_id, conn.epoch, sub_a.entry_id, "sub_b")
        .await
        .expect("sftp_rename");
    let (_c3, entries3) = mgr
        .sftp_list("main", conn.pane_id, conn.epoch, &remote_dir_str)
        .await
        .expect("sftp_list after rename");
    let sub_b = entries3
        .iter()
        .find(|e| e.display_name == "sub_b" && e.kind == "dir")
        .expect("sub_b dir present");
    mgr.sftp_delete("main", conn.pane_id, conn.epoch, sub_b.entry_id)
        .await
        .expect("sftp_delete");

    // B18: Stale epoch must be strictly rejected
    let stale_err = mgr
        .sftp_list("main", conn.pane_id, conn.epoch + 99, &remote_dir_str)
        .await
        .unwrap_err();
    assert_eq!(stale_err, "STALE_CONNECTION_EPOCH");

    mgr.close_pane(Some("main"), conn.pane_id).await;

    // B02: Trusted reconnect must NOT prompt again
    let reconnect_prompts = Arc::new(AtomicUsize::new(0));
    let conn2 = mgr
        .connect_pane(
            "main",
            "127.0.0.1".into(),
            sshd.port,
            sshd.user.clone(),
            Auth::KeyFile {
                path: sshd.user_key.clone(),
                passphrase: None,
            },
            None,
            false,
            24,
            80,
            auto_answer_sink(mgr.clone(), HostKeyAnswer::Reject, reconnect_prompts.clone()),
            None,
            sink_noop.clone(),
        )
        .await
        .expect("trusted reconnect should succeed without prompt");
    assert_eq!(reconnect_prompts.load(Ordering::SeqCst), 0);
    mgr.close_pane(Some("main"), conn2.pane_id).await;

    // B03: Rotate server host key -> MUST hard-block with HOST_KEY_CHANGED (zero prompts, zero SFTP)
    sshd.restart_with_rotated_host_key();
    let changed_prompts = Arc::new(AtomicUsize::new(0));
    let blocked = mgr
        .connect_pane(
            "main",
            "127.0.0.1".into(),
            sshd.port,
            sshd.user.clone(),
            Auth::KeyFile {
                path: sshd.user_key.clone(),
                passphrase: None,
            },
            None,
            false,
            24,
            80,
            auto_answer_sink(mgr.clone(), HostKeyAnswer::AcceptAndSave, changed_prompts.clone()),
            None,
            sink_noop,
        )
        .await;
    assert!(blocked.is_err());
    assert!(blocked.unwrap_err().contains("HOST_KEY_CHANGED"));
    assert_eq!(changed_prompts.load(Ordering::SeqCst), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn b10_b11_production_ssh_manager_single_hop_proxy_jump() {
    let mut bastion = IsolatedSshd::start(false, true);
    let target = IsolatedSshd::start(true, false);
    let state_dir = tempfile::tempdir().expect("state dir");
    let mgr = Arc::new(SshManager::new(state_dir.path().join("known_hosts")));

    let prompts = Arc::new(AtomicUsize::new(0));
    let sink_noop: FrameSink = Arc::new(|_| Ok(()));

    // B10: Both bastion and target must independently trigger HostKey verification (2 prompts total)
    let conn = mgr
        .connect_pane(
            "main",
            "127.0.0.1".into(),
            target.port,
            target.user.clone(),
            Auth::KeyFile {
                path: target.user_key.clone(),
                passphrase: None,
            },
            Some(JumpHopConfig {
                host: "127.0.0.1".into(),
                port: bastion.port,
                username: bastion.user.clone(),
                auth: Auth::KeyFile {
                    path: bastion.user_key.clone(),
                    passphrase: None,
                },
            }),
            false,
            24,
            80,
            auto_answer_sink(mgr.clone(), HostKeyAnswer::AcceptAndSave, prompts.clone()),
            None,
            sink_noop.clone(),
        )
        .await
        .expect("single-hop ProxyJump should succeed");

    assert_eq!(
        prompts.load(Ordering::SeqCst),
        2,
        "bastion and target must each be verified independently"
    );
    assert!(conn.sftp_ready, "target SFTP must work over ProxyJump");
    mgr.close_pane(Some("main"), conn.pane_id).await;

    // B11: Rotating bastion host key must block target connection before reaching target
    bastion.restart_with_rotated_host_key();
    let blocked = mgr
        .connect_pane(
            "main",
            "127.0.0.1".into(),
            target.port,
            target.user.clone(),
            Auth::KeyFile {
                path: target.user_key.clone(),
                passphrase: None,
            },
            Some(JumpHopConfig {
                host: "127.0.0.1".into(),
                port: bastion.port,
                username: bastion.user.clone(),
                auth: Auth::KeyFile {
                    path: bastion.user_key.clone(),
                    passphrase: None,
                },
            }),
            false,
            24,
            80,
            auto_answer_sink(mgr.clone(), HostKeyAnswer::AcceptAndSave, prompts),
            None,
            sink_noop,
        )
        .await;
    assert!(blocked.is_err());
    let err_msg = blocked.unwrap_err();
    assert!(
        err_msg.contains("jump host error") && err_msg.contains("HOST_KEY_CHANGED"),
        "expected jump host HOST_KEY_CHANGED, got: {err_msg}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn b13_sftp_disabled_degrades_fast_and_shell_stays_usable() {
    let sshd = IsolatedSshd::start(false, false);
    let state_dir = tempfile::tempdir().expect("state dir");
    let mgr = Arc::new(SshManager::new(state_dir.path().join("known_hosts")));

    let prompts = Arc::new(AtomicUsize::new(0));
    let captured_output = Arc::new(Mutex::new(Vec::<u8>::new()));
    let cap_c = captured_output.clone();
    let frame_sink: FrameSink = Arc::new(move |frame| {
        let (_hdr, payload) =
            decode_binary_frame(&frame).ok_or_else(|| "invalid frame".to_string())?;
        cap_c.lock().unwrap().extend_from_slice(payload);
        Ok(())
    });

    let start = Instant::now();
    let conn = mgr
        .connect_pane(
            "main",
            "127.0.0.1".into(),
            sshd.port,
            sshd.user.clone(),
            Auth::KeyFile {
                path: sshd.user_key.clone(),
                passphrase: None,
            },
            None,
            false,
            24,
            80,
            auto_answer_sink(mgr.clone(), HostKeyAnswer::AcceptOnce, prompts),
            None,
            frame_sink,
        )
        .await
        .expect("shell should still connect when SFTP is disabled");
    assert!(
        start.elapsed() < Duration::from_secs(12),
        "SFTP-disabled connect must not stall for 120s, took {:?}",
        start.elapsed()
    );

    assert!(!conn.sftp_ready);
    assert!(conn.sftp_status_note.starts_with("Degraded"));
    let sftp_err = mgr
        .sftp_list("main", conn.pane_id, conn.epoch, "/")
        .await
        .unwrap_err();
    assert_eq!(sftp_err, "SFTP_UNAVAILABLE");

    // Verify interactive shell is genuinely usable after SFTP degradation
    mgr.write_input(
        "main",
        conn.pane_id,
        conn.epoch,
        conn.stream_generation,
        b"echo DEGRADED_SHELL_OK_$((7*6))\n",
    )
    .await
    .expect("write shell input");

    let deadline = Instant::now() + Duration::from_secs(5);
    let mut saw_marker = false;
    while Instant::now() < deadline {
        let text = String::from_utf8_lossy(&captured_output.lock().unwrap()).to_string();
        if text.contains("DEGRADED_SHELL_OK_42") {
            saw_marker = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
    assert!(saw_marker, "shell must remain interactive when SFTP is degraded");

    mgr.close_pane(Some("main"), conn.pane_id).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn b16_proxy_jump_trust_domain_isolation() {
    let bastion_a = IsolatedSshd::start(false, true);
    let bastion_b = IsolatedSshd::start(false, true);
    let target = IsolatedSshd::start(false, false);
    let state_dir = tempfile::tempdir().expect("state dir");
    let mgr = Arc::new(SshManager::new(state_dir.path().join("known_hosts")));

    let prompts_a = Arc::new(AtomicUsize::new(0));
    let sink_noop: FrameSink = Arc::new(|_| Ok(()));

    // Connect to target via bastion A -> creates bastion_a scoped known_hosts (2 prompts)
    let conn_a = mgr
        .connect_pane(
            "main",
            "127.0.0.1".into(),
            target.port,
            target.user.clone(),
            Auth::KeyFile {
                path: target.user_key.clone(),
                passphrase: None,
            },
            Some(JumpHopConfig {
                host: "127.0.0.1".into(),
                port: bastion_a.port,
                username: bastion_a.user.clone(),
                auth: Auth::KeyFile {
                    path: bastion_a.user_key.clone(),
                    passphrase: None,
                },
            }),
            false,
            24,
            80,
            auto_answer_sink(mgr.clone(), HostKeyAnswer::AcceptAndSave, prompts_a.clone()),
            None,
            sink_noop.clone(),
        )
        .await
        .expect("connect via bastion A");
    assert_eq!(prompts_a.load(Ordering::SeqCst), 2);
    mgr.close_pane(Some("main"), conn_a.pane_id).await;

    // Connect to same target port via bastion B -> MUST NOT inherit bastion A's target trust (2 prompts again!)
    let prompts_b = Arc::new(AtomicUsize::new(0));
    let conn_b = mgr
        .connect_pane(
            "main",
            "127.0.0.1".into(),
            target.port,
            target.user.clone(),
            Auth::KeyFile {
                path: target.user_key.clone(),
                passphrase: None,
            },
            Some(JumpHopConfig {
                host: "127.0.0.1".into(),
                port: bastion_b.port,
                username: bastion_b.user.clone(),
                auth: Auth::KeyFile {
                    path: bastion_b.user_key.clone(),
                    passphrase: None,
                },
            }),
            false,
            24,
            80,
            auto_answer_sink(mgr.clone(), HostKeyAnswer::AcceptAndSave, prompts_b.clone()),
            None,
            sink_noop,
        )
        .await
        .expect("connect via bastion B");
    assert_eq!(
        prompts_b.load(Ordering::SeqCst),
        2,
        "target behind bastion B must have isolated TrustDomain from bastion A"
    );
    mgr.close_pane(Some("main"), conn_b.pane_id).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn m5_atomic_posix_rename_same_size_same_mtime_conflict_and_close_preserve() {
    let sshd = IsolatedSshd::start(true, false);
    let state_dir = tempfile::tempdir().expect("state dir");
    let mgr = Arc::new(SshManager::new(state_dir.path().join("known_hosts")));

    let prompts = Arc::new(AtomicUsize::new(0));
    let sink_noop: FrameSink = Arc::new(|_| Ok(()));
    let conn = mgr
        .connect_pane(
            "main",
            "127.0.0.1".into(),
            sshd.port,
            sshd.user.clone(),
            Auth::KeyFile {
                path: sshd.user_key.clone(),
                passphrase: None,
            },
            None,
            false,
            24,
            80,
            auto_answer_sink(mgr.clone(), HostKeyAnswer::AcceptOnce, prompts),
            None,
            sink_noop,
        )
        .await
        .expect("connect for M5 atomic edit test");

    let remote_dir = sshd.dir.path().join("m5_atomic_dir");
    std::fs::create_dir_all(&remote_dir).unwrap();
    let remote_file = remote_dir.join("app.conf");
    std::fs::write(&remote_file, b"mode=AAAA\n").unwrap();

    let (_c, entries) = mgr
        .sftp_list(
            "main",
            conn.pane_id,
            conn.epoch,
            &remote_dir.to_string_lossy(),
        )
        .await
        .unwrap();
    let entry = entries
        .iter()
        .find(|e| e.display_name == "app.conf")
        .expect("app.conf listed");

    let edit_root = state_dir.path().join("remote-edit");
    let handle = mgr
        .sftp_open_for_edit("main", conn.pane_id, conn.epoch, entry.entry_id, &edit_root)
        .await
        .expect("sftp_open_for_edit");
    let local_copy = PathBuf::from(&handle.local_path);

    // 1. Clean edit -> true posix-rename@openssh.com atomic save succeeds
    std::fs::write(&local_copy, b"mode=BBBB\n").unwrap();
    let res = mgr
        .sftp_save_edited("main", conn.pane_id, conn.epoch, handle.edit_id, false)
        .await
        .expect("atomic posix-rename save");
    assert!(matches!(res, SaveEditOutcome::Saved { bytes_written: 10, .. }));
    assert_eq!(std::fs::read(&remote_file).unwrap(), b"mode=BBBB\n");

    // 2. Same-size AND same-second mtime concurrent remote modification -> SHA-256 check MUST block!
    let prev_mtime = std::fs::metadata(&remote_file).unwrap().modified().unwrap();
    std::fs::write(&remote_file, b"mode=XXXX\n").unwrap(); // exact same 10-byte length!
    let f = std::fs::OpenOptions::new().write(true).open(&remote_file).unwrap();
    f.set_modified(prev_mtime).unwrap();
    drop(f);

    std::fs::write(&local_copy, b"mode=CCCC\n").unwrap();
    let conflict = mgr
        .sftp_save_edited("main", conn.pane_id, conn.epoch, handle.edit_id, false)
        .await
        .unwrap_err();
    assert!(
        conflict.contains("REMOTE_MODIFIED_CONFLICT"),
        "SHA-256 check must catch same-size/same-mtime edit, got: {conflict}"
    );
    assert_eq!(std::fs::read(&remote_file).unwrap(), b"mode=XXXX\n");

    // 3. Explicit force_overwrite=true succeeds via atomic posix-rename
    let forced = mgr
        .sftp_save_edited("main", conn.pane_id, conn.epoch, handle.edit_id, true)
        .await
        .expect("explicit force overwrite");
    assert!(matches!(forced, SaveEditOutcome::Saved { bytes_written: 10, .. }));
    assert_eq!(std::fs::read(&remote_file).unwrap(), b"mode=CCCC\n");

    // 4. Unsaved local modification MUST be preserved when closing pane (never silently deleted!)
    std::fs::write(&local_copy, b"mode=UNSAVED_LOCAL_WORK\n").unwrap();
    mgr.close_pane(Some("main"), conn.pane_id).await;
    assert!(
        local_copy.exists(),
        "unsaved local edit copy must NEVER be deleted when closing pane"
    );
    assert_eq!(
        std::fs::read(&local_copy).unwrap(),
        b"mode=UNSAVED_LOCAL_WORK\n"
    );
}
