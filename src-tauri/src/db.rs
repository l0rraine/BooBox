pub mod legado_backup;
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
/// 1 = 补齐 `books` 历史缺失列；2 = 章节目录压缩存放在 `chapter_lists`。
/// 库版本高于本程序时**不拒绝启动**：只打开不改动，禁用备份导入，界面提示用户更新。
pub const DB_SCHEMA_VERSION: i64 = 2;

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
/// 必须幂等、必须在调用方给的事务里执行、**不得删除旧表**。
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
];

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

/// v1 → v2：新建 `chapter_lists`，把 `chapters` 里的目录逐本压缩灌进去。
/// **保留 `chapters` 表不删**——回退到旧版程序时它还要靠它读目录。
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
    Ok(())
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
            "#,
        )
        .map_err(|e| format!("初始化数据库表失败: {}", e))?;
        ensure_columns(&conn)?;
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
        let report_json = serde_json::to_string(report).map_err(|e| e.to_string())?;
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
                login_url: None,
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
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        conn.execute("DELETE FROM sources WHERE id = ?1", params![id])
            .map_err(|e| e.to_string())?;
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
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        conn.execute("DELETE FROM chapter_lists WHERE book_id = ?1", params![book_id])
            .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM chapter_cache WHERE book_id = ?1", params![book_id])
            .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM cache_jobs WHERE book_id = ?1", params![book_id])
            .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM books WHERE id = ?1", params![book_id])
            .map_err(|e| e.to_string())?;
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
    pub fn export_to(&self, path: &Path) -> Result<(), String> {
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
        {
            let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
            let p = snapshot.to_string_lossy().replace('\'', "''");
            conn.execute_batch(&format!("VACUUM INTO '{}'", p))
                .map_err(|e| format!("导出备份失败: {}", e))?;
        }
        {
            let snap = Connection::open(&snapshot).map_err(|e| format!("整理备份失败: {e}"))?;
            snap.execute_batch(
                "DELETE FROM chapter_lists;
                 DELETE FROM chapter_cache;
                 DELETE FROM cache_jobs;
                 VACUUM;",
            )
            .map_err(|e| format!("整理备份失败: {e}"))?;
        }
        let mut src = std::fs::File::open(&snapshot).map_err(|e| format!("读取备份失败: {e}"))?;
        let target = std::fs::File::create(path).map_err(|e| format!("写入备份失败: {e}"))?;
        let mut encoder = GzEncoder::new(target, Compression::default());
        std::io::copy(&mut src, &mut encoder).map_err(|e| format!("压缩备份失败: {e}"))?;
        encoder.finish().map_err(|e| format!("写入备份失败: {e}"))?;
        Ok(())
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
            let script = format!(
                r#"
                DELETE FROM chapter_lists;
                DELETE FROM chapter_cache;
                DELETE FROM cache_jobs;
                DELETE FROM source_positions;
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
            tx.commit().map_err(|e| e.to_string())?;
            Ok(())
        })();
        let _ = conn.execute_batch("DETACH DATABASE bak");
        result
    }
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
        assert_eq!(status.pending_steps.len(), 2, "跳版本要能看到全部待执行步骤");
        assert_eq!(db.overview().unwrap().chapters, 0, "迁移前新表应为空");

        let report = db.migrate_schema().unwrap();
        assert_eq!(report.steps.len(), 2, "v0 → v1 → v2 必须逐步执行");
        assert_eq!(report.from_version, 0);
        assert_eq!(report.to_version, DB_SCHEMA_VERSION);
        assert_eq!(db.overview().unwrap().chapters, 3);
        assert!(!db.schema_status().unwrap().migration_pending);
        assert_eq!(db.db_version().unwrap(), DB_SCHEMA_VERSION);

        // 旧表必须保留：回退到旧版程序时它还要靠 chapters 读目录。
        let has_legacy = {
            let conn = db.conn.lock().unwrap();
            conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='chapters')",
                [],
                |r| r.get::<_, bool>(0),
            )
            .unwrap()
        };
        assert!(has_legacy, "迁移后不应删除 chapters 表");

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
            login_url: None,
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
            login_url: None,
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
            login_url: None,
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
        const LEGACY_TABLES: &[&str] = &["chapters"];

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
            if fresh_schema.iter().any(|(t, _)| t == table) {
                continue;
            }
            assert!(
                LEGACY_TABLES.contains(&table.as_str()),
                "升级库多出表 {table}，新装库却没有：迁移建了表但 init() 忘了建，新装用户会缺这张表"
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

}
