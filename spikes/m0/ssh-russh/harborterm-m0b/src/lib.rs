//! HarborTerm M0-B contract wrapper over MIT protocol-ssh (derived from Termalith).
//!
//! Enforces:
//! - Explicit ConnectionId + monotonic ConnectionEpoch (STALE_CONNECTION_EPOCH guard)
//! - Same-transport SFTP binding (zero implicit second SSH login)
//! - Opaque EntryId separating UI display names from backend path identity

use protocol_ssh::{
    Auth, CancellationToken, ConnectOptions, ExecOutput, RemoteEntry, RemoteKind, SftpClient,
    SshError, SshSession, Target, TransferOptions,
};
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct ConnectionId(pub u64);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct ConnectionEpoch(pub u64);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct EntryId(pub u64);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConnectionState {
    Created,
    Ready,
    Degraded,
    Closed,
}

#[derive(Debug, thiserror::Error)]
pub enum HarborError {
    #[error("STALE_CONNECTION_EPOCH: expected {expected:?}, got {actual:?}")]
    StaleConnectionEpoch {
        expected: ConnectionEpoch,
        actual: ConnectionEpoch,
    },
    #[error("SFTP_UNAVAILABLE: {0}")]
    SftpUnavailable(String),
    #[error("ENTRY_NOT_FOUND: {0:?}")]
    EntryNotFound(EntryId),
    #[error(transparent)]
    Ssh(#[from] SshError),
}

#[derive(Debug, Clone)]
pub struct HarborRemoteEntry {
    pub entry_id: EntryId,
    pub display_name: String,
    pub kind: RemoteKind,
    pub size: Option<u64>,
}

/// Maps opaque UI EntryIds to authoritative backend path bytes.
pub struct RemoteEntryTable {
    next_id: AtomicU64,
    paths: Mutex<HashMap<EntryId, Vec<u8>>>,
}

impl Default for RemoteEntryTable {
    fn default() -> Self {
        Self::new()
    }
}

impl RemoteEntryTable {
    pub fn new() -> Self {
        Self {
            next_id: AtomicU64::new(1),
            paths: Mutex::new(HashMap::new()),
        }
    }

    pub fn register(&self, dir_path: &str, entry: &RemoteEntry) -> HarborRemoteEntry {
        let id = EntryId(self.next_id.fetch_add(1, Ordering::Relaxed));
        let full = if dir_path.ends_with('/') {
            format!("{dir_path}{}", entry.name)
        } else {
            format!("{dir_path}/{}", entry.name)
        };
        self.paths
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(id, full.into_bytes());
        HarborRemoteEntry {
            entry_id: id,
            display_name: entry.name.clone(),
            kind: entry.kind,
            size: entry.size,
        }
    }

    pub fn resolve_bytes(&self, id: EntryId) -> Result<Vec<u8>, HarborError> {
        self.paths
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&id)
            .cloned()
            .ok_or(HarborError::EntryNotFound(id))
    }
}

/// Epoch-guarded SSH+SFTP supervisor bound to one verified transport.
pub struct HarborConnection {
    pub id: ConnectionId,
    epoch: AtomicU64,
    state: Mutex<ConnectionState>,
    session: Mutex<Option<Arc<SshSession>>>,
    entries: RemoteEntryTable,
}

impl HarborConnection {
    pub fn new(id: ConnectionId) -> Self {
        Self {
            id,
            epoch: AtomicU64::new(0),
            state: Mutex::new(ConnectionState::Created),
            session: Mutex::new(None),
            entries: RemoteEntryTable::new(),
        }
    }

    pub fn current_epoch(&self) -> ConnectionEpoch {
        ConnectionEpoch(self.epoch.load(Ordering::Acquire))
    }

    pub fn state(&self) -> ConnectionState {
        *self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub async fn connect(
        &self,
        target: &Target,
        auth: &Auth,
        opts: &ConnectOptions,
    ) -> Result<ConnectionEpoch, HarborError> {
        let sess = SshSession::connect(target, auth, opts).await?;
        let new_epoch = self.epoch.fetch_add(1, Ordering::AcqRel) + 1;
        *self.session.lock().unwrap_or_else(|e| e.into_inner()) = Some(Arc::new(sess));
        *self.state.lock().unwrap_or_else(|e| e.into_inner()) = ConnectionState::Ready;
        Ok(ConnectionEpoch(new_epoch))
    }

    /// Single-hop ProxyJump: jump host and target host verify host keys & auth independently.
    pub async fn connect_via_jump(
        &self,
        jump_target: &Target,
        jump_auth: &Auth,
        jump_opts: &ConnectOptions,
        target: &Target,
        target_auth: &Auth,
        target_opts: &ConnectOptions,
    ) -> Result<ConnectionEpoch, HarborError> {
        let jump_sess = Arc::new(SshSession::connect(jump_target, jump_auth, jump_opts).await?);
        let sess = SshSession::connect_via(jump_sess, target, target_auth, target_opts).await?;
        let new_epoch = self.epoch.fetch_add(1, Ordering::AcqRel) + 1;
        *self.session.lock().unwrap_or_else(|e| e.into_inner()) = Some(Arc::new(sess));
        *self.state.lock().unwrap_or_else(|e| e.into_inner()) = ConnectionState::Ready;
        Ok(ConnectionEpoch(new_epoch))
    }

    fn verify_epoch(&self, epoch: ConnectionEpoch) -> Result<(), HarborError> {
        let current = self.current_epoch();
        if current != epoch {
            return Err(HarborError::StaleConnectionEpoch {
                expected: current,
                actual: epoch,
            });
        }
        Ok(())
    }

    pub async fn exec(
        &self,
        epoch: ConnectionEpoch,
        command: &str,
    ) -> Result<ExecOutput, HarborError> {
        self.verify_epoch(epoch)?;
        let sess = self
            .session
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
            .ok_or_else(|| HarborError::Ssh(SshError::Connect("not connected".into())))?;
        Ok(sess.exec(command).await?)
    }

    /// Opens SFTP strictly on the existing verified transport (never initiates a second login).
    pub async fn open_sftp(&self, epoch: ConnectionEpoch) -> Result<SftpClient, HarborError> {
        self.verify_epoch(epoch)?;
        let sess = self
            .session
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
            .ok_or_else(|| HarborError::SftpUnavailable("connection closed".into()))?;
        match sess.sftp().await {
            Ok(client) => Ok(client),
            Err(e) => {
                *self.state.lock().unwrap_or_else(|e| e.into_inner()) = ConnectionState::Degraded;
                Err(HarborError::SftpUnavailable(e.to_string()))
            }
        }
    }

    pub async fn list_dir_entries(
        &self,
        epoch: ConnectionEpoch,
        sftp: &SftpClient,
        remote_dir: &str,
    ) -> Result<Vec<HarborRemoteEntry>, HarborError> {
        self.verify_epoch(epoch)?;
        let raw = sftp.list(remote_dir).await?;
        Ok(raw
            .iter()
            .map(|e| self.entries.register(remote_dir, e))
            .collect())
    }

    pub async fn download_by_entry_id(
        &self,
        epoch: ConnectionEpoch,
        sftp: &SftpClient,
        entry_id: EntryId,
        local: &Path,
        cancel: &CancellationToken,
    ) -> Result<u64, HarborError> {
        self.verify_epoch(epoch)?;
        let path_bytes = self.entries.resolve_bytes(entry_id)?;
        let remote_str = String::from_utf8(path_bytes).map_err(|_| {
            HarborError::Ssh(SshError::Sftp(
                "non-utf8 path requires russh-sftp 4.x raw-string".into(),
            ))
        })?;
        let n = sftp
            .download(&remote_str, local, TransferOptions::default(), cancel, |_| {})
            .await?;
        Ok(n)
    }

    pub async fn close(&self) {
        let sess = self.session.lock().unwrap_or_else(|e| e.into_inner()).take();
        *self.state.lock().unwrap_or_else(|e| e.into_inner()) = ConnectionState::Closed;
        if let Some(s) = sess {
            let _ = s.disconnect().await;
        }
    }
}
