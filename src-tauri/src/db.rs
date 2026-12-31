pub mod legado_backup;
pub(crate) mod source_access;
use crate::models::*;
use flate2::read::{GzDecoder, ZlibDecoder};
use flate2::write::{GzEncoder, ZlibEncoder};
use flate2::Compression;
use rusqlite::{params, Connection, OptionalExtension, Row};
use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::path::Path;
use std::sync::{Arc, Mutex};

fn encode_chapter_list(chapters: &[Chapter]) -> Result<Vec<u8>, String> {
    let raw = serde_json::to_vec(chapters).map_err(|e| format!("序列化目录失败: {e}"))?;
    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::default());
    encoder
        .write_all(&raw)
        .map_err(|e| format!("压缩目录失败: {e}"))?;
    encoder
        .finish()
        .map_err(|e| format!("压缩目录失败: {e}"))
}

/// 合并两份设置 JSON：备份里出现的键以备份为准，备份里没有的键保留当前值。
/// 只做顶层合并——嵌套对象（如 ttsModelParams）整体取备份的值。
fn merge_settings_json(current: Option<&str>, incoming: &str) -> String {
    let Ok(incoming_obj) =
        serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(incoming)
    else {
        // 备份里的设置不是 JSON 对象，原样写回，不做猜测。
        return incoming.to_string();
    };
    let mut merged = current
        .and_then(|s| serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(s).ok())
        .unwrap_or_default();
    for (key, value) in incoming_obj {
        merged.insert(key, value);
    }
    serde_json::to_string(&merged).unwrap_or_else(|_| incoming.to_string())
}

fn decode_chapter_list(bytes: &[u8]) -> Result<Vec<Chapter>, String> {
    let mut decoder = ZlibDecoder::new(bytes);
    let mut raw = Vec::new();
    decoder
        .read_to_end(&mut raw)
        .map_err(|e| format!("解压目录失败: {e}"))?;
    let mut chapters: Vec<Chapter> =
        serde_json::from_slice(&raw).map_err(|e| format!("读取目录失败: {e}"))?;
    chapters.sort_by_key(|c| c.idx);
    Ok(chapters)
}

fn load_chapter_list(conn: &Connection, book_id: &str) -> Result<Vec<Chapter>, String> {
    let blob: Option<Vec<u8>> = conn
        .query_row(
            "SELECT data FROM chapter_lists WHERE book_id = ?1",
            params![book_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| format!("读取目录失败: {e}"))?;
    match blob {
        Some(bytes) => decode_chapter_list(&bytes),
        None => Ok(Vec::new()),
    }
}

/// 库结构版本。0 = 未标记的历史库（章节目录平铺在 `chapters`）；
/// 1 = 补齐 `books` 历史缺失列；2 = 章节目录压缩存放在 `chapter_lists`；
/// 3 = 新增变更追踪（`change_log` + 触发器）与本机备份状态（`backup_state`）；
/// 4 = `backup_state` 记录已处理过的云端版本；5 = 删除迁移后残留的 `chapters` 旧表；
/// 6 = `sync_tombstones` 记录本机删除，防止旧云备份把已删条目带回来。
/// 库版本高于本程序时**不拒绝启动**：只打开不改动，禁用备份导入，界面提示用户更新。
pub const DB_SCHEMA_VERSION: i64 = 6;

/// 迁移进度，供前端轮询。
#[derive(Clone, Debug, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationProgress {
    pub running: bool,
    pub finished: bool,
    pub from_version: i64,
    pub to_version: i64,
    pub step_from: i64,
    pub step_name: String,
    pub done: i64,
    pub total: i64,
    pub error: Option<String>,
}

/// 迁移结果。
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationReport {
    pub from_version: i64,
    pub to_version: i64,
    pub steps: Vec<String>,
}

/// 库结构状态。`newer_than_app` = 库由更新版本写入；`migration_pending` = 需要迁移。
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaStatus {
    pub app_version: i64,
    pub db_version: i64,
    pub newer_than_app: bool,
    pub migration_pending: bool,
    pub pending_steps: Vec<String>,
}

/// 单步迁移：把库从 `from` 升到 `from + 1`。
/// 必须幂等、必须在调用方给的事务里执行。
/// 数据搬进新结构后**必须删掉废弃的旧结构**——迁移完成后的库要和全新库一模一样。
struct MigrationStep {
    from: i64,
    name: &'static str,
    run: fn(&Connection, &dyn Fn(i64, i64)) -> Result<(), String>,
}

/// 迁移链。跳版本时按 `from` 依次执行，所以从任何旧版本都能一步一步升上来。
/// 新增结构变更时**必须**在这里补上对应步骤，见仓库根 AGENT.md。
const MIGRATIONS: &[MigrationStep] = &[
    MigrationStep {
        from: 0,
        name: "补齐书籍历史缺失列",
        run: migrate_v0_to_v1,
    },
    MigrationStep {
        from: 1,
        name: "章节目录改为压缩存储",
        run: migrate_v1_to_v2,
    },
    MigrationStep {
        from: 2,
        name: "新增变更追踪与本机备份状态",
        run: migrate_v2_to_v3,
    },
    MigrationStep {
        from: 3,
        name: "记录已处理过的云端版本",
        run: migrate_v3_to_v4,
    },
    MigrationStep {
        from: 4,
        name: "清理迁移后残留的旧目录表",
        run: migrate_v4_to_v5,
    },
    MigrationStep {
        from: 5,
        name: "记录本机删除供云端合并识别",
        run: migrate_v5_to_v6,
    },
];

/// 触发器只挂**备份真正包含**的四张表。
/// `chapter_lists` / `chapter_cache` / `cache_jobs` 不进备份（`export_to` 会把它们从快照里删掉），
/// 挂上去会把「缓存下载」误判成「数据有变更」，结果每 5 分钟都白备份一次。
const CHANGE_TRACKED_TABLES: &[&str] = &["sources", "books", "source_positions", "settings"];

/// 本机删除标记。不是目录/缓存，随精简备份一起导出，云端合并才能识别本地删除。
/// `updated_at` 是记录最后修改时间，删除与更新的冲突按较晚的操作胜出。
const SYNC_TOMBSTONES_SQL: &str = r#"
    CREATE TABLE IF NOT EXISTS sync_tombstones (
        entity TEXT NOT NULL CHECK (entity IN ('book', 'source')),
        id TEXT NOT NULL,
        deleted_at INTEGER NOT NULL,
        PRIMARY KEY (entity, id)
    ) WITHOUT ROWID;
"#;

/// SQL 里取当前毫秒时间戳。`julianday('now')` 在所有 SQLite 版本上都可用，
/// 不用 `unixepoch('subsec')`（需要 3.38+）。
const NOW_MS_SQL: &str = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)";

/// 变更追踪与本机备份状态的建表 / 触发器 SQL。
/// `init()`（全新库）与 `migrate_v2_to_v3`（升级库）共用同一份，两条建库路径结构必须一致。
fn change_tracking_sql() -> String {
    let mut sql = String::from(
        r#"
        CREATE TABLE IF NOT EXISTS change_log (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            rev INTEGER NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL DEFAULT 0
        );
        INSERT OR IGNORE INTO change_log (id, rev, updated_at) VALUES (1, 0, 0);
        CREATE TABLE IF NOT EXISTS backup_state (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            last_backup_at INTEGER NOT NULL DEFAULT 0,
            last_auto_backup_at INTEGER NOT NULL DEFAULT 0,
            last_backup_rev INTEGER NOT NULL DEFAULT -1,
            last_cloud_check_at INTEGER NOT NULL DEFAULT 0,
            last_cloud_backup_at INTEGER NOT NULL DEFAULT 0,
            last_cloud_rev INTEGER NOT NULL DEFAULT -1,
            last_cloud_seen_at INTEGER NOT NULL DEFAULT 0
        );
        INSERT OR IGNORE INTO backup_state (id) VALUES (1);
        "#,
    );
    for table in CHANGE_TRACKED_TABLES {
        for (event, suffix) in [
            ("INSERT", "insert"),
            ("UPDATE", "update"),
            ("DELETE", "delete"),
        ] {
            sql.push_str(&format!(
                "CREATE TRIGGER IF NOT EXISTS change_log_{table}_{suffix} AFTER {event} ON {table}
                 BEGIN
                     UPDATE change_log SET rev = rev + 1, updated_at = {NOW_MS_SQL} WHERE id = 1;
                 END;
                "
            ));
        }
    }
    sql
}

/// 幂等建立变更追踪。用触发器而不是在每个写方法里手动计数：
/// 后者漏掉任何一条写路径（包括以后新增的）都会让「有变更」判断失真。
fn ensure_change_tracking(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(&change_tracking_sql())
        .map_err(|e| format!("初始化变更追踪失败: {e}"))?;
    // `CREATE TABLE IF NOT EXISTS` 不会给已存在的表补列。v3 库就是这种情况，
    // 这里补上，保证 `init()` 之后任何时刻 `backup_state` 都读得动。
    let has_seen_at: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('backup_state') WHERE name='last_cloud_seen_at')",
            [],
            |r| r.get(0),
        )
        .map_err(|e| format!("检查备份状态结构失败: {e}"))?;
    if !has_seen_at {
        conn.execute(
            "ALTER TABLE backup_state ADD COLUMN last_cloud_seen_at INTEGER NOT NULL DEFAULT 0",
            [],
        )
        .map_err(|e| format!("补齐备份状态列失败: {e}"))?;
    }
    Ok(())
}

fn read_user_version(conn: &Connection) -> i64 {
    conn.query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap_or(0)
}

/// 幂等补齐历史上零散加过的列。加法操作，对任何版本都安全。
fn ensure_columns(conn: &Connection) -> Result<(), String> {
    if !conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('cache_jobs') WHERE name='failures_json')",
            [],
            |r| r.get::<_, bool>(0),
        )
        .map_err(|e| e.to_string())?
    {
        conn.execute(
            "ALTER TABLE cache_jobs ADD COLUMN failures_json TEXT NOT NULL DEFAULT '[]'",
            [],
        )
        .map_err(|e| e.to_string())?;
    }
    let existing_cols: Vec<String> = {
        let mut stmt = conn
            .prepare("PRAGMA table_info(books)")
            .map_err(|e| format!("检查数据库结构失败: {}", e))?;
        let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
        let mut names = Vec::new();
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            names.push(row.get::<_, String>(1).map_err(|e| e.to_string())?);
        }
        names
    };
    for (col, ddl) in [
        ("last_read_at", "INTEGER NOT NULL DEFAULT 0"),
        ("toc_synced_at", "INTEGER NOT NULL DEFAULT 0"),
        ("current_page_idx", "INTEGER NOT NULL DEFAULT 0"),
        ("current_scroll_pct", "REAL NOT NULL DEFAULT 0"),
        ("group_name", "TEXT NOT NULL DEFAULT ''"),
    ] {
        if !existing_cols.iter().any(|c| c == col) {
            conn.execute(&format!("ALTER TABLE books ADD COLUMN {} {}", col, ddl), [])
                .map_err(|e| format!("升级数据库结构失败: {}", e))?;
        }
    }
    Ok(())
}

/// v0 → v1：把历史上零散加过的列补齐，建立版本基线。纯加法，无数据搬移。
fn migrate_v0_to_v1(conn: &Connection, report: &dyn Fn(i64, i64)) -> Result<(), String> {
    ensure_columns(conn)?;
    report(1, 1);
    Ok(())
}

/// v1 → v2：新建 `chapter_lists`，把 `chapters` 里的目录逐本压缩灌进去，**灌完立刻删掉旧表**。
/// 迁移完成后升级库与全新库结构完全一致，不留废弃结构。
/// 回退到旧版程序要靠迁移前的完整快照（`before-migration-*.db.gz`），不靠保留旧表。
fn migrate_v1_to_v2(conn: &Connection, report: &dyn Fn(i64, i64)) -> Result<(), String> {
    let has_legacy: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='chapters')",
            [],
            |r| r.get(0),
        )
        .map_err(|e| format!("检查旧目录表失败: {e}"))?;
    if !has_legacy {
        report(0, 0);
        return Ok(());
    }
    let groups: Vec<(String, Vec<Chapter>)> = {
        let mut stmt = conn
            .prepare("SELECT book_id, idx, title, url FROM chapters ORDER BY book_id ASC, idx ASC")
            .map_err(|e| format!("读取旧目录失败: {e}"))?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    Chapter {
                        idx: row.get(1)?,
                        title: row.get(2)?,
                        url: row.get(3)?,
                    },
                ))
            })
            .map_err(|e| format!("读取旧目录失败: {e}"))?;
        let mut grouped: HashMap<String, Vec<Chapter>> = HashMap::new();
        for row in rows {
            let (book_id, chapter) = row.map_err(|e| format!("读取旧目录失败: {e}"))?;
            grouped.entry(book_id).or_default().push(chapter);
        }
        grouped.into_iter().collect()
    };
    let total = groups.len() as i64;
    report(0, total);
    for (i, (book_id, chapters)) in groups.iter().enumerate() {
        let blob = encode_chapter_list(chapters)?;
        conn.execute(
            "INSERT INTO chapter_lists (book_id, chapter_count, data) VALUES (?1, ?2, ?3)
             ON CONFLICT(book_id) DO UPDATE SET chapter_count=excluded.chapter_count, data=excluded.data",
            params![book_id, chapters.len() as i64, blob],
        )
        .map_err(|e| format!("迁移目录失败: {e}"))?;
        report(i as i64 + 1, total);
    }
    // 数据已全部搬进新表，旧表立刻删除：迁移后的库必须与全新库结构完全一致。
    conn.execute_batch("DROP TABLE chapters")
        .map_err(|e| format!("删除旧目录表失败: {e}"))?;
    Ok(())
}

/// v2 → v3：新增变更追踪（`change_log` + 触发器）与本机备份状态（`backup_state`）。
/// 纯加法，不动任何既有表。备份时间从 `app_settings` 里迁到 `backup_state`——
/// 它是每台设备自己的记账，不该跟着备份跑到别的设备上。
fn migrate_v2_to_v3(conn: &Connection, report: &dyn Fn(i64, i64)) -> Result<(), String> {
    ensure_change_tracking(conn)?;
    // 只补还没写过的值：重复执行不会把已有的备份记录改回去（幂等）。
    for (column, json_key) in [
        ("last_backup_at", "lastBackupAt"),
        ("last_auto_backup_at", "lastAutoBackupAt"),
    ] {
        conn.execute(
            &format!(
                "UPDATE backup_state SET {column} = COALESCE(
                     (SELECT CAST(json_extract(value, '$.{json_key}') AS INTEGER)
                        FROM settings WHERE key = 'app_settings'), 0)
                 WHERE id = 1 AND {column} = 0"
            ),
            [],
        )
        .map_err(|e| format!("迁移备份状态失败: {e}"))?;
    }
    report(1, 1);
    Ok(())
}

/// v3 → v4：给 `backup_state` 补 `last_cloud_seen_at`。
///
/// 幂等：`change_tracking_sql()` 里已经带上了这一列，v2 → v3 走完的库直接就有，
/// 只有真正的 v3 库（列是后来加的）需要 `ALTER TABLE`。所以先查列在不在。
fn migrate_v3_to_v4(conn: &Connection, report: &dyn Fn(i64, i64)) -> Result<(), String> {
    let exists: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('backup_state') WHERE name='last_cloud_seen_at')",
            [],
            |r| r.get(0),
        )
        .map_err(|e| format!("检查备份状态结构失败: {e}"))?;
    if !exists {
        conn.execute(
            "ALTER TABLE backup_state ADD COLUMN last_cloud_seen_at INTEGER NOT NULL DEFAULT 0",
            [],
        )
        .map_err(|e| format!("迁移备份状态失败: {e}"))?;
    }
    report(1, 1);
    Ok(())
}

/// v4 → v5：清掉 v2 之后仍然残留的 `chapters` 旧表，让升级库与全新库结构完全一致。
///
/// 幂等：表不存在就直接返回。**只补灌 `chapter_lists` 里缺失的书，绝不覆盖已有目录**——
/// 迁移到 v2 之后用户可能已经刷新过目录，新数据只在 `chapter_lists` 里，覆盖等于回退。
fn migrate_v4_to_v5(conn: &Connection, report: &dyn Fn(i64, i64)) -> Result<(), String> {
    let has_legacy: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='chapters')",
            [],
            |r| r.get(0),
        )
        .map_err(|e| format!("检查旧目录表失败: {e}"))?;
    if !has_legacy {
        report(1, 1);
        return Ok(());
    }
    let groups: Vec<(String, Vec<Chapter>)> = {
        let mut stmt = conn
            .prepare(
                "SELECT book_id, idx, title, url FROM chapters
                 WHERE book_id NOT IN (SELECT book_id FROM chapter_lists)
                 ORDER BY book_id ASC, idx ASC",
            )
            .map_err(|e| format!("读取旧目录失败: {e}"))?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    Chapter {
                        idx: row.get(1)?,
                        title: row.get(2)?,
                        url: row.get(3)?,
                    },
                ))
            })
            .map_err(|e| format!("读取旧目录失败: {e}"))?;
        let mut grouped: HashMap<String, Vec<Chapter>> = HashMap::new();
        for row in rows {
            let (book_id, chapter) = row.map_err(|e| format!("读取旧目录失败: {e}"))?;
            grouped.entry(book_id).or_default().push(chapter);
        }
        grouped.into_iter().collect()
    };
    let total = groups.len() as i64;
    report(0, total);
    for (i, (book_id, chapters)) in groups.iter().enumerate() {
        let blob = encode_chapter_list(chapters)?;
        conn.execute(
            "INSERT INTO chapter_lists (book_id, chapter_count, data) VALUES (?1, ?2, ?3)
             ON CONFLICT(book_id) DO NOTHING",
            params![book_id, chapters.len() as i64, blob],
        )
        .map_err(|e| format!("补灌目录失败: {e}"))?;
        report(i as i64 + 1, total);
    }
    conn.execute_batch("DROP TABLE chapters")
        .map_err(|e| format!("删除旧目录表失败: {e}"))?;
    Ok(())
}

/// v5 → v6：记录本机删除过的书/书源，供云端合并区分「本地删除」与「本地从未有过」。
/// 纯加法；删除记录只在本机产生或云端合并时写入，不挂 change_log 触发器。
fn migrate_v5_to_v6(conn: &Connection, report: &dyn Fn(i64, i64)) -> Result<(), String> {
    conn.execute_batch(SYNC_TOMBSTONES_SQL)
        .map_err(|e| format!("建立同步删除记录表失败: {e}"))?;
    report(1, 1);
    Ok(())
}
#[derive(Clone, Copy, Debug, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeStamp {
    pub rev: i64,
    pub updated_at: i64,
}

/// 本机备份状态。**故意不进备份**（`export_to` 会把它从快照里删掉）：
/// 跟着备份跑到别的设备上只会把对方的进度判断搞乱。
#[derive(Clone, Copy, Debug, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupState {
    pub last_backup_at: i64,
    pub last_auto_backup_at: i64,
    /// 上次备份时库的 rev；-1 = 从未备份（任何 rev 都算有变更）
    pub last_backup_rev: i64,
    pub last_cloud_check_at: i64,
    pub last_cloud_backup_at: i64,
    /// 上次看到云端备份的 rev；-1 = 还没查过
    pub last_cloud_rev: i64,
    /// 上次已经**处理过**（提示过或拉取过）的云端备份 `change_log.updated_at`。
    /// 用来避免同一个云端版本反复提示。0 = 还没处理过任何云端版本。
    pub last_cloud_seen_at: i64,
}

#[derive(Clone)]
pub struct Db {
    conn: Arc<Mutex<Connection>>,
    progress: Arc<Mutex<MigrationProgress>>,
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// host_states 表的一行（调度器冷却/间隔持久化）
#[derive(Clone, Debug)]
pub struct HostStateRow {
    pub host: String,
    pub interval_ms: i64,
    pub cooldown_until: i64,
    pub consecutive_blocks: i64,
    pub total_requests: i64,
    pub total_blocks: i64,
    pub last_status: Option<i64>,
    pub last_latency_ms: i64,
    pub last_error: Option<String>,
    pub updated_at: i64,
}

impl Db {
    pub fn open(path: &Path) -> Result<Self, String> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("创建数据目录失败: {}", e))?;
        }
        let conn = Connection::open(path).map_err(|e| format!("打开数据库失败: {}", e))?;
        let db = Self {
            conn: Arc::new(Mutex::new(conn)),
            progress: Arc::new(Mutex::new(MigrationProgress::default())),
        };
        db.init()?;
        Ok(db)
    }

    #[cfg(test)]
    pub fn open_memory() -> Result<Self, String> {
        let conn = Connection::open_in_memory().map_err(|e| format!("打开内存数据库失败: {}", e))?;
        let db = Self {
            conn: Arc::new(Mutex::new(conn)),
            progress: Arc::new(Mutex::new(MigrationProgress::default())),
        };
        db.init()?;
        Ok(db)
    }

    fn init(&self) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        let db_version = read_user_version(&conn);
        if db_version > DB_SCHEMA_VERSION {
            // 库由更新版本写入：只打开连接，不建表、不补列、不改 PRAGMA，一个字节都不动。
            // 备份导入与迁移都会被拦截，界面提示用户更新程序。
            return Ok(());
        }
        let had_tables: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table')",
                [],
                |r| r.get(0),
            )
            .unwrap_or(false);
        conn.execute_batch(
            r#"
            PRAGMA journal_mode = WAL;
            PRAGMA foreign_keys = ON;
            CREATE TABLE IF NOT EXISTS sources (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                url TEXT NOT NULL,
                enabled INTEGER NOT NULL DEFAULT 1,
                rule_json TEXT NOT NULL,
                report_json TEXT NOT NULL,
                raw_json TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                test_ok INTEGER,
                test_msg TEXT
            );
            CREATE TABLE IF NOT EXISTS books (
                id TEXT PRIMARY KEY,
                source_id TEXT NOT NULL,
                url TEXT NOT NULL,
                name TEXT NOT NULL DEFAULT '',
                author TEXT NOT NULL DEFAULT '',
                cover TEXT NOT NULL DEFAULT '',
                intro TEXT NOT NULL DEFAULT '',
                kind TEXT NOT NULL DEFAULT '',
                word_count TEXT NOT NULL DEFAULT '',
                last_chapter TEXT NOT NULL DEFAULT '',
                toc_url TEXT NOT NULL DEFAULT '',
                total_chapters INTEGER NOT NULL DEFAULT 0,
                current_chapter_idx INTEGER NOT NULL DEFAULT -1,
                current_chapter_title TEXT NOT NULL DEFAULT '',
                current_page_idx INTEGER NOT NULL DEFAULT 0,
                current_scroll_pct REAL NOT NULL DEFAULT 0,
                toc_synced_at INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                UNIQUE(source_id, url)
            );
            CREATE TABLE IF NOT EXISTS sync_tombstones (
                entity TEXT NOT NULL CHECK (entity IN ('book', 'source')),
                id TEXT NOT NULL,
                deleted_at INTEGER NOT NULL,
                PRIMARY KEY (entity, id)
            ) WITHOUT ROWID;
            CREATE TABLE IF NOT EXISTS source_positions (
                book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
                source_id TEXT NOT NULL, book_url TEXT NOT NULL, chapter_url TEXT NOT NULL,
                chapter_title TEXT NOT NULL, page INTEGER NOT NULL, scroll REAL NOT NULL,
                PRIMARY KEY(book_id,source_id,book_url)
            );
            CREATE TABLE IF NOT EXISTS chapter_lists (
                book_id TEXT PRIMARY KEY,
                chapter_count INTEGER NOT NULL DEFAULT 0,
                data BLOB NOT NULL
            );
            CREATE TABLE IF NOT EXISTS chapter_cache (
                book_id TEXT NOT NULL,
                idx INTEGER NOT NULL,
                title TEXT NOT NULL,
                content TEXT NOT NULL,
                updated_at INTEGER NOT NULL,
                PRIMARY KEY (book_id, idx)
            );
            CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS cache_jobs (
                book_id TEXT PRIMARY KEY,
                status TEXT NOT NULL,
                from_idx INTEGER NOT NULL,
                to_idx INTEGER NOT NULL,
                cursor_idx INTEGER NOT NULL,
                total INTEGER NOT NULL,
                done INTEGER NOT NULL DEFAULT 0,
                failed INTEGER NOT NULL DEFAULT 0,
                wait_reason TEXT,
                last_error TEXT,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS host_states (
                host TEXT PRIMARY KEY,
                interval_ms INTEGER NOT NULL,
                cooldown_until INTEGER NOT NULL DEFAULT 0,
                consecutive_blocks INTEGER NOT NULL DEFAULT 0,
                total_requests INTEGER NOT NULL DEFAULT 0,
                total_blocks INTEGER NOT NULL DEFAULT 0,
                last_status INTEGER,
                last_latency_ms INTEGER NOT NULL DEFAULT 0,
                last_error TEXT,
                updated_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS runtime_kv (
                source_id TEXT NOT NULL,
                scope TEXT NOT NULL,
                key TEXT NOT NULL,
                value TEXT NOT NULL,
                updated_at INTEGER NOT NULL,
                PRIMARY KEY (source_id, scope, key)
            );
            "#,
        )
        .map_err(|e| format!("初始化数据库表失败: {}", e))?;
        ensure_columns(&conn)?;
        ensure_change_tracking(&conn)?;
        if !had_tables {
            // 全新库直接就是最新结构，不需要走迁移链。
            conn.execute_batch(&format!("PRAGMA user_version = {}", DB_SCHEMA_VERSION))
                .map_err(|e| format!("写入数据库版本失败: {}", e))?;
        }
        Ok(())
    }

    // ---------- 结构版本与迁移 ----------
    pub fn db_version(&self) -> Result<i64, String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        Ok(read_user_version(&conn))
    }

    pub fn schema_status(&self) -> Result<SchemaStatus, String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        let db_version = read_user_version(&conn);
        let pending_steps = MIGRATIONS
            .iter()
            .filter(|m| m.from >= db_version && m.from < DB_SCHEMA_VERSION)
            .map(|m| format!("v{} → v{}：{}", m.from, m.from + 1, m.name))
            .collect();
        Ok(SchemaStatus {
            app_version: DB_SCHEMA_VERSION,
            db_version,
            newer_than_app: db_version > DB_SCHEMA_VERSION,
            migration_pending: db_version < DB_SCHEMA_VERSION,
            pending_steps,
        })
    }

    pub fn migration_progress(&self) -> MigrationProgress {
        self.progress
            .lock()
            .map(|p| p.clone())
            .unwrap_or_default()
    }

    // ---------- 变更追踪与本机备份状态 ----------

    /// 当前变更戳。`rev` 与 `last_backup_rev` 比较即可知道「自上次备份以来有没有变过」。
    pub fn change_stamp(&self) -> Result<ChangeStamp, String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        conn.query_row(
            "SELECT rev, updated_at FROM change_log WHERE id = 1",
            [],
            |r| {
                Ok(ChangeStamp {
                    rev: r.get(0)?,
                    updated_at: r.get(1)?,
                })
            },
        )
        .map_err(|e| format!("读取变更记录失败: {e}"))
    }

    pub fn backup_state(&self) -> Result<BackupState, String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        Self::read_backup_state(&conn)
    }

    fn read_backup_state(conn: &Connection) -> Result<BackupState, String> {
        conn.query_row(
            "SELECT last_backup_at, last_auto_backup_at, last_backup_rev,
                    last_cloud_check_at, last_cloud_backup_at, last_cloud_rev, last_cloud_seen_at
             FROM backup_state WHERE id = 1",
            [],
            |r| {
                Ok(BackupState {
                    last_backup_at: r.get(0)?,
                    last_auto_backup_at: r.get(1)?,
                    last_backup_rev: r.get(2)?,
                    last_cloud_check_at: r.get(3)?,
                    last_cloud_backup_at: r.get(4)?,
                    last_cloud_rev: r.get(5)?,
                    last_cloud_seen_at: r.get(6)?,
                })
            },
        )
        .map_err(|e| format!("读取备份状态失败: {e}"))
    }

    /// 读改写本机备份状态。
    ///
    /// `backup_state` 表**没有触发器**，写它不算「数据有变更」。这一点是必须的：
    /// 备份时间如果还写在 `settings` 里，就会变成
    /// 「备份 → 记备份时间 → rev 变化 → 又判定有变更 → 再备份」的死循环。
    pub fn update_backup_state(
        &self,
        f: impl FnOnce(&mut BackupState),
    ) -> Result<BackupState, String> {
        let mut conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let mut state = Self::read_backup_state(&tx)?;
        f(&mut state);
        tx.execute(
            "UPDATE backup_state SET last_backup_at = ?1, last_auto_backup_at = ?2,
                    last_backup_rev = ?3, last_cloud_check_at = ?4,
                    last_cloud_backup_at = ?5, last_cloud_rev = ?6, last_cloud_seen_at = ?7
             WHERE id = 1",
            params![
                state.last_backup_at,
                state.last_auto_backup_at,
                state.last_backup_rev,
                state.last_cloud_check_at,
                state.last_cloud_backup_at,
                state.last_cloud_rev,
                state.last_cloud_seen_at,
            ],
        )
        .map_err(|e| format!("写入备份状态失败: {e}"))?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(state)
    }

    /// 逐级执行迁移链。每步一个独立事务，失败时停在当前版本，下次启动可以接着升，
    /// 所以跳版本也能一步一步走完。
    pub fn migrate_schema(&self) -> Result<MigrationReport, String> {
        let start = self.db_version()?;
        if start > DB_SCHEMA_VERSION {
            return Err(format!(
                "数据库结构版本 {start} 高于本程序支持的 {DB_SCHEMA_VERSION}，无法迁移。请先更新程序。"
            ));
        }
        {
            let mut p = self
                .progress
                .lock()
                .map_err(|_| "迁移状态锁失败".to_string())?;
            if p.running {
                return Err("数据结构迁移正在进行中".into());
            }
            *p = MigrationProgress {
                running: true,
                finished: false,
                from_version: start,
                to_version: DB_SCHEMA_VERSION,
                step_from: start,
                step_name: String::new(),
                done: 0,
                total: 0,
                error: None,
            };
        }
        let result = self.run_migrations(start);
        if let Ok(mut p) = self.progress.lock() {
            p.running = false;
            match &result {
                Ok(_) => p.finished = true,
                Err(e) => p.error = Some(e.clone()),
            }
        }
        result
    }

    fn run_migrations(&self, start: i64) -> Result<MigrationReport, String> {
        let mut conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        let mut current = start;
        let mut steps = Vec::new();
        while current < DB_SCHEMA_VERSION {
            let step = MIGRATIONS.iter().find(|m| m.from == current).ok_or_else(|| {
                format!(
                    "缺少从版本 {current} 升到 {} 的迁移步骤，迁移链不完整",
                    current + 1
                )
            })?;
            if let Ok(mut p) = self.progress.lock() {
                p.step_from = current;
                p.step_name = step.name.to_string();
                p.done = 0;
                p.total = 0;
            }
            let tx = conn
                .transaction()
                .map_err(|e| format!("迁移 v{current} 失败: {e}"))?;
            let progress = self.progress.clone();
            let report = move |done: i64, total: i64| {
                if let Ok(mut p) = progress.lock() {
                    p.done = done;
                    p.total = total;
                }
            };
            (step.run)(&tx, &report)
                .map_err(|e| format!("迁移 v{current} → v{} 失败：{e}", current + 1))?;
            tx.execute_batch(&format!("PRAGMA user_version = {}", current + 1))
                .map_err(|e| format!("写入数据库版本失败: {e}"))?;
            tx.commit()
                .map_err(|e| format!("迁移 v{current} 提交失败: {e}"))?;
            steps.push(format!("v{} → v{}：{}", current, current + 1, step.name));
            current += 1;
        }
        // 删表只是把页面标记为空闲，文件不会变小。所有步骤提交后在事务外 VACUUM 一次，
        // 把删掉旧结构腾出的空间真正还给文件系统。失败不影响迁移结果（结构已经对了），只记日志。
        if !steps.is_empty() {
            if let Err(e) = conn.execute_batch("VACUUM") {
                eprintln!("迁移后压缩数据库失败（不影响结构）: {e}");
            }
        }
        Ok(MigrationReport {
            from_version: start,
            to_version: DB_SCHEMA_VERSION,
            steps,
        })
    }

    // ---------- 书源 ----------
    pub fn save_source(&self, source: &BookSource, report: &ConversionReport, raw: &serde_json::Value) -> Result<SourceRecord, String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        let now = now_ms();
        let rule_json = serde_json::to_string(source).map_err(|e| e.to_string())?;
        source_access::expire(&conn, &source.id, source)?;
        // 交付复检按当前内核 ABI 与生效的兼容垫片重算，保存在报告里随记录返回
        let mut report_out = report.clone();
        report_out.delivery = Some(crate::rules::delivery::assess(
            source,
            &crate::rules::shim::active_version(),
        ));
        let report_json = serde_json::to_string(&report_out).map_err(|e| e.to_string())?;
        let raw_json = serde_json::to_string(raw).map_err(|e| e.to_string())?;
        conn.execute(
            r#"INSERT INTO sources (id, name, url, enabled, rule_json, report_json, raw_json, created_at, updated_at, test_ok, test_msg)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8, NULL, NULL)
               ON CONFLICT(id) DO UPDATE SET
                 name=excluded.name, url=excluded.url, enabled=excluded.enabled,
                 rule_json=excluded.rule_json, report_json=excluded.report_json,
                 raw_json=excluded.raw_json, created_at=excluded.created_at,
                 updated_at=excluded.updated_at, test_ok=NULL, test_msg=NULL"#,
            params![
                source.id,
                source.name,
                source.url,
                if source.enabled { 1 } else { 0 },
                rule_json,
                report_json,
                raw_json,
                now
            ],
        )
        .map_err(|e| format!("保存书源失败: {}", e))?;
        // 用户重新保存了这个书源：它已经回来，旧删除标记不能继续压着云端记录。
        conn.execute(
            "DELETE FROM sync_tombstones WHERE entity = 'source' AND id = ?1",
            params![source.id],
        )
        .map_err(|e| format!("清除书源删除记录失败: {}", e))?;
        drop(conn);
        self.get_source(&source.id)?
            .ok_or_else(|| "保存后读取书源失败".to_string())
    }

    fn row_to_source(row: &Row<'_>) -> rusqlite::Result<SourceRecord> {
        let rule_json: String = row.get(4)?;
        let report_json: String = row.get(5)?;
        let raw_json: String = row.get(6)?;
        let enabled: i64 = row.get(3)?;
        let test_ok: Option<i64> = row.get(8)?;
        let msg: Option<String> = row.get(9)?;
        let stale = test_ok == Some(1) && !msg.as_deref().is_some_and(|s| s.starts_with("全部阶段通过"));
        Ok(SourceRecord {
            id: row.get(0)?,
            name: row.get(1)?,
            url: row.get(2)?,
            enabled: enabled != 0,
            rule: serde_json::from_str(&rule_json).unwrap_or_else(|_| BookSource {
                format: "boobox/v1".into(),
                id: String::new(),
                name: String::new(),
                url: String::new(),
                enabled: false,
                header: Default::default(),
                timeout_ms: None,
                max_retries: None,
                search: Default::default(),
                book_info: Default::default(),
                toc: Default::default(),
                content: Default::default(),
                scripts: None, front_guard: None,
                runtime: None,
                login_url: None,
                login: None,
                cookies: Vec::new(),
                needs_guard: false,
                guard_mode: None,
            }),
            report: serde_json::from_str(&report_json).unwrap_or_default(),
            raw: serde_json::from_str(&raw_json).unwrap_or(serde_json::Value::Null),
            test_ok: test_ok.filter(|_| !stale).map(|v| v != 0),
            test_msg: msg.filter(|_| !stale),
            created_at: row.get(7)?,
            updated_at: row.get(10)?,
        })
    }

    const SOURCE_COLS: &'static str =
        "id, name, url, enabled, rule_json, report_json, raw_json, created_at, test_ok, test_msg, updated_at";

    pub fn get_source(&self, id: &str) -> Result<Option<SourceRecord>, String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        let sql = format!("SELECT {} FROM sources WHERE id = ?1", Self::SOURCE_COLS);
        conn.query_row(&sql, params![id], Self::row_to_source)
            .optional()
            .map_err(|e| format!("读取书源失败: {}", e))
    }

    pub fn list_sources(&self) -> Result<Vec<SourceRecord>, String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        let sql = format!("SELECT {} FROM sources ORDER BY enabled DESC, updated_at DESC", Self::SOURCE_COLS);
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], Self::row_to_source)
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| e.to_string())?);
        }
        Ok(out)
    }

    pub fn rename_source(&self, id: &str, name: &str) -> Result<SourceRecord, String> {
        let name = name.trim();
        if name.is_empty() || name.chars().count() > 120 { return Err("书源名称限 1–120 字".into()); }
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        conn.execute("UPDATE sources SET name=?1,rule_json=json_set(rule_json,'$.name',?1),
            report_json=json_set(report_json,'$.sourceName',?1),
            raw_json=CASE WHEN json_extract(raw_json,'$.bookSourceName') IS NOT NULL
                THEN json_set(raw_json,'$.bookSourceName',?1) ELSE raw_json END,
            updated_at=?2 WHERE id=?3",
            params![name,now_ms(),id]).map_err(|e| e.to_string())?;
        drop(conn);
        self.get_source(id)?.ok_or_else(||"书源不存在".into())
    }

    pub fn set_source_enabled(&self, id: &str, enabled: bool) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        conn.execute(
            "UPDATE sources SET enabled = ?1, updated_at = ?2 WHERE id = ?3",
            params![if enabled { 1 } else { 0 }, now_ms(), id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn delete_source(&self, id: &str) -> Result<(), String> {
        let mut conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let old_updated: Option<i64> = tx
            .query_row("SELECT updated_at FROM sources WHERE id = ?1", params![id], |r| r.get(0))
            .optional()
            .map_err(|e| e.to_string())?;
        source_access::clear(&tx, id)?;
        let removed = tx
            .execute("DELETE FROM sources WHERE id = ?1", params![id])
            .map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM runtime_kv WHERE source_id = ?1", params![id])
            .map_err(|e| format!("清理书源运行时状态失败: {e}"))?;
        if removed > 0 {
            let old_updated = old_updated.unwrap_or(0);
            tx.execute(
                "INSERT INTO sync_tombstones (entity, id, deleted_at) VALUES ('source', ?1, ?2)
                 ON CONFLICT(entity, id) DO UPDATE SET deleted_at = MAX(deleted_at, excluded.deleted_at)",
                params![id, now_ms().max(old_updated.saturating_add(1))],
            )
            .map_err(|e| format!("记录书源删除失败: {e}"))?;
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn update_source_test(&self, id: &str, ok: bool, msg: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        conn.execute(
            "UPDATE sources SET test_ok = ?1, test_msg = ?2 WHERE id = ?3",
            params![if ok { 1 } else { 0 }, msg, id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// 回写书源规则 JSON（如保存登录地址、采集到的 Cookie 等）。
    pub fn update_source_rule(&self, id: &str, rule: &BookSource) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        let rule_json = serde_json::to_string(rule).map_err(|e| e.to_string())?;
        source_access::expire(&conn, id, rule)?;
        conn.execute(
            "UPDATE sources SET rule_json = ?1, updated_at = ?2 WHERE id = ?3",
            params![rule_json, now_ms(), id],
        )
        .map_err(|e| format!("保存书源失败: {}", e))?;
        Ok(())
    }

    pub fn update_source_rule_and_report(
        &self,
        id: &str,
        rule: &BookSource,
        report: &ConversionReport,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        let rule_json = serde_json::to_string(rule).map_err(|e| e.to_string())?;
        let report_json = serde_json::to_string(report).map_err(|e| e.to_string())?;
        source_access::expire(&conn, id, rule)?;
        conn.execute(
            "UPDATE sources SET rule_json = ?1, report_json = ?2, updated_at = ?3 WHERE id = ?4",
            params![rule_json, report_json, now_ms(), id],
        )
        .map_err(|e| format!("保存书源失败: {}", e))?;
        Ok(())
    }

    // ---------- 书籍 ----------
    const BOOK_SELECT: &'static str = r#"
        SELECT b.id, b.source_id, COALESCE(s.name, ''), b.url, b.name, b.author, b.cover, b.intro,
               b.kind, b.word_count, b.last_chapter, b.toc_url, b.total_chapters,
               b.current_chapter_idx, b.current_chapter_title,
               b.current_page_idx, b.current_scroll_pct,
               CASE WHEN b.total_chapters > 0 THEN
                   CASE WHEN b.current_chapter_idx < 0 THEN b.total_chapters
                        ELSE MAX(b.total_chapters - (b.current_chapter_idx + 1), 0) END
               ELSE 0 END AS unread,
               b.toc_synced_at,
               b.created_at, b.updated_at, b.group_name
        FROM books b LEFT JOIN sources s ON s.id = b.source_id
    "#;

    fn row_to_book(row: &Row<'_>) -> rusqlite::Result<Book> {
        let name=crate::chapters::book_title(&row.get::<_, String>(4)?);
        Ok(Book {
            id: row.get(0)?,
            source_id: row.get(1)?,
            source_name: row.get(2)?,
            url: row.get(3)?,
            name: name.clone(),
            author: row.get(5)?,
            cover: row.get(6)?,
            intro: row.get(7)?,
            kind: row.get(8)?,
            word_count: row.get(9)?,
            last_chapter: crate::chapters::title(&row.get::<_,String>(10)?,&name),
            toc_url: row.get(11)?,
            total_chapters: row.get(12)?,
            current_chapter_idx: row.get(13)?,
            current_chapter_title: crate::chapters::title(&row.get::<_,String>(14)?,&name),
            current_page_idx: row.get(15)?,
            current_scroll_pct: row.get(16)?,
            unread: row.get(17)?,
            toc_synced_at: row.get(18)?,
            created_at: row.get(19)?,
            updated_at: row.get(20)?,
            group: row.get::<_, String>(21).unwrap_or_default(),
        })
    }

    pub fn add_book(&self, input: &AddBookInput) -> Result<Book, String> {
        let id = crate::rules::legado::make_book_id(&input.source_id, &input.book_url);
        let now = now_ms();
        {
            let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
            conn.execute(
                r#"INSERT INTO books (id, source_id, url, name, author, cover, intro, kind, word_count, last_chapter, created_at, updated_at)
                   VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11)
                   ON CONFLICT(id) DO UPDATE SET
                     name = CASE WHEN excluded.name <> '' THEN excluded.name ELSE books.name END,
                     author = CASE WHEN excluded.author <> '' THEN excluded.author ELSE books.author END,
                     cover = CASE WHEN excluded.cover <> '' THEN excluded.cover ELSE books.cover END,
                     intro = CASE WHEN excluded.intro <> '' THEN excluded.intro ELSE books.intro END,
                     kind = CASE WHEN excluded.kind <> '' THEN excluded.kind ELSE books.kind END,
                     word_count = CASE WHEN excluded.word_count <> '' THEN excluded.word_count ELSE books.word_count END,
                     last_chapter = CASE WHEN excluded.last_chapter <> '' THEN excluded.last_chapter ELSE books.last_chapter END,
                     updated_at = excluded.updated_at"#,
                params![
                    id,
                    input.source_id,
                    input.book_url,
                    input.name,
                    input.author,
                    input.cover,
                    input.intro,
                    input.kind,
                    input.word_count,
                    input.last_chapter,
                    now
                ],
            )
            .map_err(|e| format!("加入书架失败: {}", e))?;
            // 重新加入同一本书是明确的本地恢复，清掉此前删除留下的墓碑。
            conn.execute(
                "DELETE FROM sync_tombstones WHERE entity = 'book' AND id = ?1",
                params![id],
            )
            .map_err(|e| format!("清除书籍删除记录失败: {}", e))?;

        }
        self.get_book(&id)?
            .ok_or_else(|| "加入书架后读取失败".to_string())
    }

    /// 设置书籍的自定义分组（空字符串 = 未分组）
    pub fn set_book_group(&self, book_id: &str, group: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        conn.execute(
            "UPDATE books SET group_name = ?1 WHERE id = ?2",
            params![group, book_id],
        )
        .map_err(|e| format!("更新分组失败: {}", e))?;
        Ok(())
    }

    /// 批量改归属书源：只改归属字段，不重新搜索、不刷新目录、不动进度。
    pub fn batch_set_book_source(&self, book_ids: &[String], source_id: &str) -> Result<usize, String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        let mut changed = 0usize;
        for id in book_ids {
            changed += conn
                .execute(
                    "UPDATE books SET source_id = ?1 WHERE id = ?2",
                    params![source_id, id],
                )
                .map_err(|e| format!("切换书源失败: {}", e))?;
        }
        Ok(changed)
    }

    pub fn get_book(&self, id: &str) -> Result<Option<Book>, String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        let sql = format!("{} WHERE b.id = ?1", Self::BOOK_SELECT);
        conn.query_row(&sql, params![id], Self::row_to_book)
            .optional()
            .map_err(|e| format!("读取书籍失败: {}", e))
    }

    pub fn list_books(&self) -> Result<Vec<Book>, String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        let sql = format!(
            "{} ORDER BY CASE WHEN b.current_chapter_idx >= 0 THEN 0 ELSE 1 END, b.last_read_at DESC, b.created_at DESC, b.rowid DESC",
            Self::BOOK_SELECT
        );
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let rows = stmt.query_map([], Self::row_to_book).map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| e.to_string())?);
        }
        Ok(out)
    }

    pub fn update_book_detail(&self, id: &str, info: &crate::rules::engine::BookInfoData) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        conn.execute(
            r#"UPDATE books SET
                 name = CASE WHEN ?2 <> '' THEN ?2 ELSE name END,
                 author = CASE WHEN ?3 <> '' THEN ?3 ELSE author END,
                 cover = CASE WHEN ?4 <> '' THEN ?4 ELSE cover END,
                 intro = CASE WHEN ?5 <> '' THEN ?5 ELSE intro END,
                 kind = CASE WHEN ?6 <> '' THEN ?6 ELSE kind END,
                 word_count = CASE WHEN ?7 <> '' THEN ?7 ELSE word_count END,
                 last_chapter = CASE WHEN ?8 <> '' THEN ?8 ELSE last_chapter END,
                 toc_url = CASE WHEN ?9 <> '' THEN ?9 ELSE toc_url END,
                 updated_at = ?10
               WHERE id = ?1"#,
            params![
                id,
                info.name,
                info.author,
                info.cover,
                info.intro,
                info.kind,
                info.word_count,
                info.last_chapter,
                info.toc_url,
                now_ms()
            ],
        )
        .map_err(|e| format!("更新书籍详情失败: {}", e))?;
        Ok(())
    }

    /// 判断新目录是否会改变既有章节序号→URL 的映射（仅末尾追加视为不变）。
    pub fn chapters_mapping_changed(&self, book_id: &str, chapters: &[Chapter]) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        let old = load_chapter_list(&conn, book_id)?;
        let new_pairs: Vec<(i64, String)> = chapters.iter().map(|c| (c.idx, c.url.clone())).collect();
        Ok(!(new_pairs.len() >= old.len()
            && old
                .iter()
                .zip(new_pairs.iter())
                .all(|(o, n)| o.idx == n.0 && o.url == n.1)))
    }

    /// 保存目录。只有章节序号与 URL 的对应关系发生变化时才清空正文缓存，
    /// 仅在末尾追加新章节时保留已缓存正文（批量缓存依赖这一点）。
    /// 返回 true 表示目录映射发生变化、旧缓存已清空。
    pub fn save_chapters(&self, book_id: &str, toc_url: &str, chapters: &[Chapter]) -> Result<bool, String> {
        self.commit_catalog(book_id,toc_url,chapters,None)
    }

    pub fn source_position(&self, id:&str, source:&str, url:&str)->Result<Option<(String,String,i64,f64)>,String>{
        let conn=self.conn.lock().map_err(|_|"数据库锁失败")?;
        conn.query_row("SELECT chapter_url,chapter_title,page,scroll FROM source_positions WHERE book_id=?1 AND source_id=?2 AND book_url=?3",
            params![id,source,url],|row|Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?))).optional().map_err(|e|e.to_string())
    }

    /// When switching sources, commit only after obtaining the entire new table
    /// of contents. Reject stale work if the user read or refreshed meanwhile.
    pub fn commit_catalog(&self,book_id:&str,toc_url:&str,chapters:&[Chapter],switch:Option<&Book>) -> Result<bool,String> {
        let mut conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let old_chapters = load_chapter_list(&tx, book_id)?;
        if let Some(b) = switch {
            if chapters.is_empty() || b.current_chapter_idx >= chapters.len() as i64 {return Err("换源目录或进度无效".into());}
            let live: Option<(String, String, i64, String, i64, f64)> = tx
                .query_row(
                    "SELECT source_id,url,current_chapter_idx,current_chapter_title,current_page_idx,current_scroll_pct FROM books WHERE id=?1",
                    params![book_id],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?)),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            if let Some((source_id, book_url, cur_idx, cur_title, page, scroll)) = live {
                if cur_idx >= 0 {
                    let old = old_chapters.iter().find(|c| c.idx == cur_idx);
                    let chapter_url = old.map(|c| c.url.as_str()).unwrap_or("");
                    let chapter_title = old.map(|c| c.title.as_str()).unwrap_or(cur_title.as_str());
                    tx.execute(
                        "INSERT OR REPLACE INTO source_positions
                            (book_id,source_id,book_url,chapter_url,chapter_title,page,scroll)
                         VALUES (?1,?2,?3,?4,?5,?6,?7)",
                        params![book_id, source_id, book_url, chapter_url, chapter_title, page, scroll],
                    ).map_err(|e| e.to_string())?;
                }
            }
            let changed = tx.execute(
                "UPDATE books SET source_id=?2,url=?3,current_chapter_idx=?4,current_chapter_title=?5,
                 cover=?6,intro=?7,kind=?8,word_count=?9,last_chapter=?10,author=?11,current_page_idx=?13,current_scroll_pct=?14
                 WHERE id=?1 AND updated_at=?12 AND EXISTS (SELECT 1 FROM sources WHERE id=?2)",
                params![book_id,b.source_id,b.url,b.current_chapter_idx,b.current_chapter_title,
                        b.cover,b.intro,b.kind,b.word_count,b.last_chapter,b.author,b.updated_at,b.current_page_idx,b.current_scroll_pct],
            ).map_err(|e|format!("保存换源失败：{e}"))?;
            if changed!=1 {return Err("书籍进度或目标书源已变化，请重新选择".into());}
        }
        let new_pairs: Vec<(i64, String)> = chapters
            .iter()
            .map(|c| (c.idx, c.url.clone()))
            .collect();
        // 旧目录是新目录的前缀（例如只追加了新章节）则保留缓存；否则视为目录重排
        let mapping_changed = switch.is_some() || !(new_pairs.len() >= old_chapters.len()
            && old_chapters
                .iter()
                .zip(new_pairs.iter())
                .all(|(o, n)| o.idx == n.0 && o.url == n.1));
        if mapping_changed {
            // 目录可能发生重排，清空该书正文缓存，避免章节序号与缓存错位
            tx.execute("DELETE FROM chapter_cache WHERE book_id = ?1", params![book_id])
                .map_err(|e| e.to_string())?;
            tx.execute(
                "UPDATE cache_jobs SET status = 'cancelled', wait_reason = NULL,
                     last_error = COALESCE(last_error, '目录已更新，缓存任务已取消'), updated_at = ?2
                 WHERE book_id = ?1 AND status IN ('running', 'paused', 'error')",
                params![book_id, now_ms()],
            )
            .map_err(|e| e.to_string())?;
        }
        let blob = encode_chapter_list(chapters)?;
        tx.execute(
            "INSERT INTO chapter_lists (book_id, chapter_count, data) VALUES (?1, ?2, ?3)
             ON CONFLICT(book_id) DO UPDATE SET chapter_count=excluded.chapter_count, data=excluded.data",
            params![book_id, chapters.len() as i64, blob],
        )
        .map_err(|e| format!("保存章节失败: {e}"))?;
        let now = now_ms();
        tx.execute(
            "UPDATE books SET toc_url = CASE WHEN ?2 <> '' THEN ?2 ELSE toc_url END, total_chapters = ?3, toc_synced_at = ?4, updated_at = ?4 WHERE id = ?1",
            params![book_id, toc_url, chapters.len() as i64, now],
        )
        .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(mapping_changed)
    }

    pub fn get_chapters(&self, book_id: &str) -> Result<Vec<Chapter>, String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        let name: Option<String> = conn
            .query_row("SELECT name FROM books WHERE id = ?1", params![book_id], |row| row.get(0))
            .optional()
            .map_err(|e| e.to_string())?;
        let Some(name) = name else { return Ok(Vec::new()); };
        let book_title = crate::chapters::book_title(&name);
        let mut chapters = load_chapter_list(&conn, book_id)?;
        for chapter in &mut chapters {
            chapter.title = crate::chapters::title(&chapter.title, &book_title);
        }
        Ok(chapters)
    }

    pub fn get_chapter(&self, book_id: &str, idx: i64) -> Result<Option<Chapter>, String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        let name: Option<String> = conn
            .query_row("SELECT name FROM books WHERE id = ?1", params![book_id], |row| row.get(0))
            .optional()
            .map_err(|e| e.to_string())?;
        let Some(name) = name else { return Ok(None); };
        let book_title = crate::chapters::book_title(&name);
        let chapter = load_chapter_list(&conn, book_id)?
            .into_iter()
            .find(|chapter| chapter.idx == idx);
        Ok(chapter.map(|mut chapter| {
            chapter.title = crate::chapters::title(&chapter.title, &book_title);
            chapter
        }))
    }

    pub fn get_cached_content(&self, book_id: &str, idx: i64) -> Result<Option<(String, String)>, String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        conn.query_row(
            "SELECT title, content FROM chapter_cache WHERE book_id = ?1 AND idx = ?2",
            params![book_id, idx],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(|e| e.to_string())
    }

    /// 这本书已经缓存了正文的章节序号。批量缓存据此只下载未下载的章节。
    pub fn list_cached_indices(&self, book_id: &str) -> Result<Vec<i64>, String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        let mut stmt = conn
            .prepare("SELECT idx FROM chapter_cache WHERE book_id = ?1")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![book_id], |row| row.get::<_, i64>(0))
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    pub fn save_cached_content(&self, book_id: &str, idx: i64, title: &str, content: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        conn.execute(
            "INSERT INTO chapter_cache (book_id, idx, title, content, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(book_id, idx) DO UPDATE SET title=excluded.title, content=excluded.content, updated_at=excluded.updated_at",
            params![book_id, idx, title, content, now_ms()],
        )
        .map_err(|e| format!("缓存正文失败: {}", e))?;
        Ok(())
    }

    /// A source just obtained a new login state. Remove chapter text cached
    /// under the old state (for example, a login-required excerpt) so the next
    /// read can fetch the complete chapter again. Returns affected book ids so
    /// the caller can also cancel their bulk-cache jobs.
    pub fn clear_source_chapter_cache(&self, source_id: &str) -> Result<Vec<String>, String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        let book_ids = {
            let mut stmt = conn
                .prepare("SELECT id FROM books WHERE source_id = ?1")
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(params![source_id], |row| row.get::<_, String>(0))
                .map_err(|e| e.to_string())?;
            rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?
        };
        conn.execute(
            "DELETE FROM chapter_cache WHERE book_id IN (SELECT id FROM books WHERE source_id = ?1)",
            params![source_id],
        )
        .map_err(|e| format!("清理书源正文缓存失败: {}", e))?;
        Ok(book_ids)
    }

    pub fn update_progress(
        &self,
        book_id: &str,
        idx: i64,
        title: &str,
        page_idx: Option<i64>,
        scroll_pct: Option<f64>,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        conn.execute(
            "UPDATE books SET current_chapter_idx = ?2, current_chapter_title = ?3,
                 current_page_idx = COALESCE(?4, current_page_idx),
                 current_scroll_pct = COALESCE(?5, current_scroll_pct),
                 last_read_at = ?6, updated_at = ?6 WHERE id = ?1",
            params![book_id, idx, title, page_idx, scroll_pct, now_ms()],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn delete_book(&self, book_id: &str) -> Result<(), String> {
        let mut conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let old_updated: Option<i64> = tx
            .query_row("SELECT updated_at FROM books WHERE id = ?1", params![book_id], |r| r.get(0))
            .optional()
            .map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM chapter_lists WHERE book_id = ?1", params![book_id])
            .map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM chapter_cache WHERE book_id = ?1", params![book_id])
            .map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM cache_jobs WHERE book_id = ?1", params![book_id])
            .map_err(|e| e.to_string())?;
        let removed = tx
            .execute("DELETE FROM books WHERE id = ?1", params![book_id])
            .map_err(|e| e.to_string())?;
        if removed > 0 {
            let old_updated = old_updated.unwrap_or(0);
            tx.execute(
                "INSERT INTO sync_tombstones (entity, id, deleted_at) VALUES ('book', ?1, ?2)
                 ON CONFLICT(entity, id) DO UPDATE SET deleted_at = MAX(deleted_at, excluded.deleted_at)",
                params![book_id, now_ms().max(old_updated.saturating_add(1))],
            )
            .map_err(|e| format!("记录书籍删除失败: {e}"))?;
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    }

    // ---------- 批量缓存任务 ----------
    fn row_to_cache_job(row: &Row<'_>) -> rusqlite::Result<CacheJob> {
        Ok(CacheJob {
            book_id: row.get(0)?,
            status: row.get(1)?,
            from_idx: row.get(2)?,
            to_idx: row.get(3)?,
            cursor_idx: row.get(4)?,
            total: row.get(5)?,
            done: row.get(6)?,
            failed: row.get(7)?,
            failures: serde_json::from_str(&row.get::<_, String>(12)?).unwrap_or_default(),
            wait_reason: row.get(8)?,
            last_error: row.get(9)?,
            created_at: row.get(10)?,
            updated_at: row.get(11)?,
        })
    }

    const CACHE_JOB_COLS: &'static str =
        "book_id, status, from_idx, to_idx, cursor_idx, total, done, failed, wait_reason, last_error, created_at, updated_at, failures_json";

    pub fn save_cache_job(&self, job: &CacheJob) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        conn.execute(
            r#"INSERT INTO cache_jobs (book_id, status, from_idx, to_idx, cursor_idx, total, done, failed, wait_reason, last_error, created_at, updated_at, failures_json)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
               ON CONFLICT(book_id) DO UPDATE SET
                 status=excluded.status, from_idx=excluded.from_idx, to_idx=excluded.to_idx,
                 cursor_idx=excluded.cursor_idx, total=excluded.total, done=excluded.done,
                 failed=excluded.failed, failures_json=excluded.failures_json, wait_reason=excluded.wait_reason, last_error=excluded.last_error,
                 updated_at=excluded.updated_at"#,
            params![
                job.book_id,
                job.status,
                job.from_idx,
                job.to_idx,
                job.cursor_idx,
                job.total,
                job.done,
                job.failed,
                job.wait_reason,
                job.last_error,
                job.created_at,
                job.updated_at,
                serde_json::to_string(&job.failures).map_err(|e| e.to_string())?
            ],
        )
        .map_err(|e| format!("保存缓存任务失败: {}", e))?;
        Ok(())
    }

    pub fn get_cache_job(&self, book_id: &str) -> Result<Option<CacheJob>, String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        let sql = format!("SELECT {} FROM cache_jobs WHERE book_id = ?1", Self::CACHE_JOB_COLS);
        let mut job = conn.query_row(&sql, params![book_id], Self::row_to_cache_job)
            .optional()
            .map_err(|e| format!("读取缓存任务失败: {}", e))?;
        // 老版本只记录失败总数，按处理过的范围与当前缓存差集推断，明确标记。
        if let Some(j) = job.as_mut().filter(|j| j.failed > 0 && j.failures.is_empty()) {
            let from_idx = j.from_idx;
            let cursor_idx = j.cursor_idx;
            let limit = j.failed.max(0) as usize;
            let chapters = load_chapter_list(&conn, book_id)?;
            let cached: HashSet<i64> = {
                let mut stmt = conn
                    .prepare("SELECT idx FROM chapter_cache WHERE book_id=?1 AND idx>=?2 AND idx<?3")
                    .map_err(|e| e.to_string())?;
                let rows = stmt
                    .query_map(params![book_id, from_idx, cursor_idx], |row| row.get::<_, i64>(0))
                    .map_err(|e| e.to_string())?;
                rows.collect::<Result<HashSet<_>, _>>().map_err(|e| e.to_string())?
            };
            let failures: Vec<CacheFailure> = chapters
                .into_iter()
                .filter(|c| c.idx >= from_idx && c.idx < cursor_idx && !cached.contains(&c.idx))
                .take(limit)
                .map(|c| CacheFailure {
                    idx: c.idx,
                    title: c.title,
                    attempts: 0,
                    error: "旧任务推断：此章未缓存，可重新下载".into(),
                    next_cursor: cursor_idx,
                    retry_at: 0,
                })
                .collect();
            j.failures = failures;
        }
        Ok(job)
    }

    pub fn list_cache_jobs(&self) -> Result<Vec<CacheJob>, String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        let sql = format!(
            "SELECT {} FROM cache_jobs ORDER BY updated_at DESC",
            Self::CACHE_JOB_COLS
        );
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], Self::row_to_cache_job)
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| e.to_string())?);
        }
        Ok(out)
    }

    /// 应用启动时，把上次未结束的任务标记为暂停（可手动继续），避免假“进行中”。
    pub fn recover_cache_jobs(&self) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        conn.execute(
            "UPDATE cache_jobs SET status = 'paused', wait_reason = NULL,
                 last_error = COALESCE(last_error, '上次缓存被中断，可继续'),
                 updated_at = ?1
             WHERE status = 'running'",
            params![now_ms()],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    // ---------- 站点调度状态持久化 ----------
    pub fn load_host_states(&self) -> Result<Vec<HostStateRow>, String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT host, interval_ms, cooldown_until, consecutive_blocks, total_requests, total_blocks,
                        last_status, last_latency_ms, last_error, updated_at FROM host_states",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok(HostStateRow {
                    host: row.get(0)?,
                    interval_ms: row.get(1)?,
                    cooldown_until: row.get(2)?,
                    consecutive_blocks: row.get(3)?,
                    total_requests: row.get(4)?,
                    total_blocks: row.get(5)?,
                    last_status: row.get(6)?,
                    last_latency_ms: row.get(7)?,
                    last_error: row.get(8)?,
                    updated_at: row.get(9)?,
                })
            })
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| e.to_string())?);
        }
        Ok(out)
    }

    pub fn save_host_state(&self, row: &HostStateRow) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        conn.execute(
            r#"INSERT INTO host_states (host, interval_ms, cooldown_until, consecutive_blocks, total_requests, total_blocks, last_status, last_latency_ms, last_error, updated_at)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
               ON CONFLICT(host) DO UPDATE SET
                 interval_ms=excluded.interval_ms, cooldown_until=excluded.cooldown_until,
                 consecutive_blocks=excluded.consecutive_blocks, total_requests=excluded.total_requests,
                 total_blocks=excluded.total_blocks, last_status=excluded.last_status,
                 last_latency_ms=excluded.last_latency_ms, last_error=excluded.last_error,
                 updated_at=excluded.updated_at"#,
            params![
                row.host,
                row.interval_ms,
                row.cooldown_until,
                row.consecutive_blocks,
                row.total_requests,
                row.total_blocks,
                row.last_status,
                row.last_latency_ms,
                row.last_error,
                row.updated_at
            ],
        )
        .map_err(|e| format!("保存站点调度状态失败: {}", e))?;
        Ok(())
    }

    pub fn clear_host_cooldowns(&self, host: Option<&str>, base_interval_ms: i64) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        match host {
            Some(h) => {
                conn.execute(
                    "UPDATE host_states SET cooldown_until = 0, consecutive_blocks = 0, interval_ms = ?2, updated_at = ?3 WHERE host = ?1",
                    params![h, base_interval_ms, now_ms()],
                )
                .map_err(|e| e.to_string())?;
            }
            None => {
                conn.execute(
                    "UPDATE host_states SET cooldown_until = 0, consecutive_blocks = 0, interval_ms = ?1, updated_at = ?2",
                    params![base_interval_ms, now_ms()],
                )
                .map_err(|e| e.to_string())?;
            }
        }
        Ok(())
    }

    // ---------- 书源脚本运行时状态（source/cookie/loginInfo/book/cache） ----------
    const RUNTIME_KV_LIMIT: i64 = 2048;

    pub fn runtime_kv_get(&self, source_id: &str, scope: &str, key: &str) -> Option<String> {
        let conn = self.conn.lock().ok()?;
        conn.query_row(
            "SELECT value FROM runtime_kv WHERE source_id = ?1 AND scope = ?2 AND key = ?3",
            params![source_id, scope, key],
            |r| r.get(0),
        )
        .optional()
        .ok()
        .flatten()
    }

    pub fn runtime_kv_set(
        &self,
        source_id: &str,
        scope: &str,
        key: &str,
        value: &str,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        conn.execute(
            "INSERT INTO runtime_kv (source_id, scope, key, value, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(source_id, scope, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
            params![source_id, scope, key, value, now_ms()],
        )
        .map_err(|e| format!("保存书源运行时状态失败: {e}"))?;
        // 超出上限时只淘汰最久未更新的条目，保持写入路径开销可控
        let _ = conn.execute(
            "DELETE FROM runtime_kv WHERE source_id = ?1 AND (scope, key) NOT IN (
                 SELECT scope, key FROM runtime_kv WHERE source_id = ?1
                 ORDER BY updated_at DESC LIMIT ?2
             )",
            params![source_id, Self::RUNTIME_KV_LIMIT],
        );
        Ok(())
    }

    pub fn runtime_kv_has_nonempty(&self, source_id: &str, scope: &str) -> bool {
        let Ok(conn) = self.conn.lock() else {
            return false;
        };
        conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM runtime_kv WHERE source_id = ?1 AND scope = ?2 AND length(trim(value)) > 0)",
            params![source_id, scope],
            |r| r.get::<_, i64>(0),
        )
        .optional()
        .ok()
        .flatten()
        .unwrap_or(0)
            != 0
    }

    pub fn runtime_kv_clear_scope(&self, source_id: &str, scope: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败")?;
        conn.execute(
            "DELETE FROM runtime_kv WHERE source_id = ?1 AND scope = ?2",
            params![source_id, scope],
        )
        .map_err(|e| format!("清除书源运行时状态失败: {e}"))?;
        Ok(())
    }

    pub fn runtime_kv_del(&self, source_id: &str, scope: &str, key: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        conn.execute(
            "DELETE FROM runtime_kv WHERE source_id = ?1 AND scope = ?2 AND key = ?3",
            params![source_id, scope, key],
        )
        .map_err(|e| format!("删除书源运行时状态失败: {e}"))?;
        Ok(())
    }

    // ---------- 设置 ----------
    /// 读取设置。库里没有设置行时返回默认值；**有行但解析失败时报错**，
    /// 避免调用方把默认值写回数据库，静默覆盖用户配置。
    pub fn get_settings_checked(&self) -> Result<AppSettings, String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        let raw: Option<String> = conn
            .query_row("SELECT value FROM settings WHERE key = 'app_settings'", [], |r| r.get(0))
            .optional()
            .map_err(|e| format!("读取设置失败: {e}"))?;
        match raw {
            None => Ok(AppSettings::default()),
            Some(s) => serde_json::from_str::<AppSettings>(&s)
                .map_err(|e| format!("设置数据无法解析（可能由更新版本写入）: {e}")),
        }
    }

    pub fn get_settings(&self) -> AppSettings {
        let Ok(conn) = self.conn.lock() else {
            return AppSettings::default();
        };
        let raw: Option<String> = conn
            .query_row("SELECT value FROM settings WHERE key = 'app_settings'", [], |r| r.get(0))
            .optional()
            .unwrap_or(None);
        match raw {
            None => AppSettings::default(),
            Some(s) => match serde_json::from_str::<AppSettings>(&s) {
                Ok(v) => v,
                Err(e) => {
                    // 静默回退默认值是「设置全丢」的根源：调用方若再 save_settings 就会覆盖用户配置。
                    // 需要写回的场景请改用 get_settings_checked。
                    eprintln!("设置解析失败，已回退默认值（不要把该值写回数据库）: {e}");
                    AppSettings::default()
                }
            },
        }
    }

    pub fn save_settings(&self, settings: &AppSettings) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        let json = serde_json::to_string(settings).map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO settings (key, value) VALUES ('app_settings', ?1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![json],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn clear_cache(&self) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        conn.execute("DELETE FROM chapter_cache", [])
            .map_err(|e| format!("清理缓存失败: {}", e))?;
        conn.execute("DELETE FROM runtime_kv WHERE scope = 'cache'", [])
            .map_err(|e| format!("清理脚本缓存失败: {}", e))?;
        conn.execute(
            "UPDATE cache_jobs SET status = 'cancelled', wait_reason = NULL, last_error = '缓存已清空', updated_at = ?1
             WHERE status IN ('running', 'paused', 'error')",
            params![now_ms()],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn overview(&self) -> Result<AppOverview, String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        let count = |sql: &str| -> i64 { conn.query_row(sql, [], |r| r.get(0)).unwrap_or(0) };
        let text_bytes: i64 = conn
            .query_row(
                "SELECT COALESCE(SUM(LENGTH(CAST(content AS BLOB)) + LENGTH(CAST(title AS BLOB))), 0) FROM chapter_cache",
                [],
                |r| r.get(0),
            )
            .unwrap_or(0);
        Ok(AppOverview {
            books: count("SELECT COUNT(*) FROM books"),
            sources: count("SELECT COUNT(*) FROM sources"),
            chapters: count("SELECT COALESCE(SUM(chapter_count), 0) FROM chapter_lists"),
            cached_chapters: count("SELECT COUNT(*) FROM chapter_cache"),
            cache_text_bytes: text_bytes,
            cover_bytes: 0,
            cover_files: 0,
        })
    }

    /// 只清正文缓存（保留封面缓存与任务记录）
    pub fn clear_text_cache(&self) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        conn.execute("DELETE FROM chapter_cache", [])
            .map_err(|e| format!("清理缓存失败: {}", e))?;
        conn.execute(
            "UPDATE cache_jobs SET status = 'cancelled', wait_reason = NULL, last_error = '缓存已清空', updated_at = ?1
             WHERE status IN ('running', 'paused', 'error')",
            params![now_ms()],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    // ---------- 备份 / 恢复 ----------
    /// 导出精简备份：用 `VACUUM INTO` 生成一致快照，剔除目录、正文缓存和缓存任务，
    /// 再以 gzip 压缩写入 `path`。书源（含 raw_json）、书籍、进度与设置全部保留。
    /// 返回快照内的 `ChangeStamp`：上传记账和云端时间戳探针都必须使用这份快照自己的戳，
    /// 而不是上传结束后才重新读取的当前库戳（上传期间阅读进度可能继续变化）。
    pub fn export_to(&self, path: &Path) -> Result<ChangeStamp, String> {
        if path.exists() {
            std::fs::remove_file(path).map_err(|e| format!("覆盖旧备份失败: {}", e))?;
        }
        let parent = path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        let tmp = tempfile::Builder::new()
            .prefix("boobox-export-")
            .tempdir_in(parent)
            .map_err(|e| format!("创建临时目录失败: {e}"))?;
        let snapshot = tmp.path().join("snapshot.db");
        let exported_stamp = {
            let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
            let p = snapshot.to_string_lossy().replace('\'', "''");
            conn.execute_batch(&format!("VACUUM INTO '{}'", p))
                .map_err(|e| format!("导出备份失败: {}", e))?;
            conn.query_row("SELECT rev, updated_at FROM change_log WHERE id = 1", [], |r| {
                Ok(ChangeStamp { rev: r.get(0)?, updated_at: r.get(1)? })
            })
            .map_err(|e| format!("读取快照变更戳失败: {e}"))?
        };
        {
            let snap = Connection::open(&snapshot).map_err(|e| format!("整理备份失败: {e}"))?;
            snap.execute_batch(
                "DELETE FROM chapter_lists;
                 DELETE FROM chapter_cache;
                 DELETE FROM cache_jobs;
                 DELETE FROM runtime_kv;
                 DELETE FROM backup_state;
                 VACUUM;",
            )
            .map_err(|e| format!("整理备份失败: {e}"))?;
        }
        let mut src = std::fs::File::open(&snapshot).map_err(|e| format!("读取备份失败: {e}"))?;
        let target = std::fs::File::create(path).map_err(|e| format!("写入备份失败: {e}"))?;
        let mut encoder = GzEncoder::new(target, Compression::default());
        std::io::copy(&mut src, &mut encoder).map_err(|e| format!("压缩备份失败: {e}"))?;
        encoder.finish().map_err(|e| format!("写入备份失败: {e}"))?;
        Ok(exported_stamp)
    }

    /// 导出**完整**快照（含目录、正文缓存与缓存任务），只用于恢复前的安全兜底，
    /// 保证任何时候都能原样退回恢复前的状态。
    pub fn export_full_to(&self, path: &Path) -> Result<(), String> {
        if path.exists() {
            std::fs::remove_file(path).map_err(|e| format!("覆盖旧备份失败: {}", e))?;
        }
        let parent = path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        let tmp = tempfile::Builder::new()
            .prefix("boobox-full-")
            .tempdir_in(parent)
            .map_err(|e| format!("创建临时目录失败: {e}"))?;
        let snapshot = tmp.path().join("snapshot.db");
        {
            let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
            let p = snapshot.to_string_lossy().replace('\'', "''");
            conn.execute_batch(&format!("VACUUM INTO '{}'", p))
                .map_err(|e| format!("导出完整备份失败: {}", e))?;
        }
        let mut src = std::fs::File::open(&snapshot).map_err(|e| format!("读取备份失败: {e}"))?;
        let target = std::fs::File::create(path).map_err(|e| format!("写入备份失败: {e}"))?;
        let mut encoder = GzEncoder::new(target, Compression::default());
        std::io::copy(&mut src, &mut encoder).map_err(|e| format!("压缩备份失败: {e}"))?;
        encoder.finish().map_err(|e| format!("写入备份失败: {e}"))?;
        Ok(())
    }

    /// 从备份文件恢复（支持新版 gzip 与旧版裸 SQLite）：逐表覆盖当前库。
    /// 备份不包含目录与正文缓存，恢复后两者为空，需要联网刷新目录。
    pub fn import_from(&self, path: &Path) -> Result<(), String> {
        // 库由更新版本写入时必须先更新程序：旧结构读不懂新备份，硬导会写坏数据。
        let db_version = self.db_version()?;
        if db_version > DB_SCHEMA_VERSION {
            return Err(format!(
                "数据库由更新版本的栖页写入（结构版本 {db_version}，本程序支持 {DB_SCHEMA_VERSION}）。请先更新程序，再导入备份。"
            ));
        }
        if db_version < DB_SCHEMA_VERSION {
            return Err("数据结构尚未升级，请先完成迁移再导入备份。".into());
        }
        let gzip = {
            let mut header = [0u8; 2];
            let mut file = std::fs::File::open(path).map_err(|e| format!("无法打开备份文件: {e}"))?;
            file.read_exact(&mut header).is_ok() && header == [0x1f, 0x8b]
        };
        let mut decompressed: Option<tempfile::NamedTempFile> = None;
        if gzip {
            let parent = path
                .parent()
                .filter(|p| !p.as_os_str().is_empty())
                .unwrap_or_else(|| Path::new("."));
            let mut tmp = tempfile::Builder::new()
                .prefix("boobox-restore-")
                .suffix(".db")
                .tempfile_in(parent)
                .map_err(|e| format!("创建临时文件失败: {e}"))?;
            let file = std::fs::File::open(path).map_err(|e| format!("无法打开备份文件: {e}"))?;
            let mut decoder = GzDecoder::new(file);
            std::io::copy(&mut decoder, tmp.as_file_mut()).map_err(|e| format!("解压备份失败: {e}"))?;
            tmp.as_file_mut().flush().map_err(|e| format!("解压备份失败: {e}"))?;
            decompressed = Some(tmp);
        }
        let p = decompressed
            .as_ref()
            .map(|t| t.path())
            .unwrap_or(path)
            .to_string_lossy()
            .to_string();
        let mut conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        // 先校验备份是否包含核心表
        {
            let mut attached = false;
            let check = (|| -> Result<(), String> {
                conn.execute("ATTACH DATABASE ?1 AS bak", params![p])
                    .map_err(|e| format!("无法打开备份文件: {}", e))?;
                attached = true;
                for table in ["sources", "books"] {
                    let exists: i64 = conn
                        .query_row(
                            "SELECT COUNT(*) FROM bak.sqlite_master WHERE type='table' AND name=?1",
                            params![table],
                            |r| r.get(0),
                        )
                        .map_err(|e| format!("校验备份失败: {}", e))?;
                    if exists == 0 {
                        return Err(format!("备份文件缺少数据表 {}，不是有效的 BooBox 备份", table));
                    }
                }
                // 备份自身的结构版本：高于本程序说明它由更新版本导出，硬导会静默丢掉新列、
                // 甚至按新语义写坏数据。低于本程序是正常情况（旧备份），必须放行。
                let backup_version: i64 = conn
                    .query_row("PRAGMA bak.user_version", [], |r| r.get(0))
                    .map_err(|e| format!("读取备份结构版本失败: {}", e))?;
                if backup_version > DB_SCHEMA_VERSION {
                    return Err(format!(
                        "备份文件由更新版本的栖页导出（结构版本 {}，本程序支持 {}）。请先更新程序，再导入备份。",
                        backup_version, DB_SCHEMA_VERSION
                    ));
                }
                Ok(())
            })();
            if let Err(e) = check {
                if attached {
                    let _ = conn.execute_batch("DETACH DATABASE bak");
                }
                return Err(e);
            }
        }
        // 结构检查或导入失败时也要分离备份，否则下一次恢复会提示 bak 已占用。
        let result = (|| -> Result<(), String> {
            let backup_books_cols: Vec<String> = {
                let mut stmt = conn
                    .prepare("PRAGMA bak.table_info(books)")
                    .map_err(|e| e.to_string())?;
                let rows = stmt
                    .query_map([], |r| r.get::<_, String>(1))
                    .map_err(|e| e.to_string())?;
                let mut v = Vec::new();
                for r in rows {
                    v.push(r.map_err(|e| e.to_string())?);
                }
                v
            };
            let read_expr = if backup_books_cols.iter().any(|c| c == "last_read_at") { "last_read_at" } else { "0" };
            let group_expr = if backup_books_cols.iter().any(|c| c == "group_name") {
                "COALESCE(group_name, '')"
            } else {
                "''"
            };
            let tx = conn.transaction().map_err(|e| e.to_string())?;
            source_access::before_restore(&tx)?;
            let script = format!(
                r#"
                DELETE FROM chapter_lists;
                DELETE FROM chapter_cache;
                DELETE FROM cache_jobs;
                DELETE FROM source_positions;
                DELETE FROM sync_tombstones;
                DELETE FROM books;
                DELETE FROM sources;
                INSERT INTO sources (id, name, url, enabled, rule_json, report_json, raw_json, created_at, updated_at, test_ok, test_msg)
                    SELECT id, name, url, enabled, rule_json, report_json, raw_json, created_at, updated_at, test_ok, test_msg FROM bak.sources;
                INSERT INTO books (id, source_id, url, name, author, cover, intro, kind, word_count, last_chapter, toc_url,
                                   total_chapters, current_chapter_idx, current_chapter_title, current_page_idx, current_scroll_pct,
                                   toc_synced_at, created_at, updated_at, group_name, last_read_at)
                    SELECT id, source_id, url, COALESCE(name,''), COALESCE(author,''), COALESCE(cover,''), COALESCE(intro,''),
                           COALESCE(kind,''), COALESCE(word_count,''), COALESCE(last_chapter,''), COALESCE(toc_url,''),
                           COALESCE(total_chapters,0), COALESCE(current_chapter_idx,-1), COALESCE(current_chapter_title,''),
                           COALESCE(current_page_idx,0), COALESCE(current_scroll_pct,0), COALESCE(toc_synced_at,0),
                           created_at, updated_at, {group_expr}, {read_expr} FROM bak.books;
                "#
            );
            tx.execute_batch(&script)
                .map_err(|e| format!("恢复备份失败: {}", e))?;
            // 设置：合并而不是整份覆盖。备份里有的键以备份为准，备份里没有的键保留当前值；
            // 覆盖前把当前设置另存为 app_settings_prev，随时能找回。
            let has_settings = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM bak.sqlite_master WHERE type='table' AND name='settings')",
                    [],
                    |r| r.get::<_, bool>(0),
                )
                .unwrap_or(false);
            if has_settings {
                let current: Option<String> = tx
                    .query_row("SELECT value FROM settings WHERE key='app_settings'", [], |r| r.get(0))
                    .optional()
                    .map_err(|e| format!("读取当前设置失败: {e}"))?;
                let incoming: Option<String> = tx
                    .query_row("SELECT value FROM bak.settings WHERE key='app_settings'", [], |r| r.get(0))
                    .optional()
                    .map_err(|e| format!("读取备份设置失败: {e}"))?;
                if let Some(incoming) = incoming {
                    if let Some(current) = current.as_deref() {
                        tx.execute(
                            "INSERT INTO settings (key, value) VALUES ('app_settings_prev', ?1)
                             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                            params![current],
                        )
                        .map_err(|e| format!("备份当前设置失败: {e}"))?;
                    }
                    let merged = merge_settings_json(current.as_deref(), &incoming);
                    tx.execute(
                        "INSERT INTO settings (key, value) VALUES ('app_settings', ?1)
                         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                        params![merged],
                    )
                    .map_err(|e| format!("写入设置失败: {e}"))?;
                }
            }
            if tx.query_row("SELECT EXISTS(SELECT 1 FROM bak.sqlite_master WHERE type='table' AND name='source_positions')",[],|r|r.get::<_,bool>(0)).map_err(|e|e.to_string())? {
                tx.execute("INSERT INTO source_positions SELECT book_id,source_id,book_url,chapter_url,chapter_title,page,scroll FROM bak.source_positions",[]).map_err(|e|e.to_string())?;
            }
            // v6 起删除标记也属于存档事实；旧备份没有这张表，按空集合处理。
            let has_tombstones = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM bak.sqlite_master WHERE type='table' AND name='sync_tombstones')",
                    [],
                    |r| r.get::<_, bool>(0),
                )
                .map_err(|e| e.to_string())?;
            if has_tombstones {
                tx.execute(
                    "INSERT INTO sync_tombstones (entity, id, deleted_at)
                     SELECT entity, id, deleted_at FROM bak.sync_tombstones
                     WHERE entity IN ('book', 'source') AND deleted_at > 0",
                    [],
                )
                .map_err(|e| format!("恢复同步删除记录失败: {e}"))?;
            }
            tx.commit().map_err(|e| e.to_string())?;
            Ok(())
        })();
        let _ = conn.execute_batch("DETACH DATABASE bak");
        result
    }

    // ---------- 云端差异与合并（不整库覆盖） ----------

    /// 云端备份与本地库的差异。**只读**：不写任何数据，供界面展示与用户勾选。
    ///
    /// 分四组：
    /// - `added`：云端有、本地没有
    /// - `updated`：两边都有、内容不同、且云端更新
    /// - `deleted`：本地有、云端没有，且本地记录**不新于**云端快照 → 云端删除候选
    /// - `kept`：本地记录比云端快照新（本地新增/本地更新）→ 一律不动，绝不进删除清单
    ///
    /// 「本地新增」和「云端删除」在整库快照里长得一模一样（都是云端没这条），
    /// 只能靠时间戳区分：本地 `updated_at` 晚于云端快照的 `change_log.updated_at`
    /// 或晚于本机上次上传时间，就判定为本地自己产生的，保留。
    pub fn diff_backup(&self, path: &Path) -> Result<BackupDiff, String> {
        self.ensure_merge_allowed()?;
        // 先读本机上传时间：它要锁连接，必须在下面持有锁之前拿。
        let uploaded_at = self
            .backup_state()
            .map(|s| s.last_cloud_backup_at)
            .unwrap_or(0);
        let (tmp, file) = materialize_backup(path)?;
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        conn.execute("ATTACH DATABASE ?1 AS bak", params![file])
            .map_err(|e| format!("无法打开备份文件: {e}"))?;
        let result = (|| -> Result<BackupDiff, String> {
            validate_attached_backup(&conn)?;
            let cloud_stamp = read_attached_stamp(&conn)?;
            let threshold = keep_threshold(cloud_stamp.as_ref(), uploaded_at);
            build_diff(&conn, cloud_stamp, threshold)
        })();
        let _ = conn.execute_batch("DETACH DATABASE bak");
        drop(conn);
        drop(tmp);
        result
    }

    /// 把云端备份同步进本地库。**全自动**：云端增就增、删就删、进度变了就覆盖。
    ///
    /// 仍然不是整库覆盖：只动书籍、书源、阅读位置三类数据；
    /// 设置、章节目录、正文缓存一个字节都不碰。
    pub fn merge_backup(&self, path: &Path) -> Result<MergeReport, String> {
        self.ensure_merge_allowed()?;
        let uploaded_at = self
            .backup_state()
            .map(|s| s.last_cloud_backup_at)
            .unwrap_or(0);
        let (tmp, file) = materialize_backup(path)?;
        let mut conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        conn.execute("ATTACH DATABASE ?1 AS bak", params![file])
            .map_err(|e| format!("无法打开备份文件: {e}"))?;
        let result = (|| -> Result<MergeReport, String> {
            validate_attached_backup(&conn)?;
            let cloud_stamp = read_attached_stamp(&conn)?;
            let threshold = keep_threshold(cloud_stamp.as_ref(), uploaded_at);
            let diff = build_diff(&conn, cloud_stamp, threshold)?;
            let tx = conn.transaction().map_err(|e| e.to_string())?;
            let report = apply_merge(&tx, &diff)?;
            tx.commit().map_err(|e| e.to_string())?;
            Ok(report)
        })();
        let _ = conn.execute_batch("DETACH DATABASE bak");
        drop(conn);
        drop(tmp);
        result
    }

    /// 合并/差异的前置检查：库版本不对时一个字节都不许动。
    fn ensure_merge_allowed(&self) -> Result<(), String> {
        let db_version = self.db_version()?;
        if db_version > DB_SCHEMA_VERSION {
            return Err(format!(
                "数据库由更新版本的栖页写入（结构版本 {db_version}，本程序支持 {DB_SCHEMA_VERSION}）。请先更新程序，再拉取云端进度。"
            ));
        }
        if db_version < DB_SCHEMA_VERSION {
            return Err("数据结构尚未升级，请先完成迁移再拉取云端进度。".into());
        }
        Ok(())
    }
}

/// 本地记录晚于这个时间点就算「本地自己产生的」，不进云端删除清单。
///
/// 取两个时间点的较大者：
/// - 云端快照自己的 `change_log.updated_at`（云端最后一次变更）
/// - 本机上次成功上传的时间（上传之后本地又改的，云端不可能已经删了它）
fn keep_threshold(cloud: Option<&ChangeStamp>, uploaded_at: i64) -> i64 {
    cloud.map(|s| s.updated_at).unwrap_or(0).max(uploaded_at)
}

/// 同步就是同步：云端增就增、删就删、进度变了就覆盖，没有「要不要应用」这一步。
fn apply_merge(tx: &Connection, diff: &BackupDiff) -> Result<MergeReport, String> {
    let mut report = MergeReport::default();
    let bak_sources = table_columns(tx, "bak", "sources")?;
    let bak_books = table_columns(tx, "bak", "books")?;
    let has_positions = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM bak.sqlite_master WHERE type='table' AND name='source_positions')",
            [],
            |r| r.get::<_, bool>(0),
        )
        .unwrap_or(false);

    // 书源先落地：书籍依赖书源。
    for item in &diff.sources_added {
        if let Some(row) = load_source_row(tx, "bak", &bak_sources, &item.id)? {
            upsert_source(tx, &row)?;
            report.sources_added += 1;
        }
    }
    for item in &diff.sources_updated {
        if let Some(row) = load_source_row(tx, "bak", &bak_sources, &item.id)? {
            upsert_source(tx, &row)?;
            report.sources_updated += 1;
        }
    }

    let mut touched_books: Vec<String> = Vec::new();
    let mut apply_book = |id: &str, report: &mut MergeReport| -> Result<bool, String> {
        let Some(row) = load_book_row(tx, "bak", &bak_books, id)? else {
            return Ok(false);
        };
        // 书源不在本地就跳过这本书。**不替用户补书源**——云端没有的东西本地也不该凭空多出来。
        let has_source: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sources WHERE id = ?1)",
                params![row.source_id],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        if !has_source {
            report
                .books_skipped
                .push(format!("{}（本地没有对应书源）", row.name));
            return Ok(false);
        }
        upsert_book(tx, &row)?;
        touched_books.push(row.id.clone());
        Ok(true)
    };

    for item in &diff.books_added {
        if apply_book(&item.id, &mut report)? {
            report.books_added += 1;
        }
    }
    for item in &diff.books_updated {
        if apply_book(&item.id, &mut report)? {
            report.books_updated += 1;
        }
    }

    // 阅读位置跟着书走：只同步本次真正动过的书，本地独有的位置一个都不删。
    if has_positions {
        for id in &touched_books {
            tx.execute(
                "INSERT INTO source_positions (book_id,source_id,book_url,chapter_url,chapter_title,page,scroll)
                 SELECT book_id,source_id,book_url,chapter_url,chapter_title,page,scroll
                   FROM bak.source_positions WHERE book_id = ?1
                 ON CONFLICT(book_id,source_id,book_url) DO UPDATE SET
                   chapter_url = excluded.chapter_url,
                   chapter_title = excluded.chapter_title,
                   page = excluded.page,
                   scroll = excluded.scroll",
                params![id],
            )
            .map_err(|e| format!("同步阅读位置失败: {e}"))?;
        }
    }

    // 先删书、再删书源：书先没了，书源才可能真正空出来。
    for item in &diff.books_deleted {
        // 只清被删掉的那几本书的目录与缓存，其他书一个字节都不动。
        for table in ["chapter_lists", "chapter_cache", "cache_jobs"] {
            tx.execute(
                &format!("DELETE FROM {table} WHERE book_id = ?1"),
                params![item.id],
            )
            .map_err(|e| format!("清理书籍缓存失败: {e}"))?;
        }
        tx.execute("DELETE FROM source_positions WHERE book_id = ?1", params![item.id])
            .map_err(|e| format!("清理阅读位置失败: {e}"))?;
        tx.execute("DELETE FROM books WHERE id = ?1", params![item.id])
            .map_err(|e| format!("删除书籍失败: {e}"))?;
        report.books_deleted += 1;
        report.books_deleted_names.push(item.name.clone());
    }

    // 云端删了书源就跟着删。**不因为本地还有书在用就跳过高抬贵手**——
    // 用户在另一台设备上删书源就是他想删，替他拦下来等于让他永远删不掉。
    // 删完把因此失去书源的书名记进报告，界面提示用户自己处理。
    for item in &diff.sources_deleted {
        source_access::clear(tx, &item.id)?;
        tx.execute("DELETE FROM sources WHERE id = ?1", params![item.id])
            .map_err(|e| format!("删除书源失败: {e}"))?;
        report.sources_deleted += 1;
        report.sources_deleted_names.push(item.name.clone());

        let mut stmt = tx
            .prepare("SELECT name FROM books WHERE source_id = ?1 ORDER BY name")
            .map_err(|e| e.to_string())?;
        let orphans: Vec<String> = stmt
            .query_map(params![item.id], |r| r.get::<_, String>(0))
            .map_err(|e| e.to_string())?
            .filter_map(Result::ok)
            .collect();
        drop(stmt);
        if !orphans.is_empty() {
            report
                .orphaned_books
                .push(format!("{}：{}", item.name, orphans.join("、")));
        }
    }

    // 删除/upsert 都落地后再定墓碑：有效删除留下，被较新记录击败的删除丢弃。
    reconcile_tombstones(tx)?;
    Ok(report)
}

/// 差异里的单条记录。`local` / `remote` 是给人看的摘要（进度或地址）。
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffItem {
    pub id: String,
    pub name: String,
    pub local: String,
    pub remote: String,
}

#[derive(Clone, Debug, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupDiff {
    /// 云端备份自己的变更戳；旧备份没有 `change_log` 表时为 None。
    pub cloud_stamp: Option<ChangeStamp>,
    pub books_added: Vec<DiffItem>,
    pub books_updated: Vec<DiffItem>,
    pub books_deleted: Vec<DiffItem>,
    /// 本地较新的记录（本地新增或本地更新），一律保留。
    pub books_kept: Vec<DiffItem>,
    pub sources_added: Vec<DiffItem>,
    pub sources_updated: Vec<DiffItem>,
    pub sources_deleted: Vec<DiffItem>,
    pub sources_kept: Vec<DiffItem>,
}

impl BackupDiff {
    /// 有没有值得打扰用户的变化。只有「保留」组有内容时不算。
    pub fn has_changes(&self) -> bool {
        !self.books_added.is_empty()
            || !self.books_updated.is_empty()
            || !self.books_deleted.is_empty()
            || !self.sources_added.is_empty()
            || !self.sources_updated.is_empty()
            || !self.sources_deleted.is_empty()
    }
}

#[derive(Clone, Debug, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeReport {
    pub books_added: usize,
    pub books_updated: usize,
    pub books_deleted: usize,
    pub sources_added: usize,
    pub sources_updated: usize,
    pub sources_deleted: usize,
    /// 被同步删除的书名，界面据此提示用户
    pub books_deleted_names: Vec<String>,
    /// 被同步删除的书源名
    pub sources_deleted_names: Vec<String>,
    /// 因书源被删而失去书源的书：`书源名：书名、书名`
    pub orphaned_books: Vec<String>,
    /// 因本地没有对应书源而跳过的书
    pub books_skipped: Vec<String>,
}

/// 只读云端备份里的变更戳。备份没有 `change_log`（v3 之前导出）时返回 None。
pub fn read_backup_stamp(path: &Path) -> Result<Option<ChangeStamp>, String> {
    let (tmp, file) = materialize_backup(path)?;
    let conn = Connection::open(&file).map_err(|e| format!("无法打开备份文件: {e}"))?;
    let exists: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='change_log')",
            [],
            |r| r.get(0),
        )
        .unwrap_or(false);
    let result = if exists {
        conn.query_row("SELECT rev, updated_at FROM change_log WHERE id = 1", [], |r| {
            Ok(ChangeStamp {
                rev: r.get(0)?,
                updated_at: r.get(1)?,
            })
        })
        .optional()
        .map_err(|e| format!("读取备份变更戳失败: {e}"))
    } else {
        Ok(None)
    };
    drop(conn);
    drop(tmp);
    result
}

/// 把备份文件（gzip 或裸 SQLite）解成临时 SQLite 文件。
/// **永远复制一份**，绝不直接在用户给的路径上读写。
fn materialize_backup(path: &Path) -> Result<(tempfile::NamedTempFile, String), String> {
    let mut header = [0u8; 2];
    let mut probe = std::fs::File::open(path).map_err(|e| format!("无法打开备份文件: {e}"))?;
    let gzip = probe.read_exact(&mut header).is_ok() && header == [0x1f, 0x8b];
    drop(probe);

    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let mut tmp = tempfile::Builder::new()
        .prefix("boobox-merge-")
        .suffix(".db")
        .tempfile_in(parent)
        .map_err(|e| format!("创建临时文件失败: {e}"))?;
    let mut src = std::fs::File::open(path).map_err(|e| format!("无法打开备份文件: {e}"))?;
    if gzip {
        let mut decoder = GzDecoder::new(src);
        std::io::copy(&mut decoder, tmp.as_file_mut())
            .map_err(|e| format!("解压备份失败: {e}"))?;
    } else {
        std::io::copy(&mut src, tmp.as_file_mut())
            .map_err(|e| format!("读取备份失败: {e}"))?;
    }
    tmp.as_file_mut()
        .flush()
        .map_err(|e| format!("写入临时备份失败: {e}"))?;
    let file = tmp.path().to_string_lossy().to_string();
    Ok((tmp, file))
}

fn validate_attached_backup(conn: &Connection) -> Result<(), String> {
    for table in ["sources", "books"] {
        let exists: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM bak.sqlite_master WHERE type='table' AND name=?1",
                params![table],
                |r| r.get(0),
            )
            .map_err(|e| format!("校验备份失败: {e}"))?;
        if exists == 0 {
            return Err(format!(
                "备份文件缺少数据表 {table}，不是有效的 BooBox 备份"
            ));
        }
    }
    let backup_version: i64 = conn
        .query_row("PRAGMA bak.user_version", [], |r| r.get(0))
        .map_err(|e| format!("读取备份结构版本失败: {e}"))?;
    if backup_version > DB_SCHEMA_VERSION {
        return Err(format!(
            "备份文件由更新版本的栖页导出（结构版本 {backup_version}，本程序支持 {DB_SCHEMA_VERSION}）。请先更新程序，再拉取云端进度。"
        ));
    }
    Ok(())
}

fn read_attached_stamp(conn: &Connection) -> Result<Option<ChangeStamp>, String> {
    let exists: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM bak.sqlite_master WHERE type='table' AND name='change_log')",
            [],
            |r| r.get(0),
        )
        .unwrap_or(false);
    if !exists {
        return Ok(None);
    }
    conn.query_row("SELECT rev, updated_at FROM bak.change_log WHERE id = 1", [], |r| {
        Ok(ChangeStamp {
            rev: r.get(0)?,
            updated_at: r.get(1)?,
        })
    })
    .optional()
    .map_err(|e| format!("读取备份变更戳失败: {e}"))
}

fn table_columns(conn: &Connection, schema: &str, table: &str) -> Result<Vec<String>, String> {
    let mut stmt = conn
        .prepare(&format!("PRAGMA {schema}.table_info('{table}')"))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| r.get::<_, String>(1))
        .map_err(|e| e.to_string())?;
    let mut cols = Vec::new();
    for row in rows {
        cols.push(row.map_err(|e| e.to_string())?);
    }
    Ok(cols)
}

/// 备份可能来自旧版本、缺列。列不存在时用 fallback 顶替。
fn col_expr(cols: &[String], name: &str, fallback: &str) -> String {
    if cols.iter().any(|c| c == name) {
        format!("COALESCE({name}, {fallback})")
    } else {
        fallback.to_string()
    }
}

#[derive(Clone, Debug, PartialEq)]
struct BookRow {
    id: String,
    source_id: String,
    url: String,
    name: String,
    author: String,
    cover: String,
    intro: String,
    kind: String,
    word_count: String,
    last_chapter: String,
    toc_url: String,
    total_chapters: i64,
    current_chapter_idx: i64,
    current_chapter_title: String,
    current_page_idx: i64,
    current_scroll_pct: f64,
    toc_synced_at: i64,
    created_at: i64,
    updated_at: i64,
    group_name: String,
    last_read_at: i64,
}

#[derive(Clone, Debug, PartialEq)]
struct SourceRow {
    id: String,
    name: String,
    url: String,
    enabled: i64,
    rule_json: String,
    report_json: String,
    raw_json: String,
    created_at: i64,
    updated_at: i64,
    test_ok: Option<i64>,
    test_msg: Option<String>,
}

fn book_select(schema: &str, cols: &[String]) -> String {
    format!(
        "SELECT id, {source_id}, {url}, {name}, {author}, {cover}, {intro}, {kind}, {word_count},
                {last_chapter}, {toc_url}, {total_chapters}, {current_chapter_idx}, {current_chapter_title},
                {current_page_idx}, {current_scroll_pct}, {toc_synced_at}, {created_at}, {updated_at},
                {group_name}, {last_read_at}
           FROM {schema}.books",
        source_id = col_expr(cols, "source_id", "''"),
        url = col_expr(cols, "url", "''"),
        name = col_expr(cols, "name", "''"),
        author = col_expr(cols, "author", "''"),
        cover = col_expr(cols, "cover", "''"),
        intro = col_expr(cols, "intro", "''"),
        kind = col_expr(cols, "kind", "''"),
        word_count = col_expr(cols, "word_count", "''"),
        last_chapter = col_expr(cols, "last_chapter", "''"),
        toc_url = col_expr(cols, "toc_url", "''"),
        total_chapters = col_expr(cols, "total_chapters", "0"),
        current_chapter_idx = col_expr(cols, "current_chapter_idx", "-1"),
        current_chapter_title = col_expr(cols, "current_chapter_title", "''"),
        current_page_idx = col_expr(cols, "current_page_idx", "0"),
        current_scroll_pct = col_expr(cols, "current_scroll_pct", "0"),
        toc_synced_at = col_expr(cols, "toc_synced_at", "0"),
        created_at = col_expr(cols, "created_at", "0"),
        updated_at = col_expr(cols, "updated_at", "0"),
        group_name = col_expr(cols, "group_name", "''"),
        last_read_at = col_expr(cols, "last_read_at", "0"),
    )
}

fn source_select(schema: &str, cols: &[String]) -> String {
    format!(
        "SELECT id, {name}, {url}, {enabled}, {rule_json}, {report_json}, {raw_json},
                {created_at}, {updated_at}, {test_ok}, {test_msg}
           FROM {schema}.sources",
        name = col_expr(cols, "name", "''"),
        url = col_expr(cols, "url", "''"),
        enabled = col_expr(cols, "enabled", "1"),
        rule_json = col_expr(cols, "rule_json", "'{}'"),
        report_json = col_expr(cols, "report_json", "'{}'"),
        raw_json = col_expr(cols, "raw_json", "'{}'"),
        created_at = col_expr(cols, "created_at", "0"),
        updated_at = col_expr(cols, "updated_at", "0"),
        test_ok = col_expr(cols, "test_ok", "NULL"),
        test_msg = col_expr(cols, "test_msg", "NULL"),
    )
}

fn read_book_row(row: &Row) -> rusqlite::Result<BookRow> {
    Ok(BookRow {
        id: row.get(0)?,
        source_id: row.get(1)?,
        url: row.get(2)?,
        name: row.get(3)?,
        author: row.get(4)?,
        cover: row.get(5)?,
        intro: row.get(6)?,
        kind: row.get(7)?,
        word_count: row.get(8)?,
        last_chapter: row.get(9)?,
        toc_url: row.get(10)?,
        total_chapters: row.get(11)?,
        current_chapter_idx: row.get(12)?,
        current_chapter_title: row.get(13)?,
        current_page_idx: row.get(14)?,
        current_scroll_pct: row.get(15)?,
        toc_synced_at: row.get(16)?,
        created_at: row.get(17)?,
        updated_at: row.get(18)?,
        group_name: row.get(19)?,
        last_read_at: row.get(20)?,
    })
}

fn read_source_row(row: &Row) -> rusqlite::Result<SourceRow> {
    Ok(SourceRow {
        id: row.get(0)?,
        name: row.get(1)?,
        url: row.get(2)?,
        enabled: row.get(3)?,
        rule_json: row.get(4)?,
        report_json: row.get(5)?,
        raw_json: row.get(6)?,
        created_at: row.get(7)?,
        updated_at: row.get(8)?,
        test_ok: row.get(9)?,
        test_msg: row.get(10)?,
    })
}

fn load_book_row(
    conn: &Connection,
    schema: &str,
    cols: &[String],
    id: &str,
) -> Result<Option<BookRow>, String> {
    let sql = format!("{} WHERE id = ?1", book_select(schema, cols));
    conn.query_row(&sql, params![id], read_book_row)
        .optional()
        .map_err(|e| format!("读取书籍失败: {e}"))
}

fn load_source_row(
    conn: &Connection,
    schema: &str,
    cols: &[String],
    id: &str,
) -> Result<Option<SourceRow>, String> {
    let sql = format!("{} WHERE id = ?1", source_select(schema, cols));
    conn.query_row(&sql, params![id], read_source_row)
        .optional()
        .map_err(|e| format!("读取书源失败: {e}"))
}

fn load_book_rows(
    conn: &Connection,
    schema: &str,
    cols: &[String],
) -> Result<HashMap<String, BookRow>, String> {
    let sql = book_select(schema, cols);
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], read_book_row)
        .map_err(|e| e.to_string())?;
    let mut map = HashMap::new();
    for row in rows {
        let row = row.map_err(|e| e.to_string())?;
        map.insert(row.id.clone(), row);
    }
    Ok(map)
}

fn load_source_rows(
    conn: &Connection,
    schema: &str,
    cols: &[String],
) -> Result<HashMap<String, SourceRow>, String> {
    let sql = source_select(schema, cols);
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], read_source_row)
        .map_err(|e| e.to_string())?;
    let mut map = HashMap::new();
    for row in rows {
        let row = row.map_err(|e| e.to_string())?;
        map.insert(row.id.clone(), row);
    }
    Ok(map)
}

fn upsert_book(conn: &Connection, row: &BookRow) -> Result<(), String> {
    conn.execute(
        "INSERT INTO books (id, source_id, url, name, author, cover, intro, kind, word_count, last_chapter,
                            toc_url, total_chapters, current_chapter_idx, current_chapter_title,
                            current_page_idx, current_scroll_pct, toc_synced_at, created_at, updated_at,
                            group_name, last_read_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21)
         ON CONFLICT(id) DO UPDATE SET
           source_id = excluded.source_id, url = excluded.url, name = excluded.name,
           author = excluded.author, cover = excluded.cover, intro = excluded.intro,
           kind = excluded.kind, word_count = excluded.word_count, last_chapter = excluded.last_chapter,
           toc_url = excluded.toc_url, total_chapters = excluded.total_chapters,
           current_chapter_idx = excluded.current_chapter_idx,
           current_chapter_title = excluded.current_chapter_title,
           current_page_idx = excluded.current_page_idx,
           current_scroll_pct = excluded.current_scroll_pct,
           toc_synced_at = excluded.toc_synced_at, updated_at = excluded.updated_at,
           group_name = excluded.group_name, last_read_at = excluded.last_read_at",
        params![
            row.id,
            row.source_id,
            row.url,
            row.name,
            row.author,
            row.cover,
            row.intro,
            row.kind,
            row.word_count,
            row.last_chapter,
            row.toc_url,
            row.total_chapters,
            row.current_chapter_idx,
            row.current_chapter_title,
            row.current_page_idx,
            row.current_scroll_pct,
            row.toc_synced_at,
            row.created_at,
            row.updated_at,
            row.group_name,
            row.last_read_at,
        ],
    )
    .map_err(|e| format!("写入书籍失败: {e}"))?;
    Ok(())
}

fn upsert_source(conn: &Connection, row: &SourceRow) -> Result<(), String> {
    if let Ok(rule) = serde_json::from_str::<BookSource>(&row.rule_json) {
        source_access::expire(conn, &row.id, &rule)?;
    } else {
        source_access::clear(conn, &row.id)?;
    }
    conn.execute(
        "INSERT INTO sources (id, name, url, enabled, rule_json, report_json, raw_json,
                              created_at, updated_at, test_ok, test_msg)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name, url = excluded.url, enabled = excluded.enabled,
           rule_json = excluded.rule_json, report_json = excluded.report_json,
           raw_json = excluded.raw_json, updated_at = excluded.updated_at,
           test_ok = excluded.test_ok, test_msg = excluded.test_msg",
        params![
            row.id,
            row.name,
            row.url,
            row.enabled,
            row.rule_json,
            row.report_json,
            row.raw_json,
            row.created_at,
            row.updated_at,
            row.test_ok,
            row.test_msg,
        ],
    )
    .map_err(|e| format!("写入书源失败: {e}"))?;
    Ok(())
}

fn book_summary(row: &BookRow) -> String {
    if row.current_chapter_idx < 0 {
        return "未开始".into();
    }
    if row.current_chapter_title.is_empty() {
        return format!("第 {} 章", row.current_chapter_idx + 1);
    }
    format!(
        "第 {} 章 {}",
        row.current_chapter_idx + 1,
        row.current_chapter_title
    )
}

fn book_item(local: Option<&BookRow>, remote: Option<&BookRow>) -> DiffItem {
    let pick = remote.or(local);
    DiffItem {
        id: pick.map(|r| r.id.clone()).unwrap_or_default(),
        name: pick
            .map(|r| {
                if r.author.is_empty() {
                    r.name.clone()
                } else {
                    format!("{}（{}）", r.name, r.author)
                }
            })
            .unwrap_or_default(),
        local: local.map(book_summary).unwrap_or_else(|| "本地没有".into()),
        remote: remote
            .map(book_summary)
            .unwrap_or_else(|| "云端没有".into()),
    }
}

fn source_item(local: Option<&SourceRow>, remote: Option<&SourceRow>) -> DiffItem {
    let pick = remote.or(local);
    DiffItem {
        id: pick.map(|r| r.id.clone()).unwrap_or_default(),
        name: pick.map(|r| r.name.clone()).unwrap_or_default(),
        local: local
            .map(|r| r.url.clone())
            .unwrap_or_else(|| "本地没有".into()),
        remote: remote
            .map(|r| r.url.clone())
            .unwrap_or_else(|| "云端没有".into()),
    }
}

type TombstoneMap = HashMap<(String, String), i64>;

fn tombstone_key(entity: &str, id: &str) -> (String, String) {
    (entity.to_string(), id.to_string())
}

/// 读取某个 schema 的同步删除记录。旧备份没有这张表时视为没有墓碑。
fn load_tombstones(conn: &Connection, schema: &str) -> Result<TombstoneMap, String> {
    let exists: bool = conn
        .query_row(
            &format!("SELECT EXISTS(SELECT 1 FROM {schema}.sqlite_master WHERE type='table' AND name='sync_tombstones')"),
            [],
            |r| r.get(0),
        )
        .map_err(|e| format!("检查同步删除记录失败: {e}"))?;
    if !exists {
        return Ok(HashMap::new());
    }
    let mut stmt = conn
        .prepare(&format!("SELECT entity, id, deleted_at FROM {schema}.sync_tombstones WHERE entity IN ('book', 'source') AND deleted_at > 0"))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?)))
        .map_err(|e| e.to_string())?;
    let mut out = HashMap::new();
    for row in rows {
        let (entity, id, deleted_at) = row.map_err(|e| e.to_string())?;
        out.insert((entity, id), deleted_at);
    }
    Ok(out)
}

/// 合并双方墓碑并丢掉被较新本地记录击败的删除：有效墓碑继续保留，过时的不能上传再去删别人。
/// 调用时 bak 仍 attached，且书籍/书源的 upsert 与删除已应用完毕。
fn reconcile_tombstones(conn: &Connection) -> Result<(), String> {
    let mut merged = load_tombstones(conn, "main")?;
    for (key, deleted_at) in load_tombstones(conn, "bak")? {
        merged
            .entry(key)
            .and_modify(|at| *at = (*at).max(deleted_at))
            .or_insert(deleted_at);
    }
    let mut effective = TombstoneMap::new();
    for ((entity, id), deleted_at) in merged {
        let table = match entity.as_str() {
            "book" => "books",
            "source" => "sources",
            _ => continue,
        };
        let updated_at: Option<i64> = conn
            .query_row(
                &format!("SELECT updated_at FROM {table} WHERE id = ?1"),
                params![id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| format!("读取记录时间失败: {e}"))?;
        // 记录还在且比删除更新：更新胜出，本地重新加入/他人并发更新都不再被旧墓碑压住。
        if updated_at.is_some_and(|at| at > deleted_at) {
            continue;
        }
        if updated_at.is_none() {
            effective.insert((entity, id), deleted_at);
        }
    }
    conn.execute("DELETE FROM sync_tombstones", [])
        .map_err(|e| format!("更新同步删除记录失败: {e}"))?;
    for ((entity, id), deleted_at) in effective {
        conn.execute(
            "INSERT INTO sync_tombstones (entity, id, deleted_at) VALUES (?1, ?2, ?3)",
            params![entity, id, deleted_at],
        )
        .map_err(|e| format!("保存同步删除记录失败: {e}"))?;
    }
    Ok(())
}

fn build_diff(
    conn: &Connection,
    cloud_stamp: Option<ChangeStamp>,
    threshold: i64,
) -> Result<BackupDiff, String> {
    let mut diff = BackupDiff {
        cloud_stamp,
        ..Default::default()
    };
    let local_tombstones = load_tombstones(conn, "main")?;
    let remote_tombstones = load_tombstones(conn, "bak")?;

    let bak_books = load_book_rows(conn, "bak", &table_columns(conn, "bak", "books")?)?;
    let main_books = load_book_rows(conn, "main", &table_columns(conn, "main", "books")?)?;
    for (id, remote) in &bak_books {
        match main_books.get(id) {
            None => {
                // 本机显式删除过，并且删除晚于这份云端记录：旧快照不能把书带回来。
                let deleted_at = local_tombstones.get(&tombstone_key("book", id)).copied();
                if !deleted_at.is_some_and(|at| at >= remote.updated_at) {
                    diff.books_added.push(book_item(None, Some(remote)));
                }
            }
            Some(local) if local == remote => {}
            Some(local) if remote.updated_at > local.updated_at => {
                diff.books_updated.push(book_item(Some(local), Some(remote)))
            }
            // 本地更新：云端这条是旧的，保留本地。
            Some(local) => diff.books_kept.push(book_item(Some(local), Some(remote))),
        }
    }
    for (id, local) in &main_books {
        if bak_books.contains_key(id) {
            continue;
        }
        // 新客户端的快照会直接带云端墓碑；旧快照没有墓碑时才退回缺失 + 时间阈值。
        if let Some(&deleted_at) = remote_tombstones.get(&tombstone_key("book", id)) {
            if deleted_at >= local.updated_at {
                diff.books_deleted.push(book_item(Some(local), None));
            } else {
                diff.books_kept.push(book_item(Some(local), None));
            }
        } else if local.updated_at > threshold {
            diff.books_kept.push(book_item(Some(local), None));
        } else {
            diff.books_deleted.push(book_item(Some(local), None));
        }
    }

    let bak_sources = load_source_rows(conn, "bak", &table_columns(conn, "bak", "sources")?)?;
    let main_sources = load_source_rows(conn, "main", &table_columns(conn, "main", "sources")?)?;
    for (id, remote) in &bak_sources {
        match main_sources.get(id) {
            None => {
                let deleted_at = local_tombstones.get(&tombstone_key("source", id)).copied();
                if !deleted_at.is_some_and(|at| at >= remote.updated_at) {
                    diff.sources_added.push(source_item(None, Some(remote)));
                }
            }
            Some(local) if local == remote => {}
            Some(local) if remote.updated_at > local.updated_at => {
                diff
                    .sources_updated
                    .push(source_item(Some(local), Some(remote)))
            }
            Some(local) => diff.sources_kept.push(source_item(Some(local), Some(remote))),
        }
    }
    for (id, local) in &main_sources {
        if bak_sources.contains_key(id) {
            continue;
        }
        if let Some(&deleted_at) = remote_tombstones.get(&tombstone_key("source", id)) {
            if deleted_at >= local.updated_at {
                diff.sources_deleted.push(source_item(Some(local), None));
            } else {
                diff.sources_kept.push(source_item(Some(local), None));
            }
        } else if local.updated_at > threshold {
            diff.sources_kept.push(source_item(Some(local), None));
        } else {
            diff.sources_deleted.push(source_item(Some(local), None));
        }
    }

    // 排序固定，界面每次打开顺序一致。
    for group in [
        &mut diff.books_added,
        &mut diff.books_updated,
        &mut diff.books_deleted,
        &mut diff.books_kept,
        &mut diff.sources_added,
        &mut diff.sources_updated,
        &mut diff.sources_deleted,
        &mut diff.sources_kept,
    ] {
        group.sort_by(|a, b| a.name.cmp(&b.name).then_with(|| a.id.cmp(&b.id)));
    }
    Ok(diff)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restore_overwrites_existing_settings_repeatedly() {
        let db = Db::open_memory().unwrap();
        let path = std::env::temp_dir().join(format!("boobox-restore-{}.sqlite", std::process::id()));
        let mut settings = db.get_settings();
        settings.shelf_columns = 5;
        db.save_settings(&settings).unwrap();
        db.export_to(&path).unwrap();
        settings.shelf_columns = 2;
        db.save_settings(&settings).unwrap();
        db.import_from(&path).unwrap();
        db.import_from(&path).unwrap();
        assert_eq!(db.get_settings().shelf_columns, 5);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn restore_merges_settings_and_keeps_previous_copy() {
        let db = Db::open_memory().unwrap();
        let path = std::env::temp_dir().join(format!("boobox-merge-{}.db.gz", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let mut settings = db.get_settings();
        settings.shelf_columns = 5;
        settings.webdav_url = "https://dav.example.com/".into();
        db.save_settings(&settings).unwrap();
        db.export_to(&path).unwrap();

        // 让备份里的设置缺少 webdavUrl，验证「备份没有的键保留当前值」。
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "UPDATE settings SET value = json_remove(value, '$.webdavUrl') WHERE key='app_settings'",
                [],
            )
            .unwrap();
        }
        settings.shelf_columns = 2;
        db.save_settings(&settings).unwrap();
        db.import_from(&path).unwrap();

        let merged = db.get_settings();
        assert_eq!(merged.shelf_columns, 5, "备份里有的键应以备份为准");
        assert_eq!(
            merged.webdav_url, "https://dav.example.com/",
            "备份里没有的键应保留当前值"
        );
        let prev: String = {
            let conn = db.conn.lock().unwrap();
            conn.query_row("SELECT value FROM settings WHERE key='app_settings_prev'", [], |r| r.get(0))
                .unwrap()
        };
        assert!(
            prev.contains("\"shelfColumns\":2"),
            "覆盖前的设置应另存一份: {prev}"
        );
        std::fs::remove_file(&path).ok();
    }

    #[test]
    fn cached_indices_only_list_this_books_downloaded_chapters() {
        let db = Db::open_memory().unwrap();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO sources (id,name,url,enabled,rule_json,report_json,raw_json,created_at,updated_at)
                 VALUES ('s','测试源','https://example.com',1,'{}','{}','{}',1,1)",
                [],
            ).unwrap();
            conn.execute(
                "INSERT INTO books (id,source_id,url,name,created_at,updated_at)
                 VALUES ('b','s','https://example.com/b','测试书',1,1)",
                [],
            ).unwrap();
            conn.execute(
                "INSERT INTO books (id,source_id,url,name,created_at,updated_at)
                 VALUES ('b2','s','https://example.com/b2','另一本',1,1)",
                [],
            ).unwrap();
        }
        assert!(db.list_cached_indices("b").unwrap().is_empty());
        db.save_cached_content("b", 0, "第1章", "正文0").unwrap();
        db.save_cached_content("b", 3, "第4章", "正文3").unwrap();
        db.save_cached_content("b2", 1, "第2章", "另一本的正文").unwrap();

        let mut indices = db.list_cached_indices("b").unwrap();
        indices.sort_unstable();
        assert_eq!(indices, vec![0, 3], "只应返回这本书已缓存的章节");
    }

    #[test]
    fn backup_is_gzip_and_excludes_catalog_and_cache() {
        let db = Db::open_memory().unwrap();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO sources (id,name,url,enabled,rule_json,report_json,raw_json,created_at,updated_at)
                 VALUES ('s','测试源','https://example.com',1,'{}','{}','{\"raw\":true}',1,1)",
                [],
            ).unwrap();
            conn.execute(
                "INSERT INTO books (id,source_id,url,name,created_at,updated_at)
                 VALUES ('b','s','https://example.com/b','测试书',1,1)",
                [],
            ).unwrap();
        }
        let mut settings = db.get_settings();
        settings.shelf_columns = 6;
        db.save_settings(&settings).unwrap();
        db.save_chapters(
            "b",
            "https://example.com/toc",
            &[Chapter { idx: 0, title: "第1章".into(), url: "https://example.com/1".into() }],
        ).unwrap();
        db.save_cached_content("b", 0, "第1章", "正文内容").unwrap();

        let path = std::env::temp_dir().join(format!("boobox-backup-slim-{}.db.gz", std::process::id()));
        let _ = std::fs::remove_file(&path);
        db.export_to(&path).unwrap();
        let bytes = std::fs::read(&path).unwrap();
        assert_eq!(&bytes[..2], &[0x1f, 0x8b], "备份应为 gzip 压缩");

        let mut decoded = Vec::new();
        GzDecoder::new(&bytes[..]).read_to_end(&mut decoded).unwrap();
        let sqlite_path = std::env::temp_dir().join(format!("boobox-backup-slim-{}.sqlite", std::process::id()));
        std::fs::write(&sqlite_path, &decoded).unwrap();
        {
            let snap = Connection::open(&sqlite_path).unwrap();
            let chapters: i64 = snap.query_row("SELECT COUNT(*) FROM chapter_lists", [], |r| r.get(0)).unwrap();
            let cached: i64 = snap.query_row("SELECT COUNT(*) FROM chapter_cache", [], |r| r.get(0)).unwrap();
            let raw: String = snap.query_row("SELECT raw_json FROM sources WHERE id='s'", [], |r| r.get(0)).unwrap();
            assert_eq!(chapters, 0);
            assert_eq!(cached, 0);
            assert_eq!(raw, "{\"raw\":true}");
        }
        std::fs::remove_file(&sqlite_path).ok();

        // 恢复后书源、书籍、设置还在，当前目录与正文缓存被清空
        settings.shelf_columns = 2;
        db.save_settings(&settings).unwrap();
        db.import_from(&path).unwrap();
        assert_eq!(db.get_settings().shelf_columns, 6);
        assert!(db.get_book("b").unwrap().is_some());
        assert!(db.get_source("s").unwrap().is_some());
        assert!(db.get_chapters("b").unwrap().is_empty());
        assert!(db.get_cached_content("b", 0).unwrap().is_none());
        std::fs::remove_file(&path).ok();
    }

    #[test]
    fn legacy_chapter_rows_are_migrated_step_by_step() {
        let path = std::env::temp_dir().join(format!("boobox-legacy-chapters-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(
                r#"
                CREATE TABLE chapters (
                    book_id TEXT NOT NULL,
                    idx INTEGER NOT NULL,
                    title TEXT NOT NULL,
                    url TEXT NOT NULL,
                    PRIMARY KEY (book_id, idx)
                );
                INSERT INTO chapters (book_id, idx, title, url) VALUES
                    ('b1', 0, '第1章 开始', 'https://example.com/book/1/0.html'),
                    ('b1', 1, '第2章 继续', 'https://example.com/book/1/1.html'),
                    ('b2', 0, '第一章', 'https://example.com/book/2/0.html');
                "#,
            )
            .unwrap();
        }
        let db = Db::open(&path).unwrap();

        // 打开时不迁移：迁移由界面在锁定状态下触发，打开阶段一个字节都不搬。
        let status = db.schema_status().unwrap();
        assert!(status.migration_pending);
        assert!(!status.newer_than_app);
        assert_eq!(status.db_version, 0);
        assert_eq!(status.pending_steps.len(), DB_SCHEMA_VERSION as usize, "跳版本要能看到全部待执行步骤");
        assert_eq!(db.overview().unwrap().chapters, 0, "迁移前新表应为空");

        let report = db.migrate_schema().unwrap();
        assert_eq!(report.steps.len(), DB_SCHEMA_VERSION as usize, "必须从 v0 逐步执行到最新结构");
        assert_eq!(report.from_version, 0);
        assert_eq!(report.to_version, DB_SCHEMA_VERSION);
        assert_eq!(db.overview().unwrap().chapters, 3);
        assert!(!db.schema_status().unwrap().migration_pending);
        assert_eq!(db.db_version().unwrap(), DB_SCHEMA_VERSION);

        // 旧表必须删掉：迁移完成后的库要和全新库结构完全一致，不留废弃结构。
        let has_legacy = {
            let conn = db.conn.lock().unwrap();
            conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='chapters')",
                [],
                |r| r.get::<_, bool>(0),
            )
            .unwrap()
        };
        assert!(!has_legacy, "迁移完成后必须删除 chapters 表");

        // 已到最新版本时再迁移是空操作。
        assert!(db.migrate_schema().unwrap().steps.is_empty());

        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO books (id,source_id,url,name,created_at,updated_at) VALUES ('b1','s','u','书',1,1)",
                [],
            )
            .unwrap();
        }
        let chapters = db.get_chapters("b1").unwrap();
        assert_eq!(chapters.len(), 2);
        assert_eq!(chapters[0].url, "https://example.com/book/1/0.html");
        drop(db);
        let _ = std::fs::remove_file(&path);
        for suffix in ["-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{}{}", path.to_string_lossy(), suffix));
        }
    }

    #[test]
    fn newer_database_opens_untouched_and_blocks_import() {
        let path = std::env::temp_dir().join(format!("boobox-newer-db-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(&format!(
                "PRAGMA user_version = {};
                 CREATE TABLE books (id TEXT PRIMARY KEY);
                 INSERT INTO books (id) VALUES ('b1');",
                DB_SCHEMA_VERSION + 1
            ))
            .unwrap();
        }
        // 不再拒绝启动。
        let db = Db::open(&path).expect("高版本库必须能打开");
        let status = db.schema_status().unwrap();
        assert!(status.newer_than_app);
        assert!(!status.migration_pending);
        assert!(status.pending_steps.is_empty());

        // 旧程序不得对高版本库做任何 DDL。
        {
            let conn = db.conn.lock().unwrap();
            let created: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN
                     ('sources','settings','chapter_lists','chapter_cache','cache_jobs','host_states','source_positions')",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(created, 0, "高版本库不应被旧程序建表");
        }

        // 迁移与备份导入都必须被拒绝，并提示更新。
        assert!(db.migrate_schema().is_err());
        let err = db.import_from(&path).err().expect("备份导入必须被拦截");
        assert!(err.contains("更新程序"), "应提示用户更新: {err}");

        // 库内容一个字节都不能变。
        {
            let conn = db.conn.lock().unwrap();
            let rows: i64 = conn.query_row("SELECT COUNT(*) FROM books", [], |r| r.get(0)).unwrap();
            assert_eq!(rows, 1);
        }
        drop(db);
        let _ = std::fs::remove_file(&path);
        for suffix in ["-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{}{}", path.to_string_lossy(), suffix));
        }
    }


    #[test]
    fn reimport_source_refreshes_import_time() {
        let db = Db::open_memory().unwrap();
        let source = BookSource {
            format: "boobox/v1".into(),
            id: "src_reimport".into(),
            name: "测试源".into(),
            url: "https://example.com".into(),
            enabled: true,
            header: Default::default(),
            timeout_ms: None,
            max_retries: None,
            search: Default::default(),
            book_info: Default::default(),
            toc: Default::default(),
            content: Default::default(),
            scripts: None, front_guard: None,
            runtime: None,
            login_url: None,
            login: None,
            cookies: Vec::new(),
            needs_guard: false, guard_mode: None,
        };
        let report = ConversionReport::default();
        let raw = serde_json::json!({ "bookSourceName": "测试源" });
        let before = db.save_source(&source, &report, &raw).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(5));
        let after = db.save_source(&source, &report, &raw).unwrap();
        assert!(after.created_at > before.created_at);
        assert!(after.updated_at > before.updated_at);
        assert_eq!(after.created_at, after.updated_at);
    }

    #[test]
    fn clearing_source_cache_only_removes_that_sources_books() {
        let db = Db::open_memory().unwrap();
        let make_source = |name: &str| {
            let raw = serde_json::json!({
                "bookSourceName": name,
                "bookSourceUrl": format!("https://{name}.example.org")
            });
            let (rule, report) = crate::rules::legado::convert_legado(&raw).unwrap();
            db.save_source(&rule, &report, &raw).unwrap()
        };
        let fanqie = make_source("fanqie");
        let other = make_source("other");
        let add_book = |source_id: &str, url: &str| {
            db.add_book(&AddBookInput {
                source_id: source_id.to_string(),
                book_url: url.to_string(),
                name: "测试".into(),
                author: String::new(),
                cover: String::new(),
                intro: String::new(),
                kind: String::new(),
                word_count: String::new(),
                last_chapter: String::new(),
            })
            .unwrap()
        };
        let fanqie_book = add_book(&fanqie.id, "https://fanqie.example.org/book/1");
        let other_book = add_book(&other.id, "https://other.example.org/book/2");
        db.save_cached_content(&fanqie_book.id, 10, "第11章", "登录前片段").unwrap();
        db.save_cached_content(&other_book.id, 0, "第1章", "完整正文").unwrap();

        assert_eq!(db.clear_source_chapter_cache(&fanqie.id).unwrap(), vec![fanqie_book.id.clone()]);
        assert!(db.get_cached_content(&fanqie_book.id, 10).unwrap().is_none());
        assert_eq!(db.get_cached_content(&other_book.id, 0).unwrap().unwrap().1, "完整正文");
        assert!(db.get_book(&fanqie_book.id).unwrap().is_some());
    }

    #[test]
    fn book_unread_computation() {
        let db = Db::open_memory().unwrap();
        let src = BookSource {
            format: "boobox/v1".into(),
            id: "src_test".into(),
            name: "测试源".into(),
            url: "https://example.com".into(),
            enabled: true,
            header: Default::default(),
            timeout_ms: None,
            max_retries: None,
            search: Default::default(),
            book_info: Default::default(),
            toc: Default::default(),
            content: Default::default(),
            scripts: None, front_guard: None,
            runtime: None,
            login_url: None,
            login: None,
            cookies: Vec::new(),
            needs_guard: false, guard_mode: None,
        };
        db.save_source(&src, &ConversionReport::default(), &serde_json::Value::Null).unwrap();
        let input = AddBookInput {
            source_id: "src_test".into(),
            book_url: "https://example.com/book/1".into(),
            name: "书一".into(),
            author: "作者".into(),
            cover: String::new(),
            intro: String::new(),
            kind: String::new(),
            word_count: String::new(),
            last_chapter: String::new(),
        };
        let book = db.add_book(&input).unwrap();
        assert_eq!(book.unread, 0);
        let chapters: Vec<Chapter> = (0..1000)
            .map(|i| Chapter { idx: i, title: format!("第{}章", i + 1), url: format!("https://example.com/c/{}", i) })
            .collect();
        db.save_chapters(&book.id, "https://example.com/toc", &chapters).unwrap();
        let book = db.get_book(&book.id).unwrap().unwrap();
        assert_eq!(book.total_chapters, 1000);
        assert_eq!(book.unread, 1000);
        db.update_progress(&book.id, 997, "第998章", None, None).unwrap();
        let book = db.get_book(&book.id).unwrap().unwrap();
        assert_eq!(book.unread, 2);
        db.update_progress(&book.id, 999, "第1000章", Some(4), Some(0.25)).unwrap();
        let book = db.get_book(&book.id).unwrap().unwrap();
        assert_eq!(book.unread, 0);
        assert_eq!(book.current_page_idx, 4);
        assert!((book.current_scroll_pct - 0.25).abs() < 1e-9);
        // 只更新章时不能把已保存的页进度清零
        db.update_progress(&book.id, 999, "第1000章", None, None).unwrap();
        let book = db.get_book(&book.id).unwrap().unwrap();
        assert_eq!(book.current_page_idx, 4);
        assert!((book.current_scroll_pct - 0.25).abs() < 1e-9);
    }

    #[test]
    fn switching_to_shorter_catalog_is_atomic_and_retains_both_positions() {
        let db=Db::open_memory().unwrap();
        let make=|name:&str|{
            let raw=serde_json::json!({"bookSourceName":name,"bookSourceUrl":format!("https://{name}.example.org")});
            let (rule,report)=crate::rules::legado::convert_legado(&raw).unwrap();
            db.save_source(&rule,&report,&raw).unwrap()
        };
        let a=make("short");
        let b=make("long");
        let input=AddBookInput{source_id:b.id.clone(),book_url:b.url.clone(),name:"廓晋".into(),author:String::new(),cover:String::new(),intro:String::new(),kind:String::new(),word_count:String::new(),last_chapter:String::new()};
        let id=db.add_book(&input).unwrap().id;
        let toc:Vec<Chapter>=(0..200).map(|i|Chapter{idx:i,title:format!("廓晋>第{}章故事",i+1),url:format!("/book/{i}")}).collect();
        db.save_chapters(&id,"/toc",&toc).unwrap();
        db.update_progress(&id,137,"第138章 故事",Some(4),Some(0.72)).unwrap();
        db.save_cached_content(&id,137,"第138章","旧正文").unwrap();
        let mut target=db.get_book(&id).unwrap().unwrap();
        target.source_id=a.id.clone();target.url=a.url.clone();
        target.current_chapter_idx=99;target.current_chapter_title="第100章 故事".into();
        target.current_page_idx=0;target.current_scroll_pct=0.;
        assert!(db.commit_catalog(&id,"/short",&[],Some(&target)).is_err());
        let mut stale=target.clone();stale.updated_at-=1;
        assert!(db.commit_catalog(&id,"/short",&toc[..100],Some(&stale)).is_err());
        assert_eq!(db.get_book(&id).unwrap().unwrap().current_chapter_idx,137);
        assert!(db.get_cached_content(&id,137).unwrap().is_some());
        assert!(db.source_position(&id,&b.id,&b.url).unwrap().is_none());
        assert!(db.commit_catalog(&id,"/short",&toc[..100],Some(&target)).unwrap());
        let saved=db.source_position(&id,&b.id,&b.url).unwrap().unwrap();
        assert_eq!((saved.0.as_str(),saved.2,saved.3),("/book/137",4,0.72));
        let mut restored=db.get_book(&id).unwrap().unwrap();
        assert_eq!(restored.current_chapter_idx,99);
        assert_eq!(db.get_chapters(&id).unwrap()[99].title,"第100章 故事");
        restored.source_id=b.id;restored.url=b.url;restored.current_chapter_idx=137;
        restored.current_chapter_title="第138章 故事".into();restored.current_page_idx=saved.2;restored.current_scroll_pct=saved.3;
        db.commit_catalog(&id,"/toc",&toc,Some(&restored)).unwrap();
        let result=db.get_book(&id).unwrap().unwrap();
        assert_eq!((result.current_chapter_idx,result.current_page_idx,result.current_scroll_pct),(137,4,0.72));
        assert_eq!(db.source_position(&id,&a.id,&a.url).unwrap().unwrap().0,"/book/99");
    }

    #[test]
    fn save_chapters_keeps_cache_on_append_and_clears_on_reorder() {
        let db = Db::open_memory().unwrap();
        let src = BookSource {
            format: "boobox/v1".into(),
            id: "src_test".into(),
            name: "测试源".into(),
            url: "https://example.com".into(),
            enabled: true,
            header: Default::default(),
            timeout_ms: None,
            max_retries: None,
            search: Default::default(),
            book_info: Default::default(),
            toc: Default::default(),
            content: Default::default(),
            scripts: None, front_guard: None,
            runtime: None,
            login_url: None,
            login: None,
            cookies: Vec::new(),
            needs_guard: false, guard_mode: None,
        };
        db.save_source(&src, &ConversionReport::default(), &serde_json::Value::Null).unwrap();
        let input = AddBookInput {
            source_id: "src_test".into(),
            book_url: "https://example.com/book/1".into(),
            name: "书一".into(),
            author: String::new(),
            cover: String::new(),
            intro: String::new(),
            kind: String::new(),
            word_count: String::new(),
            last_chapter: String::new(),
        };
        let book = db.add_book(&input).unwrap();
        let mk = |n: usize| -> Vec<Chapter> {
            (0..n as i64)
                .map(|i| Chapter { idx: i, title: format!("第{}章", i + 1), url: format!("https://example.com/c/{}", i) })
                .collect()
        };
        assert!(!db.save_chapters(&book.id, "https://example.com/toc", &mk(3)).unwrap());
        db.save_cached_content(&book.id, 1, "第2章", "正文2").unwrap();
        let now = now_ms();
        let job = CacheJob {
            book_id: book.id.clone(),
            status: "running".into(),
            from_idx: 0,
            to_idx: 2,
            cursor_idx: 1,
            total: 3,
            done: 1,
            failed: 0,
            failures: vec![],
            wait_reason: None,
            last_error: None,
            created_at: now,
            updated_at: now,
        };
        db.save_cache_job(&job).unwrap();

        // 末尾追加新章节：保留缓存与缓存任务
        assert!(!db.save_chapters(&book.id, "https://example.com/toc", &mk(5)).unwrap());
        assert!(db.get_cached_content(&book.id, 1).unwrap().is_some());
        assert_eq!(db.get_cache_job(&book.id).unwrap().unwrap().status, "running");

        // 目录重排（第 1 章 URL 变化）：清空缓存并取消任务
        let mut reordered = mk(5);
        reordered[0].url = "https://example.com/c/new-0".into();
        assert!(db.save_chapters(&book.id, "https://example.com/toc", &reordered).unwrap());
        assert!(db.get_cached_content(&book.id, 1).unwrap().is_none());
        assert_eq!(db.get_cache_job(&book.id).unwrap().unwrap().status, "cancelled");
    }

    /// 读出库里的表与列（忽略 sqlite_ 内部表），用于对比两条建库路径的结构。
    fn dump_schema(conn: &Connection) -> Vec<(String, Vec<String>)> {
        let mut tables: Vec<String> = {
            let mut stmt = conn
                .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
                .unwrap();
            let rows = stmt.query_map([], |r| r.get::<_, String>(0)).unwrap();
            rows.map(|r| r.unwrap()).collect()
        };
        tables.sort();
        tables
            .into_iter()
            .map(|table| {
                let mut cols: Vec<String> = {
                    let mut stmt = conn.prepare(&format!("PRAGMA table_info('{table}')")).unwrap();
                    let rows = stmt.query_map([], |r| r.get::<_, String>(1)).unwrap();
                    rows.map(|r| r.unwrap()).collect()
                };
                cols.sort();
                (table, cols)
            })
            .collect()
    }

    #[test]
    fn migration_chain_covers_every_version_without_gaps() {
        // 改了库结构却忘了写迁移，编译和现有测试都发现不了——只有用户真机跑迁移时才炸。
        // 这个测试把「必须写进代码」变成 CI 可验证：缺一级就红。
        for v in 0..DB_SCHEMA_VERSION {
            assert!(
                MIGRATIONS.iter().any(|m| m.from == v),
                "迁移链缺少 v{v} → v{} 的步骤：改了库结构就必须补迁移",
                v + 1
            );
        }
        for step in MIGRATIONS {
            assert!(
                step.from < DB_SCHEMA_VERSION,
                "步骤 v{} → v{} 超出了 DB_SCHEMA_VERSION={}：要么把版本号补上，要么删掉这个步骤",
                step.from,
                step.from + 1,
                DB_SCHEMA_VERSION
            );
        }
        let mut froms: Vec<i64> = MIGRATIONS.iter().map(|m| m.from).collect();
        froms.sort();
        froms.dedup();
        assert_eq!(froms.len(), MIGRATIONS.len(), "迁移链里有重复的 from");
    }

    #[test]
    fn fresh_and_migrated_schemas_match() {
        // 全新库直接标记为最新版本、从不走迁移链；升级库靠迁移链补结构。
        // 两条路径必须得到同一套表和列，否则新装用户和升级用户会看到不同的结构。
        // 迁移完成后不允许留下任何废弃表——所以这里没有任何豁免名单。

        let path = std::env::temp_dir().join(format!("boobox-schema-match-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(
                r#"
                CREATE TABLE books (
                    id TEXT PRIMARY KEY,
                    source_id TEXT NOT NULL,
                    url TEXT NOT NULL,
                    name TEXT NOT NULL DEFAULT '',
                    author TEXT NOT NULL DEFAULT '',
                    cover TEXT NOT NULL DEFAULT '',
                    intro TEXT NOT NULL DEFAULT '',
                    kind TEXT NOT NULL DEFAULT '',
                    word_count TEXT NOT NULL DEFAULT '',
                    last_chapter TEXT NOT NULL DEFAULT '',
                    toc_url TEXT NOT NULL DEFAULT '',
                    total_chapters INTEGER NOT NULL DEFAULT 0,
                    current_chapter_idx INTEGER NOT NULL DEFAULT -1,
                    current_chapter_title TEXT NOT NULL DEFAULT '',
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL,
                    UNIQUE(source_id, url)
                );
                CREATE TABLE chapters (
                    book_id TEXT NOT NULL,
                    idx INTEGER NOT NULL,
                    title TEXT NOT NULL,
                    url TEXT NOT NULL,
                    PRIMARY KEY (book_id, idx)
                );
                INSERT INTO books (id, source_id, url, name, created_at, updated_at)
                    VALUES ('b1', 's1', 'https://example.com/book/1', '书', 1, 1);
                INSERT INTO chapters (book_id, idx, title, url) VALUES
                    ('b1', 0, '第1章', 'https://example.com/book/1/0.html');
                "#,
            )
            .unwrap();
        }

        let migrated = Db::open(&path).unwrap();
        assert!(migrated.schema_status().unwrap().migration_pending, "手工构造的旧库应处于待迁移状态");
        migrated.migrate_schema().unwrap();

        let fresh = Db::open_memory().unwrap();
        assert_eq!(fresh.db_version().unwrap(), DB_SCHEMA_VERSION);
        assert_eq!(migrated.db_version().unwrap(), DB_SCHEMA_VERSION);

        let migrated_schema = {
            let conn = migrated.conn.lock().unwrap();
            dump_schema(&conn)
        };
        let fresh_schema = {
            let conn = fresh.conn.lock().unwrap();
            dump_schema(&conn)
        };

        for (table, cols) in &fresh_schema {
            let found = migrated_schema.iter().find(|(t, _)| t == table);
            assert!(
                found.is_some(),
                "新装库有表 {table}，旧库升级后却没有：init() 建了表但迁移链没补，升级用户会缺这张表"
            );
            assert_eq!(&found.unwrap().1, cols, "表 {table} 的列在两条路径上不一致");
        }
        for (table, _) in &migrated_schema {
            assert!(
                fresh_schema.iter().any(|(t, _)| t == table),
                "升级库多出表 {table}，新装库却没有：迁移建了表但 init() 忘了建，或迁移后没删掉废弃结构"
            );
        }

        // 迁移必须真的把目录搬过去。
        assert_eq!(migrated.overview().unwrap().chapters, 1);
        assert_eq!(migrated.get_chapters("b1").unwrap().len(), 1);

        drop(migrated);
        drop(fresh);
        let _ = std::fs::remove_file(&path);
        for suffix in ["-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{}{}", path.to_string_lossy(), suffix));
        }
    }

    #[test]
    fn backup_from_newer_version_is_refused() {
        let db = Db::open_memory().unwrap();
        let path = std::env::temp_dir().join(format!("boobox-newer-backup-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(&format!(
                "PRAGMA user_version = {};
                 CREATE TABLE sources (id TEXT PRIMARY KEY, name TEXT, url TEXT, enabled INTEGER,
                                       rule_json TEXT, report_json TEXT, raw_json TEXT,
                                       created_at INTEGER, updated_at INTEGER, test_ok INTEGER, test_msg TEXT);
                 CREATE TABLE books (id TEXT PRIMARY KEY, source_id TEXT, url TEXT, name TEXT,
                                     created_at INTEGER, updated_at INTEGER);
                 INSERT INTO books (id, source_id, url, name, created_at, updated_at)
                     VALUES ('b9', 's', 'u', '新版导出的书', 1, 1);",
                DB_SCHEMA_VERSION + 1
            ))
            .unwrap();
        }

        // 当前库是最新版，拦不住；必须由备份自身的版本拦住。
        assert_eq!(db.db_version().unwrap(), DB_SCHEMA_VERSION);
        let err = db.import_from(&path).err().expect("高版本备份必须被拒绝");
        assert!(err.contains("更新程序"), "应提示用户更新: {err}");

        // 当前库一个字节都不能变。
        {
            let conn = db.conn.lock().unwrap();
            let rows: i64 = conn.query_row("SELECT COUNT(*) FROM books", [], |r| r.get(0)).unwrap();
            assert_eq!(rows, 0, "被拒绝的导入不得写入任何数据");
        }
        assert!(db.list_books().unwrap().is_empty());

        let _ = std::fs::remove_file(&path);
        for suffix in ["-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{}{}", path.to_string_lossy(), suffix));
        }
    }

    #[test]
    fn change_tracking_counts_only_tables_that_are_backed_up() {
        let db = Db::open_memory().unwrap();
        assert_eq!(db.change_stamp().unwrap().rev, 0, "全新库的 rev 应为 0");

        // 备份包含的三张表：各写一次，rev 各 +1
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO sources (id,name,url,enabled,rule_json,report_json,raw_json,created_at,updated_at)
                 VALUES ('s','源','https://example.com',1,'{}','{}','{}',1,1)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO books (id,source_id,url,name,created_at,updated_at)
                 VALUES ('b','s','https://example.com/b','书',1,1)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO source_positions (book_id,source_id,book_url,chapter_url,chapter_title,page,scroll)
                 VALUES ('b','s','https://example.com/b','https://example.com/c1','第1章',0,0)",
                [],
            )
            .unwrap();
        }
        let after_content = db.change_stamp().unwrap();
        assert_eq!(after_content.rev, 3, "书源 / 书籍 / 阅读位置各算一次变更");
        assert!(after_content.updated_at > 0, "变更时间应被记录");

        // 正文缓存不进备份：下载正文不算「数据有变更」，否则每 5 分钟都会白备份一次
        db.save_cached_content("b", 0, "第1章", "正文").unwrap();
        assert_eq!(db.change_stamp().unwrap().rev, 3, "正文缓存不应算变更");

        // 本机备份记账不算变更，否则「备份 → 记账 → rev 变化 → 再备份」会死循环
        db.update_backup_state(|s| {
            s.last_backup_at = 123;
            s.last_backup_rev = 3;
        })
        .unwrap();
        assert_eq!(db.change_stamp().unwrap().rev, 3, "写本机备份状态不应算数据变更");
        assert_eq!(db.backup_state().unwrap().last_backup_rev, 3);

        // 目录保存会改 books（total_chapters / toc_synced_at），这些列是进备份的，必须算变更
        db.save_chapters(
            "b",
            "https://example.com/toc",
            &[Chapter { idx: 0, title: "第1章".into(), url: "https://example.com/1".into() }],
        )
        .unwrap();
        assert_eq!(db.change_stamp().unwrap().rev, 4, "书籍列变动应算变更");

        // 设置进备份
        let mut settings = db.get_settings();
        settings.shelf_columns = 4;
        db.save_settings(&settings).unwrap();
        assert_eq!(db.change_stamp().unwrap().rev, 5, "设置变动应算变更");
    }

    #[test]
    fn backup_carries_change_log_but_not_local_backup_state() {
        let db = Db::open_memory().unwrap();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO books (id,source_id,url,name,created_at,updated_at)
                 VALUES ('b','s','https://example.com/b','书',1,1)",
                [],
            )
            .unwrap();
        }
        db.update_backup_state(|s| {
            s.last_backup_at = 999;
            s.last_backup_rev = 1;
        })
        .unwrap();

        let path = std::env::temp_dir().join(format!("boobox-change-log-{}.db.gz", std::process::id()));
        let _ = std::fs::remove_file(&path);
        db.export_to(&path).unwrap();
        let bytes = std::fs::read(&path).unwrap();
        let mut decoded = Vec::new();
        GzDecoder::new(&bytes[..]).read_to_end(&mut decoded).unwrap();
        let sqlite_path = std::env::temp_dir().join(format!("boobox-change-log-{}.sqlite", std::process::id()));
        std::fs::write(&sqlite_path, &decoded).unwrap();
        {
            let snap = Connection::open(&sqlite_path).unwrap();
            // 变更戳必须跟着备份走，否则云端无法判断「云端是否比本地新」
            let rev: i64 = snap.query_row("SELECT rev FROM change_log WHERE id = 1", [], |r| r.get(0)).unwrap();
            assert_eq!(rev, 1, "备份里必须带着变更戳");
            // 本机记账不能跟着走：它是每台设备自己的，导过去只会把对方的判断搞乱
            let state_rows: i64 = snap.query_row("SELECT COUNT(*) FROM backup_state", [], |r| r.get(0)).unwrap();
            assert_eq!(state_rows, 0, "本机备份状态不应进备份");
        }
        std::fs::remove_file(&sqlite_path).ok();
        std::fs::remove_file(&path).ok();
    }

    #[test]
    fn migration_moves_backup_times_out_of_settings() {
        let path = std::env::temp_dir().join(format!("boobox-backup-state-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(
                r#"
                CREATE TABLE chapters (
                    book_id TEXT NOT NULL,
                    idx INTEGER NOT NULL,
                    title TEXT NOT NULL,
                    url TEXT NOT NULL,
                    PRIMARY KEY (book_id, idx)
                );
                CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                INSERT INTO settings (key, value) VALUES
                    ('app_settings', '{"lastBackupAt":1700000000000,"lastAutoBackupAt":1700000001000,"shelfColumns":3}');
                "#,
            )
            .unwrap();
        }
        let db = Db::open(&path).unwrap();
        assert!(db.schema_status().unwrap().migration_pending);
        db.migrate_schema().unwrap();

        let state = db.backup_state().unwrap();
        assert_eq!(state.last_backup_at, 1_700_000_000_000, "旧设置里的备份时间应迁到本机状态表");
        assert_eq!(state.last_auto_backup_at, 1_700_000_001_000);
        assert_eq!(state.last_backup_rev, -1, "从未按 rev 备份过，首次检查应判定为有变更");
        // 迁移不许动 settings 本身。这里故意读原始行而不是 get_settings()：
        // 夹具里的 JSON 缺 theme 等必填字段，解析失败会回退默认值，断言会假红。
        {
            let conn = db.conn.lock().unwrap();
            let raw: String = conn
                .query_row("SELECT value FROM settings WHERE key = 'app_settings'", [], |r| r.get(0))
                .unwrap();
            assert!(
                raw.contains("\"lastBackupAt\":1700000000000") && raw.contains("\"shelfColumns\":3"),
                "设置本身不能被迁移改动：{raw}"
            );
        }

        // 迁移只补空值：重复执行不会把已有的记账改回去
        db.update_backup_state(|s| s.last_backup_at = 42).unwrap();
        {
            let conn = db.conn.lock().unwrap();
            let report = |_: i64, _: i64| {};
            migrate_v2_to_v3(&conn, &report).unwrap();
        }
        assert_eq!(db.backup_state().unwrap().last_backup_at, 42, "重复迁移不得覆盖已有记账");

        drop(db);
        let _ = std::fs::remove_file(&path);
        for suffix in ["-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{}{}", path.to_string_lossy(), suffix));
        }
    }

    // ---------- 云端差异与合并 ----------

    fn seed_source(db: &Db, id: &str, name: &str, updated_at: i64) {
        let conn = db.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO sources (id,name,url,enabled,rule_json,report_json,raw_json,created_at,updated_at)
             VALUES (?1,?2,?3,1,'{}','{}','{}',?4,?4)",
            params![id, name, format!("https://example.com/{id}"), updated_at],
        )
        .unwrap();
    }

    /// 夹具里的 `updated_at` 是手写的小数字，而触发器写进 `change_log` 的是真实 `now_ms()`。
    /// 不固定的话，云端快照的变更时间会比所有夹具记录都新，「本地新增」全被误判成「云端删除」。
    fn pin_stamp(db: &Db, updated_at: i64) {
        let conn = db.conn.lock().unwrap();
        conn.execute(
            "UPDATE change_log SET rev = 1, updated_at = ?1 WHERE id = 1",
            params![updated_at],
        )
        .unwrap();
    }

    /// `save_chapters` / `update_progress` 这类调用会把 `books.updated_at` 写成真实时间，
    /// 夹具里要的是手写值，所以调完之后回写一次。
    fn pin_book_updated_at(db: &Db, id: &str, updated_at: i64) {
        let conn = db.conn.lock().unwrap();
        conn.execute(
            "UPDATE books SET updated_at = ?2 WHERE id = ?1",
            params![id, updated_at],
        )
        .unwrap();
    }

    fn seed_book(db: &Db, id: &str, source_id: &str, name: &str, idx: i64, updated_at: i64) {
        let conn = db.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO books (id,source_id,url,name,current_chapter_idx,current_chapter_title,created_at,updated_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?7)",
            params![
                id,
                source_id,
                format!("https://example.com/book/{id}"),
                name,
                idx,
                format!("第{}章", idx + 1),
                updated_at
            ],
        )
        .unwrap();
    }

    fn export_to_temp(db: &Db, tag: &str, stamp_at: i64) -> std::path::PathBuf {
        pin_stamp(db, stamp_at);
        let path = std::env::temp_dir().join(format!(
            "boobox-merge-{tag}-{}.db.gz",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&path);
        db.export_to(&path).unwrap();
        path
    }

    #[test]
    fn cloud_diff_separates_added_updated_deleted_and_local_new() {
        // 云端快照：s1、b1（第 5 章）、b2；本地：s1、b1（第 2 章，旧）、b3（本地新增）
        let cloud = Db::open_memory().unwrap();
        seed_source(&cloud, "s1", "书源一", 1_000);
        seed_book(&cloud, "b1", "s1", "共有的书", 4, 2_000);
        seed_book(&cloud, "b2", "s1", "云端新增的书", 0, 2_000);
        let path = export_to_temp(&cloud, "groups", 2_000);

        let local = Db::open_memory().unwrap();
        seed_source(&local, "s1", "书源一", 1_000);
        seed_book(&local, "b1", "s1", "共有的书", 1, 1_500);
        // 本地新增：updated_at 晚于云端快照的 change_log.updated_at
        seed_book(&local, "b3", "s1", "本地新增的书", 0, 9_000);
        // 云端删除候选：本地有、云端没有，且本地记录比云端快照旧
        seed_book(&local, "b4", "s1", "云端已删的书", 0, 1_000);

        let diff = local.diff_backup(&path).unwrap();
        assert_eq!(diff.books_added.len(), 1, "云端新增应进 added");
        assert_eq!(diff.books_added[0].id, "b2");
        assert_eq!(diff.books_updated.len(), 1, "云端进度更新应进 updated");
        assert_eq!(diff.books_updated[0].id, "b1");
        assert!(diff.books_updated[0].remote.contains("第 5 章"));
        assert!(diff.books_updated[0].local.contains("第 2 章"));
        assert_eq!(diff.books_deleted.len(), 1, "云端已删且本地较旧才进 deleted");
        assert_eq!(diff.books_deleted[0].id, "b4");
        let kept: Vec<&str> = diff.books_kept.iter().map(|i| i.id.as_str()).collect();
        assert_eq!(kept, vec!["b3"], "本地新增必须进 kept，绝不能进删除清单");
        assert!(diff.sources_added.is_empty() && diff.sources_deleted.is_empty());
        assert!(diff.has_changes());

        std::fs::remove_file(&path).ok();
    }

    #[test]
    fn sync_applies_every_group_and_never_touches_catalog_or_cache() {
        let cloud = Db::open_memory().unwrap();
        seed_source(&cloud, "s1", "书源一", 1_000);
        seed_book(&cloud, "b1", "s1", "共有的书", 4, 2_000);
        seed_book(&cloud, "b2", "s1", "云端新增的书", 0, 2_000);
        let path = export_to_temp(&cloud, "apply", 2_000);

        let local = Db::open_memory().unwrap();
        seed_source(&local, "s1", "书源一", 1_000);
        seed_book(&local, "b1", "s1", "共有的书", 1, 1_500);
        seed_book(&local, "b4", "s1", "云端已删的书", 0, 1_000);
        // 本地目录与正文缓存：同步后必须原样保留
        local
            .save_chapters(
                "b1",
                "https://example.com/toc",
                &[Chapter {
                    idx: 0,
                    title: "第1章".into(),
                    url: "https://example.com/1".into(),
                }],
            )
            .unwrap();
        local.save_cached_content("b1", 0, "第1章", "正文").unwrap();
        // 上面两步把 books.updated_at 写成了真实时间；夹具要的是「本地比云端旧」。
        pin_book_updated_at(&local, "b1", 1_500);

        let report = local.merge_backup(&path).unwrap();
        assert_eq!(report.books_added, 1);
        assert_eq!(report.books_updated, 1);
        assert_eq!(report.books_deleted, 1, "云端删了就跟着删，不问用户");
        assert!(local.get_book("b4").unwrap().is_none());
        assert_eq!(
            local.get_book("b1").unwrap().unwrap().current_chapter_idx,
            4,
            "进度变了就跟着变"
        );
        assert!(local.get_book("b2").unwrap().is_some());

        // 目录与正文缓存一个字节都不能动
        assert_eq!(local.get_chapters("b1").unwrap().len(), 1, "目录不得被云端覆盖清空");
        assert!(
            local.get_cached_content("b1", 0).unwrap().is_some(),
            "正文缓存不得被清空"
        );

        std::fs::remove_file(&path).ok();
    }

    #[test]
    fn sync_deletes_books_and_sources_the_cloud_removed() {
        let cloud = Db::open_memory().unwrap();
        seed_source(&cloud, "s1", "书源一", 1_000);
        let path = export_to_temp(&cloud, "delete", 1_000);

        let local = Db::open_memory().unwrap();
        seed_source(&local, "s1", "书源一", 1_000);
        seed_source(&local, "s2", "云端已删的书源", 1_000);
        seed_book(&local, "b1", "s1", "书", 0, 1_000);
        seed_book(&local, "b2", "s2", "挂在待删书源上的书", 0, 1_000);

        let report = local.merge_backup(&path).unwrap();
        assert_eq!(report.books_deleted, 2, "云端删了就跟着删");
        assert!(local.get_book("b1").unwrap().is_none());
        assert_eq!(report.sources_deleted, 1);
        assert_eq!(report.sources_deleted_names, vec!["云端已删的书源"]);
        assert!(local.get_source("s2").unwrap().is_none());
        assert!(
            report.orphaned_books.is_empty(),
            "书已经先删了，书源不会留下孤儿书"
        );

        std::fs::remove_file(&path).ok();
    }

    #[test]
    fn sync_deletes_a_source_even_when_books_still_use_it() {
        // 用户在另一台设备上删了书源：本地必须跟着删，绝不能替他拦下来，
        // 否则他永远也删不掉这个书源。删完把失去书源的书名报出来。
        let cloud = Db::open_memory().unwrap();
        seed_source(&cloud, "s1", "书源一", 1_000);
        let path = export_to_temp(&cloud, "orphan", 1_000);

        let local = Db::open_memory().unwrap();
        seed_source(&local, "s1", "书源一", 1_000);
        seed_source(&local, "s2", "云端已删的书源", 1_000);
        // 这本书本地比云端新，属于「本地自己产生的」，书留着不动
        seed_book(&local, "b2", "s2", "留在本地的书", 0, 9_000);

        let report = local.merge_backup(&path).unwrap();
        assert_eq!(report.sources_deleted, 1, "仍有书在用也照删");
        assert!(local.get_source("s2").unwrap().is_none());
        assert!(local.get_book("b2").unwrap().is_some(), "书源没了，书不替用户删");
        assert_eq!(report.orphaned_books.len(), 1, "必须报出哪些书失去了书源");
        assert!(report.orphaned_books[0].contains("留在本地的书"));

        std::fs::remove_file(&path).ok();
    }

    #[test]
    fn local_records_newer_than_last_upload_are_never_treated_as_cloud_deletions() {
        // 云端快照比本机上次上传还旧：之后本地新增的书绝不能被当成「云端删除」。
        let cloud = Db::open_memory().unwrap();
        seed_source(&cloud, "s1", "书源一", 1_000);
        let path = export_to_temp(&cloud, "threshold", 1_000);

        let local = Db::open_memory().unwrap();
        seed_source(&local, "s1", "书源一", 1_000);
        // updated_at 比云端快照旧，但比本机上次上传时间新
        seed_book(&local, "b1", "s1", "上传后新增的书", 0, 6_000);
        local
            .update_backup_state(|s| s.last_cloud_backup_at = 5_000)
            .unwrap();

        let diff = local.diff_backup(&path).unwrap();
        assert!(
            diff.books_deleted.is_empty(),
            "本机上传之后新增的记录不能进删除清单：{:?}",
            diff.books_deleted
        );
        assert_eq!(diff.books_kept.len(), 1);
        assert!(!diff.has_changes());

        let report = local.merge_backup(&path).unwrap();
        assert_eq!(report.books_deleted, 0, "同步也绝不能删掉本机刚加的书");
        assert!(local.get_book("b1").unwrap().is_some());

        std::fs::remove_file(&path).ok();
    }

    #[test]
    fn sync_skips_a_book_whose_source_is_missing_instead_of_inventing_one() {
        // 云端备份里的书指向一个备份里根本不存在的书源：不替用户凭空补书源。
        let cloud = Db::open_memory().unwrap();
        seed_book(&cloud, "b9", "s9", "云端新书", 0, 2_000);
        let path = export_to_temp(&cloud, "forced", 2_000);

        let local = Db::open_memory().unwrap();
        let report = local.merge_backup(&path).unwrap();
        assert_eq!(report.books_added, 0);
        assert_eq!(report.books_skipped.len(), 1, "缺书源的书必须跳过并说明原因");
        assert!(local.get_source("s9").unwrap().is_none(), "绝不能凭空造书源");
        assert!(local.get_book("b9").unwrap().is_none());

        std::fs::remove_file(&path).ok();
    }

    #[test]
    fn sync_leaves_settings_and_local_backup_state_untouched() {
        let cloud = Db::open_memory().unwrap();
        seed_source(&cloud, "s1", "书源一", 1_000);
        let mut cloud_settings = cloud.get_settings();
        cloud_settings.shelf_columns = 6;
        cloud.save_settings(&cloud_settings).unwrap();
        let path = export_to_temp(&cloud, "settings", 1_000);

        let local = Db::open_memory().unwrap();
        let mut local_settings = local.get_settings();
        local_settings.shelf_columns = 2;
        local.save_settings(&local_settings).unwrap();
        local
            .update_backup_state(|s| {
                s.last_backup_at = 777;
                s.last_backup_rev = 3;
            })
            .unwrap();

        local.merge_backup(&path).unwrap();
        assert_eq!(
            local.get_settings().shelf_columns,
            2,
            "同步绝不能覆盖本机设置"
        );
        assert_eq!(local.backup_state().unwrap().last_backup_at, 777);

        std::fs::remove_file(&path).ok();
    }

    #[test]
    fn merging_a_newer_cloud_backup_bumps_rev_so_snapshots_must_be_retaken() {
        // 「先拉后推」的落脚点：合并会写库并顶高 rev。
        // 推送路径若在拉取之前就取好了变更戳和快照，上传的仍是拉取前的旧库，
        // 云端那份更新的数据就白拉了——所以拉完必须重取。
        let cloud = Db::open_memory().unwrap();
        seed_source(&cloud, "s1", "书源一", 1_000);
        seed_book(&cloud, "b_cloud", "s1", "云端新增的书", 0, 2_000);
        let path = export_to_temp(&cloud, "retake", 2_000);

        let local = Db::open_memory().unwrap();
        seed_source(&local, "s1", "书源一", 1_000);
        // 本地自己的书比云端快照新：属于「本地新增」，合并必须留着。
        seed_book(&local, "b_local", "s1", "本地自己的书", 0, 3_000);

        let before = local.change_stamp().unwrap();
        let report = local.merge_backup(&path).unwrap();
        assert_eq!(report.books_added, 1);
        assert_eq!(report.books_deleted, 0, "本地较新的书不能被当成云端删除");

        let after = local.change_stamp().unwrap();
        assert!(
            after.rev > before.rev,
            "合并必须推进 rev，否则推送路径不会重新出快照"
        );
        assert!(after.updated_at >= before.updated_at);

        // 基于合并后的库再导出，才同时带着两边的书。
        let merged = export_to_temp(&local, "retake-merged", after.updated_at);
        let probe = Db::open_memory().unwrap();
        probe.merge_backup(&merged).unwrap();
        assert!(probe.get_book("b_cloud").unwrap().is_some(), "合并后的快照必须带上云端的书");
        assert!(probe.get_book("b_local").unwrap().is_some(), "合并后的快照必须保留本地的书");

        std::fs::remove_file(&path).ok();
        std::fs::remove_file(&merged).ok();
    }

    #[test]
    fn diff_reads_legacy_backups_without_change_log() {
        // v3 之前导出的备份没有 change_log：仍然要能比对，只是无法判断云端时间。
        let cloud = Db::open_memory().unwrap();
        seed_source(&cloud, "s1", "书源一", 1_000);
        seed_book(&cloud, "b1", "s1", "书", 0, 1_000);
        let path = export_to_temp(&cloud, "legacy", 1_000);
        {
            let bytes = std::fs::read(&path).unwrap();
            let mut decoded = Vec::new();
            GzDecoder::new(&bytes[..]).read_to_end(&mut decoded).unwrap();
            let raw = std::env::temp_dir().join(format!(
                "boobox-merge-legacy-raw-{}.sqlite",
                std::process::id()
            ));
            std::fs::write(&raw, &decoded).unwrap();
            let conn = Connection::open(&raw).unwrap();
            conn.execute_batch("DROP TABLE change_log; DROP TABLE sync_tombstones;").unwrap();
            drop(conn);
            let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
            encoder.write_all(&std::fs::read(&raw).unwrap()).unwrap();
            std::fs::write(&path, encoder.finish().unwrap()).unwrap();
            std::fs::remove_file(&raw).ok();
        }

        assert!(read_backup_stamp(&path).unwrap().is_none());
        let local = Db::open_memory().unwrap();
        seed_source(&local, "s1", "书源一", 1_000);
        let diff = local.diff_backup(&path).unwrap();
        assert!(diff.cloud_stamp.is_none());
        assert_eq!(diff.books_added.len(), 1, "没有变更戳也要能比对出新增");

        std::fs::remove_file(&path).ok();
    }

    #[test]
    fn residual_legacy_table_is_dropped_without_overwriting_newer_catalogs() {
        // v4 库里还留着 chapters（v1→v2 当时保留了旧表）。v4→v5 必须删掉它，
        // 但**只能补灌 chapter_lists 里缺失的书**——已有的新目录是用户迁移后刷新出来的，
        // 用旧表覆盖等于把用户刚更新的目录回退掉。
        let path = std::env::temp_dir().join(format!("boobox-residual-legacy-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(&format!(
                "PRAGMA user_version = 4;
                 CREATE TABLE chapters (
                     book_id TEXT NOT NULL,
                     idx INTEGER NOT NULL,
                     title TEXT NOT NULL,
                     url TEXT NOT NULL,
                     PRIMARY KEY (book_id, idx)
                 );
                 INSERT INTO chapters (book_id, idx, title, url) VALUES
                     ('b_new', 0, '旧表里的第1章', 'https://example.com/old/0.html'),
                     ('b_only_old', 0, '只有旧表有', 'https://example.com/only/0.html');",
            ))
            .unwrap();
        }
        let db = Db::open(&path).unwrap();
        {
            let conn = db.conn.lock().unwrap();
            // get_chapters 要求 books 里有对应行，否则直接返回空目录。
            for id in ["b_new", "b_only_old"] {
                conn.execute(
                    "INSERT INTO books (id,source_id,url,name,created_at,updated_at) VALUES (?1,'s',?1,'书',1,1)",
                    params![id],
                )
                .unwrap();
            }
            // b_new 在 chapter_lists 里已有**更新过**的目录，v4→v5 不许覆盖它。
            let newer = encode_chapter_list(&[Chapter {
                idx: 0,
                title: "刷新后的第1章".into(),
                url: "https://example.com/new/0.html".into(),
            }])
            .unwrap();
            conn.execute(
                "INSERT INTO chapter_lists (book_id, chapter_count, data) VALUES ('b_new', 1, ?1)",
                params![newer],
            )
            .unwrap();
        }

        let status = db.schema_status().unwrap();
        assert!(status.migration_pending);
        assert_eq!(status.db_version, 4);
        assert_eq!(status.pending_steps.len(), (DB_SCHEMA_VERSION - 4) as usize, "v4 之后每一步都要执行");

        let report = db.migrate_schema().unwrap();
        assert_eq!(report.steps.len(), (DB_SCHEMA_VERSION - 4) as usize);
        assert_eq!(report.from_version, 4);
        assert_eq!(report.to_version, DB_SCHEMA_VERSION);

        // 旧表必须消失。
        {
            let conn = db.conn.lock().unwrap();
            let has_legacy: bool = conn
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='chapters')",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert!(!has_legacy, "v4→v5 必须删除残留的 chapters 表");
        }

        // 已有目录不能被旧表覆盖。
        let kept = db.get_chapters("b_new").unwrap();
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].title, "刷新后的第1章", "已有目录被旧表覆盖了");
        assert_eq!(kept[0].url, "https://example.com/new/0.html");

        // 旧表独有的书必须补灌进来，不能随删表一起丢。
        let rescued = db.get_chapters("b_only_old").unwrap();
        assert_eq!(rescued.len(), 1);
        assert_eq!(rescued[0].url, "https://example.com/only/0.html");

        // 重复执行是空操作。
        assert!(db.migrate_schema().unwrap().steps.is_empty());

        drop(db);
        let _ = std::fs::remove_file(&path);
        for suffix in ["-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{}{}", path.to_string_lossy(), suffix));
        }
    }

    #[test]
    fn stale_cloud_snapshot_cannot_resurrect_local_deleted_book() {
        let cloud = Db::open_memory().unwrap();
        seed_source(&cloud, "s1", "书源一", 1_000);
        seed_book(&cloud, "b1", "s1", "昨晚删掉的书", 4, 2_000);
        let stale = export_to_temp(&cloud, "tombstone-stale", 2_000);

        let local = Db::open_memory().unwrap();
        seed_source(&local, "s1", "书源一", 1_000);
        seed_book(&local, "b1", "s1", "昨晚删掉的书", 4, 2_000);
        local.delete_book("b1").unwrap();
        assert!(local.get_book("b1").unwrap().is_none());

        let diff = local.diff_backup(&stale).unwrap();
        assert!(diff.books_added.is_empty(), "本机删除晚于旧快照，不能算云端新增");
        assert!(!diff.has_changes(), "纯旧快照回声不应提示云端较新");
        let report = local.merge_backup(&stale).unwrap();
        assert_eq!(report.books_added + report.books_updated + report.books_deleted, 0);
        assert_eq!(report.sources_added + report.sources_updated + report.sources_deleted, 0);
        assert!(local.get_book("b1").unwrap().is_none(), "旧快照不能把书带回来");

        // 新快照带着墓碑。传到另一库后，它也不会被同一份旧快照复活。
        let exported = export_to_temp(&local, "tombstone-own", 3_000);
        let peer = Db::open_memory().unwrap();
        seed_source(&peer, "s1", "书源一", 1_000);
        let report = peer.merge_backup(&exported).unwrap();
        assert_eq!(report.books_added + report.books_updated + report.books_deleted, 0);
        assert_eq!(report.sources_added + report.sources_updated + report.sources_deleted, 0);
        assert!(peer.get_book("b1").unwrap().is_none());
        assert!(load_tombstones(&peer.conn.lock().unwrap(), "main").unwrap().contains_key(&tombstone_key("book", "b1")));
        let again = peer.merge_backup(&exported).unwrap();
        assert_eq!(again.books_deleted, 0, "重复合并带墓碑的快照必须幂等");
        let old = peer.merge_backup(&stale).unwrap();
        assert_eq!(old.books_added, 0, "另一设备收到墓碑后，旧快照同样不能复活书");
        assert!(peer.get_book("b1").unwrap().is_none());

        // 整库恢复保留新快照的墓碑；显式恢复到删除前的旧备份则清掉墓碑并找回书。
        let restored = Db::open_memory().unwrap();
        restored.import_from(&exported).unwrap();
        assert!(restored.get_book("b1").unwrap().is_none());
        assert!(load_tombstones(&restored.conn.lock().unwrap(), "main").unwrap().contains_key(&tombstone_key("book", "b1")));
        restored.import_from(&stale).unwrap();
        assert!(restored.get_book("b1").unwrap().is_some());
        assert!(load_tombstones(&restored.conn.lock().unwrap(), "main").unwrap().is_empty());

        std::fs::remove_file(&stale).ok();
        std::fs::remove_file(&exported).ok();
    }

    #[test]
    fn remote_tombstone_deletes_once_and_newer_local_update_beats_it() {
        let cloud = Db::open_memory().unwrap();
        seed_source(&cloud, "s1", "书源一", 1_000);
        seed_book(&cloud, "b1", "s1", "会被云端删掉的书", 4, 2_000);
        let before_delete = export_to_temp(&cloud, "tombstone-before-delete", 2_000);
        cloud.delete_book("b1").unwrap();
        let with_tombstone = export_to_temp(&cloud, "tombstone-remote-delete", 3_000);

        let local = Db::open_memory().unwrap();
        seed_source(&local, "s1", "书源一", 1_000);
        seed_book(&local, "b1", "s1", "会被云端删掉的书", 2, 2_000);
        let report = local.merge_backup(&with_tombstone).unwrap();
        assert_eq!(report.books_deleted, 1);
        assert_eq!(report.books_deleted_names, vec!["会被云端删掉的书"]);
        assert!(local.get_book("b1").unwrap().is_none());
        let again = local.merge_backup(&with_tombstone).unwrap();
        assert_eq!(again.books_deleted, 0, "同一墓碑合并第二次不能再报告删除");
        let stale = local.merge_backup(&before_delete).unwrap();
        assert_eq!(stale.books_added, 0);
        assert!(local.get_book("b1").unwrap().is_none());

        // 删除先发生、云端后来却有更新的记录：较新的更新胜出，旧墓碑被清除。
        let winner = Db::open_memory().unwrap();
        seed_source(&winner, "s1", "书源一", 1_000);
        seed_book(&winner, "b1", "s1", "会被云端删掉的书", 4, 2_000);
        winner.delete_book("b1").unwrap();
        {
            let conn = winner.conn.lock().unwrap();
            conn.execute("UPDATE sync_tombstones SET deleted_at = 1500 WHERE entity = 'book' AND id = 'b1'", []).unwrap();
        }
        let diff = winner.diff_backup(&before_delete).unwrap();
        assert_eq!(diff.books_added.len(), 1, "云端记录更新时间晚于本机删除，应允许恢复");
        let report = winner.merge_backup(&before_delete).unwrap();
        assert_eq!(report.books_added, 1);
        assert!(winner.get_book("b1").unwrap().is_some());
        assert!(!load_tombstones(&winner.conn.lock().unwrap(), "main").unwrap().contains_key(&tombstone_key("book", "b1")));

        // 反向冲突：远端墓碑较旧，本机记录在删除之后又更新过，更新胜出且过时墓碑不再保留。
        let tomb_cloud = Db::open_memory().unwrap();
        seed_source(&tomb_cloud, "s1", "书源一", 1_000);
        seed_book(&tomb_cloud, "b1", "s1", "已被较新更新保住的书", 4, 2_000);
        tomb_cloud.delete_book("b1").unwrap();
        {
            let conn = tomb_cloud.conn.lock().unwrap();
            conn.execute("UPDATE sync_tombstones SET deleted_at = 1500 WHERE entity = 'book' AND id = 'b1'", []).unwrap();
        }
        let old_tombstone = export_to_temp(&tomb_cloud, "tombstone-old-loses", 2_500);
        let survivor = Db::open_memory().unwrap();
        seed_source(&survivor, "s1", "书源一", 1_000);
        seed_book(&survivor, "b1", "s1", "已被较新更新保住的书", 5, 3_000);
        let report = survivor.merge_backup(&old_tombstone).unwrap();
        assert_eq!(report.books_deleted, 0, "较旧远端墓碑不能删除本机较新的更新");
        assert!(survivor.get_book("b1").unwrap().is_some());
        assert!(!load_tombstones(&survivor.conn.lock().unwrap(), "main").unwrap().contains_key(&tombstone_key("book", "b1")));
        std::fs::remove_file(&old_tombstone).ok();

        std::fs::remove_file(&before_delete).ok();
        std::fs::remove_file(&with_tombstone).ok();
    }

    #[test]
    fn explicit_readd_clears_tombstone_and_source_deletion_is_protected() {
        let db = Db::open_memory().unwrap();
        seed_source(&db, "s1", "书源一", 1_000);
        let input = AddBookInput {
            source_id: "s1".into(),
            book_url: "https://example.com/book/readd".into(),
            name: "重新加入的书".into(),
            author: String::new(),
            cover: String::new(),
            intro: String::new(),
            kind: String::new(),
            word_count: String::new(),
            last_chapter: String::new(),
        };
        let book = db.add_book(&input).unwrap();
        db.delete_book(&book.id).unwrap();
        assert!(load_tombstones(&db.conn.lock().unwrap(), "main").unwrap().contains_key(&tombstone_key("book", &book.id)));
        let book = db.add_book(&input).unwrap();
        assert!(db.get_book(&book.id).unwrap().is_some());
        assert!(!load_tombstones(&db.conn.lock().unwrap(), "main").unwrap().contains_key(&tombstone_key("book", &book.id)));

        let cloud = Db::open_memory().unwrap();
        seed_source(&cloud, "s1", "书源一", 1_000);
        let stale = export_to_temp(&cloud, "tombstone-source-only", 1_000);
        let source_db = Db::open_memory().unwrap();
        seed_source(&source_db, "s1", "书源一", 1_000);
        source_db.delete_source("s1").unwrap();
        assert!(load_tombstones(&source_db.conn.lock().unwrap(), "main").unwrap().contains_key(&tombstone_key("source", "s1")));
        let report = source_db.merge_backup(&stale).unwrap();
        assert_eq!(report.sources_added, 0, "本机删除的书源也不能被旧快照带回来");
        assert!(source_db.get_source("s1").unwrap().is_none());
        std::fs::remove_file(&stale).ok();
    }

    #[test]
    fn export_returns_stamp_from_the_snapshot_before_later_local_writes() {
        let db = Db::open_memory().unwrap();
        seed_source(&db, "s1", "书源一", 1_000);
        pin_stamp(&db, 123_456);
        let before = db.change_stamp().unwrap();
        let path = std::env::temp_dir().join(format!("boobox-export-stamp-{}.db.gz", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let returned = db.export_to(&path).unwrap();
        assert_eq!(returned.rev, before.rev);
        assert_eq!(returned.updated_at, before.updated_at);
        assert_eq!(read_backup_stamp(&path).unwrap().unwrap().updated_at, returned.updated_at);

        // 上传期间又发生写入：不能把后来的库戳记成已上传快照的戳。
        seed_source(&db, "s2", "后来保存的书源", 99_000);
        assert_ne!(db.change_stamp().unwrap().updated_at, returned.updated_at);
        assert_eq!(read_backup_stamp(&path).unwrap().unwrap().updated_at, returned.updated_at);
        let _ = std::fs::remove_file(&path);
    }
}
