//! Small, non-executable subset of Legado field templates.
use super::extract::json_path_get;
use serde_json::Value;

fn path(token: &str) -> Option<&str> {
    let path = token
        .strip_prefix("$.")
        .or_else(|| token.strip_prefix("@json:"))?;
    let path = path.strip_prefix("$.").unwrap_or(path);
    for part in path.split('.') {
        let mut fields = part.split('[');
        let key = fields.next()?;
        if key.is_empty()
            || !key
                .chars()
                .all(|c| c.is_alphanumeric() || c == '_' || c == '-')
        {
            return None;
        }
        for field in fields {
            let index = field.strip_suffix(']')?;
            if index != "-1" {
                index.parse::<usize>().ok()?;
            }
        }
    }
    Some(path)
}

// Simple recursive key lookup only. Bound both nesting and work on untrusted pages.
fn descendant<'a>(node: &'a Value, key: &str, depth: usize, budget: &mut usize) -> Option<&'a Value> {
    if depth > 32 || *budget == 0 { return None; }
    *budget -= 1;
    if let Some(value) = node.get(key) { return Some(value); }
    let mut visit = |item| descendant(item, key, depth + 1, budget);
    match node {
        Value::Array(items) => items.iter().find_map(&mut visit),
        Value::Object(map) => map.values().find_map(&mut visit),
        _ => None,
    }
}

// Only literal punctuation/word replacements and whitespace runs. No executable
// expressions, backreferences or unrestricted regular expressions.
fn clean(value: &str, pattern: &str, replacement: &str) -> Option<String> {
    if pattern.is_empty() || pattern.len() > 64 || replacement.len() > 64
        || replacement.contains(['$', '{', '}']) { return None; }
    let mut out = String::new();
    if pattern == r"\s+" {
        let mut space = false;
        for ch in value.chars() {
            if ch.is_whitespace() {
                if !space { out.push_str(replacement); }
                space = true;
            } else {
                out.push(ch);
                space = false;
            }
            if out.len() > 65536 { return None; }
        }
    } else {
        if !pattern.chars().all(|ch| ch.is_alphanumeric() || "_- ,:".contains(ch)) { return None; }
        let mut parts = value.split(pattern);
        out.push_str(parts.next()?);
        for part in parts {
            out.push_str(replacement);
            out.push_str(part);
            if out.len() > 65536 { return None; }
        }
    }
    Some(out)
}

// Use the same grammar at import and runtime. Never interpret a replacement as code.
pub(super) fn expand(expr: &str, json: Option<&Value>, url: &str, check: bool) -> Option<String> {
    if expr.len() > 16384
        || !expr.contains("{{")
        || expr.contains("@get:")
        || expr.contains("@put:")
    {
        return None;
    }
    let mut rest = expr;
    let mut out = String::new();
    let mut count = 0;
    while let Some((prefix, tail)) = rest.split_once("{{") {
        count += 1;
        if count > 32 || prefix.contains(['{', '}']) {
            return None;
        }
        out.push_str(prefix);
        let (token, after) = tail.split_once("}}")?;
        let token = token.trim();
        if token == "baseUrl" {
            if url.is_empty() && !check {
                return None;
            }
            out.push_str(url);
        } else {
            let mut found = false;
            for choice in token.split("||") {
                let mut parts = choice.trim().splitn(3, "##");
                let selector = parts.next()?.trim();
                let cleanup = parts.next().map(|p| (p, parts.next().unwrap_or_default()));
                let deep = selector.strip_prefix("$..");
                let key = if let Some(key) = deep {
                    if key.is_empty() || !key.chars().all(|c| c.is_alphanumeric() || "_-".contains(c)) { return None; }
                    key
                } else {
                    path(selector)?
                };
                if check || found {
                    if let Some((p, r)) = cleanup { clean("", p, r)?; }
                    continue;
                }
                let value = if deep.is_some() {
                    descendant(json?, key, 0, &mut 8192)
                } else {
                    json_path_get(json?, key)
                };
                let text = match value {
                    Some(Value::String(s)) if !s.trim().is_empty() && s.len() <= 65536 => s.clone(),
                    Some(Value::Number(n)) => n.to_string(),
                    Some(Value::Bool(b)) => b.to_string(),
                    _ => continue,
                };
                if let Some((p, r)) = cleanup {
                    out.push_str(&clean(&text, p, r)?);
                } else {
                    out.push_str(&text);
                }
                found = true;
            }
            if !check && !found {
                return None;
            }
        }
        if out.len() > 65536 {
            return None;
        }
        rest = after;
    }
    if rest.contains(['{', '}']) {
        return None;
    }
    out.push_str(rest);
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn metadata_templates_clean_each_token_separately() {
        let data = serde_json::json!({"kind":"A_B","items":[{"title":"first"},{"title":"last"}],"meta":{"score":0},"intro":"a \nb"});
        let raw = r"{{$.kind##_##,}}·{{$..score}}·{{$.items[-1].title}}·{{$.intro##\s+##<br>}}";
        assert!(expand(raw, None, "", true).is_some());
        assert_eq!(expand(raw, Some(&data), "", false).as_deref(), Some("A,B·0·last·a<br>b"));
        for invalid in ["{{$.kind##.*##x}}", "{{$..score()}}", "{{$.items[-2]}}"] {
            assert!(expand(invalid, None, "", true).is_none());
        }
    }

    #[test]
    fn interpolates_scalars_once_and_requires_all_fields() {
        let data = serde_json::json!({"items":[{"i":0}], "id":"{{$.items[0].i}}", "list":[]});
        let run = |s| expand(s, Some(&data), "https://example.org", false);
        assert_eq!(
            run("{{baseUrl}}/{{$.x||$.items[0].i}}/{{@json:id}}").as_deref(),
            Some("https://example.org/0/{{$.items[0].i}}")
        );
        for bad in [
            "/{{$.items[1].i}}",
            "{{$.list}}",
            "{{$.id||fn()}}",
            "/{{$.id}",
            "{{baseUrl.match(/x/)}}",
            "{{$.items[*]}}",
            "@get:{x}/{{$.id}}",
        ] {
            assert!(run(bad).is_none(), "{bad}");
        }
    }
}
