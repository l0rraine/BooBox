// Only the current page and row are visible. State expires at the end of the page.
(() => {
  const vars = new Map(), programs = new Map();
  const get = key => vars.get(String(key)) ?? "";
  const put = (key, value) => { vars.set(String(key), String(value)); return value; };
  const select = __select;
  globalThis.java = Object.freeze({
    get, put, log: () => {},
    ...(typeof __getPublic === "function" ? {ajax: __getPublic} : {}),
    getString: rule => select(String(rule), "one"),
    getStringList: rule => JSON.parse(select(String(rule), "list")),
    getElements: rule => JSON.parse(select(String(rule), "elements")),
    getElement: rule => JSON.parse(select(String(rule), "elements"))[0] ?? "",
  });
  globalThis.source = Object.freeze({getKey: () => sourceUrl, get, put, bookSourceName:sourceName, bookSourceUrl:sourceUrl});
  globalThis.chapter = Object.freeze({title:chapterTitle,url:baseUrl});
  globalThis.searchKey = key;
  globalThis.__bbRun = (path, code, input) => {
    let fn = programs.get(path);
    if (!fn) {
      // Compile expressions once per page. Statement blocks use eval completion semantics.
      try { fn = Function("result", "return (\n" + code.replace(/;\s*$/, "") + "\n)"); }
      catch { fn = Function("result", "return eval(" + JSON.stringify(code) + ")"); }
      programs.set(path, fn);
    }
    const value = fn(input);
    if (value == null) return "";
    if (typeof value.then === "function") throw Error("async result");
    return Array.isArray(value) ? JSON.stringify(value) : String(value);
  };
})();
