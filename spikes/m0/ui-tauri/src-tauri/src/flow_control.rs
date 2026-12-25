//! Terminal binary framing and cumulative byte-offset ACK backpressure.
//! Strictly decoupled from Tauri / GUI types per ARCHITECTURE.md & contracts/terminal.md.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

pub const CHUNK_SIZE: usize = 32 * 1024; // 32 KiB (within 16-64 KiB contract)
pub const MAX_UNACKED_BYTES: usize = 1024 * 1024; // 1 MiB per pane
pub const RESUME_LOW_WATER: usize = 256 * 1024; // 256 KiB resume threshold
pub const GLOBAL_BUDGET_BYTES: usize = 16 * 1024 * 1024; // 16 MiB total in-flight
pub const FRAME_HEADER_LEN: usize = 28;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TerminalFrameHeader {
    pub pane_id: u32,
    pub epoch: u64,
    pub stream_generation: u64,
    pub byte_offset_end: u64,
}

/// Encode a raw binary terminal frame (28-byte little-endian header + raw bytes).
/// Zero JSON serialization, zero Base64 overhead.
pub fn encode_binary_frame(header: &TerminalFrameHeader, payload: &[u8]) -> Vec<u8> {
    let mut buf = Vec::with_capacity(FRAME_HEADER_LEN + payload.len());
    buf.extend_from_slice(&header.pane_id.to_le_bytes());
    buf.extend_from_slice(&header.epoch.to_le_bytes());
    buf.extend_from_slice(&header.stream_generation.to_le_bytes());
    buf.extend_from_slice(&header.byte_offset_end.to_le_bytes());
    buf.extend_from_slice(payload);
    buf
}

/// Decode a raw binary terminal frame.
pub fn decode_binary_frame(frame: &[u8]) -> Option<(TerminalFrameHeader, &[u8])> {
    if frame.len() < FRAME_HEADER_LEN {
        return None;
    }
    let pane_id = u32::from_le_bytes(frame[0..4].try_into().ok()?);
    let epoch = u64::from_le_bytes(frame[4..12].try_into().ok()?);
    let stream_generation = u64::from_le_bytes(frame[12..20].try_into().ok()?);
    let byte_offset_end = u64::from_le_bytes(frame[20..28].try_into().ok()?);
    Some((
        TerminalFrameHeader {
            pane_id,
            epoch,
            stream_generation,
            byte_offset_end,
        },
        &frame[FRAME_HEADER_LEN..],
    ))
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct FlowMetrics {
    pub sent_bytes: u64,
    pub acked_bytes: u64,
    pub unacked_bytes: u64,
    pub paused: bool,
    pub backpressure_pauses: u64,
    pub stale_acks_ignored: u64,
}

pub struct FlowControlState {
    pub epoch: u64,
    pub stream_generation: u64,
    pub sent_offset: u64,
    pub acked_offset: u64,
    pub paused: bool,
    pub backpressure_pauses: u64,
    pub stale_acks_ignored: u64,
    pub closed: bool,
    global_in_flight: Arc<AtomicUsize>,
}

impl FlowControlState {
    pub fn new(epoch: u64, stream_generation: u64, global_in_flight: Arc<AtomicUsize>) -> Self {
        Self {
            epoch,
            stream_generation,
            sent_offset: 0,
            acked_offset: 0,
            paused: false,
            backpressure_pauses: 0,
            stale_acks_ignored: 0,
            closed: false,
            global_in_flight,
        }
    }

    pub fn unacked_bytes(&self) -> u64 {
        self.sent_offset.saturating_sub(self.acked_offset)
    }

    pub fn can_send(&self) -> bool {
        if self.closed {
            return false;
        }
        if self.paused {
            return false;
        }
        let global = self.global_in_flight.load(Ordering::Acquire);
        (self.unacked_bytes() as usize) < MAX_UNACKED_BYTES && global < GLOBAL_BUDGET_BYTES
    }

    pub fn on_send(&mut self, payload_len: usize) -> u64 {
        self.sent_offset = self.sent_offset.saturating_add(payload_len as u64);
        self.global_in_flight.fetch_add(payload_len, Ordering::AcqRel);
        if (self.unacked_bytes() as usize) >= MAX_UNACKED_BYTES && !self.paused {
            self.paused = true;
            self.backpressure_pauses += 1;
        }
        self.sent_offset
    }

    /// Apply cumulative byte-offset ACK. Ignores stale epoch/generation and out-of-order/duplicate ACKs.
    /// Returns true if state changed in a way that may unblock the sender.
    pub fn on_ack(&mut self, epoch: u64, stream_generation: u64, consumed_offset: u64) -> bool {
        if epoch != self.epoch || stream_generation != self.stream_generation {
            self.stale_acks_ignored += 1;
            return false;
        }
        let clamped = consumed_offset.min(self.sent_offset);
        if clamped <= self.acked_offset {
            self.stale_acks_ignored += 1;
            return false;
        }
        let delta = (clamped - self.acked_offset) as usize;
        self.acked_offset = clamped;
        let _ = self
            .global_in_flight
            .try_update(Ordering::AcqRel, Ordering::Acquire, |curr| {
                Some(curr.saturating_sub(delta))
            });

        if self.paused && (self.unacked_bytes() as usize) <= RESUME_LOW_WATER {
            self.paused = false;
            return true;
        }
        true
    }

    pub fn on_close(&mut self) {
        if !self.closed {
            self.closed = true;
            let remaining = self.unacked_bytes() as usize;
            if remaining > 0 {
                let _ = self
                    .global_in_flight
                    .try_update(Ordering::AcqRel, Ordering::Acquire, |curr| {
                        Some(curr.saturating_sub(remaining))
                    });
                self.acked_offset = self.sent_offset;
            }
        }
    }

    pub fn metrics(&self) -> FlowMetrics {
        FlowMetrics {
            sent_bytes: self.sent_offset,
            acked_bytes: self.acked_offset,
            unacked_bytes: self.unacked_bytes(),
            paused: self.paused,
            backpressure_pauses: self.backpressure_pauses,
            stale_acks_ignored: self.stale_acks_ignored,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn binary_frame_roundtrip_preserves_split_utf8_and_ansi() {
        let header = TerminalFrameHeader {
            pane_id: 7,
            epoch: 3,
            stream_generation: 2,
            byte_offset_end: 4096,
        };
        // Intentionally split a 3-byte Chinese UTF-8 char ("中" = E4 B8 AD) and ANSI escape
        let payload = b"\x1b[32mhello \xe4\xb8";
        let encoded = encode_binary_frame(&header, payload);
        assert_eq!(encoded.len(), FRAME_HEADER_LEN + payload.len());

        let (decoded_hdr, decoded_payload) = decode_binary_frame(&encoded).expect("valid frame");
        assert_eq!(decoded_hdr, header);
        assert_eq!(decoded_payload, payload);
    }

    #[test]
    fn high_water_pause_and_low_water_resume() {
        let global = Arc::new(AtomicUsize::new(0));
        let mut fc = FlowControlState::new(1, 1, global.clone());
        assert!(fc.can_send());

        // Push up to 1 MiB in 32 KiB chunks -> should pause at 1 MiB
        for _ in 0..32 {
            assert!(fc.can_send());
            fc.on_send(CHUNK_SIZE);
        }
        assert!(fc.paused);
        assert!(!fc.can_send());
        assert_eq!(fc.backpressure_pauses, 1);
        assert_eq!(global.load(Ordering::Acquire), MAX_UNACKED_BYTES);

        // Stale epoch/generation/duplicate ACKs must be ignored
        assert!(!fc.on_ack(999, 1, 512 * 1024));
        assert!(!fc.on_ack(1, 999, 512 * 1024));
        assert!(!fc.on_ack(1, 1, 0));
        assert!(fc.paused);
        assert_eq!(fc.stale_acks_ignored, 3);

        // Partial ACK leaving 512 KiB unacked (> 256 KiB low water) stays paused
        assert!(fc.on_ack(1, 1, 512 * 1024));
        assert!(fc.paused);

        // ACK up to 768 KiB leaving 256 KiB unacked (<= 256 KiB low water) resumes
        assert!(fc.on_ack(1, 1, 768 * 1024));
        assert!(!fc.paused);
        assert!(fc.can_send());
        assert_eq!(global.load(Ordering::Acquire), 256 * 1024);

        // Close releases remaining global budget cleanly
        fc.on_close();
        assert_eq!(global.load(Ordering::Acquire), 0);
    }
}
