pub mod flow_control;
pub mod pty_manager;

use flow_control::FlowMetrics;
use pty_manager::{CreatedPane, FrameSink, PtyManager};
use std::sync::Arc;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{Emitter, Manager, RunEvent, State, WebviewWindow};

fn verify_main_window(window: &WebviewWindow) -> Result<&str, String> {
    let label = window.label();
    if label != "main" {
        return Err(format!("unauthorized window label: {label}"));
    }
    Ok(label)
}

#[tauri::command]
fn create_pane(
    window: WebviewWindow,
    rows: u16,
    cols: u16,
    manager: State<'_, Arc<PtyManager>>,
) -> Result<CreatedPane, String> {
    let label = verify_main_window(&window)?;
    manager.create_pane(label, rows, cols, None, &[])
}

#[tauri::command]
fn start_pane(
    window: WebviewWindow,
    pane_id: u32,
    epoch: u64,
    stream_generation: u64,
    on_frame: Channel<InvokeResponseBody>,
    manager: State<'_, Arc<PtyManager>>,
) -> Result<(), String> {
    let label = verify_main_window(&window)?;
    let sink: FrameSink = Arc::new(move |frame: Vec<u8>| {
        on_frame
            .send(InvokeResponseBody::Raw(frame))
            .map_err(|e| format!("channel send failed: {e}"))
    });
    manager.start_pane(label, pane_id, epoch, stream_generation, sink)
}

#[tauri::command]
fn write_pane_input(
    window: WebviewWindow,
    pane_id: u32,
    epoch: u64,
    stream_generation: u64,
    data: Vec<u8>,
    manager: State<'_, Arc<PtyManager>>,
) -> Result<(), String> {
    let label = verify_main_window(&window)?;
    manager.write_input(label, pane_id, epoch, stream_generation, &data)
}

#[tauri::command]
fn resize_pane(
    window: WebviewWindow,
    pane_id: u32,
    epoch: u64,
    stream_generation: u64,
    rows: u16,
    cols: u16,
    manager: State<'_, Arc<PtyManager>>,
) -> Result<(), String> {
    let label = verify_main_window(&window)?;
    manager.resize(label, pane_id, epoch, stream_generation, rows, cols)
}

#[tauri::command]
fn ack_pane_bytes(
    window: WebviewWindow,
    pane_id: u32,
    epoch: u64,
    stream_generation: u64,
    consumed_offset: u64,
    manager: State<'_, Arc<PtyManager>>,
) -> Result<FlowMetrics, String> {
    let label = verify_main_window(&window)?;
    manager.ack_bytes(label, pane_id, epoch, stream_generation, consumed_offset)
}

#[tauri::command]
fn close_pane(
    window: WebviewWindow,
    pane_id: u32,
    manager: State<'_, Arc<PtyManager>>,
) -> Result<(), String> {
    let label = verify_main_window(&window)?;
    manager.close_pane(Some(label), pane_id);
    Ok(())
}

#[tauri::command]
fn get_pane_metrics(
    window: WebviewWindow,
    pane_id: u32,
    epoch: u64,
    stream_generation: u64,
    manager: State<'_, Arc<PtyManager>>,
) -> Result<FlowMetrics, String> {
    let label = verify_main_window(&window)?;
    manager.metrics(label, pane_id, epoch, stream_generation)
}

fn build_native_menu(app: &tauri::AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let new_tab = MenuItem::with_id(app, "new-tab", "New Tab", true, Some("CmdOrCtrl+T"))?;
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

    let edit_menu = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;

    Menu::with_items(app, &[&app_menu, &shell_menu, &edit_menu])
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let pty_manager = Arc::new(PtyManager::new());
    let pty_for_exit = pty_manager.clone();

    let app = tauri::Builder::default()
        .manage(pty_manager)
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
            create_pane,
            start_pane,
            write_pane_input,
            resize_pane,
            ack_pane_bytes,
            close_pane,
            get_pane_metrics,
        ])
        .build(tauri::generate_context!())
        .expect("error while building HarborTerm M0-A");

    app.run(move |_app_handle, event| {
        if matches!(event, RunEvent::Exit) {
            pty_for_exit.close_all();
        }
    });
}
