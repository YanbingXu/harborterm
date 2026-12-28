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
    ShellEvent, ShellWriter, SshError, SshSession, Target, TransferOptions,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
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

/// Max size for M5 remote-edit local staging (10 MiB).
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
pub struct SaveEditResult {
    pub bytes_written: u64,
    pub new_sha256: String,
    pub modified_changed: bool,
}

#[derive(Debug, Clone)]
struct RemoteEditSession {
    remote_path: String,
    local_dir: PathBuf,
    local_path: PathBuf,
    expected_stat: RemoteStat,
    last_sha256: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct TransferProgressEvent {
    pub pane_id: u32,
    pub transfer_id: u64,
    pub direction: String,
    pub file_name: String,
    pub bytes_transferred: u64,
    pub total_bytes: Option<u64>,
    pub done: bool,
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
}

impl KbdInteractive for InteractiveKbd {
    fn answer<'a>(
        &'a self,
        request: &'a KbdRequest,
    ) -> Pin<Box<dyn Future<Output = KbdAnswers> + Send + 'a>> {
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
        Box::pin(async move {
            match tokio::time::timeout(Duration::from_secs(120), rx).await {
                Ok(Ok(answers)) => answers,
                _ => {
                    pending
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .remove(&challenge_id);
                    None
                }
            }
        })
    }
}

struct InteractiveDecider {
    pending: Arc<Mutex<HashMap<u64, oneshot::Sender<HostKeyDecision>>>>,
    next_challenge: Arc<AtomicU64>,
    prompt_sink: HostKeyPromptSink,
}

impl HostKeyDecider for InteractiveDecider {
    fn decide<'a>(
        &'a self,
        info: &'a HostKeyInfo,
    ) -> Pin<Box<dyn Future<Output = HostKeyDecision> + Send + 'a>> {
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
        Box::pin(async move {
            match tokio::time::timeout(Duration::from_secs(120), rx).await {
                Ok(Ok(decision)) => decision,
                _ => {
                    pending
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .remove(&challenge_id);
                    HostKeyDecision::Reject
                }
            }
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
    transfer_cancel: Mutex<CancellationToken>,
    entries: Mutex<HashMap<u64, String>>,
    next_entry_id: AtomicU64,
    edits: Mutex<HashMap<u64, RemoteEditSession>>,
    next_edit_id: AtomicU64,
}

pub struct SshManager {
    known_hosts_path: PathBuf,
    next_pane_id: AtomicU32,
    next_challenge_id: Arc<AtomicU64>,
    next_transfer_id: AtomicU64,
    global_in_flight: Arc<AtomicUsize>,
    pending_host_keys: Arc<Mutex<HashMap<u64, oneshot::Sender<HostKeyDecision>>>>,
    pending_kbd: Arc<Mutex<HashMap<u64, oneshot::Sender<KbdAnswers>>>>,
    panes: Arc<Mutex<HashMap<u32, Arc<SshPaneSession>>>>,
}

impl SshManager {
    pub fn new(known_hosts_path: PathBuf) -> Self {
        Self {
            known_hosts_path,
            next_pane_id: AtomicU32::new(10_000),
            next_challenge_id: Arc::new(AtomicU64::new(1)),
            next_transfer_id: AtomicU64::new(1),
            global_in_flight: Arc::new(AtomicUsize::new(0)),
            pending_host_keys: Arc::new(Mutex::new(HashMap::new())),
            pending_kbd: Arc::new(Mutex::new(HashMap::new())),
            panes: Arc::new(Mutex::new(HashMap::new())),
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
            let _ = std::fs::create_dir_all(parent);
        }

        let decider = Arc::new(InteractiveDecider {
            pending: self.pending_host_keys.clone(),
            next_challenge: self.next_challenge_id.clone(),
            prompt_sink,
        });
        let known_hosts = Arc::new(FileKnownHosts::new(self.known_hosts_path.clone()));
        let mut opts = ConnectOptions::new(known_hosts, decider);
        opts.connect_timeout = Duration::from_secs(15);
        opts.timeout = Duration::from_secs(130);
        opts.keepalive = Some(Duration::from_secs(15));
        if let Some(ksink) = kbd_sink {
            opts.kbd = Some(Arc::new(InteractiveKbd {
                pending: self.pending_kbd.clone(),
                next_challenge: self.next_challenge_id.clone(),
                prompt_sink: ksink,
            }));
        }

        let target = Target {
            host: host.clone(),
            port,
            user: username.clone(),
        };

        let (jump_session, sess) = if let Some(j) = jump {
            let jump_target = Target {
                host: j.host,
                port: j.port,
                user: j.username,
            };
            let j_sess = SshSession::connect(&jump_target, &j.auth, &opts)
                .await
                .map_err(|e| format!("jump host error: {}", format_ssh_error(e)))?;
            let j_arc = Arc::new(j_sess);
            let target_sess = SshSession::connect_via(j_arc.clone(), &target, &auth, &opts)
                .await
                .map_err(format_ssh_error)?;
            (Some(j_arc), target_sess)
        } else {
            let target_sess = SshSession::connect(&target, &auth, &opts)
                .await
                .map_err(format_ssh_error)?;
            (None, target_sess)
        };
        let session = Arc::new(sess);

        let shell = session
            .open_shell(u32::from(cols.max(10)), u32::from(rows.max(4)))
            .await
            .map_err(format_ssh_error)?;
        let (mut shell_reader, shell_writer) = shell.split();

        let (sftp, sftp_ready, sftp_status_note, initial_remote_dir) = match session.sftp().await {
            Ok(client) => {
                let cwd = client
                    .canonicalize(".")
                    .await
                    .unwrap_or_else(|_| "/".to_string());
                (Some(Arc::new(client)), true, "Ready".to_string(), cwd)
            }
            Err(e) => (
                None,
                false,
                format!("Degraded (SFTP unavailable: {e})"),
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
            transfer_cancel: Mutex::new(CancellationToken::new()),
            entries: Mutex::new(HashMap::new()),
            next_entry_id: AtomicU64::new(1),
            edits: Mutex::new(HashMap::new()),
            next_edit_id: AtomicU64::new(1),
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
                panes_arc
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&pane_id);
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

        let mut table = pane.entries.lock().unwrap_or_else(|e| e.into_inner());
        table.clear();
        let mut out = Vec::with_capacity(raw_entries.len());
        for e in raw_entries {
            let entry_id = pane.next_entry_id.fetch_add(1, Ordering::Relaxed);
            let full_path = if canonical.ends_with('/') {
                format!("{canonical}{}", e.name)
            } else {
                format!("{canonical}/{}", e.name)
            };
            table.insert(entry_id, full_path);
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
        let cancel = {
            let mut guard = pane.transfer_cancel.lock().unwrap_or_else(|e| e.into_inner());
            let token = CancellationToken::new();
            *guard = token.clone();
            token
        };

        let sink_c = progress_sink.clone();
        let fname_c = file_name.clone();
        let bytes = sftp
            .upload(
                local_path,
                &remote_path,
                TransferOptions::default(),
                &cancel,
                move |done_bytes| {
                    (sink_c)(TransferProgressEvent {
                        pane_id,
                        transfer_id,
                        direction: "upload".into(),
                        file_name: fname_c.clone(),
                        bytes_transferred: done_bytes,
                        total_bytes: total,
                        done: false,
                    });
                },
            )
            .await
            .map_err(format_ssh_error)?;

        (progress_sink)(TransferProgressEvent {
            pane_id,
            transfer_id,
            direction: "upload".into(),
            file_name,
            bytes_transferred: bytes,
            total_bytes: total,
            done: true,
        });
        Ok(bytes)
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
            .entries
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&entry_id)
            .cloned()
            .ok_or_else(|| format!("ENTRY_NOT_FOUND: {entry_id}"))?;
        let file_name = Path::new(&remote_path)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("download")
            .to_string();
        let transfer_id = self.next_transfer_id.fetch_add(1, Ordering::Relaxed);
        let cancel = {
            let mut guard = pane.transfer_cancel.lock().unwrap_or_else(|e| e.into_inner());
            let token = CancellationToken::new();
            *guard = token.clone();
            token
        };

        let sink_c = progress_sink.clone();
        let fname_c = file_name.clone();
        let bytes = sftp
            .download(
                &remote_path,
                local_path,
                TransferOptions {
                    overwrite: true,
                    ..TransferOptions::default()
                },
                &cancel,
                move |done_bytes| {
                    (sink_c)(TransferProgressEvent {
                        pane_id,
                        transfer_id,
                        direction: "download".into(),
                        file_name: fname_c.clone(),
                        bytes_transferred: done_bytes,
                        total_bytes: None,
                        done: false,
                    });
                },
            )
            .await
            .map_err(format_ssh_error)?;

        (progress_sink)(TransferProgressEvent {
            pane_id,
            transfer_id,
            direction: "download".into(),
            file_name,
            bytes_transferred: bytes,
            total_bytes: Some(bytes),
            done: true,
        });
        Ok(bytes)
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
            .entries
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&entry_id)
            .cloned()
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
            .entries
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&entry_id)
            .cloned()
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
            .entries
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&entry_id)
            .cloned()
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
        let local_dir = edit_root.join(format!("p{pane_id}-e{epoch}-ed{edit_id}"));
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

        let initial_sha256 = sha256_hex(&bytes);
        pane.edits.lock().unwrap_or_else(|e| e.into_inner()).insert(
            edit_id,
            RemoteEditSession {
                remote_path: remote_path.clone(),
                local_dir,
                local_path: local_path.clone(),
                expected_stat: stat,
                last_sha256: initial_sha256.clone(),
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
    ) -> Result<SaveEditResult, String> {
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
        let new_sha = sha256_hex(&local_bytes);
        if !force_overwrite && new_sha == sess.last_sha256 {
            return Ok(SaveEditResult {
                bytes_written: 0,
                new_sha256: new_sha,
                modified_changed: false,
            });
        }

        let expected = if force_overwrite {
            None
        } else {
            Some(&sess.expected_stat)
        };
        let new_stat = sftp
            .replace_file_checked(&sess.remote_path, &local_bytes, expected)
            .await
            .map_err(format_ssh_error)?;

        if let Some(entry) = pane
            .edits
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get_mut(&edit_id)
        {
            entry.expected_stat = new_stat;
            entry.last_sha256 = new_sha.clone();
        }

        Ok(SaveEditResult {
            bytes_written: local_bytes.len() as u64,
            new_sha256: new_sha,
            modified_changed: true,
        })
    }

    pub fn sftp_discard_edit(
        &self,
        window_label: &str,
        pane_id: u32,
        epoch: u64,
        edit_id: u64,
    ) -> Result<(), String> {
        let pane = self.get_verified(window_label, pane_id, epoch, None)?;
        if let Some(sess) = pane
            .edits
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&edit_id)
        {
            let _ = std::fs::remove_dir_all(&sess.local_dir);
        }
        Ok(())
    }

    pub fn cancel_transfers(&self, window_label: &str, pane_id: u32) -> Result<(), String> {
        let panes = self.panes.lock().unwrap_or_else(|e| e.into_inner());
        let pane = panes
            .get(&pane_id)
            .ok_or_else(|| format!("ssh pane {pane_id} not found"))?;
        if pane.window_label != window_label {
            return Err("unauthorized window".into());
        }
        pane.transfer_cancel
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .cancel();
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
            pane.transfer_cancel
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .cancel();
            pane.cancel.cancel();
            {
                let mut st = pane.flow.lock().unwrap_or_else(|e| e.into_inner());
                st.on_close();
            }
            pane.ack_notify.notify_waiters();
            let _ = pane.writer.close().await;
            let _ = pane.session.disconnect().await;
            if let Some(jump) = &pane.jump_session {
                let _ = jump.disconnect().await;
            }
            let dirs: Vec<PathBuf> = pane
                .edits
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .drain()
                .map(|(_, s)| s.local_dir)
                .collect();
            for d in dirs {
                let _ = std::fs::remove_dir_all(d);
            }
        }
    }

    pub async fn close_all(&self) {
        let ids: Vec<u32> = self
            .panes
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .keys()
            .copied()
            .collect();
        for id in ids {
            self.close_pane(None, id).await;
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

fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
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
