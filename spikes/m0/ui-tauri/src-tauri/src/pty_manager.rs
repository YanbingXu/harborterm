//! Local PTY manager using portable-pty with per-pane bounded backpressure
//! and high-priority input path (never blocked by output queues).

use crate::flow_control::{
    encode_binary_frame, FlowControlState, FlowMetrics, TerminalFrameHeader, CHUNK_SIZE,
};
use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicU32, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

pub type FrameSink = Arc<dyn Fn(Vec<u8>) -> Result<(), String> + Send + Sync>;

struct PaneSession {
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
    master: Arc<Mutex<Box<dyn MasterPty + Send>>>,
    child: Arc<Mutex<Box<dyn portable_pty::Child + Send + Sync>>>,
    flow: Arc<(Mutex<FlowControlState>, Condvar)>,
    reader_handle: Mutex<Option<JoinHandle<()>>>,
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
    panes: Mutex<HashMap<u32, PaneSession>>,
}

impl Default for PtyManager {
    fn default() -> Self {
        Self::new()
    }
}

impl PtyManager {
    pub fn new() -> Self {
        Self {
            next_pane_id: AtomicU32::new(1),
            global_in_flight: Arc::new(AtomicUsize::new(0)),
            panes: Mutex::new(HashMap::new()),
        }
    }

    pub fn create_pane(
        &self,
        rows: u16,
        cols: u16,
        program: Option<&str>,
        args: &[&str],
        sink: FrameSink,
    ) -> Result<CreatedPane, String> {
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

        let child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| format!("spawn_command failed: {e}"))?;
        drop(pair.slave);

        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| format!("try_clone_reader failed: {e}"))?;
        let writer = pair
            .master
            .take_writer()
            .map_err(|e| format!("take_writer failed: {e}"))?;

        let pane_id = self.next_pane_id.fetch_add(1, Ordering::Relaxed);
        let epoch: u64 = 1;
        let stream_generation: u64 = 1;

        let flow = Arc::new((
            Mutex::new(FlowControlState::new(
                epoch,
                stream_generation,
                self.global_in_flight.clone(),
            )),
            Condvar::new(),
        ));
        let flow_reader = flow.clone();

        // Register pane BEFORE spawning reader thread so early ACKs never race with insertion
        let session = PaneSession {
            writer: Arc::new(Mutex::new(writer)),
            master: Arc::new(Mutex::new(pair.master)),
            child: Arc::new(Mutex::new(child)),
            flow,
            reader_handle: Mutex::new(None),
        };

        self.panes
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(pane_id, session);

        let reader_handle = std::thread::Builder::new()
            .name(format!("pty-reader-{pane_id}"))
            .spawn(move || {
                let mut buf = vec![0u8; CHUNK_SIZE];
                loop {
                    // Wait while backpressure paused (woken by ACK or close)
                    {
                        let (lock, cvar) = &*flow_reader;
                        let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
                        while !st.closed && !st.can_send() {
                            let (guard, _) = cvar
                                .wait_timeout(st, Duration::from_millis(50))
                                .unwrap_or_else(|e| e.into_inner());
                            st = guard;
                        }
                        if st.closed {
                            break;
                        }
                    }

                    match reader.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            let byte_offset_end = {
                                let (lock, _) = &*flow_reader;
                                let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
                                if st.closed {
                                    break;
                                }
                                st.on_send(n)
                            };
                            let frame = encode_binary_frame(
                                &TerminalFrameHeader {
                                    pane_id,
                                    epoch,
                                    stream_generation,
                                    byte_offset_end,
                                },
                                &buf[..n],
                            );
                            if sink(frame).is_err() {
                                break;
                            }
                        }
                        Err(_) => break,
                    }
                }
                let (lock, cvar) = &*flow_reader;
                let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
                st.on_close();
                cvar.notify_all();
            })
            .map_err(|e| {
                self.close_pane(pane_id);
                format!("spawn reader thread failed: {e}")
            })?;

        if let Some(p) = self
            .panes
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&pane_id)
        {
            *p.reader_handle.lock().unwrap_or_else(|e| e.into_inner()) = Some(reader_handle);
        }

        Ok(CreatedPane {
            pane_id,
            epoch,
            stream_generation,
        })
    }

    /// High-priority input path: writes directly without waiting on output backpressure.
    pub fn write_input(&self, pane_id: u32, data: &[u8]) -> Result<(), String> {
        let writer = {
            let panes = self.panes.lock().unwrap_or_else(|e| e.into_inner());
            panes
                .get(&pane_id)
                .map(|p| p.writer.clone())
                .ok_or_else(|| format!("pane {pane_id} not found"))?
        };
        let mut w = writer.lock().unwrap_or_else(|e| e.into_inner());
        w.write_all(data)
            .and_then(|_| w.flush())
            .map_err(|e| format!("pty write failed: {e}"))
    }

    pub fn resize(&self, pane_id: u32, rows: u16, cols: u16) -> Result<(), String> {
        let master = {
            let panes = self.panes.lock().unwrap_or_else(|e| e.into_inner());
            panes
                .get(&pane_id)
                .map(|p| p.master.clone())
                .ok_or_else(|| format!("pane {pane_id} not found"))?
        };
        let res = master
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .resize(PtySize {
                rows: rows.max(4),
                cols: cols.max(10),
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("pty resize failed: {e}"));
        res
    }

    pub fn ack_bytes(
        &self,
        pane_id: u32,
        epoch: u64,
        stream_generation: u64,
        consumed_offset: u64,
    ) -> Result<(), String> {
        let flow = {
            let panes = self.panes.lock().unwrap_or_else(|e| e.into_inner());
            panes
                .get(&pane_id)
                .map(|p| p.flow.clone())
                .ok_or_else(|| format!("pane {pane_id} not found"))?
        };
        let (lock, cvar) = &*flow;
        let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
        if st.on_ack(epoch, stream_generation, consumed_offset) {
            cvar.notify_all();
        }
        Ok(())
    }

    pub fn metrics(&self, pane_id: u32) -> Result<FlowMetrics, String> {
        let flow = {
            let panes = self.panes.lock().unwrap_or_else(|e| e.into_inner());
            panes
                .get(&pane_id)
                .map(|p| p.flow.clone())
                .ok_or_else(|| format!("pane {pane_id} not found"))?
        };
        let (lock, _) = &*flow;
        let st = lock.lock().unwrap_or_else(|e| e.into_inner());
        Ok(st.metrics())
    }

    pub fn close_pane(&self, pane_id: u32) {
        let maybe_session = self
            .panes
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&pane_id);
        if let Some(session) = maybe_session {
            {
                let (lock, cvar) = &*session.flow;
                let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
                st.on_close();
                cvar.notify_all();
            }
            if let Ok(mut child) = session.child.lock() {
                let _ = child.kill();
                let _ = child.wait();
            }
            drop(session.writer);
            drop(session.master);
            if let Some(handle) = session
                .reader_handle
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .take()
            {
                let _ = handle.join();
            }
        }
    }

    pub fn close_all(&self) {
        let ids: Vec<u32> = self
            .panes
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .keys()
            .copied()
            .collect();
        for id in ids {
            self.close_pane(id);
        }
    }
}

impl Drop for PtyManager {
    fn drop(&mut self) {
        self.close_all();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::flow_control::decode_binary_frame;
    use sha2::{Digest, Sha256};
    use std::sync::atomic::AtomicBool;
    use std::time::Instant;

    #[test]
    fn ui01_local_pty_echo_and_resize() {
        let mgr = Arc::new(PtyManager::new());
        let received = Arc::new(Mutex::new(Vec::<u8>::new()));
        let rec_clone = received.clone();
        let mgr_ack = mgr.clone();

        let sink: FrameSink = Arc::new(move |frame| {
            let (hdr, payload) = decode_binary_frame(&frame).ok_or("bad frame")?;
            rec_clone.lock().unwrap().extend_from_slice(payload);
            let _ = mgr_ack.ack_bytes(
                hdr.pane_id,
                hdr.epoch,
                hdr.stream_generation,
                hdr.byte_offset_end,
            );
            Ok(())
        });

        let created = mgr
            .create_pane(24, 80, Some("/bin/sh"), &[], sink)
            .expect("create_pane");
        mgr.resize(created.pane_id, 30, 100).expect("resize");
        mgr.write_input(created.pane_id, b"echo HARBORTERM_PTY_OK\nexit\n")
            .expect("write");

        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            let text = String::from_utf8_lossy(&received.lock().unwrap()).to_string();
            if text.contains("HARBORTERM_PTY_OK") {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }

        let text = String::from_utf8_lossy(&received.lock().unwrap()).to_string();
        assert!(text.contains("HARBORTERM_PTY_OK"), "got: {text}");
        mgr.close_pane(created.pane_id);
    }

    #[test]
    fn ui04_128mib_continuous_stream_throughput_and_checksum() {
        // 128 MiB of repeating ASCII 'A' (avoids LF->CRLF PTY translation altering byte count)
        let target_bytes: usize = 128 * 1024 * 1024;
        let expected_hash = {
            let mut h = Sha256::new();
            let block = vec![b'A'; 65536];
            for _ in 0..(target_bytes / block.len()) {
                h.update(&block);
            }
            format!("{:x}", h.finalize())
        };

        let mgr = Arc::new(PtyManager::new());
        let mgr_ack = mgr.clone();
        let hasher = Arc::new(Mutex::new(Sha256::new()));
        let total_rx = Arc::new(AtomicUsize::new(0));
        let done = Arc::new(AtomicBool::new(false));

        let hasher_c = hasher.clone();
        let total_rx_c = total_rx.clone();
        let done_c = done.clone();

        let sink: FrameSink = Arc::new(move |frame| {
            let (hdr, payload) = decode_binary_frame(&frame).ok_or("bad frame")?;
            hasher_c.lock().unwrap().update(payload);
            let now = total_rx_c.fetch_add(payload.len(), Ordering::AcqRel) + payload.len();
            let _ = mgr_ack.ack_bytes(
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
        // Use system /usr/bin/perl (zero pyenv/sandbox dependency) to emit exact 128 MiB of 'A' (0x41)
        let perl_script = "my $b = 'A' x 65536; for (1..2048) { my $off = 0; while ($off < length($b)) { my $w = syswrite(STDOUT, $b, length($b) - $off, $off); last unless defined $w; $off += $w; } }";
        let created = mgr
            .create_pane(24, 80, Some("/usr/bin/perl"), &["-e", perl_script], sink)
            .expect("create_pane 128MiB");

        let deadline = Instant::now() + Duration::from_secs(30);
        while !done.load(Ordering::Acquire) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }

        let elapsed = t0.elapsed().as_secs_f64();
        let rx = total_rx.load(Ordering::Acquire);
        let actual_hash = format!("{:x}", hasher.lock().unwrap().clone().finalize());
        let mib_per_sec = (rx as f64) / (1024.0 * 1024.0) / elapsed.max(0.0001);

        eprintln!(
            "[UI04 BENCHMARK] received={} bytes, elapsed={:.3}s, throughput={:.2} MiB/s",
            rx, elapsed, mib_per_sec
        );

        mgr.close_pane(created.pane_id);
        assert_eq!(rx, target_bytes, "must consume exact 128 MiB without loss");
        assert_eq!(actual_hash, expected_hash, "SHA-256 mismatch on 128 MiB stream");
        assert!(
            mib_per_sec >= 5.0,
            "throughput {:.2} MiB/s below 5.0 MiB/s M0-A gate",
            mib_per_sec
        );
    }

    #[test]
    fn ui05_ctrl_c_terminates_flood_within_1s() {
        let mgr = Arc::new(PtyManager::new());
        let mgr_ack = mgr.clone();
        let bytes_rx = Arc::new(AtomicUsize::new(0));
        let bytes_rx_c = bytes_rx.clone();

        let sink: FrameSink = Arc::new(move |frame| {
            let (hdr, payload) = decode_binary_frame(&frame).ok_or("bad frame")?;
            bytes_rx_c.fetch_add(payload.len(), Ordering::AcqRel);
            let _ = mgr_ack.ack_bytes(
                hdr.pane_id,
                hdr.epoch,
                hdr.stream_generation,
                hdr.byte_offset_end,
            );
            Ok(())
        });

        let created = mgr
            .create_pane(
                24,
                80,
                Some("/usr/bin/perl"),
                &["-e", "my $b = \"FLOOD_LINE\\n\" x 512; while (1) { syswrite(STDOUT, $b); }"],
                sink,
            )
            .expect("create_pane flood");

        // Wait until flood is actively streaming
        let wait_start = Instant::now();
        while bytes_rx.load(Ordering::Acquire) < 65536 && wait_start.elapsed() < Duration::from_secs(3) {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(bytes_rx.load(Ordering::Acquire) >= 65536, "flood did not start");

        // Send Ctrl+C (0x03) via high-priority input channel
        let t_ctrl_c = Instant::now();
        mgr.write_input(created.pane_id, &[0x03]).expect("send Ctrl+C");

        // Verify output stabilizes within 1s
        let mut last_count = bytes_rx.load(Ordering::Acquire);
        let mut stable_ms = 0;
        while t_ctrl_c.elapsed() < Duration::from_secs(1) {
            std::thread::sleep(Duration::from_millis(50));
            let cur = bytes_rx.load(Ordering::Acquire);
            if cur == last_count {
                stable_ms += 50;
                if stable_ms >= 150 {
                    break;
                }
            } else {
                last_count = cur;
                stable_ms = 0;
            }
        }
        let stop_elapsed = t_ctrl_c.elapsed();
        eprintln!("[UI05 BENCHMARK] Ctrl+C stop elapsed={:.3}s", stop_elapsed.as_secs_f64());
        mgr.close_pane(created.pane_id);
        assert!(stable_ms >= 150, "flood did not stop within 1s after Ctrl+C");
    }
}
