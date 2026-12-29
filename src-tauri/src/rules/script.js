// 内核引导脚本：只负责字段脚本的编译/执行入口与结果规整，不实现任何 Legado API。
// Legado 兼容接口（java.* / Packages.* / source/cookie/cache/book）由兼容垫片 runtime/legado-compat.js 提供。
(() => {
  const programs = new Map();
  globalThis.__bbRun = (path, code, input) => {
    let fn = programs.get(path);
    if (!fn) {
      // 表达式只编译一次；语句块用 eval 完成值语义。
      try { fn = Function("result", "return (\n" + code.replace(/;\s*$/, "") + "\n)"); }
      catch { fn = Function("result", "return eval(" + JSON.stringify(code) + ")"); }
      programs.set(path, fn);
    }
    let value = fn(input);
    if (value == null) return "";
    if (typeof value.then === "function") throw Error("async result");
    if (value && typeof value.toArray === "function" && typeof value.length === "function") value = value.toArray();
    return Array.isArray(value) ? JSON.stringify(value) : String(value);
  };
})();
