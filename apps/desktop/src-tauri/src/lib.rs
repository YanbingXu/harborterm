use harborterm_core::flow_control::FlowMetrics;
use harborterm_core::keychain;
use harborterm_core::protocol_ssh::Auth;
use harborterm_core::pty_manager::{CreatedPane, FrameSink, PtyManager};
use harborterm_core::ssh_config::{parse_ssh_config_file, SshConfigImportReport};
use harborterm_core::ssh_manager::{
    HarborRemoteEntry, HostKeyAnswer, HostKeyPromptSink, JumpHopConfig, KbdPromptSink,
    ProgressSink, RemoteEditHandle, SaveEditResult, SshManager, SshPaneConnected,
};
use harborterm_core::storage::{AuthMethodKind, ProfileStore, SshProfile};
use serde::Serialize;
use std::path::PathBuf;
use std::sync::Arc;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{Emitter, Manager, RunEvent, State, WebviewWindow};

struct AppState {
    profiles: Arc<ProfileStore>,
    pty: Arc<PtyManager>,
    ssh: Arc<SshManager>,
    edit_root: PathBuf,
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

// --- SQLite Profile Commands ---

#[tauri::command]
fn list_profiles(window: WebviewWindow, state: State<'_, AppState>) -> Result<Vec<SshProfile>, String> {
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
    state.profiles.upsert_profile(&profile).map_err(|e| e.to_string())
}

#[tauri::command]
fn delete_profile(
    window: WebviewWindow,
    id: String,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    let _ = verify_main_window(&window)?;
    let _ = keychain::delete_profile_secret(&id);
    state.profiles.delete_profile(&id).map_err(|e| e.to_string())
}

#[tauri::command]
fn has_profile_secret(window: WebviewWindow, profile_id: String) -> Result<bool, String> {
    let _ = verify_main_window(&window)?;
    Ok(keychain::has_profile_secret(&profile_id))
}

#[tauri::command]
fn save_profile_secret(
    window: WebviewWindow,
    profile_id: String,
    secret: String,
) -> Result<(), String> {
    let _ = verify_main_window(&window)?;
    keychain::save_profile_secret(&profile_id, &secret)
}

#[tauri::command]
fn delete_profile_secret(window: WebviewWindow, profile_id: String) -> Result<(), String> {
    let _ = verify_main_window(&window)?;
    keychain::delete_profile_secret(&profile_id)
}

#[tauri::command]
fn toggle_favorite(
    window: WebviewWindow,
    id: String,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    let _ = verify_main_window(&window)?;
    state.profiles.toggle_favorite(&id).map_err(|e| e.to_string())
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
        state
            .profiles
            .upsert_profile(profile)
            .map_err(|e| e.to_string())?;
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

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn connect_ssh_pane(
    window: WebviewWindow,
    profile_id: Option<String>,
    host: String,
    port: u16,
    username: String,
    auth_method: AuthMethodKind,
    secret: Option<String>,
    key_path: Option<String>,
    jump_profile_id: Option<String>,
    jump_secret: Option<String>,
    rows: u16,
    cols: u16,
    on_frame: Channel<InvokeResponseBody>,
    state: State<'_, AppState>,
) -> Result<SshPaneConnected, String> {
    let label = verify_main_window(&window)?.to_string();

    // If no inline secret was provided and profile_id is known, check scoped macOS Keychain
    let effective_secret = match secret.filter(|s| !s.is_empty()) {
        Some(s) => Some(s),
        None => match profile_id.as_deref().filter(|s| !s.trim().is_empty()) {
            Some(pid) => keychain::load_profile_secret(pid).ok().flatten(),
            None => None,
        },
    };

    let auth = build_auth(auth_method, effective_secret, key_path)?;

    let jump = match jump_profile_id.filter(|s| !s.trim().is_empty()) {
        Some(jid) => {
            let jp = state
                .profiles
                .get_profile(&jid)
                .map_err(|e| e.to_string())?
                .ok_or_else(|| format!("jump profile '{jid}' not found"))?;
            let eff_jump_secret = match jump_secret.filter(|s| !s.is_empty()) {
                Some(s) => Some(s),
                None => keychain::load_profile_secret(&jid).ok().flatten(),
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
        .connect_pane(
            &label,
            host,
            port,
            username,
            auth,
            jump,
            rows,
            cols,
            prompt_sink,
            Some(kbd_sink),
            frame_sink,
        )
        .await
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
    local_path: String,
    remote_dir: String,
    state: State<'_, AppState>,
) -> Result<u64, String> {
    let label = verify_main_window(&window)?.to_string();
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
            &PathBuf::from(local_path),
            &remote_dir,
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
    local_path: String,
    state: State<'_, AppState>,
) -> Result<u64, String> {
    let label = verify_main_window(&window)?.to_string();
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
            &PathBuf::from(local_path),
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
    // Open the staged local copy in macOS default text editor (-t) safely without invoking a shell
    let _ = std::process::Command::new("/usr/bin/open")
        .args(["-t", &handle.local_path])
        .spawn();
    Ok(handle)
}

#[tauri::command]
async fn sftp_save_edited(
    window: WebviewWindow,
    pane_id: u32,
    epoch: u64,
    edit_id: u64,
    force_overwrite: bool,
    state: State<'_, AppState>,
) -> Result<SaveEditResult, String> {
    let label = verify_main_window(&window)?.to_string();
    state
        .ssh
        .sftp_save_edited(&label, pane_id, epoch, edit_id, force_overwrite)
        .await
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
    state: State<'_, AppState>,
) -> Result<(), String> {
    let label = verify_main_window(&window)?;
    state.ssh.cancel_transfers(label, pane_id)
}

fn build_native_menu(app: &tauri::AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let new_tab = MenuItem::with_id(app, "new-tab", "New Local Tab", true, Some("CmdOrCtrl+T"))?;
    let split_h = MenuItem::with_id(
        app,
        "split-horizontal",
        "Split Horizontally",
        true,
        Some("CmdOrCtrl+D"),
    )?;
    let split_v = MenuItem::with_id(
        app,
        "split-vertical",
        "Split Vertically",
        true,
        Some("CmdOrCtrl+Shift+D"),
    )?;
    let close_pane_item =
        MenuItem::with_id(app, "close-pane", "Close Pane", true, Some("CmdOrCtrl+W"))?;

    let app_menu = Submenu::with_items(
        app,
        "HarborTerm",
        true,
        &[
            &PredefinedMenuItem::about(app, None, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, None)?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::quit(app, None)?,
        ],
    )?;

    let shell_menu = Submenu::with_items(
        app,
        "Shell",
        true,
        &[
            &new_tab,
            &PredefinedMenuItem::separator(app)?,
            &split_h,
            &split_v,
            &PredefinedMenuItem::separator(app)?,
            &close_pane_item,
        ],
    )?;

    let find_item = MenuItem::with_id(app, "find-terminal", "Find...", true, Some("CmdOrCtrl+F"))?;

    let edit_menu = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &find_item,
        ],
    )?;

    Menu::with_items(app, &[&app_menu, &shell_menu, &edit_menu])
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
    let pty = Arc::new(PtyManager::new());
    let ssh = Arc::new(SshManager::new(data_dir.join("known_hosts")));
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
            answer_host_key,
            answer_kbd_interactive,
            write_ssh_input,
            resize_ssh_pane,
            ack_ssh_bytes,
            close_ssh_pane,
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
