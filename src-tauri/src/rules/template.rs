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
            field.strip_suffix(']')?.parse::<usize>().ok()?;
        }
    }
    Some(path)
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
                let key = path(choice.trim())?;
                if check || found {
                    continue;
                }
                match json_path_get(json?, key) {
                    Some(Value::String(s)) if !s.trim().is_empty() && s.len() <= 65536 => {
                        out.push_str(s)
                    }
                    Some(Value::Number(n)) => out.push_str(&n.to_string()),
                    Some(Value::Bool(b)) => out.push_str(if *b { "true" } else { "false" }),
                    _ => continue,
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
