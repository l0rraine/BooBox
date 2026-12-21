"""Offline structural checks. Never evaluate source expressions."""
import json
import sys
from pathlib import Path


def unique(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("Duplicate JSON field")
        result[key] = value
    return result


def read(path):
    value = json.loads(Path(path).read_text(encoding="utf-8-sig"), object_pairs_hook=unique)
    if not isinstance(value, dict):
        raise ValueError("Expected one JSON object")
    return value


def check(before, after):
    legado = "bookSourceUrl" in before
    keys = ["bookSourceName", "bookSourceUrl"] if legado else ["id", "name", "url"]
    for key in keys:
        if not isinstance(after.get(key), str) or not after[key].strip() or before.get(key) != after[key]:
            raise ValueError("Missing or changed identity field " + key)
    if "已移除" in json.dumps(after, ensure_ascii=False):
        raise ValueError("Remove redaction placeholders")
    fields = (["searchUrl", "ruleSearch.bookList", "ruleSearch.name", "ruleSearch.bookUrl",
               "ruleToc.chapterList", "ruleToc.chapterName", "ruleToc.chapterUrl", "ruleContent.content"]
              if legado else ["search.url", "search.list", "search.name", "search.bookUrl", "toc.list", "toc.name", "content.content"])
    for field in fields:
        obj = after
        for key in field.split("."):
            if isinstance(obj, str):
                obj = json.loads(obj, object_pairs_hook=unique)
            obj = obj.get(key) if isinstance(obj, dict) else None
        if not obj or not isinstance(obj, (str, dict)) or (isinstance(obj, str) and not obj.strip()):
            raise ValueError("Check required field " + field)


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit("Usage: validate.py original.json repaired.json")
    try:
        check(read(sys.argv[1]), read(sys.argv[2]))
    except (OSError, ValueError) as exc:
        sys.exit(str(exc))
    print("Structure and identity checked. No network requests made.")
