// 内核引导脚本：只负责字段脚本的编译/执行入口与结果规整，不实现任何 Legado API。
// Legado 兼容接口（java.* / Packages.* / source/cookie/cache/book）由兼容垫片 runtime/legado-compat.js 提供。
(() => {
  const programs = new Map();
  globalThis.__bbRun = (path, code, input, asJson) => {
    let fn = programs.get(path);
    if (!fn) {
      // 表达式只编译一次；语句块用 eval 完成值语义。
      try { fn = Function("result", "return (\n" + code.replace(/;\s*$/, "") + "\n)"); }
      catch {
        // Legado 的 `result` 变量本身就是输出：语句以不产生完成值的分支（如未命中的 if）结尾时，
        // 取脚本最终写入的 result 字符串，而不是当成空文本。
        fn = Function("result", "__initial",
          "var __out = eval(" + JSON.stringify(code) + ");" +
          "return (__out === undefined && typeof result === 'string' && result !== __initial) ? result : __out;");
      }
      programs.set(path, fn);
    }
    // JSON 行的脚本字段（搜索/目录行、详情容器）里 result 是对象，不是字符串；页面级脚本仍是字符串
    let value = input;
    if (asJson) {
      try { value = JSON.parse(input); } catch (e) { value = input; }
    }
    value = fn(value, input);
    if (value == null) return "";
    if (typeof value.then === "function") throw Error("async result");
    if (value && typeof value.toArray === "function" && typeof value.length === "function") value = value.toArray();
    return Array.isArray(value) ? JSON.stringify(value) : String(value);
  };
})();
