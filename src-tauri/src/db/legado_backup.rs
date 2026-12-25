use super::{now_ms, Db};
use crate::{models::AppSettings, rules::legado};
use rusqlite::params;
use serde_json::Value;
use std::{
    collections::HashMap,
    io::{Read, Seek},
};

#[derive(Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Migration {
    sources: usize,
    books: usize,
    groups: usize,
    skipped: usize,
    unmatched: usize,
    issues: Vec<String>,
}

fn text<'a>(v: &'a Value, key: &str) -> &'a str {
    v[key].as_str().unwrap_or_default().trim()
}

fn load<R: Read + Seek>(
    file: R,
    report: &mut Migration,
) -> anyhow::Result<HashMap<String, Vec<Value>>> {
    let mut zip = zip::ZipArchive::new(file)?;
    let mut data = HashMap::new();
    for i in 0..zip.len() {
        let mut entry = zip.by_index(i)?;
        let name = entry
            .name()?
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or("")
            .to_lowercase();
        if !matches!(
            name.as_str(),
            "bookshelf.json" | "bookgroup.json" | "booksource.json"
        ) || data.contains_key(&name)
        {
            continue;
        }
        let mut json = String::new();
        let result = (|| -> anyhow::Result<Vec<Value>> {
            const LIMIT: u64 = 64 * 1024 * 1024;
            anyhow::ensure!(entry.size() <= LIMIT, "文件超过 64 MB");
            entry.by_ref().take(LIMIT + 1).read_to_string(&mut json)?;
            anyhow::ensure!(json.len() as u64 <= LIMIT, "文件超过 64 MB");
            Ok(serde_json::from_str(json.trim_start_matches('\u{feff}'))?)
        })();
        match result {
            Ok(rows) => {
                data.insert(name, rows);
            }
            Err(e) => report.issues.push(format!("{name} 解析失败：{e}")),
        }
    }
    anyhow::ensure!(
        !data.is_empty(),
        "未找到可读取的 Legado 书架、书源或分组文件。{}",
        report.issues.join("；")
    );
    Ok(data)
}

impl Db {
    pub fn merge_legado<R: Read + Seek>(
        &self,
        file: R,
        settings: &mut AppSettings,
    ) -> anyhow::Result<Migration> {
        let mut report = Migration::default();
        let mut data = load(file, &mut report)?;
        let mut origins: HashMap<_, _> = self
            .list_sources()
            .map_err(anyhow::Error::msg)?
            .into_iter()
            .map(|s| (s.url.trim_end_matches('/').to_owned(), s.id))
            .collect();
        let mut conn = self
            .conn
            .lock()
            .map_err(|_| anyhow::anyhow!("数据库锁失败"))?;
        let tx = conn.transaction()?;
        let now = now_ms();
        for (idx, item) in data
            .remove("booksource.json")
            .unwrap_or_default()
            .into_iter()
            .enumerate()
        {
            let (rule, conversion) = match legado::convert_legado(&item) {
                Ok(pair) => pair,
                Err(e) => {
                    report.issues.push(format!(
                        "书源 {} {}：{e}",
                        idx + 1,
                        text(&item, "bookSourceName")
                    ));
                    continue;
                }
            };
            if origins.contains_key(&rule.url) {
                report.skipped += 1;
                continue;
            }
            let inserted=tx.execute(
                "INSERT INTO sources (id,name,url,enabled,rule_json,report_json,raw_json,created_at,updated_at)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?8) ON CONFLICT DO NOTHING",
                params![rule.id,rule.name,rule.url,rule.enabled,serde_json::to_string(&rule)?,serde_json::to_string(&conversion)?,item.to_string(),now]
            )?;
            if inserted > 0 {
                if let Some(warning) = conversion.warnings.first() {
                    report.issues.push(format!("{}：{warning}", rule.name));
                }
                origins.insert(rule.url, rule.id);
                report.sources += 1;
            } else {
                report.skipped += 1;
            }
        }
        let mut groups = Vec::new();
        for g in data.remove("bookgroup.json").unwrap_or_default() {
            let id = g["groupId"].as_i64().unwrap_or_default();
            let name: String = text(&g, "groupName").chars().take(20).collect();
            if id <= 0 || matches!(name.as_str(), "" | "全部" | "未分组") {
                continue;
            }
            if !settings.shelf_groups.contains(&name) {
                if settings.shelf_groups.len() >= 40 {
                    report.issues.push(format!("分组已满，跳过 {name}"));
                    continue;
                }
                settings.shelf_groups.push(name.clone());
                report.groups += 1;
            }
            groups.push((id, name));
        }
        for book in data.remove("bookshelf.json").unwrap_or_default() {
            let name = text(&book, "name");
            let url = legado::clean_request_url(text(&book, "bookUrl"));
            if name.is_empty() || url.is_empty() {
                report.issues.push(format!("书籍缺少书名或地址：{name}"));
                continue;
            }
            if !legado::is_http_book_url(&url) {
                report.issues.push(format!("跳过仅 Legado 支持的专有地址：《{name}》"));
                continue;
            }
            let raw_toc_url = legado::clean_request_url(text(&book, "tocUrl"));
            let toc_url = if legado::is_http_book_url(&raw_toc_url) {
                raw_toc_url
            } else {
                String::new()
            };
            let origin = text(&book, "origin").trim_end_matches('/');
            let source = origins.get(origin);
            let sid = source.cloned().unwrap_or_else(|| {
                legado::make_source_id(text(&book, "originName"), text(&book, "origin"))
            });
            let mask = book["group"].as_i64().unwrap_or_default();
            let group = groups
                .iter()
                .find(|(id, _)| mask > 0 && mask & id != 0)
                .map(|g| g.1.as_str())
                .unwrap_or_default();
            let idx = book["durChapterIndex"].as_i64().unwrap_or(-1).max(-1);
            let added=tx.execute(
                "INSERT INTO books (id,source_id,url,name,author,cover,intro,kind,word_count,last_chapter,toc_url,current_chapter_idx,current_chapter_title,group_name,created_at,updated_at)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?15) ON CONFLICT DO NOTHING",
                params![legado::make_book_id(&sid,&url),sid,url.as_str(),name,text(&book,"author"),text(&book,"coverUrl"),text(&book,"intro"),text(&book,"kind"),text(&book,"wordCount"),text(&book,"latestChapterTitle"),toc_url.as_str(),idx,text(&book,"durChapterTitle"),group,now]
            )?;
            if added == 0 {
                report.skipped += 1;
                continue;
            }
            report.books += 1;
            if source.is_none() {
                report.unmatched += 1;
                report.issues.push(format!("《{name}》缺少书源，请换源"));
            }
        }
        tx.execute("INSERT INTO settings (key,value) VALUES ('app_settings',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [serde_json::to_string(settings)?])?;
        tx.commit()?;
        Ok(report)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Cursor, Write};
    #[test]
    fn backup_partial_failure_and_repeat() {
        let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
        for (name, body) in [
            (
                "dir/bookSource.json",
                r#"[{},{"bookSourceUrl":"https://one","bookSourceName":"One"}]"#,
            ),
            (
                "dir/bookGroup.json",
                r#"[{"groupId":4,"groupName":"文学"}]"#,
            ),
            (
                "dir/bookshelf.json",
                r#"[{"name":"甲","bookUrl":"https://one/book/a","origin":"https://one","group":5,"durChapterIndex":7},{"name":"乙","bookUrl":"https://missing/book/b","origin":"missing"},{"name":"丙","bookUrl":"data:;base64,eyJhIjoxfQ==, { \"type\":\"qingtian\" }","origin":"https://one"},{"name":"丁","bookUrl":"https://one/book/d,{\"webView\":true}","origin":"https://one"}]"#,
            ),
        ] {
            zip.start_file(name, zip::write::SimpleFileOptions::default())
                .unwrap();
            zip.write_all(body.as_bytes()).unwrap();
        }
        let bytes = zip.finish().unwrap().into_inner();
        let db = Db::open_memory().unwrap();
        let mut cfg = AppSettings::default();
        let r = db.merge_legado(Cursor::new(&bytes), &mut cfg).unwrap();
        assert_eq!((r.sources, r.books, r.groups, r.unmatched), (1, 3, 1, 1));
        let books = db.list_books().unwrap();
        assert!(books.iter().any(|b| b.group == "文学" && b.current_chapter_idx == 7));
        assert!(books.iter().all(|b| b.url.starts_with("https://")), "不得入库 base64 等专有地址");
        assert!(books.iter().any(|b| b.url == "https://one/book/d"), "入库前去掉 webView 选项尾巴");
        let r = db.merge_legado(Cursor::new(bytes), &mut cfg).unwrap();
        assert_eq!((r.sources, r.books, r.groups), (0, 0, 0));
    }
}
