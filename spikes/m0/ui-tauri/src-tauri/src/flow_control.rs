//! Terminal binary framing and strict atomic cumulative byte-offset ACK backpressure.
//! Strictly decoupled from Tauri / GUI types per ARCHITECTURE.md & contracts/terminal.md.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

pub const CHUNK_SIZE: usize = 32 * 1024; // 32 KiB (within 16-64 KiB contract)
pub const MAX_UNACKED_BYTES: usize = 1024 * 1024; // 1 MiB per pane hard cap
pub const RESUME_LOW_WATER: usize = 256 * 1024; // 256 KiB resume threshold
pub const GLOBAL_BUDGET_BYTES: usize = 16 * 1024 * 1024; // 16 MiB global hard cap
pub const FRAME_HEADER_LEN: usize = 36;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TerminalFrameHeader {
    pub pane_id: u32,
    pub epoch: u64,
    pub stream_generation: u64,
    pub sequence: u64,
    pub byte_offset_end: u64,
}

/// Encode a raw binary terminal frame (36-byte little-endian header + raw bytes).
/// Header layout:
///   [0..4]   pane_id: u32
///   [4..12]  epoch: u64
///   [12..20] stream_generation: u64
///   [20..28] sequence: u64 (strictly monotonic per stream_generation, starting at 1)
///   [28..36] byte_offset_end: u64 (cumulative sent bytes)
pub fn encode_binary_frame(header: &TerminalFrameHeader, payload: &[u8]) -> Vec<u8> {
    let mut buf = Vec::with_capacity(FRAME_HEADER_LEN + payload.len());
    buf.extend_from_slice(&header.pane_id.to_le_bytes());
    buf.extend_from_slice(&header.epoch.to_le_bytes());
    buf.extend_from_slice(&header.stream_generation.to_le_bytes());
    buf.extend_from_slice(&header.sequence.to_le_bytes());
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
    let sequence = u64::from_le_bytes(frame[20..28].try_into().ok()?);
    let byte_offset_end = u64::from_le_bytes(frame[28..36].try_into().ok()?);
    Some((
        TerminalFrameHeader {
            pane_id,
            epoch,
            stream_generation,
            sequence,
            byte_offset_end,
        },
        &frame[FRAME_HEADER_LEN..],
    ))
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct FlowMetrics {
    pub sent_bytes: u64,
    pub ack_committed_bytes: u64,
    pub unacked_bytes: u64,
    pub discarded_bytes: u64,
    pub reserved_bytes: usize,
    pub paused: bool,
    pub backpressure_pauses: u64,
    pub stale_acks_ignored: u64,
    pub invalid_acks_rejected: u64,
}

pub struct FlowControlState {
    pub epoch: u64,
    pub stream_generation: u64,
    pub next_sequence: u64,
    pub sent_offset: u64,
    pub ack_committed_offset: u64,
    pub discarded_bytes: u64,
    pub reserved_bytes: usize,
    pub paused: bool,
    pub backpressure_pauses: u64,
    pub stale_acks_ignored: u64,
    pub invalid_acks_rejected: u64,
    pub closed: bool,
    global_in_flight: Arc<AtomicUsize>,
}

impl FlowControlState {
    pub fn new(epoch: u64, stream_generation: u64, global_in_flight: Arc<AtomicUsize>) -> Self {
        Self {
            epoch,
            stream_generation,
            next_sequence: 1,
            sent_offset: 0,
            ack_committed_offset: 0,
            discarded_bytes: 0,
            reserved_bytes: 0,
            paused: false,
            backpressure_pauses: 0,
            stale_acks_ignored: 0,
            invalid_acks_rejected: 0,
            closed: false,
            global_in_flight,
        }
    }

    pub fn unacked_bytes(&self) -> u64 {
        self.sent_offset
            .saturating_sub(self.ack_committed_offset)
            .saturating_sub(self.discarded_bytes)
    }

    /// Atomically reserve up to `requested` bytes before blocking on PTY read.
    /// Guarantees neither per-pane MAX_UNACKED_BYTES nor GLOBAL_BUDGET_BYTES can ever be exceeded.
    pub fn try_reserve_budget(&mut self, requested: usize) -> usize {
        if self.closed || self.paused || requested == 0 {
            return 0;
        }
        let pane_used = (self.unacked_bytes() as usize).saturating_add(self.reserved_bytes);
        let pane_avail = MAX_UNACKED_BYTES.saturating_sub(pane_used);
        if pane_avail == 0 {
            if !self.paused {
                self.paused = true;
                self.backpressure_pauses += 1;
            }
            return 0;
        }
        let want = requested.min(pane_avail);
        let mut granted = 0usize;
        let _ = self
            .global_in_flight
            .try_update(Ordering::AcqRel, Ordering::Acquire, |curr| {
                let global_avail = GLOBAL_BUDGET_BYTES.saturating_sub(curr);
                if global_avail == 0 {
                    granted = 0;
                    return None;
                }
                granted = want.min(global_avail);
                Some(curr + granted)
            });
        self.reserved_bytes = self.reserved_bytes.saturating_add(granted);
        granted
    }

    /// Commit `actual_len` bytes out of a prior `reserved` allocation, returning unused bytes.
    /// Returns `(sequence, byte_offset_end)`.
    pub fn commit_reserved(&mut self, reserved: usize, actual_len: usize) -> (u64, u64) {
        debug_assert!(actual_len <= reserved);
        let unused = reserved.saturating_sub(actual_len);
        self.reserved_bytes = self.reserved_bytes.saturating_sub(reserved);
        if unused > 0 {
            let _ = self
                .global_in_flight
                .try_update(Ordering::AcqRel, Ordering::Acquire, |curr| {
                    Some(curr.saturating_sub(unused))
                });
        }
        let seq = self.next_sequence;
        if actual_len > 0 {
            self.next_sequence = self.next_sequence.saturating_add(1);
            self.sent_offset = self.sent_offset.saturating_add(actual_len as u64);
        }
        if (self.unacked_bytes() as usize) >= MAX_UNACKED_BYTES && !self.paused {
            self.paused = true;
            self.backpressure_pauses += 1;
        }
        (seq, self.sent_offset)
    }

    /// Release an entire reservation on read error / EOF / close.
    pub fn release_reserved(&mut self, reserved: usize) {
        // on_close() may already have returned this reader's reservation.
        // Only release bytes still owned by this stream, never another pane's.
        let reserved = reserved.min(self.reserved_bytes);
        if reserved == 0 {
            return;
        }
        self.reserved_bytes -= reserved;
        let _ = self
            .global_in_flight
            .try_update(Ordering::AcqRel, Ordering::Acquire, |curr| {
                Some(curr.saturating_sub(reserved))
            });
    }

    /// Apply cumulative byte-offset ACK.
    /// Rejects stale epoch/generation, out-of-order/duplicate ACKs, AND ACKs exceeding sent_offset.
    pub fn on_ack(&mut self, epoch: u64, stream_generation: u64, consumed_offset: u64) -> bool {
        // Closing discarded and released the outstanding output. A late ACK
        // cannot acknowledge it or release its quota a second time.
        if self.closed || epoch != self.epoch || stream_generation != self.stream_generation {
            self.stale_acks_ignored += 1;
            return false;
        }
        if consumed_offset > self.sent_offset {
            self.invalid_acks_rejected += 1;
            return false;
        }
        if consumed_offset <= self.ack_committed_offset {
            self.stale_acks_ignored += 1;
            return false;
        }
        let delta = (consumed_offset - self.ack_committed_offset) as usize;
        self.ack_committed_offset = consumed_offset;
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

    /// Close stream and release global budget WITHOUT falsely inflating ack_committed_offset.
    pub fn on_close(&mut self) {
        if !self.closed {
            self.closed = true;
            let remaining = self.unacked_bytes() as usize;
            let total_release = remaining.saturating_add(self.reserved_bytes);
            if total_release > 0 {
                let _ = self
                    .global_in_flight
                    .try_update(Ordering::AcqRel, Ordering::Acquire, |curr| {
                        Some(curr.saturating_sub(total_release))
                    });
            }
            self.reserved_bytes = 0;
            self.discarded_bytes = self.discarded_bytes.saturating_add(remaining as u64);
        }
    }

    pub fn metrics(&self) -> FlowMetrics {
        FlowMetrics {
            sent_bytes: self.sent_offset,
            ack_committed_bytes: self.ack_committed_offset,
            unacked_bytes: self.unacked_bytes(),
            discarded_bytes: self.discarded_bytes,
            reserved_bytes: self.reserved_bytes,
            paused: self.paused,
            backpressure_pauses: self.backpressure_pauses,
            stale_acks_ignored: self.stale_acks_ignored,
            invalid_acks_rejected: self.invalid_acks_rejected,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn binary_frame_roundtrip_preserves_sequence_utf8_and_ansi() {
        let header = TerminalFrameHeader {
            pane_id: 7,
            epoch: 3,
            stream_generation: 2,
            sequence: 42,
            byte_offset_end: 4096,
        };
        let payload = b"\x1b[32mhello \xe4\xb8";
        let encoded = encode_binary_frame(&header, payload);
        assert_eq!(encoded.len(), FRAME_HEADER_LEN + payload.len());

        let (decoded_hdr, decoded_payload) = decode_binary_frame(&encoded).expect("valid frame");
        assert_eq!(decoded_hdr, header);
        assert_eq!(decoded_payload, payload);
    }

    #[test]
    fn strict_atomic_budget_never_exceeds_cap_and_close_does_not_fake_ack() {
        let global = Arc::new(AtomicUsize::new(0));
        let mut fc = FlowControlState::new(1, 1, global.clone());

        // Fill up to MAX_UNACKED_BYTES - 10 bytes
        let mut sent = 0usize;
        while sent + CHUNK_SIZE <= MAX_UNACKED_BYTES - 10 {
            let r = fc.try_reserve_budget(CHUNK_SIZE);
            assert_eq!(r, CHUNK_SIZE);
            fc.commit_reserved(r, r);
            sent += r;
        }
        // Remaining space is 32758 bytes (< 32768), next reservation must clamp strictly!
        let remaining_to_cap = MAX_UNACKED_BYTES - sent;
        let r_last = fc.try_reserve_budget(CHUNK_SIZE);
        assert_eq!(r_last, remaining_to_cap);
        fc.commit_reserved(r_last, r_last);
        assert_eq!(fc.unacked_bytes() as usize, MAX_UNACKED_BYTES);
        assert!(fc.paused);
        assert_eq!(fc.try_reserve_budget(CHUNK_SIZE), 0);

        // ACK exceeding sent_offset MUST be rejected, not clamped
        assert!(!fc.on_ack(1, 1, (MAX_UNACKED_BYTES + 1) as u64));
        assert_eq!(fc.invalid_acks_rejected, 1);
        assert_eq!(fc.ack_committed_offset, 0);

        // Stale epoch/generation rejected
        assert!(!fc.on_ack(999, 1, 512 * 1024));
        assert!(!fc.on_ack(1, 999, 512 * 1024));
        assert_eq!(fc.stale_acks_ignored, 2);

        // Valid ACK to 768 KiB leaves 256 KiB -> resumes
        assert!(fc.on_ack(1, 1, 768 * 1024));
        assert!(!fc.paused);
        assert_eq!(global.load(Ordering::Acquire), 256 * 1024);

        // Close moves remaining 256 KiB to discarded_bytes, NOT ack_committed_offset!
        fc.on_close();
        assert_eq!(fc.ack_committed_offset, 768 * 1024);
        assert_eq!(fc.discarded_bytes, 256 * 1024);
        assert_eq!(global.load(Ordering::Acquire), 0);
    }

    // M0-A UI04/UI06: closing a stream while read() is pending must release
    // its reservation exactly once, even when the reader unwinds later.
    #[test]
    fn closed_reader_release_preserves_other_pane_budget() {
        let global = Arc::new(AtomicUsize::new(0));
        let mut closing = FlowControlState::new(1, 1, global.clone());
        let mut active = FlowControlState::new(1, 1, global.clone());
        let pending = closing.try_reserve_budget(CHUNK_SIZE);
        let live = active.try_reserve_budget(CHUNK_SIZE);
        active.commit_reserved(live, live);
        assert_eq!(global.load(Ordering::Acquire), pending + live);

        closing.on_close();
        assert_eq!(global.load(Ordering::Acquire), live);
        closing.release_reserved(pending);
        closing.on_close();
        assert_eq!(global.load(Ordering::Acquire), live);
        assert_eq!(active.unacked_bytes(), live as u64);
        assert_eq!(closing.reserved_bytes, 0);
        active.on_close();
        assert_eq!(global.load(Ordering::Acquire), 0);
    }

    // M0-A UI04/UI06: a parser callback can arrive after close discarded the
    // outstanding output. It must neither consume another pane's quota nor
    // change discarded output into acknowledged output.
    #[test]
    fn late_ack_after_close_preserves_other_pane_budget() {
        let global = Arc::new(AtomicUsize::new(0));
        let mut closing = FlowControlState::new(1, 1, global.clone());
        let mut active = FlowControlState::new(1, 1, global.clone());
        let sent = closing.try_reserve_budget(CHUNK_SIZE);
        closing.commit_reserved(sent, sent);
        let live = active.try_reserve_budget(CHUNK_SIZE);
        active.commit_reserved(live, live);

        closing.on_close();
        assert!(!closing.on_ack(1, 1, sent as u64));
        assert_eq!(global.load(Ordering::Acquire), live);
        assert_eq!(closing.ack_committed_offset, 0);
        assert_eq!(closing.discarded_bytes, sent as u64);
        assert_eq!(closing.unacked_bytes(), 0);
        assert!(active.on_ack(1, 1, live as u64));
        assert_eq!(global.load(Ordering::Acquire), 0);
    }

}
