"""Offline survey. Emit only aggregate counts. Never execute rule code."""
import json
import re
import sys
from collections import Counter
from pathlib import Path


def text(v):
    return v.strip() if isinstance(v, str) else ""


def section(v):
    if isinstance(v, str):
        try:
            v = json.loads(v)
        except ValueError:
            return {}
    return v if isinstance(v, dict) else {}


def features(s):
    entry = text(s.get("searchUrl"))
    rules = [section(s.get(k)) for k in ("ruleSearch", "ruleBookInfo", "ruleToc", "ruleContent")]
    lib = text(s.get("jsLib"))
    fields = [entry] + [text(v) for r in rules for v in r.values()]
    core = "\n".join(fields)
    code = core + "\n" + lib
    return {
        "type0": s.get("bookSourceType") == 0,
        "nonHttpId": not text(s.get("bookSourceUrl")).lower().startswith(("http://", "https://")),
        "missingEntry": not entry,
        "entryScript": bool(re.search(r"@js:|<js>", entry, re.I)),
        "entryNoSearchLiteral": bool(entry) and "search" not in entry.lower(),
        "entryPost": bool(re.search(r"""['"]?method['"]?\s*:\s*['"]post['"]""", entry, re.I)),
        "init": bool(text(rules[1].get("init"))),
        "library": bool(lib),
        "largeLibrary": len(lib.encode()) > 128 * 1024,
        "jsThenPath": any(re.search(r"</js>\s*\$", v, re.I) for v in fields),
        "dataUri": bool(re.search(r"data:[^\s;,]*;base64,", core, re.I)),
        "loginUi": bool(s.get("loginUi")),
        "loginUrl": bool(s.get("loginUrl")),
        "sourceVariable": bool(re.search(r"\bsource\.(?:get|set)Variable\s*\(", code)),
        "ajax": bool(re.search(r"\bjava\.ajax\s*\(", code)),
        "nextToc": bool(text(rules[2].get("nextTocUrl"))),
        "nextContent": bool(text(rules[3].get("nextContentUrl"))),
    }


def survey(paths):
    seen = {}
    counts = Counter()
    rows = variants = 0
    for path in paths:
        items = json.loads(Path(path).read_text(encoding="utf-8-sig"))
        for item in items if isinstance(items, list) else [items]:
            rows += 1
            if not isinstance(item, dict):
                raise ValueError("Expected a Legado source object")
            key = tuple(text(item.get(k)) for k in ("bookSourceName", "bookSourceUrl"))
            if not all(key):
                raise ValueError("Missing source identity")
            profile = features(item)
            if key in seen:
                variants += profile != seen[key]
                continue
            seen[key] = profile
            counts.update({k: int(v) for k, v in profile.items()})
    return dict(rows=rows, unique=len(seen), duplicatesWithDifferentFlags=variants, flags=counts)


if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.exit("Usage: python survey.py file.json [more.json ...]")
    print(json.dumps(survey(sys.argv[1:]), indent=2))
