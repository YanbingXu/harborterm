//! SQLite persistence for HarborTerm SSH profiles with explicit schema migrations.
//! Never stores passwords, passphrases, OTPs, or private key bytes (per SECURITY.md).

use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::Mutex;

const CURRENT_SCHEMA_VERSION: i64 = 1;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AuthMethodKind {
    Password,
    KeyFile,
    Agent,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SshProfile {
    pub id: String,
    pub name: String,
    pub group_name: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_method: AuthMethodKind,
    /// Path reference only; private key contents are never copied into SQLite.
    pub key_path: Option<String>,
    pub favorite: bool,
}

#[derive(Debug, thiserror::Error)]
pub enum StorageError {
    #[error("sqlite error: {0}")]
    Sql(#[from] rusqlite::Error),
    #[error("invalid profile: {0}")]
    Invalid(String),
}

pub struct ProfileStore {
    conn: Mutex<Connection>,
}

impl ProfileStore {
    pub fn open(db_path: &Path) -> Result<Self, StorageError> {
        if let Some(parent) = db_path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| {
                StorageError::Invalid(format!("failed to create db dir: {e}"))
            })?;
        }
        let conn = Connection::open(db_path)?;
        let store = Self {
            conn: Mutex::new(conn),
        };
        store.migrate()?;
        Ok(store)
    }

    pub fn open_in_memory() -> Result<Self, StorageError> {
        let conn = Connection::open_in_memory()?;
        let store = Self {
            conn: Mutex::new(conn),
        };
        store.migrate()?;
        Ok(store)
    }

    fn migrate(&self) -> Result<(), StorageError> {
        let conn = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA foreign_keys = ON;
             CREATE TABLE IF NOT EXISTS schema_meta (
               key TEXT PRIMARY KEY,
               value TEXT NOT NULL
             );",
        )?;
        let ver: i64 = conn
            .query_row(
                "SELECT value FROM schema_meta WHERE key = 'schema_version'",
                [],
                |row| row.get::<_, String>(0),
            )
            .ok()
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(0);

        if ver < 1 {
            conn.execute_batch(
                "BEGIN IMMEDIATE;
                 CREATE TABLE IF NOT EXISTS ssh_profiles (
                   id TEXT PRIMARY KEY,
                   name TEXT NOT NULL,
                   group_name TEXT NOT NULL DEFAULT 'Default',
                   host TEXT NOT NULL,
                   port INTEGER NOT NULL DEFAULT 22,
                   username TEXT NOT NULL,
                   auth_method TEXT NOT NULL DEFAULT 'key_file',
                   key_path TEXT,
                   favorite INTEGER NOT NULL DEFAULT 0,
                   updated_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
                 );
                 INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('schema_version', '1');
                 COMMIT;",
            )?;
        }
        Ok(())
    }

    pub fn schema_version(&self) -> Result<i64, StorageError> {
        let conn = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        let val: String = conn.query_row(
            "SELECT value FROM schema_meta WHERE key = 'schema_version'",
            [],
            |r| r.get(0),
        )?;
        Ok(val.parse().unwrap_or(CURRENT_SCHEMA_VERSION))
    }

    pub fn upsert_profile(&self, profile: &SshProfile) -> Result<(), StorageError> {
        if profile.id.trim().is_empty()
            || profile.host.trim().is_empty()
            || profile.username.trim().is_empty()
            || profile.port == 0
        {
            return Err(StorageError::Invalid(
                "id, host, username must be non-empty and port > 0".into(),
            ));
        }
        let auth_str = match profile.auth_method {
            AuthMethodKind::Password => "password",
            AuthMethodKind::KeyFile => "key_file",
            AuthMethodKind::Agent => "agent",
        };
        let conn = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        conn.execute(
            "INSERT INTO ssh_profiles (id, name, group_name, host, port, username, auth_method, key_path, favorite, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, strftime('%s', 'now'))
             ON CONFLICT(id) DO UPDATE SET
               name = excluded.name,
               group_name = excluded.group_name,
               host = excluded.host,
               port = excluded.port,
               username = excluded.username,
               auth_method = excluded.auth_method,
               key_path = excluded.key_path,
               favorite = excluded.favorite,
               updated_at = excluded.updated_at",
            params![
                profile.id,
                profile.name,
                profile.group_name,
                profile.host,
                i64::from(profile.port),
                profile.username,
                auth_str,
                profile.key_path,
                if profile.favorite { 1i64 } else { 0i64 },
            ],
        )?;
        Ok(())
    }

    pub fn list_profiles(&self) -> Result<Vec<SshProfile>, StorageError> {
        let conn = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        let mut stmt = conn.prepare(
            "SELECT id, name, group_name, host, port, username, auth_method, key_path, favorite
             FROM ssh_profiles
             ORDER BY favorite DESC, group_name ASC, name ASC",
        )?;
        let rows = stmt.query_map([], |row| {
            let auth_str: String = row.get(6)?;
            let auth_method = match auth_str.as_str() {
                "password" => AuthMethodKind::Password,
                "agent" => AuthMethodKind::Agent,
                _ => AuthMethodKind::KeyFile,
            };
            Ok(SshProfile {
                id: row.get(0)?,
                name: row.get(1)?,
                group_name: row.get(2)?,
                host: row.get(3)?,
                port: row.get::<_, i64>(4)? as u16,
                username: row.get(5)?,
                auth_method,
                key_path: row.get(7)?,
                favorite: row.get::<_, i64>(8)? != 0,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn get_profile(&self, id: &str) -> Result<Option<SshProfile>, StorageError> {
        let all = self.list_profiles()?;
        Ok(all.into_iter().find(|p| p.id == id))
    }

    pub fn delete_profile(&self, id: &str) -> Result<bool, StorageError> {
        let conn = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        let n = conn.execute("DELETE FROM ssh_profiles WHERE id = ?1", params![id])?;
        Ok(n > 0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sqlite_migration_and_profile_crud() {
        let dir = tempfile::TempDir::new().unwrap();
        let db = dir.path().join("harborterm.sqlite");
        let store = ProfileStore::open(&db).expect("open sqlite");
        assert_eq!(store.schema_version().unwrap(), 1);

        let p = SshProfile {
            id: "prof-1".into(),
            name: "Prod API".into(),
            group_name: "Production".into(),
            host: "10.0.0.12".into(),
            port: 2222,
            username: "deploy".into(),
            auth_method: AuthMethodKind::KeyFile,
            key_path: Some("/tmp/id_ed25519".into()),
            favorite: true,
        };
        store.upsert_profile(&p).expect("insert");
        let listed = store.list_profiles().expect("list");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0], p);

        // Reopen existing db to verify idempotent migration & persistence
        drop(store);
        let reopened = ProfileStore::open(&db).expect("reopen");
        assert_eq!(reopened.schema_version().unwrap(), 1);
        assert_eq!(reopened.get_profile("prof-1").unwrap(), Some(p));
        assert!(reopened.delete_profile("prof-1").unwrap());
        assert!(reopened.list_profiles().unwrap().is_empty());
    }
}
