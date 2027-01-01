import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { resolveChapterUrl } from "../../src/lib/utils.ts";
import {
  cachedSwitchCandidates,
  readBookmarks,
  remapBookmarksForSwitch,
  rememberSwitchCandidate,
  writeBookmarks,
} from "../../src/lib/sourceSwitch.ts";

function withStorage(fn) {
  const previous = globalThis.localStorage;
  const stored = new Map();
  globalThis.localStorage = {
    getItem: (key) => stored.get(key) ?? null,
    setItem: (key, value) => stored.set(key, value),
  };
  try {
    fn();
  } finally {
    if (previous === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previous;
  }
}

test("chapter links resolve relative addresses against the book url", () => {
  assert.equal(resolveChapterUrl("/ch/1.html", "https://example.org/book/2"), "https://example.org/ch/1.html");
  assert.equal(resolveChapterUrl("https://cdn.test/c", "https://example.org"), "https://cdn.test/c");
  assert.equal(resolveChapterUrl("//cdn.test/c", "https://example.org"), "https://cdn.test/c");
  assert.equal(resolveChapterUrl("", "https://example.org"), "");
  assert.equal(resolveChapterUrl("data:contentUrl;base64,e30=", "https://example.org"), "");
  assert.equal(resolveChapterUrl("javascript:void(0)", "data:detailsUrl;base64,e30="), "");
  assert.equal(resolveChapterUrl("/1", "data:detailsUrl;base64,e30="), "");
  assert.equal(resolveChapterUrl("https://cdn.test/c", "data:detailsUrl;base64,e30="), "https://cdn.test/c");
});

test("switching sources remaps bookmarks and restores parked ones on return", () => {
  withStorage(() => {
    writeBookmarks([
      { bookId: "b1", chapterIdx: 5, chapterTitle: "第5章 甲", at: 1 },
      { bookId: "b1", chapterIdx: 2, chapterTitle: "第2章 乙", at: 2, origin: "old" },
      { bookId: "b2", chapterIdx: 0, chapterTitle: "别处", at: 3 },
    ]);
    const result = {
      name: "书",
      author: "",
      titles: ["第1章", "第5章 甲", "第2章 乙"],
      aligned: null,
      indexFallback: null,
      previous: null,
      bookmarks: [1],
    };
    const item = {
      sourceId: "old",
      sourceName: "旧源",
      bookUrl: "/old",
      name: "书",
      author: "",
      cover: "",
      kind: "",
      wordCount: "",
      lastChapter: "",
      intro: "",
    };
    const mapped = remapBookmarksForSwitch(
      "b1",
      "old",
      [{ chapterIdx: 5, at: 1 }, { chapterIdx: 2, at: 2 }],
      item,
      result,
    );
    assert.equal(mapped.length, 2);
    assert.equal(mapped.find((m) => m.at === 1).chapterIdx, 1);
    assert.equal(mapped.find((m) => m.at === 1).origin, undefined);
    assert.equal(mapped.find((m) => m.at === 2).chapterIdx, 2);
    assert.equal(mapped.find((m) => m.at === 2).origin, undefined);
    const all = readBookmarks();
    assert.equal(all.find((m) => m.at === 3).chapterTitle, "别处");
  });
});

test("confirmed switch candidates override older search cache entries", () => {
  withStorage(() => {
    const old = {
      sourceId: "a", sourceName: "甲", bookUrl: "/a-old", name: "书", author: "",
      cover: "", kind: "", wordCount: "", lastChapter: "", intro: "",
    };
    const confirmed = { ...old, bookUrl: "/a-new" };
    rememberSwitchCandidate("b1", confirmed);
    rememberSwitchCandidate("b1", { ...confirmed, sourceId: "off" });
    const cached = cachedSwitchCandidates("b1", "书", ["a", "b"], "old");
    assert.deepEqual(cached.map((it) => `${it.sourceId}:${it.bookUrl}`), ["a:/a-new"]);
  });
});

test("reader puts copy link, switch source, download and reload in one more menu", () => {
  const reader = readFileSync(new URL("../../src/pages/Reader.tsx", import.meta.url), "utf8");
  assert.match(reader, /aria-label="更多操作"/);
  assert.match(reader, /复制本章链接/);
  const refresh = reader.split("<button").find(part => part.split("</button>")[0].includes(">强制更新<"));
  assert.ok(refresh);
  assert.match(refresh.split("</button>")[0], /setMoreOpen\(false\);\s*reloadChapter\(true\)/);
  assert.match(reader, /SourceSwitchSheet/);
  assert.match(reader, /onSwitched=\{switchSource\}/);
  assert.doesNotMatch(reader, /onDownload=\{/);
});
