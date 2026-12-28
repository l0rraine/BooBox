"""Run with Python and jsonschema >= 4.18. No network or real sources needed."""
import json
from copy import deepcopy
from pathlib import Path

from jsonschema import Draft202012Validator


def read(name):
    return json.loads(Path(__file__).with_name(name).read_text(encoding="utf-8-sig"))


schema = read("conversion.schema.json")
Draft202012Validator.check_schema(schema)
request, candidate, unclear, unsupported = read("examples.json")
for kind, example in (("request", request), ("response", candidate),
                      ("response", unclear), ("response", unsupported)):
    validator = Draft202012Validator({**schema, "oneOf": [{"$ref": "#/$defs/" + kind}]})
    validator.validate(example)

post = deepcopy(candidate)
post["rules"]["search"].update(method="POST", body="q={{key}}")
post["rules"]["search"]["url"] = "https://books.example/r"
validator.validate(post)
del post["rules"]["search"]["body"]
for bad in [
    request, post, {**candidate, "protocol": "9"},
    {**candidate, "issues": unclear["issues"]},
    {**unclear, "issues": []}, {**unsupported, "rules": candidate["rules"]},
    {**candidate, "rules": {**candidate["rules"], "cookies": []}},
    {**candidate, "rules": {**candidate["rules"], "scripts": {}}},
    {**candidate, "rules": {**candidate["rules"], "toc": {}}},
]:
    if validator.is_valid(bad):
        raise AssertionError("Unexpected acceptance of invalid response")
print("5 positive and 9 negative contract cases passed")
