use harborterm_core::flow_control::FlowMetrics;
use harborterm_core::keychain;
use harborterm_core::protocol_ssh::Auth;
use harborterm_core::pty_manager::{CreatedPane, FrameSink, PtyManager};
use harborterm_core::ssh_config::{parse_ssh_config_file, SshConfigImportReport};
use harborterm_core::ssh_manager::{
    probe_local_x11, HarborRemoteEntry, HostKeyAnswer, HostKeyPromptSink, JumpHopConfig,
    KbdPromptSink, PortForwardInfo, ProgressSink, RemoteEditHandle, RemoteResourceSample,
    SaveEditOutcome, SshManager, SshPaneConnected, X11ProbeStatus,
};
use harborterm_core::storage::{AuthMethodKind, ProfileStore, SshProfile};
use serde::Serialize;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{DragDropEvent, Emitter, Manager, RunEvent, State, WebviewWindow, WindowEvent};
use tauri_plugin_dialog::{DialogExt, FilePath};

const FILE_GRANT_TTL: Duration = Duration::from_secs(300);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum GrantKind {
    Upload,
    Download,
}

#[derive(Debug, Clone)]
struct FileGrantRecord {
    kind: GrantKind,
    window_label: String,
    path: PathBuf,
    expires_at: Instant,
}

#[derive(Debug, Clone, Serialize)]
struct LocalFileGrant {
    grant_id: String,
    file_name: String,
}

struct AppState {
    profiles: Arc<ProfileStore>,
    pty: Arc<PtyManager>,
    ssh: Arc<SshManager>,
    edit_root: PathBuf,
    file_grants: Mutex<HashMap<String, FileGrantRecord>>,
    next_grant_id: AtomicU64,
}

impl AppState {
    fn register_grant(&self, window_label: &str, kind: GrantKind, path: PathBuf) -> LocalFileGrant {
        let seq = self.next_grant_id.fetch_add(1, Ordering::Relaxed);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let grant_id = format!("grant-{}-{seq}-{:x}", std::process::id(), nanos);
        let file_name = path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("file")
            .to_string();
        let now = Instant::now();
        let mut guard = self.file_grants.lock().unwrap_or_else(|e| e.into_inner());
        guard.retain(|_, rec| rec.expires_at > now);
        guard.insert(
            grant_id.clone(),
            FileGrantRecord {
                kind,
                window_label: window_label.to_string(),
                path,
                expires_at: now + FILE_GRANT_TTL,
            },
        );
        LocalFileGrant {
            grant_id,
            file_name,
        }
    }

    fn consume_grant(
        &self,
        window_label: &str,
        grant_id: &str,
        expected: GrantKind,
    ) -> Result<PathBuf, String> {
        let now = Instant::now();
        let mut guard = self.file_grants.lock().unwrap_or_else(|e| e.into_inner());
        guard.retain(|_, rec| rec.expires_at > now);
        match guard.remove(grant_id) {
            Some(rec) if rec.kind == expected && rec.window_label == window_label => Ok(rec.path),
            Some(_) => Err("UNAUTHORIZED_FILE_GRANT_PURPOSE".into()),
            None => Err("INVALID_OR_EXPIRED_FILE_GRANT".into()),
        }
    }
}

/// Unified backend Profile upsert policy shared by both manual edits and `~/.ssh/config` import.
/// If any security-relevant identity field changes, revokes the old Keychain secret and blocks
/// updating if revocation fails (defense-in-depth alongside identity-bound Keychain slots).
fn upsert_profile_with_keychain_policy(
    state: &AppState,
    profile: &SshProfile,
) -> Result<(), String> {
    if let Some(old) = state
        .profiles
        .get_profile(&profile.id)
        .map_err(|e| e.to_string())?
    {
        if keychain::auth_identity_fingerprint(&old)
            != keychain::auth_identity_fingerprint(profile)
        {
            keychain::delete_profile_secret(&old)?;
        }
    }
    state
        .profiles
        .upsert_profile(profile)
        .map_err(|e| e.to_string())
}

#[derive(Debug, Serialize)]
struct SftpListResponse {
    canonical_dir: String,
    entries: Vec<HarborRemoteEntry>,
}

fn verify_main_window(window: &WebviewWindow) -> Result<&str, String> {
    let label = window.label();
    if label != "main" {
        return Err(format!("unauthorized window label: {label}"));
    }
    Ok(label)
}

fn file_path_to_pathbuf(fp: FilePath) -> Result<PathBuf, String> {
    fp.into_path()
        .map_err(|_| "selected item is not a local filesystem path".to_string())
}

// --- SQLite Profile & Scoped Keychain Commands ---

#[tauri::command]
fn probe_x11_status(window: WebviewWindow) -> Result<X11ProbeStatus, String> {
    let _ = verify_main_window(&window)?;
    Ok(probe_local_x11())
}

#[tauri::command]
fn list_profiles(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<Vec<SshProfile>, String> {
    let _ = verify_main_window(&window)?;
    state.profiles.list_profiles().map_err(|e| e.to_string())
}

#[tauri::command]
fn upsert_profile(
    window: WebviewWindow,
    profile: SshProfile,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let _ = verify_main_window(&window)?;
    upsert_profile_with_keychain_policy(&state, &profile)
}

#[tauri::command]
fn delete_profile(
    window: WebviewWindow,
    id: String,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    let _ = verify_main_window(&window)?;
    if let Some(old) = state.profiles.get_profile(&id).map_err(|e| e.to_string())? {
        keychain::delete_profile_secret(&old)?;
    }
    state.profiles.delete_profile(&id).map_err(|e| e.to_string())
}

#[tauri::command]
fn has_profile_secret(
    window: WebviewWindow,
    profile_id: String,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    let _ = verify_main_window(&window)?;
    let Some(profile) = state
        .profiles
        .get_profile(&profile_id)
        .map_err(|e| e.to_string())?
    else {
        return Ok(false);
    };
    Ok(keychain::has_profile_secret(&profile))
}

#[tauri::command]
fn save_profile_secret(
    window: WebviewWindow,
    profile_id: String,
    secret: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let _ = verify_main_window(&window)?;
    let profile = state
        .profiles
        .get_profile(&profile_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("profile '{profile_id}' not found"))?;
    keychain::save_profile_secret(&profile, &secret)
}

#[tauri::command]
fn delete_profile_secret(
    window: WebviewWindow,
    profile_id: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let _ = verify_main_window(&window)?;
    if let Some(profile) = state
        .profiles
        .get_profile(&profile_id)
        .map_err(|e| e.to_string())?
    {
        keychain::delete_profile_secret(&profile)?;
    }
    Ok(())
}

#[tauri::command]
fn toggle_favorite(
    window: WebviewWindow,
    id: String,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    let _ = verify_main_window(&window)?;
    state
        .profiles
        .toggle_favorite(&id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn import_ssh_config(
    window: WebviewWindow,
    path: Option<String>,
    state: State<'_, AppState>,
) -> Result<SshConfigImportReport, String> {
    let _ = verify_main_window(&window)?;
    let home = std::env::var("HOME").ok();
    let cfg_path = match path.filter(|s| !s.trim().is_empty()) {
        Some(p) => PathBuf::from(p),
        None => {
            let h = home
                .as_deref()
                .ok_or_else(|| "HOME environment variable is not set".to_string())?;
            PathBuf::from(h).join(".ssh/config")
        }
    };
    let report = parse_ssh_config_file(&cfg_path, home.as_deref())?;
    for profile in &report.imported {
        upsert_profile_with_keychain_policy(&state, profile)?;
    }
    Ok(report)
}

fn build_auth(
    auth_method: AuthMethodKind,
    secret: Option<String>,
    key_path: Option<String>,
) -> Result<Auth, String> {
    match auth_method {
        AuthMethodKind::Password => Ok(Auth::Password(secret.unwrap_or_default().into())),
        AuthMethodKind::KeyFile => {
            let p = key_path
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| "key_path is required for key_file auth".to_string())?;
            Ok(Auth::KeyFile {
                path: PathBuf::from(p),
                passphrase: secret.filter(|s| !s.is_empty()).map(Into::into),
            })
        }
        AuthMethodKind::Agent => {
            let sock = std::env::var("SSH_AUTH_SOCK")
                .map_err(|_| "SSH_AUTH_SOCK is not set for SSH Agent authentication".to_string())?;
            Ok(Auth::Agent {
                socket: PathBuf::from(sock),
            })
        }
    }
}

// --- Local PTY Commands ---

#[tauri::command]
fn create_local_pane(
    window: WebviewWindow,
    rows: u16,
    cols: u16,
    state: State<'_, AppState>,
) -> Result<CreatedPane, String> {
    let label = verify_main_window(&window)?;
    state.pty.create_pane(label, rows, cols, None, &[])
}

#[tauri::command]
fn start_local_pane(
    window: WebviewWindow,
    pane_id: u32,
    epoch: u64,
    stream_generation: u64,
    on_frame: Channel<InvokeResponseBody>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let label = verify_main_window(&window)?;
    let sink: FrameSink = Arc::new(move |frame: Vec<u8>| {
        on_frame
            .send(InvokeResponseBody::Raw(frame))
            .map_err(|e| format!("channel send failed: {e}"))
    });
    state
        .pty
        .start_pane(label, pane_id, epoch, stream_generation, sink)
}

#[tauri::command]
fn write_local_input(
    window: WebviewWindow,
    pane_id: u32,
    epoch: u64,
    stream_generation: u64,
    data: Vec<u8>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let label = verify_main_window(&window)?;
    state
        .pty
        .write_input(label, pane_id, epoch, stream_generation, &data)
}

#[tauri::command]
fn resize_local_pane(
    window: WebviewWindow,
    pane_id: u32,
    epoch: u64,
    stream_generation: u64,
    rows: u16,
    cols: u16,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let label = verify_main_window(&window)?;
    state
        .pty
        .resize(label, pane_id, epoch, stream_generation, rows, cols)
}

#[tauri::command]
fn ack_local_bytes(
    window: WebviewWindow,
    pane_id: u32,
    epoch: u64,
    stream_generation: u64,
    consumed_offset: u64,
    state: State<'_, AppState>,
) -> Result<FlowMetrics, String> {
    let label = verify_main_window(&window)?;
    state
        .pty
        .ack_bytes(label, pane_id, epoch, stream_generation, consumed_offset)
}

#[tauri::command]
fn close_local_pane(
    window: WebviewWindow,
    pane_id: u32,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let label = verify_main_window(&window)?;
    state.pty.close_pane(Some(label), pane_id);
    Ok(())
}

// --- SSH + Same-Transport SFTP Commands ---

/// P0-1: Target host/port/username/auth_method/key_path/jump_profile_id are derived
/// strictly from the backend SQLite ProfileStore by `profile_id` — never trusted from frontend IPC.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn connect_ssh_pane(
    window: WebviewWindow,
    profile_id: String,
    connect_request_id: Option<String>,
    secret: Option<String>,
    jump_secret: Option<String>,
    rows: u16,
    cols: u16,
    on_frame: Channel<InvokeResponseBody>,
    state: State<'_, AppState>,
) -> Result<SshPaneConnected, String> {
    let label = verify_main_window(&window)?.to_string();

    let profile = state
        .profiles
        .get_profile(&profile_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("profile '{profile_id}' not found"))?;

    let effective_secret = match secret.filter(|s| !s.is_empty()) {
        Some(s) => Some(s),
        None => keychain::load_profile_secret(&profile).ok().flatten(),
    };

    let auth = build_auth(
        profile.auth_method.clone(),
        effective_secret,
        profile.key_path.clone(),
    )?;

    let jump = match profile.jump_profile_id.as_deref().filter(|s| !s.trim().is_empty()) {
        Some(jid) => {
            let jp = state
                .profiles
                .get_profile(jid)
                .map_err(|e| e.to_string())?
                .ok_or_else(|| format!("jump profile '{jid}' not found"))?;
            let eff_jump_secret = match jump_secret.filter(|s| !s.is_empty()) {
                Some(s) => Some(s),
                None => keychain::load_profile_secret(&jp).ok().flatten(),
            };
            let j_auth = build_auth(jp.auth_method, eff_jump_secret, jp.key_path)?;
            Some(JumpHopConfig {
                host: jp.host,
                port: jp.port,
                username: jp.username,
                auth: j_auth,
            })
        }
        None => None,
    };

    let win_for_prompt = window.clone();
    let prompt_sink: HostKeyPromptSink = Arc::new(move |prompt| {
        let _ = win_for_prompt.emit("harborterm://host-key-prompt", prompt);
    });
    let win_for_kbd = window.clone();
    let kbd_sink: KbdPromptSink = Arc::new(move |challenge| {
        let _ = win_for_kbd.emit("harborterm://kbd-prompt", challenge);
    });
    let frame_sink: FrameSink = Arc::new(move |frame: Vec<u8>| {
        on_frame
            .send(InvokeResponseBody::Raw(frame))
            .map_err(|e| format!("ssh channel send failed: {e}"))
    });

    state
        .ssh
        .connect_pane_cancellable(
            &label,
            connect_request_id.as_deref(),
            profile.host,
            profile.port,
            profile.username,
            auth,
            jump,
            profile.forward_x11,
            rows,
            cols,
            prompt_sink,
            Some(kbd_sink),
            frame_sink,
        )
        .await
}

#[tauri::command]
fn cancel_ssh_connect(
    window: WebviewWindow,
    request_id: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let _ = verify_main_window(&window)?;
    state.ssh.cancel_connect(&request_id);
    Ok(())
}

#[tauri::command]
fn answer_host_key(
    window: WebviewWindow,
    challenge_id: u64,
    answer: HostKeyAnswer,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let _ = verify_main_window(&window)?;
    state.ssh.answer_host_key(challenge_id, answer)
}

#[tauri::command]
fn answer_kbd_interactive(
    window: WebviewWindow,
    challenge_id: u64,
    answers: Option<Vec<String>>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let _ = verify_main_window(&window)?;
    state.ssh.answer_kbd_interactive(challenge_id, answers)
}

#[tauri::command]
async fn write_ssh_input(
    window: WebviewWindow,
    pane_id: u32,
    epoch: u64,
    stream_generation: u64,
    data: Vec<u8>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let label = verify_main_window(&window)?.to_string();
    state
        .ssh
        .write_input(&label, pane_id, epoch, stream_generation, &data)
        .await
}

#[tauri::command]
async fn resize_ssh_pane(
    window: WebviewWindow,
    pane_id: u32,
    epoch: u64,
    stream_generation: u64,
    rows: u16,
    cols: u16,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let label = verify_main_window(&window)?.to_string();
    state
        .ssh
        .resize(&label, pane_id, epoch, stream_generation, rows, cols)
        .await
}

#[tauri::command]
fn ack_ssh_bytes(
    window: WebviewWindow,
    pane_id: u32,
    epoch: u64,
    stream_generation: u64,
    consumed_offset: u64,
    state: State<'_, AppState>,
) -> Result<FlowMetrics, String> {
    let label = verify_main_window(&window)?;
    state
        .ssh
        .ack_bytes(label, pane_id, epoch, stream_generation, consumed_offset)
}

#[tauri::command]
async fn close_ssh_pane(
    window: WebviewWindow,
    pane_id: u32,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let label = verify_main_window(&window)?.to_string();
    state.ssh.close_pane(Some(&label), pane_id).await;
    Ok(())
}

// --- P0-2: Backend-authorized local file grant commands ---

#[tauri::command]
async fn pick_upload_file(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<Option<LocalFileGrant>, String> {
    let label = verify_main_window(&window)?.to_string();
    let picked = tokio::task::spawn_blocking(move || window.dialog().file().blocking_pick_file())
        .await
        .map_err(|e| format!("dialog task failed: {e}"))?;
    match picked {
        Some(fp) => {
            let path = file_path_to_pathbuf(fp)?;
            Ok(Some(state.register_grant(&label, GrantKind::Upload, path)))
        }
        None => Ok(None),
    }
}

#[tauri::command]
async fn pick_download_path(
    window: WebviewWindow,
    default_name: String,
    state: State<'_, AppState>,
) -> Result<Option<LocalFileGrant>, String> {
    let label = verify_main_window(&window)?.to_string();
    let picked = tokio::task::spawn_blocking(move || {
        window
            .dialog()
            .file()
            .set_file_name(&default_name)
            .blocking_save_file()
    })
    .await
    .map_err(|e| format!("dialog task failed: {e}"))?;
    match picked {
        Some(fp) => {
            let path = file_path_to_pathbuf(fp)?;
            Ok(Some(state.register_grant(&label, GrantKind::Download, path)))
        }
        None => Ok(None),
    }
}

#[tauri::command]
async fn sftp_list(
    window: WebviewWindow,
    pane_id: u32,
    epoch: u64,
    remote_dir: String,
    state: State<'_, AppState>,
) -> Result<SftpListResponse, String> {
    let label = verify_main_window(&window)?.to_string();
    let (canonical_dir, entries) = state
        .ssh
        .sftp_list(&label, pane_id, epoch, &remote_dir)
        .await?;
    Ok(SftpListResponse {
        canonical_dir,
        entries,
    })
}

#[tauri::command]
async fn sftp_upload(
    window: WebviewWindow,
    pane_id: u32,
    epoch: u64,
    grant_id: String,
    remote_dir: String,
    overwrite: Option<bool>,
    state: State<'_, AppState>,
) -> Result<u64, String> {
    let label = verify_main_window(&window)?.to_string();
    let local_path = state.consume_grant(&label, &grant_id, GrantKind::Upload)?;
    let win_c = window.clone();
    let progress_sink: ProgressSink = Arc::new(move |ev| {
        let _ = win_c.emit("harborterm://transfer-progress", ev);
    });
    state
        .ssh
        .sftp_upload(
            &label,
            pane_id,
            epoch,
            &local_path,
            &remote_dir,
            overwrite.unwrap_or(false),
            progress_sink,
        )
        .await
}

#[tauri::command]
async fn sftp_download(
    window: WebviewWindow,
    pane_id: u32,
    epoch: u64,
    entry_id: u64,
    grant_id: String,
    state: State<'_, AppState>,
) -> Result<u64, String> {
    let label = verify_main_window(&window)?.to_string();
    let local_path = state.consume_grant(&label, &grant_id, GrantKind::Download)?;
    let win_c = window.clone();
    let progress_sink: ProgressSink = Arc::new(move |ev| {
        let _ = win_c.emit("harborterm://transfer-progress", ev);
    });
    state
        .ssh
        .sftp_download(
            &label,
            pane_id,
            epoch,
            entry_id,
            &local_path,
            progress_sink,
        )
        .await
}

#[tauri::command]
async fn sftp_mkdir(
    window: WebviewWindow,
    pane_id: u32,
    epoch: u64,
    remote_dir: String,
    name: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let label = verify_main_window(&window)?.to_string();
    state
        .ssh
        .sftp_mkdir(&label, pane_id, epoch, &remote_dir, &name)
        .await
}

#[tauri::command]
async fn sftp_rename(
    window: WebviewWindow,
    pane_id: u32,
    epoch: u64,
    entry_id: u64,
    new_name: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let label = verify_main_window(&window)?.to_string();
    state
        .ssh
        .sftp_rename(&label, pane_id, epoch, entry_id, &new_name)
        .await
}

#[tauri::command]
async fn sftp_delete(
    window: WebviewWindow,
    pane_id: u32,
    epoch: u64,
    entry_id: u64,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let label = verify_main_window(&window)?.to_string();
    state
        .ssh
        .sftp_delete(&label, pane_id, epoch, entry_id)
        .await
}

#[tauri::command]
async fn sftp_open_for_edit(
    window: WebviewWindow,
    pane_id: u32,
    epoch: u64,
    entry_id: u64,
    state: State<'_, AppState>,
) -> Result<RemoteEditHandle, String> {
    let label = verify_main_window(&window)?.to_string();
    let handle = state
        .ssh
        .sftp_open_for_edit(&label, pane_id, epoch, entry_id, &state.edit_root)
        .await?;
    let _ = std::process::Command::new("/usr/bin/open")
        .args(["-t", &handle.local_path])
        .spawn();
    Ok(handle)
}

#[tauri::command]
async fn sftp_save_edited(
    window: WebviewWindow,
    _pane_id: u32,
    _epoch: u64,
    _edit_id: u64,
    _force_overwrite: bool,
    _state: State<'_, AppState>,
) -> Result<SaveEditOutcome, String> {
    let _ = verify_main_window(&window)?;
    // H04 (P1): Production remote-file overwrite remains locked until all M5
    // acceptance gates pass. Local copies remain preserved for Save-As / manual upload.
    Err("M5_OVERWRITE_DISABLED: Remote in-place overwrite is locked pending M5 verification. Use SFTP Upload / Save-As instead.".into())
}

#[tauri::command]
fn sftp_discard_edit(
    window: WebviewWindow,
    pane_id: u32,
    epoch: u64,
    edit_id: u64,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let label = verify_main_window(&window)?;
    state.ssh.sftp_discard_edit(label, pane_id, epoch, edit_id)
}

#[tauri::command]
fn sftp_cancel(
    window: WebviewWindow,
    pane_id: u32,
    transfer_id: Option<u64>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let label = verify_main_window(&window)?;
    state.ssh.cancel_transfers(label, pane_id, transfer_id)
}

#[tauri::command]
async fn ssh_sample_resources(
    window: WebviewWindow,
    pane_id: u32,
    epoch: u64,
    state: State<'_, AppState>,
) -> Result<RemoteResourceSample, String> {
    let label = verify_main_window(&window)?.to_string();
    state
        .ssh
        .sample_remote_resources(&label, pane_id, epoch)
        .await
}

#[tauri::command]
async fn ssh_start_local_forward(
    window: WebviewWindow,
    pane_id: u32,
    epoch: u64,
    local_port: u16,
    remote_host: String,
    remote_port: u16,
    state: State<'_, AppState>,
) -> Result<PortForwardInfo, String> {
    let label = verify_main_window(&window)?.to_string();
    state
        .ssh
        .start_local_forward(&label, pane_id, epoch, local_port, remote_host, remote_port)
        .await
}

#[tauri::command]
fn ssh_stop_local_forward(
    window: WebviewWindow,
    pane_id: u32,
    forward_id: u64,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let label = verify_main_window(&window)?;
    state.ssh.stop_local_forward(label, pane_id, forward_id)
}

#[tauri::command]
fn ssh_list_local_forwards(
    window: WebviewWindow,
    pane_id: u32,
    state: State<'_, AppState>,
) -> Result<Vec<PortForwardInfo>, String> {
    let label = verify_main_window(&window)?;
    state.ssh.list_local_forwards(label, pane_id)
}

/// Strictly validated external HTTP/HTTPS URL opener (no arbitrary shell or file execution).
#[tauri::command]
fn open_external_url(window: WebviewWindow, url: String) -> Result<(), String> {
    verify_main_window(&window)?;
    let trimmed = url.trim();
    if trimmed.len() > 2048
        || !(trimmed.starts_with("https://") || trimmed.starts_with("http://"))
        || trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err("INVALID_EXTERNAL_URL".into());
    }
    std::process::Command::new("/usr/bin/open")
        .arg("--")
        .arg(trimmed)
        .spawn()
        .map_err(|e| format!("failed to open URL: {e}"))?;
    Ok(())
}

const MAX_CLIPBOARD_BYTES: usize = 4 * 1024 * 1024;

/// Truncate a UTF-8 byte slice to at most `max_bytes` without splitting a multi-byte character.
fn truncate_utf8_boundary(bytes: &[u8], max_bytes: usize) -> &[u8] {
    if bytes.len() <= max_bytes {
        return bytes;
    }
    let mut end = max_bytes;
    while end > 0 && (bytes[end] & 0b1100_0000) == 0b1000_0000 {
        end -= 1;
    }
    &bytes[..end]
}

/// macOS GUI apps launched from Finder do not inherit `LANG` / `LC_CTYPE`,
/// causing `/usr/bin/pbcopy` and `/usr/bin/pbpaste` to fall back to non-UTF-8
/// encodings (e.g. GB18030 / MacRoman) and corrupt CJK/Unicode text.
fn configure_utf8_locale(cmd: &mut std::process::Command) -> &mut std::process::Command {
    cmd.env_remove("LC_ALL")
        .env("LANG", "en_US.UTF-8")
        .env("LC_CTYPE", "UTF-8")
}

#[tauri::command]
fn clipboard_write_text(window: WebviewWindow, text: String) -> Result<(), String> {
    verify_main_window(&window)?;
    if text.len() > MAX_CLIPBOARD_BYTES {
        return Err("CLIPBOARD_TEXT_TOO_LARGE".into());
    }
    use std::io::Write;
    let mut cmd = std::process::Command::new("/usr/bin/pbcopy");
    configure_utf8_locale(&mut cmd);
    let mut child = cmd
        .stdin(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| format!("failed to invoke pbcopy: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(text.as_bytes())
            .map_err(|e| format!("pbcopy write failed: {e}"))?;
    }
    let status = child.wait().map_err(|e| format!("pbcopy wait failed: {e}"))?;
    if !status.success() {
        return Err("pbcopy exited with error".into());
    }
    Ok(())
}

#[tauri::command]
fn clipboard_read_text(window: WebviewWindow) -> Result<String, String> {
    verify_main_window(&window)?;
    let mut cmd = std::process::Command::new("/usr/bin/pbpaste");
    configure_utf8_locale(&mut cmd);
    let output = cmd
        .output()
        .map_err(|e| format!("failed to invoke pbpaste: {e}"))?;
    if !output.status.success() {
        return Err("pbpaste exited with error".into());
    }
    let bytes = truncate_utf8_boundary(&output.stdout, MAX_CLIPBOARD_BYTES);
    Ok(String::from_utf8_lossy(bytes).into_owned())
}

fn build_native_menu(app: &tauri::AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let settings_item =
        MenuItem::with_id(app, "open-settings", "偏好设置…", true, Some("CmdOrCtrl+,"))?;

    let app_menu = Submenu::with_items(
        app,
        "HarborTerm",
        true,
        &[
            &PredefinedMenuItem::about(app, None, None)?,
            &PredefinedMenuItem::separator(app)?,
            &settings_item,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, None)?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::quit(app, None)?,
        ],
    )?;

    // 会话 (Session)
    let new_tab = MenuItem::with_id(app, "new-tab", "新建本地终端", true, Some("CmdOrCtrl+T"))?;
    let new_ssh = MenuItem::with_id(app, "new-ssh", "新建 SSH 会话…", true, Some("CmdOrCtrl+Shift+N"))?;
    let import_ssh = MenuItem::with_id(app, "import-ssh-config", "导入 ~/.ssh/config", true, None::<&str>)?;
    let reconnect_ssh = MenuItem::with_id(app, "reconnect-ssh", "重连当前 SSH", true, None::<&str>)?;
    let split_h = MenuItem::with_id(app, "split-horizontal", "左右分屏", true, Some("CmdOrCtrl+D"))?;
    let split_v = MenuItem::with_id(app, "split-vertical", "上下分屏", true, Some("CmdOrCtrl+Shift+D"))?;
    let close_pane_item = MenuItem::with_id(app, "close-pane", "关闭当前窗格 / 标签", true, Some("CmdOrCtrl+W"))?;

    let session_menu = Submenu::with_items(
        app,
        "会话",
        true,
        &[
            &new_tab,
            &new_ssh,
            &import_ssh,
            &PredefinedMenuItem::separator(app)?,
            &reconnect_ssh,
            &PredefinedMenuItem::separator(app)?,
            &split_h,
            &split_v,
            &PredefinedMenuItem::separator(app)?,
            &close_pane_item,
        ],
    )?;

    // 编辑 (Edit)
    let clear_terminal = MenuItem::with_id(app, "clear-terminal", "清空终端屏幕", true, None::<&str>)?;
    let edit_menu = Submenu::with_items(
        app,
        "编辑",
        true,
        &[
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &clear_terminal,
        ],
    )?;

    // 搜索 (Search)
    let find_item = MenuItem::with_id(app, "find-terminal", "在终端中查找…", true, Some("CmdOrCtrl+F"))?;
    let cmd_palette = MenuItem::with_id(app, "command-palette", "全局命令面板 / 快速连会话…", true, Some("CmdOrCtrl+K"))?;
    let search_history = MenuItem::with_id(app, "toggle-history", "历史命令与常用片段", true, Some("CmdOrCtrl+Shift+H"))?;
    let search_menu = Submenu::with_items(
        app,
        "搜索",
        true,
        &[&cmd_palette, &find_item, &search_history],
    )?;

    // 转到 (Go)
    let prev_tab = MenuItem::with_id(app, "prev-tab", "上一个标签页", true, Some("CmdOrCtrl+Shift+["))?;
    let next_tab = MenuItem::with_id(app, "next-tab", "下一个标签页", true, Some("CmdOrCtrl+Shift+]"))?;
    let focus_sftp = MenuItem::with_id(app, "focus-sftp", "切换到 SFTP 文件栏", true, None::<&str>)?;
    let focus_sessions = MenuItem::with_id(app, "focus-sessions", "切换到会话列表", true, None::<&str>)?;
    let go_menu = Submenu::with_items(
        app,
        "转到",
        true,
        &[
            &prev_tab,
            &next_tab,
            &PredefinedMenuItem::separator(app)?,
            &focus_sessions,
            &focus_sftp,
        ],
    )?;

    // 查看 (View)
    let toggle_sidebar = MenuItem::with_id(app, "toggle-sidebar", "显示 / 隐藏左侧边栏", true, Some("CmdOrCtrl+\\"))?;
    let toggle_history_view = MenuItem::with_id(app, "toggle-history", "显示 / 隐藏历史命令抽屉", true, None::<&str>)?;
    let toggle_resources = MenuItem::with_id(app, "toggle-resources", "显示 / 隐藏底部资源监控", true, None::<&str>)?;
    let zoom_in = MenuItem::with_id(app, "zoom-in", "放大字号", true, Some("CmdOrCtrl+="))?;
    let zoom_out = MenuItem::with_id(app, "zoom-out", "缩小字号", true, Some("CmdOrCtrl+-"))?;
    let zoom_reset = MenuItem::with_id(app, "zoom-reset", "重置字号", true, Some("CmdOrCtrl+0"))?;
    let view_menu = Submenu::with_items(
        app,
        "查看",
        true,
        &[
            &toggle_sidebar,
            &toggle_history_view,
            &toggle_resources,
            &PredefinedMenuItem::separator(app)?,
            &zoom_in,
            &zoom_out,
            &zoom_reset,
        ],
    )?;

    // 工具 (Tools)
    let toggle_broadcast = MenuItem::with_id(app, "toggle-broadcast", "多窗格同步输入 (Multi-Exec)", true, Some("CmdOrCtrl+Shift+I"))?;
    let port_forwards = MenuItem::with_id(app, "open-tunnels", "SSH 端口转发 (Tunneling)…", true, None::<&str>)?;
    let x11_diag = MenuItem::with_id(app, "x11-diagnostics", "X11 转发环境检测", true, None::<&str>)?;
    let tools_menu = Submenu::with_items(
        app,
        "工具",
        true,
        &[
            &toggle_broadcast,
            &port_forwards,
            &PredefinedMenuItem::separator(app)?,
            &x11_diag,
        ],
    )?;

    // 窗口 (Window)
    let window_menu = Submenu::with_items(
        app,
        "窗口",
        true,
        &[
            &PredefinedMenuItem::minimize(app, None)?,
            &PredefinedMenuItem::fullscreen(app, None)?,
        ],
    )?;

    // 帮助 (Help)
    let shortcuts_help = MenuItem::with_id(app, "open-settings", "快捷键与偏好设置", true, None::<&str>)?;
    let help_menu = Submenu::with_items(app, "帮助", true, &[&shortcuts_help])?;

    Menu::with_items(
        app,
        &[
            &app_menu,
            &session_menu,
            &edit_menu,
            &search_menu,
            &go_menu,
            &view_menu,
            &tools_menu,
            &window_menu,
            &help_menu,
        ],
    )
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let data_dir = std::env::var("HARBORTERM_DATA_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| {
            std::env::var("HOME")
                .map(|h| PathBuf::from(h).join("Library/Application Support/HarborTerm"))
                .unwrap_or_else(|_| PathBuf::from("/tmp/HarborTerm"))
        });

    let profiles = Arc::new(
        ProfileStore::open(&data_dir.join("harborterm.sqlite"))
            .expect("failed to open HarborTerm SQLite profile store"),
    );
    // H10: Single shared 16 MiB global in-flight flow-control budget across local PTY and SSH panes
    let shared_in_flight = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let pty = Arc::new(PtyManager::with_global_budget(shared_in_flight.clone()));
    let ssh = Arc::new(SshManager::with_global_budget(
        data_dir.join("known_hosts"),
        shared_in_flight,
    ));
    let edit_root = data_dir.join("remote-edit");

    let pty_exit = pty.clone();
    let ssh_exit = ssh.clone();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(AppState {
            profiles,
            pty,
            ssh,
            edit_root,
            file_grants: Mutex::new(HashMap::new()),
            next_grant_id: AtomicU64::new(1),
        })
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            if let WindowEvent::DragDrop(ev) = event {
                match ev {
                    DragDropEvent::Enter { .. } | DragDropEvent::Over { .. } => {
                        let _ = window.emit("harborterm://native-drop-hover", true);
                    }
                    DragDropEvent::Leave => {
                        let _ = window.emit("harborterm://native-drop-hover", false);
                    }
                    DragDropEvent::Drop { paths, .. } => {
                        let _ = window.emit("harborterm://native-drop-hover", false);
                        let label = window.label().to_string();
                        let state = window.state::<AppState>();
                        let grants: Vec<LocalFileGrant> = paths
                            .iter()
                            .filter(|p| p.is_file())
                            .map(|p| state.register_grant(&label, GrantKind::Upload, p.clone()))
                            .collect();
                        if !grants.is_empty() {
                            let _ = window.emit("harborterm://native-drop-grants", grants);
                        }
                    }
                    _ => {}
                }
            }
        })
        .setup(|app| {
            let menu = build_native_menu(app.handle())?;
            app.set_menu(menu)?;
            app.on_menu_event(|app_handle, event| {
                let id = event.id().as_ref().to_string();
                if let Some(win) = app_handle.get_webview_window("main") {
                    let _ = win.emit("harborterm://menu-action", id);
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            probe_x11_status,
            list_profiles,
            upsert_profile,
            delete_profile,
            has_profile_secret,
            save_profile_secret,
            delete_profile_secret,
            toggle_favorite,
            import_ssh_config,
            create_local_pane,
            start_local_pane,
            write_local_input,
            resize_local_pane,
            ack_local_bytes,
            close_local_pane,
            connect_ssh_pane,
            cancel_ssh_connect,
            answer_host_key,
            answer_kbd_interactive,
            write_ssh_input,
            resize_ssh_pane,
            ack_ssh_bytes,
            close_ssh_pane,
            pick_upload_file,
            pick_download_path,
            sftp_list,
            sftp_upload,
            sftp_download,
            sftp_mkdir,
            sftp_rename,
            sftp_delete,
            sftp_open_for_edit,
            sftp_save_edited,
            sftp_discard_edit,
            sftp_cancel,
            ssh_sample_resources,
            ssh_start_local_forward,
            ssh_stop_local_forward,
            ssh_list_local_forwards,
            open_external_url,
            clipboard_write_text,
            clipboard_read_text,
        ])
        .build(tauri::generate_context!())
        .expect("error while building HarborTerm");

    app.run(move |_app_handle, event| {
        if matches!(event, RunEvent::Exit) {
            pty_exit.close_all();
            tauri::async_runtime::block_on(ssh_exit.close_all());
        }
    });
}
