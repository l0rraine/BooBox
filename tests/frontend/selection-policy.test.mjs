import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const read = (path) => readFileSync(join(root, path), "utf8");

function sourceFiles(dir) {
  return readdirSync(dir).flatMap((name) => {
    const file = join(dir, name);
    return statSync(file).isDirectory() ? sourceFiles(file) : [file];
  });
}

test("long-press selection is off by default, except inputs and explicit copyable content", () => {
  const css = read("src/index.css");
  assert.match(css, /html,\s*body\s*\{[^}]*user-select:\s*none/s);
  assert.match(css, /input,\s*textarea,\s*\[contenteditable="true"\]\s*\{[^}]*user-select:\s*text/s);
  assert.match(css, /\.copyable\s*\{[^}]*user-select:\s*text/s);

  const main = read("src/main.tsx");
  assert.match(main, /target\?\.closest\("input, textarea, \[contenteditable='true'\], \.copyable"\)/);
});

test("only reader text and chapter/catalog items opt into selection", () => {
  const reader = read("src/pages/Reader.tsx");
  assert.match(reader, /className="reader-article copyable"/);
  assert.match(reader, /<header className="copyable /);
  assert.match(reader, /className=\{`copyable relative flex w-full items-center gap-3/);
  assert.doesNotMatch(reader, /style=\{\{userSelect/);

  assert.match(read("src/pages/BookDetail.tsx"), /"copyable flex w-full items-center justify-between gap-3/);
  const catalog = read("src/components/CatalogPreviewSheet.tsx");
  assert.match(catalog, /"copyable flex h-full min-w-0 flex-1 items-center gap-3/);
  assert.match(catalog, /<article className="copyable /);
  const sourcePreview = read("src/components/SourcePreviewSheet.tsx");
  assert.match(sourcePreview, /"copyable flex h-full min-w-0 flex-1 items-center gap-2/);
  assert.match(sourcePreview, /<article className="copyable /);

  // Tailwind's select-text utility would silently re-enable copy on UI chrome.
  for (const file of sourceFiles(join(root, "src"))) {
    if (!/\.(tsx?|css)$/.test(file)) continue;
    assert.doesNotMatch(readFileSync(file, "utf8"), /\bselect-text\b/, relative(root, file));
  }
});
