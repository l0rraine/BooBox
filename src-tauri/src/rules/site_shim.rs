//! 单站 JS 随规则交付，只在匹配的脚本上下文中加载。摘要用于防错配，不作为信任凭据。
use super::shim::sha256_hex;
use crate::models::BookSource;
use std::collections::HashSet;

fn scripts_hash(source: &BookSource) -> Result<String, &'static str> {
    let plan = source
        .scripts
        .as_ref()
        .ok_or("SITE_SHIM_INVALID:no scripts")?;
    let fields: Vec<_> = plan
        .fields
        .iter()
        .map(|(key, step)| {
            (
                key,
                &step.code,
                step.use_raw,
                step.path.as_deref().unwrap_or(""),
            )
        })
        .collect();
    let login = source.login.as_ref();
    let actions: Vec<_> = login
        .into_iter()
        .flat_map(|l| &l.ui)
        .map(|item| item.action.as_deref().unwrap_or(""))
        .collect();
    let bytes = serde_json::to_vec(&(
        &plan.library,
        fields,
        login.map_or("", |l| l.script.as_str()),
        login.map_or("", |l| l.check_script.as_str()),
        actions,
    ))
    .map_err(|_| "SITE_SHIM_INVALID:fields")?;
    Ok(sha256_hex(&bytes))
}

fn bound_id(source: &BookSource, hash: &str, feature: &str, code: &str) -> String {
    let bytes =
        serde_json::to_vec(&(&source.id, &source.url, hash, feature, code)).expect("string tuple");
    format!("site:{feature}:{}", &sha256_hex(&bytes)[..32])
}

pub fn check(source: &BookSource) -> Result<(), &'static str> {
    let Some(rt) = source.runtime.as_ref().filter(|r| !r.patches.is_empty()) else {
        return Ok(());
    };
    if rt.patches.len() > 32 {
        return Err("SITE_SHIM_INVALID:count");
    }
    let hash = scripts_hash(source)?;
    let mut seen = HashSet::new();
    let mut total = 0;
    for p in &rt.patches {
        total += p.code.len();
        if p.code.trim().is_empty() || p.code.len() > 32768 || total > 65536 {
            return Err("SITE_SHIM_INVALID:size");
        }
        let feature = p.id.split(':').nth(1).unwrap_or("");
        if feature.is_empty()
            || feature.len() > 24
            || !feature
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_'))
            || !seen.insert(feature)
            || p.id != bound_id(source, &hash, feature, &p.code)
        {
            return Err("SITE_SHIM_INVALID:binding");
        }
    }
    Ok(())
}

#[cfg(test)]
pub fn bind(source: &BookSource, feature: &str, code: &str) -> String {
    bound_id(source, &scripts_hash(source).unwrap(), feature, code)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rules::primitives::{RuntimePatch, RuntimeSpec};
    #[test]
    fn ties_shim_to_the_delivered_source_and_script_revision() {
        let (mut rule, _) = crate::rules::legado::convert_legado(&serde_json::json!({
            "bookSourceName":"demo","bookSourceUrl":"https://demo.invalid","searchUrl":"@js:key"
        }))
        .unwrap();
        let code = "globalThis.demo = '甲';";
        let patch = RuntimePatch {
            id: bind(&rule, "demo", code),
            code: code.into(),
        };
        rule.runtime = Some(RuntimeSpec {
            patches: vec![patch.clone()],
            ..Default::default()
        });
        assert!(check(&rule).is_ok());
        for k in 0..6 {
            let mut r = rule.clone();
            match k {
                0 => r.id.push('2'),
                1 => r.url.push('/'),
                2 => r.scripts.as_mut().unwrap().library.push(' '),
                3 => {
                    r.scripts
                        .as_mut()
                        .unwrap()
                        .fields
                        .get_mut("searchUrl")
                        .unwrap()
                        .use_raw ^= true
                }
                4 => r.runtime.as_mut().unwrap().patches[0].code.push(' '),
                _ => r.runtime.as_mut().unwrap().patches.push(patch.clone()),
            }
            assert!(check(&r).is_err());
        }
        let large = "本".repeat(11000);
        rule.runtime.as_mut().unwrap().patches[0] = RuntimePatch {
            id: bind(&rule, "demo", &large),
            code: large,
        };
        assert_eq!(check(&rule), Err("SITE_SHIM_INVALID:size"));
    }
}
