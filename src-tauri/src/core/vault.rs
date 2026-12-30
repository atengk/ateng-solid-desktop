//! 三层物理隔离存储层 ②：`Scoped Local Vault`（基于 Rust `rusqlite` `bundled` + WAL + FTS5）。
//!
//! 隔离不变量：
//! - 按 `sha256(profileId + "\0" + ownerTenantId + "\0" + userId)[..16]` 物理分目录隔离，
//!   杜绝多环境、多租户、多账号间任何数据串库；
//! - 内含 `vault.db`（WAL + `synchronous=NORMAL` + `busy_timeout=5000` + `foreign_keys=ON` + 版本化迁移表）、
//!   `clipboard_blobs/` 与 `temp/`；
//! - 提供 `shred_vault` 关闭连接并物理粉碎整个隔离目录，为后续 `129010` 远程擦除铺平零重构接缝。
//!
//! @author Ateng
//! @since 2026-12-30

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::Connection;
use sha2::{Digest, Sha256};

/// 隔离库归属身份三元组
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VaultScope {
    pub profile_id: String,
    pub owner_tenant_id: String,
    pub user_id: String,
}

impl VaultScope {
    /// 计算 16 位十六进制物理隔离目录名：`sha256(profileId + "\0" + ownerTenantId + "\0" + userId)[..16]`
    pub fn dir_hash(&self) -> String {
        let mut hasher = Sha256::new();
        hasher.update(self.profile_id.as_bytes());
        hasher.update([0u8]);
        hasher.update(self.owner_tenant_id.as_bytes());
        hasher.update([0u8]);
        hasher.update(self.user_id.as_bytes());
        let digest = hasher.finalize();
        hex::encode(&digest[..8])
    }

    /// 计算隔离库根目录路径：`<app_data_dir>/vaults/<hash16>`
    pub fn resolve_dir(&self, app_data_dir: &Path) -> PathBuf {
        app_data_dir.join("vaults").join(self.dir_hash())
    }
}

/// 已打开的物理隔离库实例
pub struct ScopedLocalVault {
    pub scope: VaultScope,
    pub root_dir: PathBuf,
    pub db_path: PathBuf,
    pub clipboard_blobs_dir: PathBuf,
    pub temp_dir: PathBuf,
    conn: Connection,
}

impl ScopedLocalVault {
    /// 打开或初始化指定三元组对应的物理隔离库并执行版本化迁移
    pub fn open(app_data_dir: &Path, scope: VaultScope) -> Result<Self, String> {
        let root_dir = scope.resolve_dir(app_data_dir);
        let clipboard_blobs_dir = root_dir.join("clipboard_blobs");
        let temp_dir = root_dir.join("temp");
        let db_path = root_dir.join("vault.db");

        fs::create_dir_all(&clipboard_blobs_dir)
            .map_err(|err| format!("创建隔离库 clipboard_blobs 目录失败: {err}"))?;
        fs::create_dir_all(&temp_dir).map_err(|err| format!("创建隔离库 temp 目录失败: {err}"))?;

        let conn =
            Connection::open(&db_path).map_err(|err| format!("打开隔离库 SQLite 失败: {err}"))?;

        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA busy_timeout = 5000;
             PRAGMA foreign_keys = ON;",
        )
        .map_err(|err| format!("配置 SQLite WAL/PRAGMA 参数失败: {err}"))?;

        run_migrations(&conn)?;

        Ok(Self {
            scope,
            root_dir,
            db_path,
            clipboard_blobs_dir,
            temp_dir,
            conn,
        })
    }

    /// 借用底层只读/读写数据库连接供纯内核本地服务使用
    pub fn connection(&self) -> &Connection {
        &self.conn
    }

    /// 写入隔离库键值元数据（如最近离线同步时间）
    pub fn set_meta(&self, key: &str, value: &str) -> Result<(), String> {
        let now = unix_epoch_secs();
        self.conn
            .execute(
                "INSERT INTO vault_meta (key, value, updated_at)
                 VALUES (?1, ?2, ?3)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
                rusqlite::params![key, value, now],
            )
            .map_err(|err| format!("写入隔离库元数据失败: {err}"))?;
        Ok(())
    }

    /// 读取隔离库键值元数据
    pub fn get_meta(&self, key: &str) -> Result<Option<String>, String> {
        let mut stmt = self
            .conn
            .prepare("SELECT value FROM vault_meta WHERE key = ?1")
            .map_err(|err| format!("准备元数据查询失败: {err}"))?;
        let mut rows = stmt
            .query(rusqlite::params![key])
            .map_err(|err| format!("查询隔离库元数据失败: {err}"))?;
        if let Some(row) = rows
            .next()
            .map_err(|err| format!("读取元数据结果行失败: {err}"))?
        {
            let value: String = row
                .get(0)
                .map_err(|err| format!("解析元数据字段失败: {err}"))?;
            return Ok(Some(value));
        }
        Ok(None)
    }
}

/// 供可选扩展模块声明自有 SQLite Schema 的命名空间迁移定义（核心隔离库零反向依赖）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ExtensionMigration {
    pub ext_id: &'static str,
    pub version: i64,
    pub name: &'static str,
    pub sql: &'static str,
}

/// 进程级隔离库管理器：确保任意时刻仅打开当前激活登录态对应的单一隔离库
pub struct VaultManager {
    base_dir: PathBuf,
    active: Mutex<Option<ScopedLocalVault>>,
    extension_migrations: Mutex<Vec<ExtensionMigration>>,
}

impl VaultManager {
    /// 创建绑定到指定应用数据根目录的隔离库管理器
    pub fn new(base_dir: PathBuf) -> Self {
        Self {
            base_dir,
            active: Mutex::new(None),
            extension_migrations: Mutex::new(Vec::new()),
        }
    }

    /// 注册可选扩展模块的命名空间 SQLite 迁移；若隔离库已处于激活态则立即幂等补执行
    pub fn register_extension_migration(
        &self,
        migration: ExtensionMigration,
    ) -> Result<(), String> {
        {
            let mut reg = self
                .extension_migrations
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let exists = reg
                .iter()
                .any(|m| m.ext_id == migration.ext_id && m.version == migration.version);
            if !exists {
                reg.push(migration);
                reg.sort_by(|a, b| {
                    a.ext_id
                        .cmp(b.ext_id)
                        .then_with(|| a.version.cmp(&b.version))
                });
            }
        }
        let guard = self
            .active
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(vault) = guard.as_ref() {
            apply_extension_migrations(vault.connection(), &[migration])?;
        }
        Ok(())
    }

    /// 切换并打开目标三元组对应的隔离库（若已是同一三元组则直接复用）
    pub fn activate(&self, scope: VaultScope) -> Result<PathBuf, String> {
        let pending_ext_migrations = self
            .extension_migrations
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();

        let mut guard = self
            .active
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(current) = guard.as_ref() {
            if current.scope == scope {
                apply_extension_migrations(current.connection(), &pending_ext_migrations)?;
                return Ok(current.root_dir.clone());
            }
        }
        // 先关闭并释放旧库句柄再打开新库
        *guard = None;
        let vault = ScopedLocalVault::open(&self.base_dir, scope)?;
        apply_extension_migrations(vault.connection(), &pending_ext_migrations)?;
        let root_dir = vault.root_dir.clone();
        *guard = Some(vault);
        Ok(root_dir)
    }

    /// 关闭当前激活隔离库句柄（登出、切环境或 401 清态时调用）
    pub fn close_active(&self) {
        let mut guard = self
            .active
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = None;
    }

    /// 返回当前已打开隔离库的归属三元组快照
    pub fn active_scope(&self) -> Option<VaultScope> {
        let guard = self
            .active
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.as_ref().map(|v| v.scope.clone())
    }

    /// 判断当前是否已打开任意登录态对应的隔离库
    pub fn has_active(&self) -> bool {
        let guard = self
            .active
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.is_some()
    }

    /// 在锁保护下访问当前激活的物理隔离库实例（未登录或已关闭时返回友好错误）
    pub fn with_active<F, R>(&self, f: F) -> Result<R, String>
    where
        F: FnOnce(&ScopedLocalVault) -> Result<R, String>,
    {
        let guard = self
            .active
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(vault) = guard.as_ref() else {
            return Err("当前未打开本地离线隔离库（请先登录）".to_string());
        };
        f(vault)
    }

    /// 关闭匹配句柄并递归物理销毁指定三元组的全部隔离目录（`vault.db`、`clipboard_blobs/`、`temp/`）
    pub fn shred_vault(&self, scope: &VaultScope) -> Result<bool, String> {
        {
            let mut guard = self
                .active
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if guard.as_ref().is_some_and(|v| &v.scope == scope) {
                *guard = None;
            }
        }
        let target_dir = scope.resolve_dir(&self.base_dir);
        if !target_dir.exists() {
            return Ok(false);
        }
        fs::remove_dir_all(&target_dir).map_err(|err| format!("物理粉碎隔离库目录失败: {err}"))?;
        Ok(true)
    }
}

fn unix_epoch_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn run_migrations(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS vault_migrations (
            version    INTEGER PRIMARY KEY,
            name       TEXT NOT NULL,
            applied_at INTEGER NOT NULL
        );",
    )
    .map_err(|err| format!("初始化 vault_migrations 表失败: {err}"))?;

    let applied_v1: i64 = conn
        .query_row(
            "SELECT COUNT(1) FROM vault_migrations WHERE version = 1",
            [],
            |row| row.get(0),
        )
        .map_err(|err| format!("查询迁移版本失败: {err}"))?;

    if applied_v1 == 0 {
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS vault_meta (
                key        TEXT PRIMARY KEY,
                value      TEXT NOT NULL,
                updated_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS clipboard_items (
                id           TEXT PRIMARY KEY,
                kind         TEXT NOT NULL CHECK (kind IN ('text', 'code', 'image')),
                content_hash TEXT NOT NULL UNIQUE,
                title        TEXT NOT NULL,
                text_content TEXT,
                blob_path    TEXT,
                image_width  INTEGER,
                image_height INTEGER,
                byte_size    INTEGER NOT NULL DEFAULT 0,
                pinned       INTEGER NOT NULL DEFAULT 0,
                created_at   INTEGER NOT NULL,
                updated_at   INTEGER NOT NULL
            );

            CREATE VIRTUAL TABLE IF NOT EXISTS clipboard_items_fts USING fts5(
                title,
                text_content,
                content='clipboard_items',
                content_rowid='rowid',
                tokenize='trigram'
            );",
        )
        .map_err(|err| format!("执行隔离库初始迁移 001 失败: {err}"))?;

        conn.execute(
            "INSERT INTO vault_migrations (version, name, applied_at) VALUES (1, ?1, ?2)",
            rusqlite::params!["001_init_core_vault", unix_epoch_secs()],
        )
        .map_err(|err| format!("登记迁移版本 001 失败: {err}"))?;
    }

    let applied_v2: i64 = conn
        .query_row(
            "SELECT COUNT(1) FROM vault_migrations WHERE version = 2",
            [],
            |row| row.get(0),
        )
        .map_err(|err| format!("查询迁移版本 002 失败: {err}"))?;

    if applied_v2 == 0 {
        conn.execute_batch(
            "CREATE INDEX IF NOT EXISTS idx_clipboard_items_order
                ON clipboard_items(pinned DESC, updated_at DESC);
             CREATE INDEX IF NOT EXISTS idx_clipboard_items_kind_order
                ON clipboard_items(kind, pinned DESC, updated_at DESC);

             CREATE TRIGGER IF NOT EXISTS clipboard_items_ai AFTER INSERT ON clipboard_items BEGIN
                INSERT INTO clipboard_items_fts(rowid, title, text_content)
                VALUES (new.rowid, new.title, new.text_content);
             END;

             CREATE TRIGGER IF NOT EXISTS clipboard_items_ad AFTER DELETE ON clipboard_items BEGIN
                INSERT INTO clipboard_items_fts(clipboard_items_fts, rowid, title, text_content)
                VALUES ('delete', old.rowid, old.title, old.text_content);
             END;

             CREATE TRIGGER IF NOT EXISTS clipboard_items_au AFTER UPDATE OF title, text_content ON clipboard_items BEGIN
                INSERT INTO clipboard_items_fts(clipboard_items_fts, rowid, title, text_content)
                VALUES ('delete', old.rowid, old.title, old.text_content);
                INSERT INTO clipboard_items_fts(rowid, title, text_content)
                VALUES (new.rowid, new.title, new.text_content);
             END;

             INSERT INTO clipboard_items_fts(clipboard_items_fts) VALUES('rebuild');",
        )
        .map_err(|err| format!("执行隔离库迁移 002（剪贴板索引与 FTS5 触发器）失败: {err}"))?;

        conn.execute(
            "INSERT INTO vault_migrations (version, name, applied_at) VALUES (2, ?1, ?2)",
            rusqlite::params!["002_clipboard_indexes_and_fts_triggers", unix_epoch_secs()],
        )
        .map_err(|err| format!("登记迁移版本 002 失败: {err}"))?;
    }

    let applied_v3: i64 = conn
        .query_row(
            "SELECT COUNT(1) FROM vault_migrations WHERE version = 3",
            [],
            |row| row.get(0),
        )
        .map_err(|err| format!("查询迁移版本 003 失败: {err}"))?;

    if applied_v3 == 0 {
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS vault_ext_migrations (
                ext_id     TEXT NOT NULL,
                version    INTEGER NOT NULL,
                name       TEXT NOT NULL,
                applied_at INTEGER NOT NULL,
                PRIMARY KEY (ext_id, version)
            );",
        )
        .map_err(|err| format!("执行隔离库迁移 003（扩展命名空间迁移登记表）失败: {err}"))?;

        conn.execute(
            "INSERT INTO vault_migrations (version, name, applied_at) VALUES (3, ?1, ?2)",
            rusqlite::params!["003_extension_migrations_registry", unix_epoch_secs()],
        )
        .map_err(|err| format!("登记迁移版本 003 失败: {err}"))?;
    }

    Ok(())
}

/// 幂等执行各可选扩展注册的命名空间 SQLite 迁移，返回本次实际新执行的迁移数量
pub fn apply_extension_migrations(
    conn: &Connection,
    migrations: &[ExtensionMigration],
) -> Result<usize, String> {
    let mut applied = 0usize;
    for migration in migrations {
        let already: i64 = conn
            .query_row(
                "SELECT COUNT(1) FROM vault_ext_migrations WHERE ext_id = ?1 AND version = ?2",
                rusqlite::params![migration.ext_id, migration.version],
                |row| row.get(0),
            )
            .map_err(|err| {
                format!(
                    "查询扩展迁移状态失败 ({} v{}): {err}",
                    migration.ext_id, migration.version
                )
            })?;
        if already > 0 {
            continue;
        }

        conn.execute_batch(migration.sql).map_err(|err| {
            format!(
                "执行扩展迁移失败 ({} v{} {}): {err}",
                migration.ext_id, migration.version, migration.name
            )
        })?;

        conn.execute(
            "INSERT INTO vault_ext_migrations (ext_id, version, name, applied_at)
             VALUES (?1, ?2, ?3, ?4)",
            rusqlite::params![
                migration.ext_id,
                migration.version,
                migration.name,
                unix_epoch_secs()
            ],
        )
        .map_err(|err| {
            format!(
                "登记扩展迁移记录失败 ({} v{}): {err}",
                migration.ext_id, migration.version
            )
        })?;
        applied += 1;
    }
    Ok(applied)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn scoped_vault_isolates_by_profile_tenant_user_and_enables_wal_and_fts5() {
        let dir = tempdir().expect("create temp dir");
        let scope_a = VaultScope {
            profile_id: "prod".into(),
            owner_tenant_id: "0".into(),
            user_id: "1001".into(),
        };
        let scope_b = VaultScope {
            profile_id: "stage".into(),
            owner_tenant_id: "0".into(),
            user_id: "1001".into(),
        };
        assert_ne!(scope_a.dir_hash(), scope_b.dir_hash());
        assert_eq!(scope_a.dir_hash().len(), 16);

        let vault_a = ScopedLocalVault::open(dir.path(), scope_a.clone()).expect("open vault a");
        assert!(vault_a.clipboard_blobs_dir.is_dir());
        assert!(vault_a.temp_dir.is_dir());

        let journal_mode: String = vault_a
            .connection()
            .query_row("PRAGMA journal_mode;", [], |row| row.get(0))
            .expect("query journal_mode");
        assert_eq!(journal_mode.to_ascii_lowercase(), "wal");

        vault_a.set_meta("last_user", "alice").expect("write meta");
        assert_eq!(
            vault_a.get_meta("last_user").expect("read meta").as_deref(),
            Some("alice")
        );

        let vault_b = ScopedLocalVault::open(dir.path(), scope_b).expect("open vault b");
        assert_eq!(vault_b.get_meta("last_user").expect("read isolated"), None);

        // 校验 FTS5 trigram 虚拟表经触发器自动同步并支持中文连续子串检索
        vault_a
            .connection()
            .execute(
                "INSERT INTO clipboard_items (id, kind, content_hash, title, text_content, byte_size, pinned, created_at, updated_at)
                 VALUES ('c1', 'text', 'h1', '报销审批说明', '企业桌面工作台离线隔离库检索', 42, 0, 1, 1)",
                [],
            )
            .expect("insert clipboard row");
        let hits: i64 = vault_a
            .connection()
            .query_row(
                "SELECT COUNT(1) FROM clipboard_items_fts WHERE clipboard_items_fts MATCH '\"隔离库\"'",
                [],
                |row| row.get(0),
            )
            .expect("fts5 trigram match");
        assert_eq!(hits, 1);
    }

    #[test]
    fn vault_manager_shreds_directory_cleanly() {
        let dir = tempdir().expect("create temp dir");
        let manager = VaultManager::new(dir.path().to_path_buf());
        let scope = VaultScope {
            profile_id: "prod".into(),
            owner_tenant_id: "100".into(),
            user_id: "2002".into(),
        };
        let root_dir = manager.activate(scope.clone()).expect("activate");
        assert!(root_dir.exists());
        assert_eq!(manager.active_scope(), Some(scope.clone()));

        let shredded = manager.shred_vault(&scope).expect("shred");
        assert!(shredded);
        assert!(!root_dir.exists());
        assert_eq!(manager.active_scope(), None);
    }

    #[test]
    fn namespaced_extension_migrations_run_idempotently_and_isolate_across_scopes() {
        let dir = tempdir().expect("create temp dir");
        let manager = VaultManager::new(dir.path().to_path_buf());

        manager
            .register_extension_migration(ExtensionMigration {
                ext_id: "workspace",
                version: 1,
                name: "001_ws_test",
                sql: "CREATE TABLE ws_test_notes (id TEXT PRIMARY KEY, title TEXT NOT NULL);",
            })
            .expect("register workspace migration");
        manager
            .register_extension_migration(ExtensionMigration {
                ext_id: "file",
                version: 1,
                name: "001_file_test",
                sql: "CREATE TABLE file_test_queue (id TEXT PRIMARY KEY, path TEXT NOT NULL);",
            })
            .expect("register file migration");

        let scope_a = VaultScope {
            profile_id: "prod".into(),
            owner_tenant_id: "10".into(),
            user_id: "u1".into(),
        };
        let scope_b = VaultScope {
            profile_id: "prod".into(),
            owner_tenant_id: "10".into(),
            user_id: "u2".into(),
        };

        manager.activate(scope_a.clone()).expect("activate scope a");
        manager
            .with_active(|vault| {
                vault
                    .connection()
                    .execute(
                        "INSERT INTO ws_test_notes (id, title) VALUES ('n1', '账号一私有便签')",
                        [],
                    )
                    .map_err(|e| e.to_string())?;
                let reg_count: i64 = vault
                    .connection()
                    .query_row("SELECT COUNT(1) FROM vault_ext_migrations", [], |r| {
                        r.get(0)
                    })
                    .map_err(|e| e.to_string())?;
                assert_eq!(reg_count, 2);
                Ok(())
            })
            .expect("write scope a");

        // 切至同机另一账号隔离库：迁移独立执行且数据完全隔离
        manager.activate(scope_b.clone()).expect("activate scope b");
        manager
            .with_active(|vault| {
                let note_count: i64 = vault
                    .connection()
                    .query_row("SELECT COUNT(1) FROM ws_test_notes", [], |r| r.get(0))
                    .map_err(|e| e.to_string())?;
                assert_eq!(note_count, 0);
                Ok(())
            })
            .expect("verify scope b empty");

        // 切回账号一重开：已执行过的迁移不重复建表，原数据完整保留
        manager.activate(scope_a.clone()).expect("re-activate a");
        manager
            .with_active(|vault| {
                let title: String = vault
                    .connection()
                    .query_row("SELECT title FROM ws_test_notes WHERE id = 'n1'", [], |r| {
                        r.get(0)
                    })
                    .map_err(|e| e.to_string())?;
                assert_eq!(title, "账号一私有便签");
                Ok(())
            })
            .expect("verify scope a persisted");

        // 粉碎账号一不波及账号二
        assert!(manager.shred_vault(&scope_a).expect("shred a"));
        assert!(scope_b.resolve_dir(dir.path()).exists());
    }
}
