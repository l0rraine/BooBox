//! Device-local decisions. Keep these out of book-source JSON, script storage and backups.
use super::*;
use crate::rules::shim;
use serde::{Deserialize, Serialize};
use std::{collections::BTreeSet, fs, path::PathBuf};

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Access {
    #[serde(default, skip_serializing_if = "String::is_empty")]
    revision: String,
    #[serde(skip_deserializing, default, skip_serializing_if = "Vec::is_empty")]
    pub recent_targets: Vec<String>,
    #[serde(skip_deserializing, default, skip_serializing_if = "Option::is_none")]
    pub last_prefetch_denial: Option<String>,
    pub all_sites: bool,
    pub origins: BTreeSet<String>,
    // Older reading approvals never imply consent to run script requests.
    #[serde(default)]
    pub script_sites: BTreeSet<String>,
    #[serde(default)]
    pub all_script_sites: bool,
    // A supplemental request grant is narrower than full access to a site.
    #[serde(default)]
    pub requests: BTreeSet<(String, String)>,
    // 携带 Cookie、Authorization 或自定义请求头的同站点同类请求，授权单独记录。
    #[serde(default)]
    pub sensitive_requests: BTreeSet<(String, String)>,
}

pub(crate) fn revision(rule: &BookSource) -> String {
    // Scripts include jsLib, field steps, login actions and site-specific patches.
    // Changing cookies, the display name or the timeout does not change the code.
    let input = serde_json::to_vec(&(
        &rule.id,
        &rule.url,
        &rule.scripts,
        &rule.login,
        rule.runtime
            .as_ref()
            .map(|rt| rt.patches.as_slice())
            .unwrap_or_default(),
        &shim::active().sha256,
    ))
    .expect("serializable script plan");
    shim::sha256_hex(&input)
}

fn path(conn: &Connection, id: &str) -> Option<PathBuf> {
    let db = conn.path().filter(|p| !p.is_empty())?;
    let mut dir = Path::new(db).as_os_str().to_os_string();
    dir.push(".source-access");
    Some(PathBuf::from(dir).join(shim::sha256_hex(id.as_bytes())))
}

fn load(conn: &Connection, id: &str) -> Result<Access, String> {
    let Some(file) = path(conn, id) else {
        return Ok(Access::default());
    };
    match fs::read(file) {
        Ok(data) => {
            serde_json::from_slice(&data).map_err(|_| "书源授权记录损坏，请撤销全部授权".into())
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Access::default()),
        Err(_) => Err("读取书源授权失败".into()),
    }
}

pub(super) fn clear(conn: &Connection, id: &str) -> Result<(), String> {
    let Some(file) = path(conn, id) else {
        return Ok(());
    };
    match fs::remove_file(file) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err("撤销书源授权失败".into()),
    }
}

pub(super) fn expire(conn: &Connection, id: &str, rule: &BookSource) -> Result<(), String> {
    let saved = load(conn, id);
    if !saved.is_ok_and(|v| v.revision.is_empty() || v.revision == revision(rule)) {
        clear(conn, id)?;
    }
    Ok(())
}

// A restore replaces the source list. Invalidate approvals for removed or changed
// scripts even when an old version is subsequently imported again.
pub(super) fn before_restore(conn: &Connection) -> Result<(), String> {
    let mut stmt = conn
        .prepare(
            "SELECT s.id, b.rule_json FROM sources s LEFT JOIN bak.sources b ON b.id = s.id
         WHERE b.id IS NULL OR b.rule_json IS NOT s.rule_json",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
        })
        .map_err(|e| e.to_string())?;
    for row in rows {
        let (id, raw) = row.map_err(|e| e.to_string())?;
        if !path(conn, &id).is_some_and(|p| p.exists()) {
            continue;
        }
        if let Some(rule) = raw.and_then(|v| serde_json::from_str::<BookSource>(&v).ok()) {
            expire(conn, &id, &rule)?;
        } else {
            clear(conn, &id)?;
        }
    }
    Ok(())
}

fn current(conn: &Connection, id: &str) -> Result<String, String> {
    let raw: String = conn
        .query_row("SELECT rule_json FROM sources WHERE id=?1", [id], |r| {
            r.get(0)
        })
        .map_err(|_| "书源不存在")?;
    let rule: BookSource = serde_json::from_str(&raw).map_err(|_| "无法核对书源版本")?;
    if rule.id != id {
        return Err("书源标识不匹配".into());
    }
    Ok(revision(&rule))
}

fn save(conn: &Connection, id: &str, access: &Access) -> Result<(), String> {
    if !access.all_sites
        && access.origins.is_empty()
        && !access.all_script_sites && access.script_sites.is_empty()
        && access.requests.is_empty()
        && access.sensitive_requests.is_empty()
    {
        return clear(conn, id);
    }
    let file = path(conn, id).ok_or("当前环境不能保存授权")?;
    let dir = file.parent().ok_or("书源授权目录无效")?;
    fs::create_dir_all(dir).map_err(|_| "无法创建书源授权目录")?;
    let mut tmp = tempfile::NamedTempFile::new_in(dir).map_err(|_| "无法写入书源授权")?;
    serde_json::to_writer(&mut tmp, access).map_err(|_| "写入书源授权失败")?;
    tmp.as_file().sync_all().map_err(|_| "写入书源授权失败")?;
    tmp.persist(file).map_err(|_| "保存书源授权失败")?;
    Ok(())
}

impl Db {
    pub(crate) fn permits_site(&self, id: &str, rev: &str, target: &str) -> bool {
        let Ok(conn) = self.conn.lock() else {
            return false;
        };
        let Ok(access) = load(&conn, id) else {
            return false;
        };
        access.revision == rev
            && (access.all_sites || access.origins.contains(target)
                || access.all_script_sites || access.script_sites.contains(target))
            && current(&conn, id).is_ok_and(|v| v == rev)
    }

    pub(crate) fn permits_request(
        &self,
        id: &str,
        rev: &str,
        target: &str,
        method: &str,
        sensitive: bool,
    ) -> bool {
        self.source_access(id).is_ok_and(|access| {
            let key = (target.to_owned(), method.to_owned());
            access.revision == rev
                && (access.all_script_sites
                    || access.script_sites.contains(target)
                    || (sensitive && access.sensitive_requests.contains(&key))
                    || (!sensitive && access.requests.contains(&key)))
        })
    }

    // Mutations and rule updates share one lock. A stale dialog cannot grant a replacement script access.
    // 仅用于模拟旧版只读授权，新授权统一使用 trust_script。
    #[cfg(test)]
    pub(crate) fn allow_site(
        &self,
        id: &str,
        rev: &str,
        origin: Option<&str>,
    ) -> Result<(), String> {
        self.update_access(id, rev, |access| {
            if let Some(origin) = origin {
                access.origins.insert(origin.into());
            } else {
                access.all_sites = true;
                access.origins.clear();
            }
        })
    }

    pub(crate) fn trust_script(&self, id: &str, rev: &str, origin: Option<&str>) -> Result<(), String> {
        self.update_access(id, rev, |access| {
            if let Some(origin) = origin {
                access.script_sites.insert(origin.to_string());
            } else {
                access.all_script_sites = true;
                access.script_sites.clear();
                access.origins.clear();
                access.requests.clear();
                access.sensitive_requests.clear();
            }
        })
    }

    #[cfg(test)]
    pub(crate) fn allow_request(
        &self,
        id: &str,
        rev: &str,
        target: &str,
        method: &str,
        sensitive: bool,
    ) -> Result<(), String> {
        self.update_access(id, rev, |access| {
            let key = (target.to_owned(), method.to_owned());
            if sensitive {
                access.sensitive_requests.insert(key);
            } else {
                access.requests.insert(key);
            }
        })
    }

    fn update_access(
        &self,
        id: &str,
        rev: &str,
        update: impl FnOnce(&mut Access),
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败")?;
        if current(&conn, id)? != rev {
            return Err("书源脚本已更新，请重新确认".into());
        }
        let mut access = load(&conn, id)?;
        if access.revision != rev {
            access = Access {
                revision: rev.to_string(),
                ..Default::default()
            };
        }
        update(&mut access);
        save(&conn, id, &access)
    }

    pub(crate) fn source_access(&self, id: &str) -> Result<Access, String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败")?;
        let access = load(&conn, id)?;
        if access.revision.is_empty() || access.revision == current(&conn, id)? {
            return Ok(access);
        }
        clear(&conn, id)?;
        Ok(Access::default())
    }

    pub(crate) fn revoke_access(&self, id: &str, origin: Option<&str>) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|_| "数据库锁失败")?;
        if let Some(origin) = origin {
            let mut access = load(&conn, id)?;
            access.origins.remove(origin);
            access.script_sites.remove(origin);
            access.requests.retain(|(site, _)| site != origin);
            access
                .sensitive_requests
                .retain(|(site, _)| site != origin);
            save(&conn, id, &access)
        } else {
            clear(&conn, id)
        }
    }
}
