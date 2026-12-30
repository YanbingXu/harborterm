//! Local PTY manager using portable-pty with:
//! - Two-phase create + start (eliminates first-frame race)
//! - Per-window ownership, epoch/generation verification, and pane limits
//! - Strict atomic byte-quota reservation (never exceeds 1 MiB/pane or 16 MiB global)
//! - Non-blocking bounded writer thread + dedicated high-priority control slot (Ctrl+C)
//! - Deterministic lifecycle state machine and bounded teardown

use crate::flow_control::{
    encode_binary_frame, FlowControlState, FlowMetrics, TerminalFrameHeader, CHUNK_SIZE,
};
use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::sync::mpsc::{self, SyncSender, TrySendError};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

pub const MAX_PANES_PER_WINDOW: usize = 16;
pub const MAX_INPUT_BYTES: usize = 64 * 1024;
const WRITER_QUEUE_CAPACITY: usize = 64;
const CLOSE_DEADLINE: Duration = Duration::from_secs(2);

pub type FrameSink = Arc<dyn Fn(Vec<u8>) -> Result<(), String> + Send + Sync>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
pub enum PaneLifecycle {
    Created,
    Running,
    Closing,
    Closed,
}

enum WriteMsg {
    Data(Vec<u8>),
    Shutdown,
}

struct PaneSession {
    window_label: String,
    epoch: u64,
    stream_generation: u64,
    lifecycle: Mutex<PaneLifecycle>,
    /// High-priority control bytes (e.g., Ctrl+C 0x03) bypass queued paste writes.
    priority_ctrl: Arc<Mutex<Vec<u8>>>,
    write_tx: SyncSender<WriteMsg>,
    master: Arc<Mutex<Option<Box<dyn MasterPty + Send>>>>,
    child: Arc<Mutex<Box<dyn portable_pty::Child + Send + Sync>>>,
    reader_pending: Mutex<Option<Box<dyn Read + Send>>>,
    flow: Arc<(Mutex<FlowControlState>, Condvar)>,
    reader_handle: Mutex<Option<JoinHandle<()>>>,
    writer_handle: Mutex<Option<JoinHandle<()>>>,
    closed_flag: Arc<AtomicBool>,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct CreatedPane {
    pub pane_id: u32,
    pub epoch: u64,
    pub stream_generation: u64,
}

pub struct PtyManager {
    next_pane_id: AtomicU32,
    global_in_flight: Arc<AtomicUsize>,
    panes: Arc<Mutex<HashMap<u32, Arc<PaneSession>>>>,
}

impl Default for PtyManager {
    fn default() -> Self {
        Self::new()
    }
}

impl PtyManager {
    pub fn new() -> Self {
        Self::with_global_budget(Arc::new(AtomicUsize::new(0)))
    }

    /// H10: Share a single global in-flight byte counter with `SshManager`
    /// so mixed local + SSH workloads obey the app-wide 16 MiB budget.
    pub fn with_global_budget(global_in_flight: Arc<AtomicUsize>) -> Self {
        Self {
            next_pane_id: AtomicU32::new(1),
            global_in_flight,
            panes: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// Phase 1: Create PTY and bind ownership, without starting reader stream yet.
    pub fn create_pane(
        &self,
        window_label: &str,
        rows: u16,
        cols: u16,
        program: Option<&str>,
        args: &[&str],
    ) -> Result<CreatedPane, String> {
        {
            let panes = self.panes.lock().unwrap_or_else(|e| e.into_inner());
            let count = panes
                .values()
                .filter(|p| p.window_label == window_label)
                .count();
            if count >= MAX_PANES_PER_WINDOW {
                return Err(format!(
                    "window '{}' reached max panes limit ({})",
                    window_label, MAX_PANES_PER_WINDOW
                ));
            }
        }

        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: rows.max(4),
                cols: cols.max(10),
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("openpty failed: {e}"))?;

        let shell_prog = program
            .map(ToString::to_string)
            .or_else(|| std::env::var("SHELL").ok())
            .unwrap_or_else(|| "/bin/zsh".to_string());

        let mut cmd = CommandBuilder::new(&shell_prog);
        if args.is_empty() && program.is_none() {
            cmd.arg("-l");
        } else {
            for a in args {
                cmd.arg(*a);
            }
        }
        cmd.env("TERM", "xterm-256color");
        cmd.env("LANG", "en_US.UTF-8");

        // H02 Shell Integration: For interactive local zsh sessions, inject a
        // read-only temporary ZDOTDIR wrapper that sources the user's real zsh
        // rc files untouched and registers a `preexec` hook emitting OSC 633;E.
        // Hidden-echo prompts (sudo/ssh/OTP/REPL/Vim) never invoke preexec.
        if args.is_empty()
            && program.is_none()
            && (shell_prog == "zsh" || shell_prog.ends_with("/zsh"))
        {
            if let Some(zdot_dir) = prepare_zsh_shell_integration_dir() {
                if let Ok(orig) = std::env::var("ZDOTDIR") {
                    if !orig.is_empty() && orig != zdot_dir.to_string_lossy() {
                        cmd.env("HARBORTERM_ORIG_ZDOTDIR", orig);
                    }
                }
                cmd.env("ZDOTDIR", zdot_dir.to_string_lossy().as_ref());
            }
        }

        let mut child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| format!("spawn_command failed: {e}"))?;
        drop(pair.slave);

        let reader = match pair.master.try_clone_reader() {
            Ok(r) => r,
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("try_clone_reader failed: {e}"));
            }
        };
        let mut writer = match pair.master.take_writer() {
            Ok(w) => w,
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("take_writer failed: {e}"));
            }
        };

        let pane_id = self.next_pane_id.fetch_add(1, Ordering::Relaxed);
        let epoch: u64 = 1;
        let stream_generation: u64 = 1;
        let closed_flag = Arc::new(AtomicBool::new(false));
        let priority_ctrl = Arc::new(Mutex::new(Vec::<u8>::new()));
        let priority_ctrl_w = priority_ctrl.clone();
        let closed_w = closed_flag.clone();
        let (write_tx, write_rx) = mpsc::sync_channel::<WriteMsg>(WRITER_QUEUE_CAPACITY);

        let writer_handle = std::thread::Builder::new()
            .name(format!("pty-writer-{pane_id}"))
            .spawn(move || {
                loop {
                    // Always drain high-priority control bytes first (e.g. Ctrl+C)
                    let ctrl = {
                        let mut q = priority_ctrl_w.lock().unwrap_or_else(|e| e.into_inner());
                        std::mem::take(&mut *q)
                    };
                    if !ctrl.is_empty() && (writer.write_all(&ctrl).is_err() || writer.flush().is_err()) {
                        break;
                    }
                    if closed_w.load(Ordering::Acquire) {
                        break;
                    }
                    match write_rx.recv_timeout(Duration::from_millis(10)) {
                        Ok(WriteMsg::Data(bytes)) => {
                            if writer.write_all(&bytes).is_err() || writer.flush().is_err() {
                                break;
                            }
                        }
                        Ok(WriteMsg::Shutdown) => break,
                        Err(mpsc::RecvTimeoutError::Timeout) => continue,
                        Err(mpsc::RecvTimeoutError::Disconnected) => break,
                    }
                }
            })
            .map_err(|e| {
                let _ = child.kill();
                let _ = child.wait();
                format!("spawn writer thread failed: {e}")
            })?;

        let flow = Arc::new((
            Mutex::new(FlowControlState::new(
                epoch,
                stream_generation,
                self.global_in_flight.clone(),
            )),
            Condvar::new(),
        ));

        let session = Arc::new(PaneSession {
            window_label: window_label.to_string(),
            epoch,
            stream_generation,
            lifecycle: Mutex::new(PaneLifecycle::Created),
            priority_ctrl,
            write_tx,
            master: Arc::new(Mutex::new(Some(pair.master))),
            child: Arc::new(Mutex::new(child)),
            reader_pending: Mutex::new(Some(reader)),
            flow,
            reader_handle: Mutex::new(None),
            writer_handle: Mutex::new(Some(writer_handle)),
            closed_flag,
        });

        self.panes
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(pane_id, session);

        Ok(CreatedPane {
            pane_id,
            epoch,
            stream_generation,
        })
    }

    /// Phase 2: Start streaming after frontend has bound pane_id/epoch/generation.
    pub fn start_pane(
        &self,
        window_label: &str,
        pane_id: u32,
        epoch: u64,
        stream_generation: u64,
        sink: FrameSink,
    ) -> Result<(), String> {
        let session = self.get_verified_session(window_label, pane_id, epoch, stream_generation)?;
        let mut reader = {
            let mut lc = session.lifecycle.lock().unwrap_or_else(|e| e.into_inner());
            if *lc != PaneLifecycle::Created {
                return Err(format!("pane {pane_id} already started or closed ({:?})", *lc));
            }
            let r = session
                .reader_pending
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .take()
                .ok_or_else(|| format!("pane {pane_id} reader missing"))?;
            *lc = PaneLifecycle::Running;
            r
        };

        let flow_reader = session.flow.clone();
        let closed_reader = session.closed_flag.clone();
        let panes_weak = Arc::downgrade(&self.panes);
        let child_for_eof = session.child.clone();

        let reader_handle = std::thread::Builder::new()
            .name(format!("pty-reader-{pane_id}"))
            .spawn(move || {
                let mut buf = vec![0u8; CHUNK_SIZE];
                loop {
                    let reserved = {
                        let (lock, cvar) = &*flow_reader;
                        let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
                        loop {
                            if st.closed || closed_reader.load(Ordering::Acquire) {
                                break 0;
                            }
                            let g = st.try_reserve_budget(CHUNK_SIZE);
                            if g > 0 {
                                break g;
                            }
                            let (guard, _) = cvar
                                .wait_timeout(st, Duration::from_millis(25))
                                .unwrap_or_else(|e| e.into_inner());
                            st = guard;
                        }
                    };

                    if reserved == 0 {
                        break;
                    }

                    match reader.read(&mut buf[..reserved]) {
                        Ok(0) => {
                            let (lock, _) = &*flow_reader;
                            let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
                            st.release_reserved(reserved);
                            break;
                        }
                        Ok(n) => {
                            let (sequence, byte_offset_end) = {
                                let (lock, _) = &*flow_reader;
                                let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
                                if st.closed || closed_reader.load(Ordering::Acquire) {
                                    st.release_reserved(reserved);
                                    break;
                                }
                                st.commit_reserved(reserved, n)
                            };
                            let frame = encode_binary_frame(
                                &TerminalFrameHeader {
                                    pane_id,
                                    epoch,
                                    stream_generation,
                                    sequence,
                                    byte_offset_end,
                                },
                                &buf[..n],
                            );
                            if sink(frame).is_err() {
                                break;
                            }
                        }
                        Err(_) => {
                            let (lock, _) = &*flow_reader;
                            let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
                            st.release_reserved(reserved);
                            break;
                        }
                    }
                }

                // Natural EOF or sink error: reap child non-blockingly and mark closed
                if let Ok(mut ch) = child_for_eof.lock() {
                    let _ = ch.try_wait();
                }
                {
                    let (lock, cvar) = &*flow_reader;
                    let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
                    st.on_close();
                    cvar.notify_all();
                }
                if let Some(panes_arc) = panes_weak.upgrade() {
                    if let Ok(mut map) = panes_arc.lock() {
                        if let Some(sess) = map.get(&pane_id) {
                            if !sess.closed_flag.load(Ordering::Acquire) {
                                let _ = sess.write_tx.try_send(WriteMsg::Shutdown);
                                *sess.lifecycle.lock().unwrap_or_else(|e| e.into_inner()) =
                                    PaneLifecycle::Closed;
                                map.remove(&pane_id);
                            }
                        }
                    }
                }
            })
            .map_err(|e| format!("spawn reader thread failed: {e}"))?;

        *session
            .reader_handle
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(reader_handle);
        Ok(())
    }

    fn get_verified_session(
        &self,
        window_label: &str,
        pane_id: u32,
        epoch: u64,
        stream_generation: u64,
    ) -> Result<Arc<PaneSession>, String> {
        let panes = self.panes.lock().unwrap_or_else(|e| e.into_inner());
        let session = panes
            .get(&pane_id)
            .cloned()
            .ok_or_else(|| format!("pane {pane_id} not found"))?;
        if session.window_label != window_label {
            return Err(format!("window '{window_label}' does not own pane {pane_id}"));
        }
        if session.epoch != epoch || session.stream_generation != stream_generation {
            return Err("STALE_CONNECTION_EPOCH".to_string());
        }
        Ok(session)
    }

    /// Non-blocking bounded input path; single-byte control chars (e.g., Ctrl+C 0x03) take priority slot.
    pub fn write_input(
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
            return Err(format!(
                "input chunk {} exceeds max {} bytes",
                data.len(),
                MAX_INPUT_BYTES
            ));
        }
        let session = self.get_verified_session(window_label, pane_id, epoch, stream_generation)?;
        if data.len() == 1 && data[0] == 0x03 {
            let mut ctrl = session
                .priority_ctrl
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            ctrl.push(0x03);
            return Ok(());
        }
        match session.write_tx.try_send(WriteMsg::Data(data.to_vec())) {
            Ok(()) => Ok(()),
            Err(TrySendError::Full(_)) => Err("input queue full".to_string()),
            Err(TrySendError::Disconnected(_)) => Err("pane writer closed".to_string()),
        }
    }

    pub fn resize(
        &self,
        window_label: &str,
        pane_id: u32,
        epoch: u64,
        stream_generation: u64,
        rows: u16,
        cols: u16,
    ) -> Result<(), String> {
        let session = self.get_verified_session(window_label, pane_id, epoch, stream_generation)?;
        let master_guard = session.master.lock().unwrap_or_else(|e| e.into_inner());
        let master = master_guard
            .as_ref()
            .ok_or_else(|| format!("pane {pane_id} closed"))?;
        master
            .resize(PtySize {
                rows: rows.max(4),
                cols: cols.max(10),
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("pty resize failed: {e}"))
    }

    pub fn ack_bytes(
        &self,
        window_label: &str,
        pane_id: u32,
        epoch: u64,
        stream_generation: u64,
        consumed_offset: u64,
    ) -> Result<FlowMetrics, String> {
        let session = self.get_verified_session(window_label, pane_id, epoch, stream_generation)?;
        let (lock, cvar) = &*session.flow;
        let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
        if st.on_ack(epoch, stream_generation, consumed_offset) {
            cvar.notify_all();
        }
        Ok(st.metrics())
    }

    pub fn metrics(
        &self,
        window_label: &str,
        pane_id: u32,
        epoch: u64,
        stream_generation: u64,
    ) -> Result<FlowMetrics, String> {
        let session = self.get_verified_session(window_label, pane_id, epoch, stream_generation)?;
        let (lock, _) = &*session.flow;
        let st = lock.lock().unwrap_or_else(|e| e.into_inner());
        Ok(st.metrics())
    }

    pub fn close_pane(&self, window_label: Option<&str>, pane_id: u32) {
        let maybe_session = {
            let mut panes = self.panes.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(expected_win) = window_label {
                if let Some(s) = panes.get(&pane_id) {
                    if s.window_label != expected_win {
                        return;
                    }
                }
            }
            panes.remove(&pane_id)
        };

        if let Some(session) = maybe_session {
            self.teardown_session(session);
        }
    }

    fn teardown_session(&self, session: Arc<PaneSession>) {
        if session.closed_flag.swap(true, Ordering::AcqRel) {
            return;
        }
        *session.lifecycle.lock().unwrap_or_else(|e| e.into_inner()) = PaneLifecycle::Closing;

        // 1. Signal flow control & writer shutdown
        {
            let (lock, cvar) = &*session.flow;
            let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
            st.on_close();
            cvar.notify_all();
        }
        let _ = session.write_tx.try_send(WriteMsg::Shutdown);

        // 2. Kill child process and wait up to CLOSE_DEADLINE
        if let Ok(mut child) = session.child.lock() {
            let _ = child.kill();
            let deadline = Instant::now() + CLOSE_DEADLINE;
            while Instant::now() < deadline {
                if let Ok(Some(_)) = child.try_wait() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
        }

        // 3. Drop master PTY to immediately unblock any reader.read() syscall
        if let Ok(mut m) = session.master.lock() {
            m.take();
        }

        // 4. Join writer and reader threads
        if let Some(wh) = session
            .writer_handle
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            let _ = wh.join();
        }
        if let Some(rh) = session
            .reader_handle
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            let _ = rh.join();
        }

        *session.lifecycle.lock().unwrap_or_else(|e| e.into_inner()) = PaneLifecycle::Closed;
    }

    pub fn close_all(&self) {
        let sessions: Vec<Arc<PaneSession>> = {
            let mut panes = self.panes.lock().unwrap_or_else(|e| e.into_inner());
            panes.drain().map(|(_, s)| s).collect()
        };
        for s in sessions {
            self.teardown_session(s);
        }
    }

    pub fn global_in_flight_bytes(&self) -> usize {
        self.global_in_flight.load(Ordering::Acquire)
    }

    #[cfg(test)]
    fn is_child_exited(&self, pane_id: u32) -> bool {
        let panes = self.panes.lock().unwrap_or_else(|e| e.into_inner());
        let Some(s) = panes.get(&pane_id) else {
            return true;
        };
        let mut ch = s.child.lock().unwrap_or_else(|e| e.into_inner());
        matches!(ch.try_wait(), Ok(Some(_)))
    }
}

impl Drop for PtyManager {
    fn drop(&mut self) {
        self.close_all();
    }
}

fn prepare_zsh_shell_integration_dir() -> Option<std::path::PathBuf> {
    let dir = std::env::temp_dir().join(format!("harborterm-zdotdir-{}", std::process::id()));
    std::fs::create_dir_all(&dir).ok()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    }

    let zshenv = r#"typeset -g __ht_env_dir="${HARBORTERM_ORIG_ZDOTDIR:-$HOME}"
[[ -f "$__ht_env_dir/.zshenv" ]] && builtin source "$__ht_env_dir/.zshenv"
unset __ht_env_dir
"#;
    let zprofile = r#"typeset -g __ht_prof_dir="${HARBORTERM_ORIG_ZDOTDIR:-$HOME}"
[[ -f "$__ht_prof_dir/.zprofile" ]] && builtin source "$__ht_prof_dir/.zprofile"
unset __ht_prof_dir
"#;
    let zshrc = r#"typeset -g __ht_rc_dir="${HARBORTERM_ORIG_ZDOTDIR:-$HOME}"
if [[ -n "$HARBORTERM_ORIG_ZDOTDIR" ]]; then
  export ZDOTDIR="$HARBORTERM_ORIG_ZDOTDIR"
else
  unset ZDOTDIR
fi
unset HARBORTERM_ORIG_ZDOTDIR
[[ -f "$__ht_rc_dir/.zshrc" ]] && builtin source "$__ht_rc_dir/.zshrc"
unset __ht_rc_dir

autoload -Uz add-zsh-hook 2>/dev/null
__harborterm_preexec() {
  local cmd="$1"
  [[ -z "$cmd" ]] && return
  [[ "$cmd" == *$'\n'* || "$cmd" == *$'\r'* || "$cmd" == ' '* ]] && return
  cmd="${cmd//\\/\\\\}"
  cmd="${cmd//;/\\x3b}"
  builtin printf '\033]633;E;%s\007' "$cmd"
}
__harborterm_precmd() {
  builtin printf '\033]633;P;ShellIntegration=1\007'
}
if (( $+functions[add-zsh-hook] )); then
  add-zsh-hook preexec __harborterm_preexec
  add-zsh-hook precmd __harborterm_precmd
fi
"#;
    let zlogin = r#"typeset -g __ht_login_dir="${ZDOTDIR:-$HOME}"
[[ -f "$__ht_login_dir/.zlogin" ]] && builtin source "$__ht_login_dir/.zlogin"
unset __ht_login_dir
"#;

    let write_file = |name: &str, content: &str| -> Option<()> {
        let p = dir.join(name);
        if !p.exists() {
            std::fs::write(&p, content).ok()?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o600));
            }
        }
        Some(())
    };

    write_file(".zshenv", zshenv)?;
    write_file(".zprofile", zprofile)?;
    write_file(".zshrc", zshrc)?;
    write_file(".zlogin", zlogin)?;
    Some(dir)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::flow_control::decode_binary_frame;
    use sha2::{Digest, Sha256};

    #[test]
    fn ui01_local_pty_real_computation_and_stty_resize() {
        let mgr = Arc::new(PtyManager::new());
        let received = Arc::new(Mutex::new(Vec::<u8>::new()));
        let rec_clone = received.clone();
        let mgr_ack = mgr.clone();

        let created = mgr
            .create_pane("main", 24, 80, Some("/bin/sh"), &[])
            .expect("create_pane");

        // Wrong window must be rejected (P0-03)
        assert!(mgr
            .write_input("evil", created.pane_id, created.epoch, created.stream_generation, b"id\n")
            .is_err());

        let sink: FrameSink = Arc::new(move |frame| {
            let (hdr, payload) = decode_binary_frame(&frame).ok_or("bad frame")?;
            rec_clone.lock().unwrap().extend_from_slice(payload);
            let _ = mgr_ack.ack_bytes(
                "main",
                hdr.pane_id,
                hdr.epoch,
                hdr.stream_generation,
                hdr.byte_offset_end,
            );
            Ok(())
        });

        mgr.start_pane("main", created.pane_id, created.epoch, created.stream_generation, sink)
            .expect("start_pane");
        mgr.resize("main", created.pane_id, created.epoch, created.stream_generation, 33, 111)
            .expect("resize");
        mgr.write_input(
            "main",
            created.pane_id,
            created.epoch,
            created.stream_generation,
            b"stty -echo; printf 'CALC_%s_SIZE_' $(expr 19 + 23); stty size; exit\n",
        )
        .expect("write");

        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            let text = String::from_utf8_lossy(&received.lock().unwrap()).to_string();
            if text.contains("CALC_42_SIZE_33 111") {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }

        let text = String::from_utf8_lossy(&received.lock().unwrap()).to_string();
        assert!(
            text.contains("CALC_42_SIZE_33 111"),
            "expected real child computation + stty size 33 111, got: {text}"
        );
        mgr.close_pane(Some("main"), created.pane_id);
        assert_eq!(mgr.global_in_flight_bytes(), 0);
    }

    #[test]
    fn ui04_128mib_mixed_stream_throughput_and_checksum() {
        let target_bytes: usize = 128 * 1024 * 1024;
        // Mixed non-repeating pattern (includes ASCII + UTF-8 bytes without LF)
        let block: Vec<u8> = (0..65536usize)
            .map(|i| {
                let b = ((i.wrapping_mul(31).wrapping_add(7)) % 90 + 33) as u8;
                if b == b'\n' || b == b'\r' { b'X' } else { b }
            })
            .collect();
        let expected_hash = {
            let mut h = Sha256::new();
            for _ in 0..(target_bytes / block.len()) {
                h.update(&block);
            }
            h.finalize().iter().map(|b| format!("{b:02x}")).collect::<String>()
        };

        let mgr = Arc::new(PtyManager::new());
        let mgr_ack = mgr.clone();
        let hasher = Arc::new(Mutex::new(Sha256::new()));
        let total_rx = Arc::new(AtomicUsize::new(0));
        let last_seq = Arc::new(Mutex::new(0u64));
        let done = Arc::new(AtomicBool::new(false));

        let hasher_c = hasher.clone();
        let total_rx_c = total_rx.clone();
        let last_seq_c = last_seq.clone();
        let done_c = done.clone();

        let perl_script = "my $b = ''; for my $i (0..65535) { my $c = (($i * 31 + 7) % 90) + 33; $b .= chr($c); } for (1..2048) { my $off = 0; while ($off < length($b)) { my $w = syswrite(STDOUT, $b, length($b) - $off, $off); last unless defined $w; $off += $w; } }";
        let created = mgr
            .create_pane("main", 24, 80, Some("/usr/bin/perl"), &["-e", perl_script])
            .expect("create_pane 128MiB");

        let sink: FrameSink = Arc::new(move |frame| {
            let (hdr, payload) = decode_binary_frame(&frame).ok_or("bad frame")?;
            {
                let mut ls = last_seq_c.lock().unwrap();
                assert_eq!(hdr.sequence, *ls + 1, "sequence gap detected");
                *ls = hdr.sequence;
            }
            hasher_c.lock().unwrap().update(payload);
            let now = total_rx_c.fetch_add(payload.len(), Ordering::AcqRel) + payload.len();
            assert_eq!(now as u64, hdr.byte_offset_end, "offset continuity mismatch");
            let _ = mgr_ack.ack_bytes(
                "main",
                hdr.pane_id,
                hdr.epoch,
                hdr.stream_generation,
                hdr.byte_offset_end,
            );
            if now >= target_bytes {
                done_c.store(true, Ordering::Release);
            }
            Ok(())
        });

        let t0 = Instant::now();
        mgr.start_pane("main", created.pane_id, created.epoch, created.stream_generation, sink)
            .expect("start_pane");

        let deadline = Instant::now() + Duration::from_secs(30);
        while !done.load(Ordering::Acquire) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }

        let elapsed = t0.elapsed().as_secs_f64();
        let rx = total_rx.load(Ordering::Acquire);
        let actual_hash: String = hasher
            .lock()
            .unwrap()
            .clone()
            .finalize()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let mib_per_sec = (rx as f64) / (1024.0 * 1024.0) / elapsed.max(0.0001);

        eprintln!(
            "[UI04 RUST-PATH BENCHMARK] received={} bytes, elapsed={:.3}s, throughput={:.2} MiB/s",
            rx, elapsed, mib_per_sec
        );

        mgr.close_pane(Some("main"), created.pane_id);
        assert_eq!(rx, target_bytes, "must consume exact 128 MiB without loss");
        assert_eq!(actual_hash, expected_hash, "SHA-256 mismatch on 128 MiB mixed stream");
        assert!(mib_per_sec >= 5.0);
        assert_eq!(mgr.global_in_flight_bytes(), 0);
    }

    #[test]
    fn ui05_ctrl_c_terminates_real_child_process_within_1s() {
        let mgr = Arc::new(PtyManager::new());
        let mgr_ack = mgr.clone();
        let bytes_rx = Arc::new(AtomicUsize::new(0));
        let bytes_rx_c = bytes_rx.clone();

        let created = mgr
            .create_pane(
                "main",
                24,
                80,
                Some("/usr/bin/perl"),
                &["-e", "my $b = \"FLOOD_LINE\\n\" x 512; while (1) { syswrite(STDOUT, $b); }"],
            )
            .expect("create_pane flood");

        let sink: FrameSink = Arc::new(move |frame| {
            let (hdr, payload) = decode_binary_frame(&frame).ok_or("bad frame")?;
            bytes_rx_c.fetch_add(payload.len(), Ordering::AcqRel);
            let _ = mgr_ack.ack_bytes(
                "main",
                hdr.pane_id,
                hdr.epoch,
                hdr.stream_generation,
                hdr.byte_offset_end,
            );
            Ok(())
        });

        mgr.start_pane("main", created.pane_id, created.epoch, created.stream_generation, sink)
            .expect("start_pane");

        let wait_start = Instant::now();
        while bytes_rx.load(Ordering::Acquire) < 65536 && wait_start.elapsed() < Duration::from_secs(3) {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(bytes_rx.load(Ordering::Acquire) >= 65536, "flood did not start");

        let t_ctrl_c = Instant::now();
        mgr.write_input("main", created.pane_id, created.epoch, created.stream_generation, &[0x03])
            .expect("send Ctrl+C");

        while t_ctrl_c.elapsed() < Duration::from_secs(1) {
            if mgr.is_child_exited(created.pane_id) {
                break;
            }
            std::thread::sleep(Duration::from_millis(15));
        }
        let stop_elapsed = t_ctrl_c.elapsed();
        let exited = mgr.is_child_exited(created.pane_id);
        eprintln!(
            "[UI05 RUST-PATH BENCHMARK] child_exited={}, elapsed={:.3}s",
            exited,
            stop_elapsed.as_secs_f64()
        );
        mgr.close_pane(Some("main"), created.pane_id);
        assert!(exited, "child process did not exit within 1s after Ctrl+C");
        assert_eq!(mgr.global_in_flight_bytes(), 0);
    }
}
