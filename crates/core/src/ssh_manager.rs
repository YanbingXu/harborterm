//! Authoritative SSH + same-transport SFTP manager for HarborTerm M1+.
//!
//! - Uses hardened MIT protocol-ssh (russh + safe SFTP commit)
//! - Streams interactive ShellChannel output via the exact same 36B Raw Binary + atomic ACK flow control
//! - Never silently accepts unknown host keys; blocks HostKeyChanged unconditionally
//! - Binds SFTP strictly to the verified SSH transport and exposes opaque EntryIds

use crate::flow_control::{
    encode_binary_frame, FlowControlState, FlowMetrics, TerminalFrameHeader, CHUNK_SIZE,
};
use crate::pty_manager::{FrameSink, MAX_INPUT_BYTES, MAX_PANES_PER_WINDOW};
use protocol_ssh::{
    Auth, CancellationToken, ConnectOptions, FileKnownHosts, HostKeyDecider, HostKeyDecision,
    HostKeyInfo, KbdAnswers, KbdInteractive, KbdRequest, RemoteKind, RemoteStat, SftpClient,
    ShellEvent, ShellWriter, SshError, SshSession, Target, TransferOptions, X11Forward,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{oneshot, Notify};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HostKeyPrompt {
    pub challenge_id: u64,
    pub host: String,
    pub port: u16,
    pub algorithm: String,
    pub fingerprint: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HostKeyAnswer {
    AcceptAndSave,
    AcceptOnce,
    Reject,
}

#[derive(Debug)]
pub struct JumpHopConfig {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth: Auth,
}

#[derive(Debug, Clone, Serialize)]
pub struct PortForwardInfo {
    pub forward_id: u64,
    pub bind_addr: String,
    pub local_port: u16,
    pub remote_host: String,
    pub remote_port: u16,
}

struct ActivePortForward {
    info: PortForwardInfo,
    cancel: CancellationToken,
}

#[derive(Debug, Clone, Serialize)]
pub struct RemoteResourceSample {
    pub supported: bool,
    pub cpu_total_ticks: u64,
    pub cpu_idle_ticks: u64,
    pub load_1m: Option<f32>,
    pub mem_total_kb: u64,
    pub mem_used_kb: u64,
    pub disk_mount: String,
    pub disk_total_kb: u64,
    pub disk_used_kb: u64,
    pub net_rx_bytes: u64,
    pub net_tx_bytes: u64,
    pub sampled_at_ms: u64,
}

impl RemoteResourceSample {
    fn unsupported(sampled_at_ms: u64) -> Self {
        Self {
            supported: false,
            cpu_total_ticks: 0,
            cpu_idle_ticks: 0,
            load_1m: None,
            mem_total_kb: 0,
            mem_used_kb: 0,
            disk_mount: String::new(),
            disk_total_kb: 0,
            disk_used_kb: 0,
            net_rx_bytes: 0,
            net_tx_bytes: 0,
            sampled_at_ms,
        }
    }
}

/// Hardcoded, strictly read-only Linux `/proc` + `df` probe (zero user input).
const LINUX_RESOURCE_PROBE_CMD: &str = "LC_ALL=C sh -c 'if [ -r /proc/stat ] && [ -r /proc/meminfo ]; then \
echo \"---CPU---\"; head -n 1 /proc/stat; \
echo \"---LOAD---\"; cat /proc/loadavg 2>/dev/null || true; \
echo \"---MEM---\"; awk \"/^(MemTotal|MemAvailable|MemFree|Buffers|Cached):/{print \\$1,\\$2}\" /proc/meminfo; \
echo \"---DISK---\"; df -Pk / 2>/dev/null | tail -n 1 || true; \
echo \"---NET---\"; awk -F\"[: ]+\" \"NR>2 && \\$2!=\\\"lo\\\" && \\$2!=\\\"\\\"{rx+=\\$3;tx+=\\$11} END{printf \\\"%.0f %.0f\\n\\\",rx+0,tx+0}\" /proc/net/dev 2>/dev/null || true; \
fi'";

#[derive(Debug, Clone, Serialize)]
pub struct X11ProbeStatus {
    pub available: bool,
    pub xquartz_installed: bool,
    pub display: Option<String>,
    pub note: String,
}

/// X01: Read-only probe for local XQuartz installation and DISPLAY socket.
/// Never blocks SSH/SFTP when XQuartz is missing.
pub fn probe_local_x11() -> X11ProbeStatus {
    let xquartz_installed = Path::new("/Applications/Utilities/XQuartz.app").exists()
        || Path::new("/opt/X11/bin/Xquartz").exists();
    let display_env = std::env::var("DISPLAY")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    match (xquartz_installed, display_env) {
        (true, Some(disp)) if protocol_ssh::x11::parse_display(&disp).is_some() => X11ProbeStatus {
            available: true,
            xquartz_installed: true,
            display: Some(disp.clone()),
            note: format!("XQuartz ready (DISPLAY={disp})"),
        },
        (true, Some(disp)) => X11ProbeStatus {
            available: false,
            xquartz_installed: true,
            display: Some(disp.clone()),
            note: format!("XQuartz installed, but DISPLAY '{disp}' is invalid"),
        },
        (true, None) => X11ProbeStatus {
            available: false,
            xquartz_installed: true,
            display: None,
            note: "XQuartz installed, but DISPLAY is not set (launch XQuartz first)".into(),
        },
        (false, _) => X11ProbeStatus {
            available: false,
            xquartz_installed: false,
            display: None,
            note: "XQuartz not installed (install via `brew install --cask xquartz` for Linux GUI/EDA)".into(),
        },
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct SshPaneConnected {
    pub pane_id: u32,
    pub epoch: u64,
    pub stream_generation: u64,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub sftp_ready: bool,
    pub sftp_status_note: String,
    pub initial_remote_dir: String,
    pub x11_status_note: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct HarborRemoteEntry {
    pub entry_id: u64,
    pub display_name: String,
    pub kind: String,
    pub size: Option<u64>,
    pub modified: Option<u32>,
    pub permissions: Option<u32>,
}

/// Max size for M5 conditional remote-edit staging (10 MiB).
pub const MAX_REMOTE_EDIT_BYTES: u64 = 10 * 1024 * 1024;

#[derive(Debug, Clone, Serialize)]
pub struct RemoteEditHandle {
    pub edit_id: u64,
    pub pane_id: u32,
    pub epoch: u64,
    pub display_name: String,
    pub remote_path: String,
    pub local_path: String,
    pub initial_sha256: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum SaveEditOutcome {
    Saved {
        bytes_written: u64,
        new_sha256: String,
    },
    NoChanges,
    CommitOutcomeUnknown {
        target: String,
        staged_temp: String,
        local_path: String,
        local_sha256: String,
        recovery_file: String,
        reason: String,
    },
}

#[derive(Debug, Clone)]
struct RemoteEditSession {
    remote_path: String,
    local_dir: PathBuf,
    local_path: PathBuf,
    expected_stat: RemoteStat,
    last_sha256: String,
    preserve_on_close: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct TransferProgressEvent {
    pub pane_id: u32,
    pub epoch: u64,
    pub transfer_id: u64,
    pub direction: String,
    pub file_name: String,
    pub bytes_transferred: u64,
    pub total_bytes: Option<u64>,
    pub done: bool,
    pub outcome: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KbdPromptItem {
    pub text: String,
    pub echo: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KbdChallenge {
    pub challenge_id: u64,
    pub host: String,
    pub port: u16,
    pub user: String,
    pub name: String,
    pub instructions: String,
    pub prompts: Vec<KbdPromptItem>,
}

pub type HostKeyPromptSink = Arc<dyn Fn(HostKeyPrompt) + Send + Sync>;
pub type KbdPromptSink = Arc<dyn Fn(KbdChallenge) + Send + Sync>;
pub type ProgressSink = Arc<dyn Fn(TransferProgressEvent) + Send + Sync>;

struct InteractiveKbd {
    pending: Arc<Mutex<HashMap<u64, oneshot::Sender<KbdAnswers>>>>,
    next_challenge: Arc<AtomicU64>,
    prompt_sink: KbdPromptSink,
    cancel: CancellationToken,
}

impl KbdInteractive for InteractiveKbd {
    fn answer<'a>(
        &'a self,
        request: &'a KbdRequest,
    ) -> Pin<Box<dyn Future<Output = KbdAnswers> + Send + 'a>> {
        if self.cancel.is_cancelled() {
            return Box::pin(async { None });
        }
        let challenge_id = self.next_challenge.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(challenge_id, tx);
        (self.prompt_sink)(KbdChallenge {
            challenge_id,
            host: request.host.clone(),
            port: request.port,
            user: request.user.clone(),
            name: request.name.clone(),
            instructions: request.instructions.clone(),
            prompts: request
                .prompts
                .iter()
                .map(|p| KbdPromptItem {
                    text: p.text.clone(),
                    echo: p.echo,
                })
                .collect(),
        });
        let pending = self.pending.clone();
        let cancel = self.cancel.clone();
        Box::pin(async move {
            let res = tokio::select! {
                _ = cancel.cancelled() => None,
                r = tokio::time::timeout(Duration::from_secs(120), rx) => match r {
                    Ok(Ok(answers)) => answers,
                    _ => None,
                }
            };
            pending
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&challenge_id);
            res
        })
    }
}

struct InteractiveDecider {
    pending: Arc<Mutex<HashMap<u64, oneshot::Sender<HostKeyDecision>>>>,
    next_challenge: Arc<AtomicU64>,
    prompt_sink: HostKeyPromptSink,
    cancel: CancellationToken,
}

impl HostKeyDecider for InteractiveDecider {
    fn decide<'a>(
        &'a self,
        info: &'a HostKeyInfo,
    ) -> Pin<Box<dyn Future<Output = HostKeyDecision> + Send + 'a>> {
        if self.cancel.is_cancelled() {
            return Box::pin(async { HostKeyDecision::Reject });
        }
        let challenge_id = self.next_challenge.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(challenge_id, tx);
        (self.prompt_sink)(HostKeyPrompt {
            challenge_id,
            host: info.host.clone(),
            port: info.port,
            algorithm: info.algorithm.clone(),
            fingerprint: info.fingerprint.clone(),
        });
        let pending = self.pending.clone();
        let cancel = self.cancel.clone();
        Box::pin(async move {
            let res = tokio::select! {
                _ = cancel.cancelled() => HostKeyDecision::Reject,
                r = tokio::time::timeout(Duration::from_secs(120), rx) => match r {
                    Ok(Ok(decision)) => decision,
                    _ => HostKeyDecision::Reject,
                }
            };
            pending
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&challenge_id);
            res
        })
    }
}

struct SshPaneSession {
    window_label: String,
    epoch: u64,
    stream_generation: u64,
    session: Arc<SshSession>,
    jump_session: Option<Arc<SshSession>>,
    writer: Arc<ShellWriter>,
    sftp: Option<Arc<SftpClient>>,
    flow: Arc<Mutex<FlowControlState>>,
    ack_notify: Arc<Notify>,
    cancel: CancellationToken,
    active_transfers: Mutex<HashMap<u64, CancellationToken>>,
    /// Bounded multi-generation EntryId snapshots (last 4 lists) so out-of-order
    /// `sftp_list` completions never wipe EntryIds still visible in the UI.
    entry_snapshots: Mutex<VecDeque<HashMap<u64, String>>>,
    next_entry_id: AtomicU64,
    edits: Mutex<HashMap<u64, RemoteEditSession>>,
    next_edit_id: AtomicU64,
    forwards: Mutex<HashMap<u64, ActivePortForward>>,
    next_forward_id: AtomicU64,
}

const MAX_ENTRY_SNAPSHOTS: usize = 4;

impl SshPaneSession {
    fn resolve_entry(&self, entry_id: u64) -> Option<String> {
        let guard = self
            .entry_snapshots
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        for snap in guard.iter().rev() {
            if let Some(p) = snap.get(&entry_id) {
                return Some(p.clone());
            }
        }
        None
    }

    fn push_entry_snapshot(&self, snap: HashMap<u64, String>) {
        let mut guard = self
            .entry_snapshots
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if guard.len() >= MAX_ENTRY_SNAPSHOTS {
            guard.pop_front();
        }
        guard.push_back(snap);
    }
}

const MAX_GLOBAL_CONCURRENT_TRANSFERS: usize = 2;

pub struct SshManager {
    known_hosts_path: PathBuf,
    next_pane_id: AtomicU32,
    next_challenge_id: Arc<AtomicU64>,
    next_transfer_id: AtomicU64,
    global_in_flight: Arc<AtomicUsize>,
    transfer_semaphore: Arc<tokio::sync::Semaphore>,
    pending_connects: Arc<Mutex<HashMap<String, CancellationToken>>>,
    pending_host_keys: Arc<Mutex<HashMap<u64, oneshot::Sender<HostKeyDecision>>>>,
    pending_kbd: Arc<Mutex<HashMap<u64, oneshot::Sender<KbdAnswers>>>>,
    panes: Arc<Mutex<HashMap<u32, Arc<SshPaneSession>>>>,
}

impl SshManager {
    pub fn new(known_hosts_path: PathBuf) -> Self {
        Self::with_global_budget(known_hosts_path, Arc::new(AtomicUsize::new(0)))
    }

    pub fn with_global_budget(
        known_hosts_path: PathBuf,
        global_in_flight: Arc<AtomicUsize>,
    ) -> Self {
        Self {
            known_hosts_path,
            next_pane_id: AtomicU32::new(10_000),
            next_challenge_id: Arc::new(AtomicU64::new(1)),
            next_transfer_id: AtomicU64::new(1),
            global_in_flight,
            transfer_semaphore: Arc::new(tokio::sync::Semaphore::new(
                MAX_GLOBAL_CONCURRENT_TRANSFERS,
            )),
            pending_connects: Arc::new(Mutex::new(HashMap::new())),
            pending_host_keys: Arc::new(Mutex::new(HashMap::new())),
            pending_kbd: Arc::new(Mutex::new(HashMap::new())),
            panes: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// H07: Cancel an in-flight connection attempt (during DNS/TCP/handshake/host-key/kbd)
    /// immediately without waiting for the 120s challenge timeout.
    pub fn cancel_connect(&self, request_id: &str) {
        if let Some(tok) = self
            .pending_connects
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(request_id)
        {
            tok.cancel();
        }
    }

    pub fn answer_kbd_interactive(
        &self,
        challenge_id: u64,
        answers: Option<Vec<String>>,
    ) -> Result<(), String> {
        let tx = self
            .pending_kbd
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&challenge_id)
            .ok_or_else(|| format!("kbd challenge {challenge_id} expired or not found"))?;
        let converted = answers.map(|list| list.into_iter().map(Into::into).collect());
        tx.send(converted)
            .map_err(|_| "kbd challenge receiver closed".to_string())
    }

    pub fn answer_host_key(&self, challenge_id: u64, answer: HostKeyAnswer) -> Result<(), String> {
        let tx = self
            .pending_host_keys
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&challenge_id)
            .ok_or_else(|| format!("host key challenge {challenge_id} expired or not found"))?;
        let decision = match answer {
            HostKeyAnswer::AcceptAndSave => HostKeyDecision::AcceptAndSave,
            HostKeyAnswer::AcceptOnce => HostKeyDecision::AcceptOnce,
            HostKeyAnswer::Reject => HostKeyDecision::Reject,
        };
        tx.send(decision)
            .map_err(|_| "host key challenge receiver closed".to_string())
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn connect_pane(
        &self,
        window_label: &str,
        host: String,
        port: u16,
        username: String,
        auth: Auth,
        jump: Option<JumpHopConfig>,
        forward_x11: bool,
        rows: u16,
        cols: u16,
        prompt_sink: HostKeyPromptSink,
        kbd_sink: Option<KbdPromptSink>,
        frame_sink: FrameSink,
    ) -> Result<SshPaneConnected, String> {
        self.connect_pane_cancellable(
            window_label,
            None,
            host,
            port,
            username,
            auth,
            jump,
            forward_x11,
            rows,
            cols,
            prompt_sink,
            kbd_sink,
            frame_sink,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn connect_pane_cancellable(
        &self,
        window_label: &str,
        connect_request_id: Option<&str>,
        host: String,
        port: u16,
        username: String,
        auth: Auth,
        jump: Option<JumpHopConfig>,
        forward_x11: bool,
        rows: u16,
        cols: u16,
        prompt_sink: HostKeyPromptSink,
        kbd_sink: Option<KbdPromptSink>,
        frame_sink: FrameSink,
    ) -> Result<SshPaneConnected, String> {
        {
            let panes = self.panes.lock().unwrap_or_else(|e| e.into_inner());
            let count = panes
                .values()
                .filter(|p| p.window_label == window_label)
                .count();
            if count >= MAX_PANES_PER_WINDOW {
                return Err(format!(
                    "window '{window_label}' reached max SSH panes ({MAX_PANES_PER_WINDOW})"
                ));
            }
        }

        if let Some(parent) = self.known_hosts_path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("TRUST_STORE_UNAVAILABLE: failed to create known_hosts dir: {e}"))?;
        }

        let connect_cancel = CancellationToken::new();
        if let Some(req_id) = connect_request_id {
            self.pending_connects
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(req_id.to_string(), connect_cancel.clone());
        }
        struct PendingConnectGuard {
            map: Arc<Mutex<HashMap<String, CancellationToken>>>,
            key: Option<String>,
        }
        impl Drop for PendingConnectGuard {
            fn drop(&mut self) {
                if let Some(k) = self.key.take() {
                    self.map.lock().unwrap_or_else(|e| e.into_inner()).remove(&k);
                }
            }
        }
        let _pending_guard = PendingConnectGuard {
            map: self.pending_connects.clone(),
            key: connect_request_id.map(ToString::to_string),
        };
        let decider = Arc::new(InteractiveDecider {
            pending: self.pending_host_keys.clone(),
            next_challenge: self.next_challenge_id.clone(),
            prompt_sink,
            cancel: connect_cancel.clone(),
        });
        let known_hosts = Arc::new(FileKnownHosts::new(self.known_hosts_path.clone()));
        let mut opts = ConnectOptions::new(known_hosts, decider);
        opts.connect_timeout = Duration::from_secs(15);
        opts.timeout = Duration::from_secs(130);
        // P06 (H10): 5s keepalive interval (paired with keepalive_max = 3 in protocol-ssh)
        opts.keepalive = Some(Duration::from_secs(5));
        if let Some(ksink) = kbd_sink {
            opts.kbd = Some(Arc::new(InteractiveKbd {
                pending: self.pending_kbd.clone(),
                next_challenge: self.next_challenge_id.clone(),
                prompt_sink: ksink,
                cancel: connect_cancel.clone(),
            }));
        }

        // X01/X02: Attach X11 proxy cookie forwarding if requested & local XQuartz DISPLAY is ready;
        // degrade cleanly without blocking SSH/SFTP if XQuartz is absent.
        let x11_status_note = if forward_x11 {
            let probe = probe_local_x11();
            if probe.available {
                if let Some(disp_str) = probe.display.as_deref() {
                    if let Some((display, screen)) = protocol_ssh::x11::parse_display(disp_str) {
                        let cookie = protocol_ssh::x11::local_cookie(disp_str);
                        opts.x11 = Some(X11Forward {
                            display,
                            screen,
                            cookie,
                        });
                        format!("X11 Enabled ({disp_str})")
                    } else {
                        "X11 Degraded (invalid DISPLAY)".into()
                    }
                } else {
                    "X11 Degraded (DISPLAY unset)".into()
                }
            } else {
                format!("X11 Degraded ({})", probe.note)
            }
        } else {
            "X11 Off".into()
        };

        let target = Target {
            host: host.clone(),
            port,
            user: username.clone(),
        };

        let connect_fut = async {
            if let Some(j) = jump {
                let jump_domain = sanitize_trust_domain(&j.host, j.port);
                let jump_target = Target {
                    host: j.host,
                    port: j.port,
                    user: j.username,
                };
                let j_sess = SshSession::connect(&jump_target, &j.auth, &opts)
                    .await
                    .map_err(|e| format!("jump host error: {}", format_ssh_error(e)))?;
                let j_arc = Arc::new(j_sess);
                // P1-3: Isolate ProxyJump target TrustDomain per bastion host:port
                let scoped_kh_path = self
                    .known_hosts_path
                    .with_file_name(format!("known_hosts.via_{jump_domain}"));
                let mut target_opts = opts.clone();
                target_opts.known_hosts = Arc::new(FileKnownHosts::new(scoped_kh_path));
                let target_sess = SshSession::connect_via(j_arc.clone(), &target, &auth, &target_opts)
                    .await
                    .map_err(format_ssh_error)?;
                Ok::<(Option<Arc<SshSession>>, SshSession), String>((Some(j_arc), target_sess))
            } else {
                let target_sess = SshSession::connect(&target, &auth, &opts)
                    .await
                    .map_err(format_ssh_error)?;
                Ok((None, target_sess))
            }
        };
        let (jump_session, sess) = tokio::select! {
            biased;
            _ = connect_cancel.cancelled() => return Err("CONNECT_CANCELLED".into()),
            res = connect_fut => res?,
        };
        if connect_cancel.is_cancelled() {
            let _ = sess.disconnect().await;
            if let Some(j) = jump_session {
                let _ = j.disconnect().await;
            }
            return Err("CONNECT_CANCELLED".into());
        }
        let session = Arc::new(sess);

        let shell = session
            .open_shell(u32::from(cols.max(10)), u32::from(rows.max(4)))
            .await
            .map_err(format_ssh_error)?;
        let (mut shell_reader, shell_writer) = shell.split();

        // Bound SFTP subsystem init to 5s so servers with SFTP disabled never stall shell startup for 120s
        let (sftp, sftp_ready, sftp_status_note, initial_remote_dir) =
            match tokio::time::timeout(Duration::from_secs(5), session.sftp()).await {
                Ok(Ok(client)) => {
                    let cwd = tokio::time::timeout(
                        Duration::from_secs(3),
                        client.canonicalize("."),
                    )
                    .await
                    .ok()
                    .and_then(Result::ok)
                    .unwrap_or_else(|| "/".to_string());
                    (Some(Arc::new(client)), true, "Ready".to_string(), cwd)
                }
                Ok(Err(e)) => (
                    None,
                    false,
                    format!("Degraded (SFTP unavailable: {e})"),
                    "/".to_string(),
                ),
                Err(_) => (
                    None,
                    false,
                    "Degraded (SFTP subsystem timed out)".to_string(),
                    "/".to_string(),
                ),
            };

        let pane_id = self.next_pane_id.fetch_add(1, Ordering::Relaxed);
        let epoch = 1u64;
        let stream_generation = 1u64;
        let flow = Arc::new(Mutex::new(FlowControlState::new(
            epoch,
            stream_generation,
            self.global_in_flight.clone(),
        )));
        let ack_notify = Arc::new(Notify::new());
        let cancel = CancellationToken::new();

        let pane = Arc::new(SshPaneSession {
            window_label: window_label.to_string(),
            epoch,
            stream_generation,
            session,
            jump_session,
            writer: Arc::new(shell_writer),
            sftp,
            flow: flow.clone(),
            ack_notify: ack_notify.clone(),
            cancel: cancel.clone(),
            active_transfers: Mutex::new(HashMap::new()),
            entry_snapshots: Mutex::new(VecDeque::with_capacity(MAX_ENTRY_SNAPSHOTS)),
            next_entry_id: AtomicU64::new(1),
            edits: Mutex::new(HashMap::new()),
            next_edit_id: AtomicU64::new(1),
            forwards: Mutex::new(HashMap::new()),
            next_forward_id: AtomicU64::new(1),
        });

        self.panes
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(pane_id, pane);

        let panes_weak = Arc::downgrade(&self.panes);
        tokio::spawn(async move {
            loop {
                let ev = tokio::select! {
                    _ = cancel.cancelled() => break,
                    ev = shell_reader.next_event() => ev,
                };
                match ev {
                    ShellEvent::Output(bytes) => {
                        let mut offset = 0usize;
                        while offset < bytes.len() {
                            let want = (bytes.len() - offset).min(CHUNK_SIZE);
                            let granted = loop {
                                let g = {
                                    let mut st = flow.lock().unwrap_or_else(|e| e.into_inner());
                                    if st.closed {
                                        break 0;
                                    }
                                    st.try_reserve_budget(want)
                                };
                                if g > 0 {
                                    break g;
                                }
                                tokio::select! {
                                    _ = cancel.cancelled() => break 0,
                                    _ = ack_notify.notified() => {},
                                    _ = tokio::time::sleep(Duration::from_millis(25)) => {},
                                }
                            };
                            if granted == 0 {
                                break;
                            }
                            let slice = &bytes[offset..offset + granted];
                            let (sequence, byte_offset_end) = {
                                let mut st = flow.lock().unwrap_or_else(|e| e.into_inner());
                                if st.closed {
                                    st.release_reserved(granted);
                                    break;
                                }
                                st.commit_reserved(granted, granted)
                            };
                            let frame = encode_binary_frame(
                                &TerminalFrameHeader {
                                    pane_id,
                                    epoch,
                                    stream_generation,
                                    sequence,
                                    byte_offset_end,
                                },
                                slice,
                            );
                            if frame_sink(frame).is_err() {
                                break;
                            }
                            offset += granted;
                        }
                    }
                    ShellEvent::Exited(_) | ShellEvent::Closed => break,
                }
            }
            {
                let mut st = flow.lock().unwrap_or_else(|e| e.into_inner());
                st.on_close();
            }
            if let Some(panes_arc) = panes_weak.upgrade() {
                if let Some(removed) = panes_arc
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&pane_id)
                {
                    // H06: Remote shell exit/close uses the same unified teardown path
                    // as manual close_pane (releases port forwards, target & jump sessions,
                    // transfers, and protects unsaved local edit copies).
                    tokio::spawn(teardown_pane_session(removed));
                }
            }
        });

        Ok(SshPaneConnected {
            pane_id,
            epoch,
            stream_generation,
            host,
            port,
            username,
            sftp_ready,
            sftp_status_note,
            initial_remote_dir,
            x11_status_note,
        })
    }

    fn get_verified(
        &self,
        window_label: &str,
        pane_id: u32,
        epoch: u64,
        stream_generation: Option<u64>,
    ) -> Result<Arc<SshPaneSession>, String> {
        let panes = self.panes.lock().unwrap_or_else(|e| e.into_inner());
        let p = panes
            .get(&pane_id)
            .cloned()
            .ok_or_else(|| format!("ssh pane {pane_id} not found"))?;
        if p.window_label != window_label {
            return Err(format!("window '{window_label}' does not own pane {pane_id}"));
        }
        if p.epoch != epoch {
            return Err("STALE_CONNECTION_EPOCH".to_string());
        }
        if let Some(sg) = stream_generation {
            if p.stream_generation != sg {
                return Err("STALE_STREAM_GENERATION".to_string());
            }
        }
        Ok(p)
    }

    pub async fn write_input(
        &self,
        window_label: &str,
        pane_id: u32,
        epoch: u64,
        stream_generation: u64,
        data: &[u8],
    ) -> Result<(), String> {
        if data.is_empty() {
            return Ok(());
        }
        if data.len() > MAX_INPUT_BYTES {
            return Err(format!("input chunk exceeds {MAX_INPUT_BYTES} bytes"));
        }
        let pane = self.get_verified(window_label, pane_id, epoch, Some(stream_generation))?;
        pane.writer.write(data).await.map_err(format_ssh_error)
    }

    pub async fn resize(
        &self,
        window_label: &str,
        pane_id: u32,
        epoch: u64,
        stream_generation: u64,
        rows: u16,
        cols: u16,
    ) -> Result<(), String> {
        let pane = self.get_verified(window_label, pane_id, epoch, Some(stream_generation))?;
        pane.writer
            .resize(u32::from(cols.max(10)), u32::from(rows.max(4)))
            .await
            .map_err(format_ssh_error)
    }

    pub fn ack_bytes(
        &self,
        window_label: &str,
        pane_id: u32,
        epoch: u64,
        stream_generation: u64,
        consumed_offset: u64,
    ) -> Result<FlowMetrics, String> {
        let pane = self.get_verified(window_label, pane_id, epoch, Some(stream_generation))?;
        let mut st = pane.flow.lock().unwrap_or_else(|e| e.into_inner());
        if st.on_ack(epoch, stream_generation, consumed_offset) {
            pane.ack_notify.notify_one();
        }
        Ok(st.metrics())
    }

    pub async fn sftp_list(
        &self,
        window_label: &str,
        pane_id: u32,
        epoch: u64,
        remote_dir: &str,
    ) -> Result<(String, Vec<HarborRemoteEntry>), String> {
        let pane = self.get_verified(window_label, pane_id, epoch, None)?;
        let sftp = pane
            .sftp
            .clone()
            .ok_or_else(|| "SFTP_UNAVAILABLE".to_string())?;

        let canonical = sftp
            .canonicalize(remote_dir)
            .await
            .unwrap_or_else(|_| remote_dir.to_string());
        let raw_entries = sftp.list(&canonical).await.map_err(format_ssh_error)?;

        let mut snap = HashMap::with_capacity(raw_entries.len());
        let mut out = Vec::with_capacity(raw_entries.len());
        for e in raw_entries {
            let entry_id = pane.next_entry_id.fetch_add(1, Ordering::Relaxed);
            let full_path = if canonical.ends_with('/') {
                format!("{canonical}{}", e.name)
            } else {
                format!("{canonical}/{}", e.name)
            };
            snap.insert(entry_id, full_path);
            let kind = match e.kind {
                RemoteKind::Dir => "dir",
                RemoteKind::File => "file",
                RemoteKind::Symlink => "symlink",
                RemoteKind::Other => "other",
            };
            out.push(HarborRemoteEntry {
                entry_id,
                display_name: e.name,
                kind: kind.to_string(),
                size: e.size,
                modified: e.modified,
                permissions: e.permissions,
            });
        }
        pane.push_entry_snapshot(snap);
        out.sort_by(|a, b| {
            let a_dir = a.kind == "dir";
            let b_dir = b.kind == "dir";
            b_dir
                .cmp(&a_dir)
                .then_with(|| a.display_name.to_lowercase().cmp(&b.display_name.to_lowercase()))
        });
        Ok((canonical, out))
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn sftp_upload(
        &self,
        window_label: &str,
        pane_id: u32,
        epoch: u64,
        local_path: &Path,
        remote_dir: &str,
        overwrite: bool,
        progress_sink: ProgressSink,
    ) -> Result<u64, String> {
        let pane = self.get_verified(window_label, pane_id, epoch, None)?;
        let sftp = pane
            .sftp
            .clone()
            .ok_or_else(|| "SFTP_UNAVAILABLE".to_string())?;
        let file_name = local_path
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or_else(|| "invalid local file name".to_string())?
            .to_string();
        let remote_path = if remote_dir.ends_with('/') {
            format!("{remote_dir}{file_name}")
        } else {
            format!("{remote_dir}/{file_name}")
        };
        let total = std::fs::metadata(local_path).ok().map(|m| m.len());
        let transfer_id = self.next_transfer_id.fetch_add(1, Ordering::Relaxed);
        let cancel = CancellationToken::new();
        pane.active_transfers
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(transfer_id, cancel.clone());

        let sink_c = progress_sink.clone();
        let fname_c = file_name.clone();
        // H09: Enforce global concurrent transfer budget (max 2); queue cancellably.
        let permit = tokio::select! {
            biased;
            _ = cancel.cancelled() => None,
            p = self.transfer_semaphore.clone().acquire_owned() => p.ok(),
        };
        // H05: Do NOT drop sftp.upload via outer select! on cancel; let the transfer
        // observe `cancel` cooperatively so staged temp files & handles are cleaned up
        // and already-committed renames are never misreported as cancelled.
        let upload_res = match permit {
            None => Err("TRANSFER_CANCELLED".to_string()),
            Some(_permit) => sftp
                .upload(
                    local_path,
                    &remote_path,
                    TransferOptions {
                        overwrite,
                        ..TransferOptions::default()
                    },
                    &cancel,
                    move |done_bytes| {
                        (sink_c)(TransferProgressEvent {
                            pane_id,
                            epoch,
                            transfer_id,
                            direction: "upload".into(),
                            file_name: fname_c.clone(),
                            bytes_transferred: done_bytes,
                            total_bytes: total,
                            done: false,
                            outcome: "in_progress".into(),
                        });
                    },
                )
                .await
                .map_err(format_ssh_error),
        };
        pane.active_transfers
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&transfer_id);

        let outcome = match &upload_res {
            Ok(_) => "completed",
            Err(e) if e.contains("TRANSFER_CANCELLED") || e.contains("Cancelled") => "cancelled",
            Err(_) => "error",
        };
        let transferred = upload_res.as_ref().copied().unwrap_or(0);
        (progress_sink)(TransferProgressEvent {
            pane_id,
            epoch,
            transfer_id,
            direction: "upload".into(),
            file_name,
            bytes_transferred: transferred,
            total_bytes: total,
            done: true,
            outcome: outcome.into(),
        });
        upload_res
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn sftp_download(
        &self,
        window_label: &str,
        pane_id: u32,
        epoch: u64,
        entry_id: u64,
        local_path: &Path,
        progress_sink: ProgressSink,
    ) -> Result<u64, String> {
        let pane = self.get_verified(window_label, pane_id, epoch, None)?;
        let sftp = pane
            .sftp
            .clone()
            .ok_or_else(|| "SFTP_UNAVAILABLE".to_string())?;
        let remote_path = pane
            .resolve_entry(entry_id)
            .ok_or_else(|| format!("ENTRY_NOT_FOUND: {entry_id}"))?;
        let file_name = Path::new(&remote_path)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("download")
            .to_string();
        let transfer_id = self.next_transfer_id.fetch_add(1, Ordering::Relaxed);
        let cancel = CancellationToken::new();
        pane.active_transfers
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(transfer_id, cancel.clone());

        let sink_c = progress_sink.clone();
        let fname_c = file_name.clone();
        let permit = tokio::select! {
            biased;
            _ = cancel.cancelled() => None,
            p = self.transfer_semaphore.clone().acquire_owned() => p.ok(),
        };
        // H05 + H09: Cooperative cancellation (preserve temp cleanup) and default
        // overwrite=false so existing/case-colliding local files are never silently clobbered.
        let download_res = match permit {
            None => Err("TRANSFER_CANCELLED".to_string()),
            Some(_permit) => sftp
                .download(
                    &remote_path,
                    local_path,
                    TransferOptions {
                        overwrite: false,
                        ..TransferOptions::default()
                    },
                    &cancel,
                    move |done_bytes| {
                        (sink_c)(TransferProgressEvent {
                            pane_id,
                            epoch,
                            transfer_id,
                            direction: "download".into(),
                            file_name: fname_c.clone(),
                            bytes_transferred: done_bytes,
                            total_bytes: None,
                            done: false,
                            outcome: "in_progress".into(),
                        });
                    },
                )
                .await
                .map_err(format_ssh_error),
        };
        pane.active_transfers
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&transfer_id);

        let outcome = match &download_res {
            Ok(_) => "completed",
            Err(e) if e.contains("TRANSFER_CANCELLED") || e.contains("Cancelled") => "cancelled",
            Err(_) => "error",
        };
        let transferred = download_res.as_ref().copied().unwrap_or(0);
        (progress_sink)(TransferProgressEvent {
            pane_id,
            epoch,
            transfer_id,
            direction: "download".into(),
            file_name,
            bytes_transferred: transferred,
            total_bytes: Some(transferred),
            done: true,
            outcome: outcome.into(),
        });
        download_res
    }

    pub async fn sftp_mkdir(
        &self,
        window_label: &str,
        pane_id: u32,
        epoch: u64,
        remote_dir: &str,
        name: &str,
    ) -> Result<(), String> {
        let clean = validate_single_name(name)?;
        let pane = self.get_verified(window_label, pane_id, epoch, None)?;
        let sftp = pane
            .sftp
            .clone()
            .ok_or_else(|| "SFTP_UNAVAILABLE".to_string())?;
        let target = join_remote(remote_dir, clean);
        sftp.create_dir(&target).await.map_err(format_ssh_error)
    }

    pub async fn sftp_rename(
        &self,
        window_label: &str,
        pane_id: u32,
        epoch: u64,
        entry_id: u64,
        new_name: &str,
    ) -> Result<(), String> {
        let clean = validate_single_name(new_name)?;
        let pane = self.get_verified(window_label, pane_id, epoch, None)?;
        let sftp = pane
            .sftp
            .clone()
            .ok_or_else(|| "SFTP_UNAVAILABLE".to_string())?;
        let old_path = pane
            .resolve_entry(entry_id)
            .ok_or_else(|| format!("ENTRY_NOT_FOUND: {entry_id}"))?;
        let parent = Path::new(&old_path)
            .parent()
            .and_then(|p| p.to_str())
            .unwrap_or("/");
        let new_path = join_remote(parent, clean);
        sftp.rename(&old_path, &new_path)
            .await
            .map_err(format_ssh_error)
    }

    pub async fn sftp_delete(
        &self,
        window_label: &str,
        pane_id: u32,
        epoch: u64,
        entry_id: u64,
    ) -> Result<(), String> {
        let pane = self.get_verified(window_label, pane_id, epoch, None)?;
        let sftp = pane
            .sftp
            .clone()
            .ok_or_else(|| "SFTP_UNAVAILABLE".to_string())?;
        let remote_path = pane
            .resolve_entry(entry_id)
            .ok_or_else(|| format!("ENTRY_NOT_FOUND: {entry_id}"))?;
        sftp.delete(&remote_path).await.map_err(format_ssh_error)
    }

    pub async fn sftp_open_for_edit(
        &self,
        window_label: &str,
        pane_id: u32,
        epoch: u64,
        entry_id: u64,
        edit_root: &Path,
    ) -> Result<RemoteEditHandle, String> {
        let pane = self.get_verified(window_label, pane_id, epoch, None)?;
        let sftp = pane
            .sftp
            .clone()
            .ok_or_else(|| "SFTP_UNAVAILABLE".to_string())?;
        let remote_path = pane
            .resolve_entry(entry_id)
            .ok_or_else(|| format!("ENTRY_NOT_FOUND: {entry_id}"))?;
        let display_name = Path::new(&remote_path)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("remote-file")
            .to_string();

        let (bytes, stat) = sftp
            .read_file(&remote_path, MAX_REMOTE_EDIT_BYTES)
            .await
            .map_err(format_ssh_error)?;

        let edit_id = pane.next_edit_id.fetch_add(1, Ordering::Relaxed);
        let safe_name: String = display_name
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let pid = std::process::id();
        // H04: Cross-restart unique staging directory (never collides across app launches)
        let local_dir = edit_root.join(format!("p{pane_id}-e{epoch}-ed{edit_id}-{pid}-{now_ms}"));
        std::fs::create_dir_all(&local_dir)
            .map_err(|e| format!("failed to create remote-edit staging dir: {e}"))?;
        let local_path = local_dir.join(if safe_name.is_empty() {
            "file.txt"
        } else {
            &safe_name
        });
        std::fs::write(&local_path, &bytes)
            .map_err(|e| format!("failed to stage remote file locally: {e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&local_path, std::fs::Permissions::from_mode(0o600));
        }

        let initial_sha256 = sha256_bytes_hex(&bytes);
        pane.edits.lock().unwrap_or_else(|e| e.into_inner()).insert(
            edit_id,
            RemoteEditSession {
                remote_path: remote_path.clone(),
                local_dir,
                local_path: local_path.clone(),
                expected_stat: stat,
                last_sha256: initial_sha256.clone(),
                preserve_on_close: false,
            },
        );

        Ok(RemoteEditHandle {
            edit_id,
            pane_id,
            epoch,
            display_name,
            remote_path,
            local_path: local_path.to_string_lossy().to_string(),
            initial_sha256,
        })
    }

    pub async fn sftp_save_edited(
        &self,
        window_label: &str,
        pane_id: u32,
        epoch: u64,
        edit_id: u64,
        force_overwrite: bool,
    ) -> Result<SaveEditOutcome, String> {
        let pane = self.get_verified(window_label, pane_id, epoch, None)?;
        let sftp = pane
            .sftp
            .clone()
            .ok_or_else(|| "SFTP_UNAVAILABLE".to_string())?;
        let sess = pane
            .edits
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&edit_id)
            .cloned()
            .ok_or_else(|| format!("EDIT_SESSION_NOT_FOUND: {edit_id}"))?;

        let local_bytes = std::fs::read(&sess.local_path)
            .map_err(|e| format!("failed to read local edited copy: {e}"))?;
        let new_sha = sha256_bytes_hex(&local_bytes);
        if !force_overwrite && new_sha == sess.last_sha256 {
            return Ok(SaveEditOutcome::NoChanges);
        }

        let (exp_stat, exp_sha) = if force_overwrite {
            (None, None)
        } else {
            (Some(&sess.expected_stat), Some(sess.last_sha256.as_str()))
        };

        match sftp
            .replace_file_atomic(
                &sess.remote_path,
                &local_bytes,
                exp_stat,
                exp_sha,
                MAX_REMOTE_EDIT_BYTES,
            )
            .await
        {
            Ok(new_stat) => {
                if let Some(entry) = pane
                    .edits
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .get_mut(&edit_id)
                {
                    entry.expected_stat = new_stat;
                    entry.last_sha256 = new_sha.clone();
                    entry.preserve_on_close = false;
                }
                Ok(SaveEditOutcome::Saved {
                    bytes_written: local_bytes.len() as u64,
                    new_sha256: new_sha,
                })
            }
            Err(SshError::CommitOutcomeUnknown {
                target,
                staged_temp,
                reason,
            }) => {
                // H04: Persist recovery metadata; never silently swallow write errors
                let recovery_path = sess.local_dir.join(format!("recovery-ed{edit_id}.json"));
                let recovery_json = format!(
                    "{{\n  \"pane_id\": {pane_id},\n  \"epoch\": {epoch},\n  \"target\": {:?},\n  \"staged_temp\": {:?},\n  \"local_path\": {:?},\n  \"local_sha256\": {:?},\n  \"reason\": {:?}\n}}\n",
                    target,
                    staged_temp,
                    sess.local_path.to_string_lossy(),
                    new_sha,
                    reason
                );
                let final_reason = match std::fs::write(&recovery_path, recovery_json) {
                    Ok(()) => reason,
                    Err(e) => format!("{reason} (WARNING: recovery metadata write failed: {e})"),
                };
                if let Some(entry) = pane
                    .edits
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .get_mut(&edit_id)
                {
                    entry.preserve_on_close = true;
                }
                Ok(SaveEditOutcome::CommitOutcomeUnknown {
                    target,
                    staged_temp,
                    local_path: sess.local_path.to_string_lossy().to_string(),
                    local_sha256: new_sha,
                    recovery_file: recovery_path.to_string_lossy().to_string(),
                    reason: final_reason,
                })
            }
            Err(e) => Err(format_ssh_error(e)),
        }
    }

    pub fn sftp_discard_edit(
        &self,
        window_label: &str,
        pane_id: u32,
        epoch: u64,
        edit_id: u64,
    ) -> Result<(), String> {
        let pane = self.get_verified(window_label, pane_id, epoch, None)?;
        let maybe = pane
            .edits
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&edit_id);
        if let Some(sess) = maybe {
            if sess.preserve_on_close {
                // H04/H12-B: Do not silently delete CommitOutcomeUnknown recovery copies
                pane.edits
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .insert(edit_id, sess);
                return Err("RECOVERY_COPY_PROTECTED: inspect recovery file before removing".into());
            }
            if sess.local_dir.exists() {
                if let Err(e) = std::fs::remove_dir_all(&sess.local_dir) {
                    // H12-B: Restore entry and report cleanup failure instead of swallowing
                    pane.edits
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .insert(edit_id, sess);
                    return Err(format!("DISCARD_CLEANUP_FAILED: {e}"));
                }
            }
        }
        Ok(())
    }

    pub fn cancel_transfers(
        &self,
        window_label: &str,
        pane_id: u32,
        transfer_id: Option<u64>,
    ) -> Result<(), String> {
        let panes = self.panes.lock().unwrap_or_else(|e| e.into_inner());
        let pane = panes
            .get(&pane_id)
            .ok_or_else(|| format!("ssh pane {pane_id} not found"))?;
        if pane.window_label != window_label {
            return Err("unauthorized window".into());
        }
        let guard = pane
            .active_transfers
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(tid) = transfer_id {
            if let Some(token) = guard.get(&tid) {
                token.cancel();
            }
        } else {
            for t in guard.values() {
                t.cancel();
            }
        }
        Ok(())
    }

    pub async fn close_pane(&self, window_label: Option<&str>, pane_id: u32) {
        let maybe = {
            let mut panes = self.panes.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(expected) = window_label {
                if let Some(p) = panes.get(&pane_id) {
                    if p.window_label != expected {
                        return;
                    }
                }
            }
            panes.remove(&pane_id)
        };
        if let Some(pane) = maybe {
            teardown_pane_session(pane).await;
        }
    }

    /// Start a local loopback SSH port forward (`-L 127.0.0.1:<local_port>:<remote_host>:<remote_port>`).
    /// Always binds strictly to `127.0.0.1` for security and cancels deterministically on stop or pane close.
    pub async fn start_local_forward(
        &self,
        window_label: &str,
        pane_id: u32,
        epoch: u64,
        local_port: u16,
        remote_host: String,
        remote_port: u16,
    ) -> Result<PortForwardInfo, String> {
        let host = remote_host.trim().to_string();
        if host.is_empty() || host.contains('\0') || host.chars().any(|c| c.is_whitespace()) {
            return Err("invalid remote host".into());
        }
        if remote_port == 0 {
            return Err("remote port must be 1..65535".into());
        }
        let pane = self.get_verified(window_label, pane_id, epoch, None)?;
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", local_port))
            .await
            .map_err(|e| format!("failed to bind 127.0.0.1:{local_port}: {e}"))?;
        let bound_port = listener
            .local_addr()
            .map(|a| a.port())
            .unwrap_or(local_port);

        let forward_id = pane.next_forward_id.fetch_add(1, Ordering::Relaxed);
        let cancel = pane.cancel.child_token();
        let info = PortForwardInfo {
            forward_id,
            bind_addr: "127.0.0.1".into(),
            local_port: bound_port,
            remote_host: host.clone(),
            remote_port,
        };
        pane.forwards
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(
                forward_id,
                ActivePortForward {
                    info: info.clone(),
                    cancel: cancel.clone(),
                },
            );

        let session = pane.session.clone();
        tokio::spawn(async move {
            loop {
                let accepted = tokio::select! {
                    _ = cancel.cancelled() => break,
                    res = listener.accept() => res,
                };
                let (mut local_stream, peer_addr) = match accepted {
                    Ok(v) => v,
                    Err(_) => break,
                };
                let _ = local_stream.set_nodelay(true);
                let sess = session.clone();
                let rhost = host.clone();
                let conn_cancel = cancel.child_token();
                tokio::spawn(async move {
                    let remote = tokio::select! {
                        _ = conn_cancel.cancelled() => return,
                        r = sess.open_direct_tcpip(&rhost, remote_port, peer_addr) => r,
                    };
                    if let Ok(mut remote_stream) = remote {
                        let _ = tokio::select! {
                            _ = conn_cancel.cancelled() => Ok((0, 0)),
                            res = tokio::io::copy_bidirectional(&mut local_stream, &mut remote_stream) => res,
                        };
                    }
                });
            }
        });

        Ok(info)
    }

    pub fn stop_local_forward(
        &self,
        window_label: &str,
        pane_id: u32,
        forward_id: u64,
    ) -> Result<(), String> {
        let panes = self.panes.lock().unwrap_or_else(|e| e.into_inner());
        let pane = panes
            .get(&pane_id)
            .ok_or_else(|| format!("ssh pane {pane_id} not found"))?;
        if pane.window_label != window_label {
            return Err("UNAUTHORIZED_WINDOW_ACCESS".into());
        }
        if let Some(fwd) = pane
            .forwards
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&forward_id)
        {
            fwd.cancel.cancel();
        }
        Ok(())
    }

    pub fn list_local_forwards(
        &self,
        window_label: &str,
        pane_id: u32,
    ) -> Result<Vec<PortForwardInfo>, String> {
        let panes = self.panes.lock().unwrap_or_else(|e| e.into_inner());
        let pane = panes
            .get(&pane_id)
            .ok_or_else(|| format!("ssh pane {pane_id} not found"))?;
        if pane.window_label != window_label {
            return Err("UNAUTHORIZED_WINDOW_ACCESS".into());
        }
        let mut list: Vec<PortForwardInfo> = pane
            .forwards
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .map(|f| f.info.clone())
            .collect();
        list.sort_by_key(|f| f.forward_id);
        Ok(list)
    }

    /// Read-only remote host resource probe on an independent SSH exec channel.
    /// Never blocks or interferes with the interactive shell PTY; gracefully returns
    /// `supported: false` on non-Linux hosts or if exec is disallowed.
    pub async fn sample_remote_resources(
        &self,
        window_label: &str,
        pane_id: u32,
        epoch: u64,
    ) -> Result<RemoteResourceSample, String> {
        let sampled_at_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let session = {
            let guard = self.panes.lock().unwrap_or_else(|e| e.into_inner());
            let pane = guard
                .get(&pane_id)
                .ok_or_else(|| format!("unknown ssh pane {pane_id}"))?;
            if pane.window_label != window_label {
                return Err("UNAUTHORIZED_WINDOW_ACCESS".into());
            }
            if pane.epoch != epoch {
                return Ok(RemoteResourceSample::unsupported(sampled_at_ms));
            }
            pane.session.clone()
        };

        let out = match tokio::time::timeout(
            Duration::from_secs(3),
            session.exec(LINUX_RESOURCE_PROBE_CMD),
        )
        .await
        {
            Ok(Ok(o)) => o,
            _ => return Ok(RemoteResourceSample::unsupported(sampled_at_ms)),
        };
        let stdout = String::from_utf8_lossy(&out.stdout);
        Ok(parse_linux_resource_output(&stdout, sampled_at_ms))
    }

    pub async fn close_all(&self) {
        // Cancel all pending connection attempts immediately
        let pending_tokens: Vec<CancellationToken> = self
            .pending_connects
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .drain()
            .map(|(_, t)| t)
            .collect();
        for t in pending_tokens {
            t.cancel();
        }
        // H06 + H10: Drain all panes and tear them down concurrently within a unified 5s cap
        let panes: Vec<Arc<SshPaneSession>> = self
            .panes
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .drain()
            .map(|(_, p)| p)
            .collect();
        let mut set = tokio::task::JoinSet::new();
        for pane in panes {
            set.spawn(teardown_pane_session(pane));
        }
        let _ = tokio::time::timeout(Duration::from_secs(5), async {
            while set.join_next().await.is_some() {}
        })
        .await;
    }
}

/// H06 + H04: Unified idempotent teardown for manual close, remote shell exit, and app exit.
async fn teardown_pane_session(pane: Arc<SshPaneSession>) {
    let tokens: Vec<CancellationToken> = pane
        .active_transfers
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .drain()
        .map(|(_, t)| t)
        .collect();
    for t in tokens {
        t.cancel();
    }
    let fwd_tokens: Vec<CancellationToken> = pane
        .forwards
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .drain()
        .map(|(_, f)| f.cancel)
        .collect();
    for t in fwd_tokens {
        t.cancel();
    }
    pane.cancel.cancel();
    {
        let mut st = pane.flow.lock().unwrap_or_else(|e| e.into_inner());
        st.on_close();
    }
    pane.ack_notify.notify_waiters();

    // P07: Unified 5-second total close deadline across writer, target session, and jump tunnel
    let _ = tokio::time::timeout(Duration::from_secs(5), async {
        let _ = pane.writer.close().await;
        let _ = pane.session.disconnect().await;
        if let Some(jump) = &pane.jump_session {
            let _ = jump.disconnect().await;
        }
    })
    .await;

    // H04: Only remove verified-clean local edit copies; if reading fails, treat as dirty and preserve!
    let sessions: Vec<RemoteEditSession> = pane
        .edits
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .drain()
        .map(|(_, s)| s)
        .collect();
    for sess in sessions {
        if sess.preserve_on_close {
            continue;
        }
        let is_clean = std::fs::read(&sess.local_path)
            .map(|b| sha256_bytes_hex(&b) == sess.last_sha256)
            .unwrap_or(false);
        if is_clean {
            let _ = std::fs::remove_dir_all(&sess.local_dir);
        }
    }
}

fn validate_single_name(name: &str) -> Result<&str, String> {
    let trimmed = name.trim();
    if trimmed.is_empty()
        || trimmed == "."
        || trimmed == ".."
        || trimmed.contains('/')
        || trimmed.contains('\0')
    {
        return Err("invalid file or directory name".into());
    }
    Ok(trimmed)
}

fn join_remote(dir: &str, name: &str) -> String {
    if dir.ends_with('/') {
        format!("{dir}{name}")
    } else {
        format!("{dir}/{name}")
    }
}

fn sha256_bytes_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// Collision-free TrustDomain encoding (canonical lowercase host + port + SHA-256 suffix).
pub fn sanitize_trust_domain(host: &str, port: u16) -> String {
    let normalized = host.trim().to_ascii_lowercase();
    let mut hasher = Sha256::new();
    hasher.update(normalized.as_bytes());
    hasher.update([0]);
    hasher.update(port.to_le_bytes());
    let hash_hex: String = hasher.finalize()[..8]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    let readable: String = normalized
        .chars()
        .take(24)
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' { c } else { '_' })
        .collect();
    format!("{readable}_{port}_{hash_hex}")
}

fn parse_linux_resource_output(stdout: &str, sampled_at_ms: u64) -> RemoteResourceSample {
    let mut section = "";
    let mut cpu_total_ticks = 0u64;
    let mut cpu_idle_ticks = 0u64;
    let mut load_1m: Option<f32> = None;
    let mut mem_total_kb = 0u64;
    let mut mem_avail_kb: Option<u64> = None;
    let mut mem_free_kb = 0u64;
    let mut mem_buffers_kb = 0u64;
    let mut mem_cached_kb = 0u64;
    let mut disk_mount = String::from("/");
    let mut disk_total_kb = 0u64;
    let mut disk_used_kb = 0u64;
    let mut net_rx_bytes = 0u64;
    let mut net_tx_bytes = 0u64;

    for raw_line in stdout.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        match line {
            "---CPU---" => {
                section = "cpu";
                continue;
            }
            "---LOAD---" => {
                section = "load";
                continue;
            }
            "---MEM---" => {
                section = "mem";
                continue;
            }
            "---DISK---" => {
                section = "disk";
                continue;
            }
            "---NET---" => {
                section = "net";
                continue;
            }
            _ => {}
        }

        match section {
            "cpu" => {
                let mut parts = line.split_whitespace();
                if parts.next() == Some("cpu") {
                    let nums: Vec<u64> = parts.filter_map(|p| p.parse::<u64>().ok()).collect();
                    if nums.len() >= 4 {
                        cpu_total_ticks = nums.iter().copied().sum();
                        cpu_idle_ticks = nums[3].saturating_add(*nums.get(4).unwrap_or(&0));
                    }
                }
            }
            "load" => {
                if let Some(first) = line.split_whitespace().next() {
                    load_1m = first.parse::<f32>().ok();
                }
            }
            "mem" => {
                let mut parts = line.split_whitespace();
                if let (Some(k), Some(v)) = (parts.next(), parts.next()) {
                    if let Ok(val) = v.parse::<u64>() {
                        match k {
                            "MemTotal:" => mem_total_kb = val,
                            "MemAvailable:" => mem_avail_kb = Some(val),
                            "MemFree:" => mem_free_kb = val,
                            "Buffers:" => mem_buffers_kb = val,
                            "Cached:" => mem_cached_kb = val,
                            _ => {}
                        }
                    }
                }
            }
            "disk" => {
                let cols: Vec<&str> = line.split_whitespace().collect();
                if cols.len() >= 6 {
                    if let (Ok(tot), Ok(used)) = (cols[1].parse::<u64>(), cols[2].parse::<u64>()) {
                        disk_total_kb = tot;
                        disk_used_kb = used;
                        disk_mount = cols[5].to_string();
                    }
                }
            }
            "net" => {
                let cols: Vec<&str> = line.split_whitespace().collect();
                if cols.len() >= 2 {
                    net_rx_bytes = cols[0].parse::<u64>().unwrap_or(0);
                    net_tx_bytes = cols[1].parse::<u64>().unwrap_or(0);
                }
            }
            _ => {}
        }
    }

    if cpu_total_ticks == 0 || mem_total_kb == 0 {
        return RemoteResourceSample::unsupported(sampled_at_ms);
    }

    let avail = mem_avail_kb
        .unwrap_or_else(|| mem_free_kb.saturating_add(mem_buffers_kb).saturating_add(mem_cached_kb));
    let mem_used_kb = mem_total_kb.saturating_sub(avail);

    RemoteResourceSample {
        supported: true,
        cpu_total_ticks,
        cpu_idle_ticks,
        load_1m,
        mem_total_kb,
        mem_used_kb,
        disk_mount,
        disk_total_kb,
        disk_used_kb,
        net_rx_bytes,
        net_tx_bytes,
        sampled_at_ms,
    }
}

#[cfg(test)]
mod trust_domain_tests {
    use super::{parse_linux_resource_output, sanitize_trust_domain};

    #[test]
    fn trust_domain_encoding_is_collision_free() {
        assert_ne!(
            sanitize_trust_domain("a.b", 22),
            sanitize_trust_domain("a_b", 22)
        );
        assert_ne!(
            sanitize_trust_domain("fe80::1%en0", 22),
            sanitize_trust_domain("fe80::1%en1", 22)
        );
        assert_eq!(
            sanitize_trust_domain("Bastion.Corp", 2222),
            sanitize_trust_domain("bastion.corp", 2222)
        );
    }

    #[test]
    fn parses_linux_resource_probe_cleanly() {
        let sample = "\
---CPU---
cpu  1000 100 300 8000 200 0 0 0
---LOAD---
0.85 0.70 0.60 2/412 12345
---MEM---
MemTotal: 65536000
MemAvailable: 45536000
---DISK---
/dev/nvme0n1p1 104857600 41943040 62914560 40% /
---NET---
1048576 524288
";
        let parsed = parse_linux_resource_output(sample, 1234);
        assert!(parsed.supported);
        assert_eq!(parsed.cpu_total_ticks, 9600);
        assert_eq!(parsed.cpu_idle_ticks, 8200);
        assert_eq!(parsed.load_1m, Some(0.85));
        assert_eq!(parsed.mem_total_kb, 65536000);
        assert_eq!(parsed.mem_used_kb, 20000000);
        assert_eq!(parsed.disk_total_kb, 104857600);
        assert_eq!(parsed.disk_used_kb, 41943040);
        assert_eq!(parsed.net_rx_bytes, 1048576);
        assert_eq!(parsed.net_tx_bytes, 524288);
    }
}

fn format_ssh_error(err: SshError) -> String {
    match err {
        SshError::HostKeyChanged {
            host,
            port,
            presented,
            ..
        } => format!("HOST_KEY_CHANGED: {host}:{port} presented {presented}"),
        SshError::HostKeyRejected { host, port, .. } => {
            format!("HOST_KEY_REJECTED: {host}:{port}")
        }
        SshError::HostKeyRevoked { host, port, .. } => format!("HOST_KEY_REVOKED: {host}:{port}"),
        SshError::AuthFailed => "AUTH_REJECTED: authentication failed".into(),
        SshError::Modified(path) => {
            format!("REMOTE_MODIFIED_CONFLICT: {path} was modified on the server since you opened it")
        }
        SshError::AtomicReplaceUnsupported { target, .. } => {
            format!("TRANSFER_CONFLICT: destination exists ({target}); safe atomic replace required")
        }
        SshError::CommitOutcomeUnknown { target, reason, .. } => {
            format!("COMMIT_OUTCOME_UNKNOWN: {target} ({reason})")
        }
        SshError::Cancelled => "TRANSFER_CANCELLED".into(),
        other => other.to_string(),
    }
}
