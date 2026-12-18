use crate::models::*;
use rusqlite::{params, Connection, OptionalExtension, Row};
use std::path::Path;
use std::sync::{Arc, Mutex};

#[derive(Clone)]
pub struct Db {
    conn: Arc<Mutex<Connection>>,
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

impl Db {
    pub fn open(path: &Path) -> Result<Self, String> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("创建数据目录失败: {}", e))?;
        }
        let conn = Connection::open(path).map_err(|e| format!("打开数据库失败: {}", e))?;
        let db = Self {
            conn: Arc::new(Mutex::new(conn)),
        };
        db.init()?;
        Ok(db)
    }

    #[cfg(test)]
    pub fn open_memory() -> Result<Self, String> {
        let conn = Connection::open_in_memory().map_err(|e| format!("打开内存数据库失败: {}", e))?;
        let db = Self {
            conn: Arc::new(Mutex::new(conn)),
        };
        db.init()?;
        Ok(db)
    }

    fn init(&self) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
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
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                UNIQUE(source_id, url)
            );
            CREATE TABLE IF NOT EXISTS chapters (
                book_id TEXT NOT NULL,
                idx INTEGER NOT NULL,
                title TEXT NOT NULL,
                url TEXT NOT NULL,
                PRIMARY KEY (book_id, idx)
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
            "#,
        )
        .map_err(|e| format!("初始化数据库表失败: {}", e))?;
        Ok(())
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
                 raw_json=excluded.raw_json, updated_at=excluded.updated_at"#,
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
        Ok(SourceRecord {
            id: row.get(0)?,
            name: row.get(1)?,
            url: row.get(2)?,
            enabled: enabled != 0,
            rule: serde_json::from_str(&rule_json).unwrap_or_else(|_| BookSource {
                format: "book-box/v1".into(),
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
                front_guard: None,
                login_url: None,
                cookies: Vec::new(),
            }),
            report: serde_json::from_str(&report_json).unwrap_or_default(),
            raw: serde_json::from_str(&raw_json).unwrap_or(serde_json::Value::Null),
            test_ok: test_ok.map(|v| v != 0),
            test_msg: row.get(9)?,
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

    // ---------- 书籍 ----------
    const BOOK_SELECT: &'static str = r#"
        SELECT b.id, b.source_id, COALESCE(s.name, ''), b.url, b.name, b.author, b.cover, b.intro,
               b.kind, b.word_count, b.last_chapter, b.toc_url, b.total_chapters,
               b.current_chapter_idx, b.current_chapter_title,
               CASE WHEN b.total_chapters > 0 THEN
                   CASE WHEN b.current_chapter_idx < 0 THEN b.total_chapters
                        ELSE MAX(b.total_chapters - (b.current_chapter_idx + 1), 0) END
               ELSE 0 END AS unread,
               b.created_at, b.updated_at
        FROM books b LEFT JOIN sources s ON s.id = b.source_id
    "#;

    fn row_to_book(row: &Row<'_>) -> rusqlite::Result<Book> {
        Ok(Book {
            id: row.get(0)?,
            source_id: row.get(1)?,
            source_name: row.get(2)?,
            url: row.get(3)?,
            name: row.get(4)?,
            author: row.get(5)?,
            cover: row.get(6)?,
            intro: row.get(7)?,
            kind: row.get(8)?,
            word_count: row.get(9)?,
            last_chapter: row.get(10)?,
            toc_url: row.get(11)?,
            total_chapters: row.get(12)?,
            current_chapter_idx: row.get(13)?,
            current_chapter_title: row.get(14)?,
            unread: row.get(15)?,
            created_at: row.get(16)?,
            updated_at: row.get(17)?,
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
            "{} ORDER BY CASE WHEN b.current_chapter_idx >= 0 THEN 0 ELSE 1 END, b.updated_at DESC",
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

    pub fn save_chapters(&self, book_id: &str, toc_url: &str, chapters: &[Chapter]) -> Result<(), String> {
        let mut conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM chapters WHERE book_id = ?1", params![book_id])
            .map_err(|e| e.to_string())?;
        // 目录可能发生重排，清空该书正文缓存，避免章节序号与缓存错位
        tx.execute("DELETE FROM chapter_cache WHERE book_id = ?1", params![book_id])
            .map_err(|e| e.to_string())?;
        {
            let mut stmt = tx
                .prepare("INSERT INTO chapters (book_id, idx, title, url) VALUES (?1, ?2, ?3, ?4)")
                .map_err(|e| e.to_string())?;
            for ch in chapters {
                stmt.execute(params![book_id, ch.idx, ch.title, ch.url])
                    .map_err(|e| format!("保存章节失败: {}", e))?;
            }
        }
        tx.execute(
            "UPDATE books SET toc_url = CASE WHEN ?2 <> '' THEN ?2 ELSE toc_url END, total_chapters = ?3, updated_at = ?4 WHERE id = ?1",
            params![book_id, toc_url, chapters.len() as i64, now_ms()],
        )
        .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn get_chapters(&self, book_id: &str) -> Result<Vec<Chapter>, String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        let mut stmt = conn
            .prepare("SELECT idx, title, url FROM chapters WHERE book_id = ?1 ORDER BY idx ASC")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![book_id], |row| {
                Ok(Chapter {
                    idx: row.get(0)?,
                    title: row.get(1)?,
                    url: row.get(2)?,
                })
            })
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| e.to_string())?);
        }
        Ok(out)
    }

    pub fn get_chapter(&self, book_id: &str, idx: i64) -> Result<Option<Chapter>, String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        conn.query_row(
            "SELECT idx, title, url FROM chapters WHERE book_id = ?1 AND idx = ?2",
            params![book_id, idx],
            |row| {
                Ok(Chapter {
                    idx: row.get(0)?,
                    title: row.get(1)?,
                    url: row.get(2)?,
                })
            },
        )
        .optional()
        .map_err(|e| e.to_string())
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

    pub fn update_progress(&self, book_id: &str, idx: i64, title: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        conn.execute(
            "UPDATE books SET current_chapter_idx = ?2, current_chapter_title = ?3, updated_at = ?4 WHERE id = ?1",
            params![book_id, idx, title, now_ms()],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn delete_book(&self, book_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        conn.execute("DELETE FROM chapters WHERE book_id = ?1", params![book_id])
            .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM chapter_cache WHERE book_id = ?1", params![book_id])
            .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM books WHERE id = ?1", params![book_id])
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    // ---------- 设置 ----------
    pub fn get_settings(&self) -> AppSettings {
        let Ok(conn) = self.conn.lock() else {
            return AppSettings::default();
        };
        let raw: Option<String> = conn
            .query_row("SELECT value FROM settings WHERE key = 'app_settings'", [], |r| r.get(0))
            .optional()
            .unwrap_or(None);
        raw.and_then(|s| serde_json::from_str::<AppSettings>(&s).ok())
            .unwrap_or_default()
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
        Ok(())
    }

    pub fn overview(&self) -> Result<AppOverview, String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败".to_string())?;
        let count = |sql: &str| -> i64 { conn.query_row(sql, [], |r| r.get(0)).unwrap_or(0) };
        Ok(AppOverview {
            books: count("SELECT COUNT(*) FROM books"),
            sources: count("SELECT COUNT(*) FROM sources"),
            chapters: count("SELECT COUNT(*) FROM chapters"),
            cached_chapters: count("SELECT COUNT(*) FROM chapter_cache"),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn book_unread_computation() {
        let db = Db::open_memory().unwrap();
        let src = BookSource {
            format: "book-box/v1".into(),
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
            front_guard: None,
            login_url: None,
            cookies: Vec::new(),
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
        db.update_progress(&book.id, 997, "第998章").unwrap();
        let book = db.get_book(&book.id).unwrap().unwrap();
        assert_eq!(book.unread, 2);
        db.update_progress(&book.id, 999, "第1000章").unwrap();
        let book = db.get_book(&book.id).unwrap().unwrap();
        assert_eq!(book.unread, 0);
    }
}