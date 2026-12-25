pub mod flow_control;
pub mod pty_manager;

use flow_control::FlowMetrics;
use pty_manager::{CreatedPane, FrameSink, PtyManager};
use std::sync::Arc;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{Emitter, Manager, RunEvent, State};

#[tauri::command]
fn create_pane(
    rows: u16,
    cols: u16,
    on_frame: Channel<InvokeResponseBody>,
    manager: State<'_, Arc<PtyManager>>,
) -> Result<CreatedPane, String> {
    let sink: FrameSink = Arc::new(move |frame: Vec<u8>| {
        on_frame
            .send(InvokeResponseBody::Raw(frame))
            .map_err(|e| format!("channel send failed: {e}"))
    });
    manager.create_pane(rows, cols, None, &[], sink)
}

#[tauri::command]
fn write_pane_input(
    pane_id: u32,
    data: Vec<u8>,
    manager: State<'_, Arc<PtyManager>>,
) -> Result<(), String> {
    manager.write_input(pane_id, &data)
}

#[tauri::command]
fn resize_pane(
    pane_id: u32,
    rows: u16,
    cols: u16,
    manager: State<'_, Arc<PtyManager>>,
) -> Result<(), String> {
    manager.resize(pane_id, rows, cols)
}

#[tauri::command]
fn ack_pane_bytes(
    pane_id: u32,
    epoch: u64,
    stream_generation: u64,
    consumed_offset: u64,
    manager: State<'_, Arc<PtyManager>>,
) -> Result<(), String> {
    manager.ack_bytes(pane_id, epoch, stream_generation, consumed_offset)
}

#[tauri::command]
fn close_pane(pane_id: u32, manager: State<'_, Arc<PtyManager>>) {
    manager.close_pane(pane_id);
}

#[tauri::command]
fn get_pane_metrics(
    pane_id: u32,
    manager: State<'_, Arc<PtyManager>>,
) -> Result<FlowMetrics, String> {
    manager.metrics(pane_id)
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
