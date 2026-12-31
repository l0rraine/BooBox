/*!
 * legado-compat 1.1.1 — Legado JS 兼容垫片
 * 运行在内核原语 ABI 1.0（globalThis.__bb）之上，规范见 manifest/v1/legado-js.md。
 *
 * 约束：
 * - 只通过 __bb 原语访问网络、存储、加密、设备与交互；不直接使用宿主的 fetch/XHR/文件系统。
 * - 不模拟真实 Java 运行时；Packages.* 只提供登记过的类，未知路径返回桩对象并在调用时报错。
 * - 作者脚本不改写；Rhino/Java 风格补丁只加在原型与全局对象上。
 *
 * __bb ABI 1.0（同步阻塞，全部字符串/JSON 进出）：
 *   __bb.abi                       -> "1.0"
 *   __bb.net.request(optsJson)     -> { ok, status, url, headers, body, base64? , code?, error? }
 *                                     opts: { url, method?, headers?, body?, charset? }
 *   __bb.store.get(scope, key)     -> string      scope: source|cache|cacheMem|book|loginInfo|loginHeader|cookie
 *   __bb.store.set(scope, key, v)  -> ""
 *   __bb.store.del(scope, key)     -> ""
 *   __bb.codec(op, payloadJson)    -> string      op: hmac|digest|cipher|unzip
 *   __bb.device(name)              -> string      androidId|deviceID|getWebViewUA|getAppVariant|lang|platform|qread
 *   __bb.text(op, input)           -> string      op: s2t|t2s
 *   __bb.ui(name, argsJson)        -> string      name: toast|longToast|open|startBrowser|...（无头验证抛 INTERACTION_REQUIRED）
 *                                                 startBrowserAwait/reLoginView 返回 JSON {ok,code,url,headers,body}
 *   __bb.log(message)              -> ""
 *   __bb.extract(rule, kind)       -> string      kind: string|list|elements|element
 *   __bb.content.get() / __bb.content.set(text)
 *   __bb.sleep(ms)                 -> ""（受上限约束）
 */
(function (global) {
  'use strict';

  var bb = global.__bb;
  if (!bb) throw new Error('KERNEL_TOO_OLD:__bb');

  // ---------------------------------------------------------------- errors

  function mkError(code, detail) {
    var e = new Error(detail === undefined ? code : code + ':' + detail);
    e.code = code;
    if (detail !== undefined) e.detail = detail;
    return e;
  }
  function unsupported(api) { return mkError('LEGADO_API_UNSUPPORTED', api); }
  function interaction(kind) { return mkError('INTERACTION_REQUIRED', kind); }

  function prim(group, name) {
    var g = bb[group];
    var fn = name ? (g && g[name]) : g;
    if (typeof fn !== 'function') {
      throw mkError('KERNEL_TOO_OLD', name ? group + '.' + name : group);
    }
    return fn;
  }

  // ------------------------------------------------------------- byte helpers

  function utf8Bytes(str) {
    var out = [];
    for (var i = 0; i < str.length; i++) {
      var c = str.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
        var d = str.charCodeAt(i + 1);
        if (d >= 0xdc00 && d <= 0xdfff) {
          c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00);
          i++;
        }
      }
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
      else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
      else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
    return out;
  }

  function utf8String(bytes) {
    var s = '';
    for (var i = 0; i < bytes.length; ) {
      var c = bytes[i++] & 0xff;
      var cp;
      if (c < 0x80) cp = c;
      else if (c >= 0xe0 && c < 0xf0) {
        cp = ((c & 15) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63);
      } else if (c >= 0xf0) {
        cp = ((c & 7) << 18) | ((bytes[i++] & 63) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63);
      } else {
        cp = ((c & 31) << 6) | (bytes[i++] & 63);
      }
      if (cp > 0xffff) {
        cp -= 0x10000;
        s += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 1023));
      } else {
        s += String.fromCharCode(cp);
      }
    }
    return s;
  }

  // Java byte[]: 有符号 -128..127
  function signedBytes(arr) {
    var out = new Array(arr.length);
    for (var i = 0; i < arr.length; i++) {
      var b = arr[i] & 0xff;
      out[i] = b > 127 ? b - 256 : b;
    }
    return out;
  }
  function unsignedBytes(arr) {
    if (typeof arr === 'string') return utf8Bytes(arr);
    if (!arr || typeof arr.length !== 'number') return utf8Bytes(String(arr));
    var out = new Array(arr.length);
    for (var i = 0; i < arr.length; i++) out[i] = arr[i] & 0xff;
    return out;
  }
  function asText(value) {
    return value === undefined || value === null ? '' : String(value);
  }
  function asBytes(value) {
    if (Array.isArray(value) || (value && typeof value === 'object' && typeof value.length === 'number')) {
      return unsignedBytes(value);
    }
    return utf8Bytes(asText(value));
  }
  function toStr(input) {
    // Java 对象/字节数组在模板拼接里的常见转义
    if (input instanceof ByteArray) return bytesToStr(input);
    return asText(input);
  }

  function ByteArray(bytes) {
    var arr = unsignedBytes(bytes);
    for (var i = 0; i < arr.length; i++) this[i] = arr[i] > 127 ? arr[i] - 256 : arr[i];
    this.length = arr.length;
  }
  ByteArray.prototype.toString = function () { return bytesToStr(this); };
  function bytesToStr(bytes, charset) {
    var raw = unsignedBytes(bytes);
    var cs = asText(charset || 'UTF-8').toUpperCase().replace(/_/g, '-');
    if (cs === 'UTF-8' || cs === 'UTF8') return utf8String(raw);
    if (cs === 'ISO-8859-1' || cs === 'LATIN1' || cs === 'US-ASCII' || cs === 'ASCII') {
      var s = '';
      for (var i = 0; i < raw.length; i++) s += String.fromCharCode(raw[i]);
      return s;
    }
    // 其他字符集交给 codec 原语的解码分支（预留）
    var fn = bb.codec;
    if (typeof fn === 'function') {
      var out = String(fn('decode', JSON.stringify({ bytes: raw, charset: cs })));
      if (out) return out;
    }
    throw unsupported('bytesToStr:' + cs);
  }

  // ------------------------------------------------------------ base64 / hex

  var B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  function b64Encode(raw, urlSafe, noPad) {
    var out = '';
    for (var i = 0; i < raw.length; i += 3) {
      var b0 = raw[i], b1 = raw[i + 1], b2 = raw[i + 2];
      var n = (b0 << 16) | ((b1 || 0) << 8) | (b2 || 0);
      out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63];
      if (i + 1 < raw.length) out += B64[(n >> 6) & 63];
      else if (!noPad) out += '=';
      if (i + 2 < raw.length) out += B64[n & 63];
      else if (!noPad) out += '=';
    }
    if (urlSafe) out = out.replace(/\+/g, '-').replace(/\//g, '_');
    return out;
  }
  function b64Decode(str) {
    var s = asText(str).replace(/[\r\n\s]/g, '').replace(/-/g, '+').replace(/_/g, '/');
    var out = [];
    var buf = 0, bits = 0;
    for (var i = 0; i < s.length; i++) {
      var ch = s.charAt(i);
      if (ch === '=') break;
      var v = B64.indexOf(ch);
      if (v < 0) continue;
      buf = (buf << 6) | v;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        out.push((buf >> bits) & 0xff);
      }
    }
    return out;
  }
  function hexEncode(bytes) {
    var s = '';
    for (var i = 0; i < bytes.length; i++) {
      var h = (bytes[i] & 0xff).toString(16);
      s += h.length < 2 ? '0' + h : h;
    }
    return s;
  }
  function hexDecode(str) {
    var s = asText(str).replace(/[^0-9a-fA-F]/g, '');
    if (s.length % 2) s = s.slice(0, -1);
    var out = [];
    for (var i = 0; i < s.length; i += 2) out.push(parseInt(s.substr(i, 2), 16));
    return out;
  }

  // -------------------------------------------------------------------- md5

  function md5Hex(input) {
    var msg = utf8Bytes(toStr(input));
    var S = [7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
      5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
      4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
      6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21];
    var K = [], i;
    for (i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0;
    var len = msg.length;
    msg.push(0x80);
    while (msg.length % 64 !== 56) msg.push(0);
    var bitLen = len * 8;
    for (i = 0; i < 8; i++) msg.push(i < 4 ? (bitLen >>> (8 * i)) & 0xff : 0);
    var a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
    function u32(x) { return x >>> 0; }
    function rol(x, c) { return u32((x << c) | (x >>> (32 - c))); }
    for (var off = 0; off < msg.length; off += 64) {
      var M = [];
      for (i = 0; i < 16; i++) {
        var j = off + i * 4;
        M[i] = u32(msg[j] | (msg[j + 1] << 8) | (msg[j + 2] << 16) | (msg[j + 3] << 24));
      }
      var A = a0, B = b0, C = c0, D = d0;
      for (i = 0; i < 64; i++) {
        var F, g;
        if (i < 16) { F = (B & C) | (~B & D); g = i; }
        else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
        else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
        else { F = C ^ (B | ~D); g = (7 * i) % 16; }
        var tmp = D;
        D = C; C = B;
        B = u32(B + rol(u32(A + F + K[i] + M[g]), S[i]));
        A = tmp;
      }
      a0 = u32(a0 + A); b0 = u32(b0 + B); c0 = u32(c0 + C); d0 = u32(d0 + D);
    }
    var out = '';
    [a0, b0, c0, d0].forEach(function (n) {
      for (var k = 0; k < 4; k++) {
        var h = ((n >>> (k * 8)) & 0xff).toString(16);
        out += h.length < 2 ? '0' + h : h;
      }
    });
    return out;
  }

  // -------------------------------------------------------------- codec calls

  function codec(op, payload) {
    var fn = prim('codec');
    return String(fn(op, typeof payload === 'string' ? payload : JSON.stringify(payload || {})));
  }

  function digest(algo, data, encoding) {
    return codec('digest', { algorithm: asText(algo), data: toStr(data), encoding: encoding || 'hex' });
  }
  function hmac(algo, data, key, encoding) {
    return codec('hmac', { algorithm: asText(algo), data: toStr(data), key: toStr(key), encoding: encoding || 'hex' });
  }
  function cipher(op, transformation, key, iv, data, opts) { return cipherBytes(op, transformation, key, iv, data); }

  // ------------------------------------------------------------ URL / request

  function parseUrlOptions(raw) {
    var s = asText(raw);
    var i = s.lastIndexOf(',{');
    if (i <= 0) return { url: s, opts: {} };
    try {
      var opts = JSON.parse(s.slice(i + 1));
      if (opts && typeof opts === 'object') return { url: s.slice(0, i), opts: opts };
    } catch (e) { /* 不是合法选项串，按原地址处理 */ }
    return { url: s, opts: {} };
  }

  function request(opts) {
    var raw = prim('net', 'request')(JSON.stringify(opts));
    var res = JSON.parse(String(raw || '{}'));
    if (!res.ok) {
      throw mkError(res.code || 'SCRIPT_AJAX_FAILED', res.error || ('HTTP ' + res.status));
    }
    return res;
  }

  function toRequestOptions(url, parsedOpts, extra) {
    var src = parsedOpts || {};
    var method = asText(extra && extra.method || src.method || 'GET').toUpperCase();
    var o = {
      url: asText(url),
      method: method,
    };
    var headers = src.headers || (extra && extra.headers) || null;
    if (headers) o.headers = headers;
    var body = src.body;
    if (body === undefined && extra && extra.body !== undefined) body = extra.body;
    // Legado/OkHttp 对 GET/HEAD 不发送正文；部分书源会统一构造 {method, body:'{}'}，GET 时须忽略。
    if (method !== 'GET' && method !== 'HEAD' && body !== undefined && body !== null) o.body = toStr(body);
    var charset = src.charset || (extra && extra.charset);
    if (charset) o.charset = asText(charset);
    if (src.timeout) o.timeoutMs = Number(src.timeout);
    return o;
  }

  function strResponse(res) {
    var headers = res.headers || {};
    var obj = {
      url: res.url,
      status: res.status,
      headers: headers,
      body: function () { return res.body == null ? '' : String(res.body); },
      code: function () { return res.status; },
      getResponseCode: function () { return res.status; },
      message: function () { return ''; },
      getHeaderValue: function (name) {
        var key = String(name).toLowerCase();
        for (var k in headers) if (k.toLowerCase() === key) return headers[k];
        return null;
      },
      toString: function () { return res.body == null ? '' : String(res.body); },
    };
    return obj;
  }

  // -------------------------------------------------------- injected objects

  function storeGet(scope, key) {
    return asText(prim('store', 'get')(scope, asText(key)));
  }
  function storeSet(scope, key, value) {
    prim('store', 'set')(scope, asText(key), asText(value));
    return '';
  }
  function storeDel(scope, key) {
    return asText(prim('store', 'del')(scope, asText(key)));
  }

  function parseJsonObject(text) {
    if (!text) return {};
    try {
      var v = JSON.parse(text);
      return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
    } catch (e) { return {}; }
  }

  // 登录表单值 / 登录信息：既是普通 JS 对象（result.邮箱、result['字段']、JSON.stringify），
  // 也兼容 Java Map 风格方法（result.get('字段')、put、containsKey），覆盖各书源的两种写法。
  function formValues(values) {
    var obj = {};
    if (values && typeof values === 'object' && !Array.isArray(values)) {
      for (var k in values) {
        if (Object.prototype.hasOwnProperty.call(values, k)) obj[k] = values[k];
      }
    }
    function def(name, fn) {
      try {
        Object.defineProperty(obj, name, { value: fn, enumerable: false, configurable: true, writable: true });
      } catch (e) {}
    }
    def('get', function (key) {
      return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
    });
    def('getString', function (key) {
      return Object.prototype.hasOwnProperty.call(obj, key) ? asText(obj[key]) : '';
    });
    def('put', function (key, value) { obj[key] = value; return obj; });
    def('remove', function (key) { var v = obj[key]; delete obj[key]; return v; });
    def('containsKey', function (key) { return Object.prototype.hasOwnProperty.call(obj, key); });
    def('keySet', function () { return Object.keys(obj); });
    def('size', function () { return Object.keys(obj).length; });
    return obj;
  }

  var source = {
    getKey: function () { return asText(global.sourceUrl); },
    // 兼容两种用法：Legado 原版单字符串变量 source.getVariable()/setVariable(value)，
    // 以及部分书源使用的键值形式 getVariable(key)/setVariable(key, value)。
    getVariable: function (key) {
      if (key === undefined || key === null || key === '') return storeGet('source', '');
      return storeGet('source', key);
    },
    setVariable: function (key, value) {
      if (arguments.length <= 1) return storeSet('source', '', toStr(key));
      return storeSet('source', key, value);
    },
    getLoginInfo: function (key) {
      var raw = storeGet('loginInfo', '');
      if (key === undefined || key === null || key === '') return raw;
      var info = parseJsonObject(raw);
      return Object.prototype.hasOwnProperty.call(info, key) ? asText(info[key]) : '';
    },
    getLoginInfoMap: function () { return formValues(parseJsonObject(storeGet('loginInfo', ''))); },
    putLoginInfo: function (info) {
      return storeSet('loginInfo', '', typeof info === 'string' ? info : JSON.stringify(info || {}));
    },
    removeLoginInfo: function () { return storeDel('loginInfo', ''); },
    getLoginHeader: function () { return storeGet('loginHeader', ''); },
    getLoginHeaderMap: function () { return parseJsonObject(storeGet('loginHeader', '')); },
    putLoginHeader: function (header) {
      return storeSet('loginHeader', '', typeof header === 'string' ? header : JSON.stringify(header || {}));
    },
    removeLoginHeader: function () { return storeDel('loginHeader', ''); },
    get: function (key) { return storeGet('source', key); },
    put: function (key, value) { return storeSet('source', key, value); },
    bookSourceName: '',
    bookSourceUrl: '',
    bookSourceGroup: '',
    customOrder: 0,
  };
  Object.defineProperty(source, 'bookSourceName', {
    enumerable: true, get: function () { return asText(global.sourceName); },
  });
  Object.defineProperty(source, 'bookSourceUrl', {
    enumerable: true, get: function () { return asText(global.sourceUrl); },
  });

  var cookie = {
    // Legado: cookie.getKey(url, key) 取指定 URL 下某个 Cookie 的值；只传一个参数时返回 URL 键
    getKey: function (url, key) {
      if (url === undefined || url === null || url === '') return asText(global.sourceUrl);
      if (key === undefined || key === null) return asText(url);
      var raw = storeGet('cookie', asText(url));
      var parts = String(raw).split(';');
      for (var i = 0; i < parts.length; i++) {
        var p = parts[i].trim();
        var eq = p.indexOf('=');
        if (eq > 0 && p.slice(0, eq).trim() === asText(key)) return p.slice(eq + 1).trim();
      }
      return '';
    },
    getCookie: function (url) {
      return storeGet('cookie', url === undefined || url === null || url === '' ? asText(global.sourceUrl) : url);
    },
    setCookie: function (url, value) {
      if (value === undefined) { value = url; url = ''; }
      return storeSet('cookie', url === '' ? asText(global.sourceUrl) : url, value);
    },
    removeCookie: function (url) {
      return storeDel('cookie', url === undefined || url === null || url === '' ? asText(global.sourceUrl) : url);
    },
  };

  var cache = {
    get: function (key) { return storeGet('cache', key); },
    put: function (key, value) { return storeSet('cache', key, value); },
    delete: function (key) { return storeDel('cache', key); },
    getFromMemory: function (key) { return storeGet('cacheMem', key); },
    putMemory: function (key, value) { return storeSet('cacheMem', key, value); },
  };

  var bookState = {};
  var book = {
    name: '',
    author: '',
    abstract: '',
    coverUrl: '',
    tocUrl: '',
    type: 0,
    durChapterIndex: 0,
    durChapterTitle: '',
    order: 0,
    imageStyle: 'TEXT',
    readConfig: {},
    getVariable: function (key) { return storeGet('book', key); },
    putVariable: function (key, value) { return storeSet('book', key, value); },
    setUseReplaceRule: function (v) { bookState.useReplaceRule = !!v; return ''; },
    setReverseToc: function (v) { bookState.reverseToc = !!v; return ''; },
    upCustomIntro: function () { bookState.customIntroUpdated = true; return ''; },
  };
  // 当前章节上下文：无头验证只有首章标题（chapterTitle），索引按 0 计
  var chapter = {
    index: 0,
    title: asText(global.chapterTitle),
    url: '',
    bookUrl: '',
  };

  // ----------------------------------------------------------- UI / device

  function uiCall(kind, args) {
    var fn = prim('ui');
    return String(fn(kind, JSON.stringify(args || [])));
  }
  // Legado 的 startBrowserAwait / reLoginView 返回 StrResponse 风格对象（body()/code()/url()）
  function uiResponse(raw) {
    var parsed = null;
    try { parsed = JSON.parse(String(raw)); } catch (e) { parsed = null; }
    if (!parsed || typeof parsed !== 'object') {
      parsed = { ok: true, code: 200, url: '', headers: {}, body: raw === undefined || raw === null ? '' : String(raw) };
    }
    var body = parsed.body === undefined || parsed.body === null ? '' : String(parsed.body);
    var code = typeof parsed.code === 'number' ? parsed.code : 200;
    var url = parsed.url === undefined || parsed.url === null ? '' : String(parsed.url);
    var headers = parsed.headers && typeof parsed.headers === 'object' ? parsed.headers : {};
    return {
      body: function () { return body; },
      code: function () { return code; },
      url: function () { return url; },
      headers: function () { return headers; },
      toString: function () { return body; },
      valueOf: function () { return body; },
    };
  }
  function device(name) {
    return String(prim('device')(name));
  }
  function textOp(op, input) {
    return String(prim('text')(op, toStr(input)));
  }
  function logLine(args) {
    var parts = [];
    for (var i = 0; i < args.length; i++) {
      var a = args[i];
      parts.push(typeof a === 'string' ? a : (a instanceof Error ? a.message : safeStringify(a)));
    }
    try { prim('log')(parts.join(' ')); } catch (e) { /* 日志失败不影响脚本 */ }
  }
  function safeStringify(v) {
    try { return JSON.stringify(v); } catch (e) { return String(v); }
  }

  // ------------------------------------------------------- Packages classes

  function ArrayList(values) {
    var arr = [];
    Object.defineProperty(this, '_a', { value: arr, enumerable: false });
    if (Array.isArray(values)) {
      for (var i = 0; i < values.length; i++) arr.push(values[i]);
    } else if (values && typeof values.length === 'number' && typeof values !== 'string') {
      for (var j = 0; j < values.length; j++) arr.push(values[j]);
    }
  }
  ArrayList.prototype.add = function (v) { this._a.push(v); return true; };
  ArrayList.prototype.addAt = function (i, v) { this._a.splice(i, 0, v); return true; };
  ArrayList.prototype.get = function (i) { return this._a[i]; };
  ArrayList.prototype.set = function (i, v) { var old = this._a[i]; this._a[i] = v; return old; };
  ArrayList.prototype.size = function () { return this._a.length; };
  ArrayList.prototype.isEmpty = function () { return this._a.length === 0; };
  ArrayList.prototype.clear = function () { this._a.length = 0; };
  ArrayList.prototype.remove = function (i) { return typeof i === 'number' ? this._a.splice(i, 1)[0] : this._a.splice(this._a.indexOf(i), 1)[0]; };
  ArrayList.prototype.contains = function (v) { return this._a.indexOf(v) >= 0; };
  ArrayList.prototype.indexOf = function (v) { return this._a.indexOf(v); };
  ArrayList.prototype.toArray = function () { return this._a.slice(); };
  ArrayList.prototype.toString = function () { return '[' + this._a.join(', ') + ']'; };
  ArrayList.prototype.forEach = function (fn) { this._a.forEach(fn); };
  ArrayList.prototype.iterator = function () { return makeIterator(this._a); };
  ArrayList.prototype[Symbol.iterator] = function () {
    var a = this._a, i = 0;
    return { next: function () { return i < a.length ? { value: a[i++], done: false } : { done: true }; } };
  };
  function makeIterator(arr) {
    var i = 0;
    return {
      hasNext: function () { return i < arr.length; },
      next: function () { return arr[i++]; },
      remove: function () {},
    };
  }

  function HashMap(initial) {
    var map = {};
    Object.defineProperty(this, '_m', { value: map, enumerable: false });
    if (initial && typeof initial === 'object') {
      var self = this;
      Object.keys(initial).forEach(function (k) { self.put(k, initial[k]); });
    }
    Object.defineProperty(this, '_keys', { value: [], enumerable: false });
  }
  HashMap.prototype.put = function (k, v) {
    var key = String(k);
    var old = Object.prototype.hasOwnProperty.call(this._m, key) ? this._m[key] : null;
    if (!Object.prototype.hasOwnProperty.call(this._m, key)) this._keys.push(key);
    this._m[key] = v;
    return old;
  };
  HashMap.prototype.get = function (k) {
    var key = String(k);
    return Object.prototype.hasOwnProperty.call(this._m, key) ? this._m[key] : null;
  };
  HashMap.prototype.getOrDefault = function (k, def) {
    var key = String(k);
    return Object.prototype.hasOwnProperty.call(this._m, key) ? this._m[key] : def;
  };
  HashMap.prototype.containsKey = function (k) { return Object.prototype.hasOwnProperty.call(this._m, String(k)); };
  HashMap.prototype.remove = function (k) {
    var key = String(k);
    if (!Object.prototype.hasOwnProperty.call(this._m, key)) return null;
    var old = this._m[key];
    delete this._m[key];
    var idx = this._keys.indexOf(key);
    if (idx >= 0) this._keys.splice(idx, 1);
    return old;
  };
  HashMap.prototype.size = function () { return this._keys.length; };
  HashMap.prototype.isEmpty = function () { return this._keys.length === 0; };
  HashMap.prototype.putAll = function (other) {
    var self = this;
    if (other && typeof other.forEach === 'function') other.forEach(function (v, k) { self.put(k, v); });
    else if (other && typeof other === 'object') Object.keys(other).forEach(function (k) { self.put(k, other[k]); });
  };
  HashMap.prototype.keySet = function () { return new HashSet(this._keys); };
  HashMap.prototype.values = function () {
    var self = this;
    return this._keys.map(function (k) { return self._m[k]; });
  };
  HashMap.prototype.entrySet = function () {
    var self = this;
    return this._keys.map(function (k) { return { key: k, value: self._m[k], getKey: function () { return k; }, getValue: function () { return self._m[k]; } }; });
  };
  HashMap.prototype.forEach = function (fn) {
    var self = this;
    this._keys.forEach(function (k) { fn(self._m[k], k); });
  };
  HashMap.prototype.toString = function () { return safeStringify(this._m); };

  function HashSet(values) {
    this._h = new HashMap();
    if (values) for (var i = 0; i < values.length; i++) this.add(values[i]);
  }
  HashSet.prototype.add = function (v) {
    if (this._h.containsKey(v)) return false;
    this._h.put(v, true);
    return true;
  };
  HashSet.prototype.contains = function (v) { return this._h.containsKey(v); };
  HashSet.prototype.remove = function (v) { return this._h.remove(v) !== null; };
  HashSet.prototype.size = function () { return this._h.size(); };
  HashSet.prototype.isEmpty = function () { return this._h.isEmpty(); };
  HashSet.prototype.toArray = function () { return this._h.keys(); };
  HashSet.prototype[Symbol.iterator] = function () {
    var arr = this.toArray(), i = 0;
    return { next: function () { return i < arr.length ? { value: arr[i++], done: false } : { done: true }; } };
  };
  HashMap.prototype.keys = function () { return this._keys.slice(); };

  var Arrays = {
    asList: function () {
      return new ArrayList(Array.prototype.slice.call(arguments));
    },
    toString: function (arr) {
      if (arr === null || arr === undefined) return 'null';
      return '[' + Array.prototype.map.call(arr, function (v) { return String(v); }).join(', ') + ']';
    },
    copyOf: function (arr, len) {
      var out = new Array(len);
      for (var i = 0; i < len; i++) out[i] = i < arr.length ? arr[i] : 0;
      return out;
    },
    copyOfRange: function (arr, from, to) {
      var out = [];
      for (var i = from; i < to && i < arr.length; i++) out.push(arr[i]);
      return out;
    },
    sort: function (arr) { Array.prototype.sort.call(arr); },
    equals: function (a, b) {
      if (!a || !b || a.length !== b.length) return false;
      for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
      return true;
    },
    fill: function (arr, v) { for (var i = 0; i < arr.length; i++) arr[i] = v; },
  };

  // java.util.regex
  function PatternObject(source, flags) {
    this.source = source;
    this.flags = flags || '';
  }
  var Pattern = {
    compile: function (source, flags) {
      var f = '';
      var fl = typeof flags === 'number' ? flags : 0;
      if (typeof flags === 'string') f = flags.replace(/g/g, '');
      if (fl & 2) f += 'i';   // CASE_INSENSITIVE
      if (fl & 8) f += 'm';   // MULTILINE
      return new PatternObject(String(source), f);
    },
    matches: function (source, input) {
      return new RegExp('^(?:' + source + ')$').test(String(input));
    },
    quote: function (s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); },
  };
  PatternObject.prototype.matcher = function (input) {
    var flags = this.flags;
    var re = new RegExp(this.source, flags.indexOf('g') >= 0 ? flags : flags + 'g');
    var fullRe = new RegExp('^(?:' + this.source + ')$', flags);
    var groupCount = Math.max(0, new RegExp('(?:' + this.source + ')|').exec('').length - 1);
    var text = String(input);
    var m = null;
    var source = this.source;
    var obj = {
      _source: source, _flags: flags,
      matches: function () { return fullRe.test(text); },
      find: function () { m = re.exec(text); return !!m; },
      reset: function () { m = null; re.lastIndex = 0; },
      group: function (n) { if (!m) return null; return m[n === undefined ? 0 : n]; },
      groupCount: function () { return groupCount; },
      start: function () { return m ? m.index : -1; },
      end: function () { return m ? m.index + m[0].length : -1; },
      replaceAll: function (repl) { return text.replace(re, String(repl)); },
      replaceFirst: function (repl) { return text.replace(new RegExp(source, flags), String(repl)); },
      toString: function () { return m ? m[0] : ''; },
    };
    return obj;
  };
  PatternObject.prototype.matches = function (input) {
    return new RegExp('^(?:' + this.source + ')$', this.flags).test(String(input));
  };
  PatternObject.prototype.quote = Pattern.quote;

  // java.util.regex.Matcher 命名空间（供类型引用）
  var Matcher = function Matcher() { throw unsupported('java.util.regex.Matcher'); };

  // javax.crypto
  function SecretKeySpec(keyBytes, algorithm) {
    if (!(this instanceof SecretKeySpec)) return new SecretKeySpec(keyBytes, algorithm);
    this.key = keyBytes;
    this.algorithm = asText(algorithm);
  }
  SecretKeySpec.prototype.getAlgorithm = function () { return this.algorithm; };
  function GCMParameterSpec(tLen, iv) {
    if (!(this instanceof GCMParameterSpec)) return new GCMParameterSpec(tLen, iv);
    this.tLen = tLen;
    this.iv = iv;
  }
  GCMParameterSpec.prototype.getIV = function () { return this.iv; };
  function IvParameterSpec(iv) {
    if (!(this instanceof IvParameterSpec)) return new IvParameterSpec(iv);
    this.iv = iv;
  }
  IvParameterSpec.prototype.getIV = function () { return this.iv; };

  function cipherOpName(opmode) { return opmode === 1 ? 'encrypt' : 'decrypt'; }

  function cipherBytes(op, transformation, key, iv, input) {
    var raw = codec('cipher', {
      op: op,
      transformation: asText(transformation),
      key: toStr(key),
      iv: iv == null ? '' : toStr(iv),
      input: input,
    });
    return b64Decode(raw);
  }

  function CipherInstance(transformation) {
    this.transformation = transformation;
    this.mode = null;
    this.key = null;
    this.iv = '';
  }
  CipherInstance.prototype.init = function (opmode, keySpec, spec) {
    this.mode = cipherOpName(opmode);
    if (keySpec instanceof SecretKeySpec) this.key = keySpec.key;
    else this.key = keySpec;
    this.iv = (spec && (spec.iv || (spec.getIV && spec.getIV()))) || '';
  };
  CipherInstance.prototype.doFinal = function (data) {
    if (!this.mode) throw mkError('LEGADO_API_UNSUPPORTED', 'Cipher.doFinal(no init)');
    return new ByteArray(cipherBytes(this.mode, this.transformation, this.key, this.iv, cipherInput(data)));
  };
  function cipherInput(data) {
    if (data instanceof ByteArray) return { bytes: Array.prototype.slice.call(data) };
    if (Array.isArray(data)) return { bytes: data };
    return { text: asText(data) };
  }

  var Cipher = {
    ENCRYPT_MODE: 1,
    DECRYPT_MODE: 2,
    getInstance: function (transformation) { return new CipherInstance(asText(transformation)); },
  };

  var Mac = {
    getInstance: function (algorithm) {
      var algo = asText(algorithm);
      var key = '', mode = '';
      return {
        init: function (keySpec) { key = keySpec instanceof SecretKeySpec ? keySpec.key : keySpec; },
        doFinal: function (data) {
          var hex = hmac(algo, bytesTextOrB64(data).text || bytesToStr(unsignedBytes(data)), key, 'hex');
          return new ByteArray(hexDecode(hex));
        },
      };
    },
  };

  // android.util.Base64
  var ANDROID_B64 = {
    DEFAULT: 0, NO_PADDING: 1, NO_WRAP: 2, CRLF: 4, URL_SAFE: 8,
    encodeToString: function (data, flags) {
      var f = Number(flags || 0);
      return b64Encode(asBytes(data), !!(f & 8), !!(f & 1));
    },
    encode: function (data, flags) {
      return new ByteArray(b64Decode(ANDROID_B64.encodeToString(data, flags)));
    },
    decode: function (str, flags) {
      return new ByteArray(b64Decode(asText(str).replace(/-/g, '+').replace(/_/g, '/')));
    },
  };

  // org.json
  function JSONObjectInit(value) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      var self = this;
      Object.keys(value).forEach(function (k) { self[k] = value[k]; });
    } else if (typeof value === 'string') {
      var parsed = JSON.parse(value);
      var self2 = this;
      if (parsed && typeof parsed === 'object') Object.keys(parsed).forEach(function (k) { self2[k] = parsed[k]; });
    }
  }
  var JSONObjectProto = {
    getString: function (k) { return String(this[k]); },
    optString: function (k, def) { return this[k] === undefined || this[k] === null ? (def === undefined ? '' : def) : String(this[k]); },
    getInt: function (k) { return Number(this[k]); },
    optInt: function (k, def) { return this[k] === undefined || this[k] === null ? (def === undefined ? 0 : def) : Number(this[k]); },
    getBoolean: function (k) { return !!this[k]; },
    getJSONObject: function (k) { return makeJSONObject(this[k] || {}); },
    getJSONArray: function (k) { return makeJSONArray(this[k] || []); },
    optBoolean: function (k, def) { return this[k] === undefined || this[k] === null ? (def === undefined ? false : !!def) : !!this[k]; },
    get: function (k) { if (this[k] === undefined) throw new Error('JSONObject: no key ' + k); return this[k]; },
    opt: function (k) { return this[k] === undefined ? null : this[k]; },
    has: function (k) { return Object.prototype.hasOwnProperty.call(this, k); },
    isNull: function (k) { return !Object.prototype.hasOwnProperty.call(this, k) || this[k] === null || this[k] === undefined; },
    keys: function () { return Object.keys(this); },
    names: function () { return new ArrayList(Object.keys(this)); },
    length: function () { return Object.keys(this).length; },
    put: function (k, v) { this[k] = v; return this; },
    toString: function () { return JSON.stringify(this); },
  };
  function makeJSONObject(value) {
    var obj = new JSONObjectInit(value);
    Object.setPrototypeOf(obj, JSONObjectProto);
    return obj;
  }
  function JSONObjectCtor(value) {
    if (!(this instanceof JSONObjectCtor)) return makeJSONObject(value);
    return makeJSONObject(value);
  }

  var JSONArrayProto = {
    length: function () { return this._items.length; },
    size: function () { return this._items.length; },
    get: function (i) { return this._items[i]; },
    getString: function (i) { return String(this._items[i]); },
    getJSONObject: function (i) { return makeJSONObject(this._items[i] || {}); },
    getJSONArray: function (i) { return makeJSONArray(this._items[i] || []); },
    opt: function (i) { return this._items[i] === undefined ? null : this._items[i]; },
    optString: function (i, def) { return this._items[i] === undefined || this._items[i] === null ? (def === undefined ? '' : def) : String(this._items[i]); },
    put: function (v) { if (v && v._items) this._items.push(v.toString()); else this._items.push(v); return this; },
    toArray: function () { return this._items.slice(); },
    toString: function () { return JSON.stringify(this._items); },
    forEach: function (fn) { this._items.forEach(fn); },
  };
  function makeJSONArray(arr) {
    var items = Array.isArray(arr) ? arr.slice() : [];
    var obj = { _items: items };
    Object.setPrototypeOf(obj, JSONArrayProto);
    // 数字下标兼容 JSON 风格访问；length 为函数（Java length() 语义）
    for (var i = 0; i < items.length; i++) obj[i] = items[i];
    return obj;
  }
  function JSONArrayCtor(value) {
    var arr;
    if (Array.isArray(value)) arr = value;
    else if (typeof value === 'string') arr = JSON.parse(value);
    else arr = [];
    return makeJSONArray(arr);
  }

  // java.text
  function SimpleDateFormat(pattern) {
    this.pattern = asText(pattern);
  }
  SimpleDateFormat.prototype.format = function (ms) {
    var d = ms instanceof Date ? ms : new Date(Number(ms));
    return formatDate(d, this.pattern);
  };
  function DecimalFormat(pattern) { this.pattern = asText(pattern); }
  DecimalFormat.prototype.format = function (n) {
    var digits = (this.pattern.split('.')[1] || '').replace(/[^0#]/g, '').length;
    return Number(n).toFixed(digits);
  };

  // java.lang
  function javaString(value, charset) {
    if (value === undefined || value === null) return '';
    if (value instanceof ByteArray) return bytesToStr(value, charset || 'UTF-8');
    if (Array.isArray(value)) return bytesToStr(value, charset || 'UTF-8');
    return asText(value);
  }
  function JavaStringCtor(value, charset) {
    return new String(javaString(value, charset));
  }
  JavaStringCtor.valueOf = function (v) { return javaString(v); };

  function StringBuilderImpl(initial) {
    this._s = initial === undefined ? '' : asText(initial);
  }
  StringBuilderImpl.prototype.append = function (v) { this._s += asText(v); return this; };
  StringBuilderImpl.prototype.appendLine = function (v) { this._s += asText(v) + '\n'; return this; };
  StringBuilderImpl.prototype.toString = function () { return this._s; };
  StringBuilderImpl.prototype.length = function () { return this._s.length; };
  StringBuilderImpl.prototype.reverse = function () { this._s = this._s.split('').reverse().join(''); return this; };
  StringBuilderImpl.prototype.delete = function (start, end) {
    this._s = this._s.slice(0, start) + this._s.slice(end);
    return this;
  };
  StringBuilderImpl.prototype.deleteCharAt = function (i) {
    this._s = this._s.slice(0, i) + this._s.slice(i + 1);
    return this;
  };
  StringBuilderImpl.prototype.replace = function (start, end, str) {
    this._s = this._s.slice(0, start) + asText(str) + this._s.slice(end);
    return this;
  };
  StringBuilderImpl.prototype.insert = function (i, str) {
    this._s = this._s.slice(0, i) + asText(str) + this._s.slice(i);
    return this;
  };
  StringBuilderImpl.prototype.charAt = function (i) { return this._s.charAt(i); };
  StringBuilderImpl.prototype.substring = function (a, b) { return b === undefined ? this._s.slice(a) : this._s.slice(a, b); };

  function ThreadSleep(ms) {
    var n = Math.min(Math.max(Number(ms) || 0, 0), 5000);
    return String(prim('sleep')(n));
  }

  var System = {
    currentTimeMillis: function () { return Date.now(); },
    nanoTime: function () { return Date.now() * 1e6; },
    lineSeparator: function () { return '\n'; },
    getProperty: function (k) {
      var key = asText(k);
      if (key === 'line.separator') return '\n';
      if (key === 'file.separator') return '/';
      if (key === 'java.version') return '0';
      return '';
    },
    exit: function () { throw mkError('LEGADO_API_UNSUPPORTED', 'java.lang.System.exit'); },
    out: { println: function (v) { logLine([v]); } },
  };

  var MathStatic = {
    max: Math.max, min: Math.min, abs: Math.abs, round: Math.round, floor: Math.floor,
    ceil: Math.ceil, pow: Math.pow, sqrt: Math.sqrt, random: Math.random,
    sin: Math.sin, cos: Math.cos, tan: Math.tan, log: Math.log, parseInt: function (s) { return parseInt(s, 10); },
  };

  function NumberType(name, parse) {
    return {
      parse: parse,
      parseInt: function (s) { return parseInt(s, 10); },
      valueOf: function (v) { return parse(v); },
      toString: function (v) { return String(v); },
      max: Number.MAX_SAFE_INTEGER || 9007199254740991,
      min: -Number.MAX_SAFE_INTEGER || -9007199254740991,
    };
  }
  var BooleanStatic = {
    parseBoolean: function (v) { return String(v).toLowerCase() === 'true'; },
    valueOf: function (v) { return !!v; },
    toString: function (v) { return String(!!v); },
    TRUE: true, FALSE: false,
  };
  var CharacterStatic = {
    isDigit: function (c) { return /^[0-9]$/.test(String(c)); },
    isLetter: function (c) { return /^[A-Za-z]$/.test(String(c)); },
    toUpperCase: function (c) { return String(c).toUpperCase(); },
    toLowerCase: function (c) { return String(c).toLowerCase(); },
  };

  var URLEncoderStatic = {
    encode: function (str, charset) { return encodeURIComponent(asText(str)); },
  };
  var URLDecoderStatic = {
    decode: function (str, charset) {
      try { return decodeURIComponent(asText(str).replace(/\+/g, ' ')); } catch (e) { return asText(str); }
    },
  };

  function TimeoutCancellationException(message) {
    var e = new Error(asText(message || 'TimeoutCancellationException'));
    e.name = 'TimeoutCancellationException';
    Object.setPrototypeOf(e, TimeoutCancellationException.prototype);
    return e;
  }
  TimeoutCancellationException.prototype = Object.create(Error.prototype);
  TimeoutCancellationException.prototype.constructor = TimeoutCancellationException;

  // ---------------------------------------------------- Packages registry

  // java.net.URL（Rhino 里可直接 URL(str) 或 new URL(str)）
  function JavaURL(input, maybeBase) {
    if (!(this instanceof JavaURL)) return new JavaURL(input, maybeBase);
    var raw = asText(input);
    if (maybeBase !== undefined) {
      var base = asText(maybeBase);
      if (!/^[a-z][a-z0-9+.-]*:/i.test(raw) && /^[a-z][a-z0-9+.-]*:\/\//i.test(base)) {
        var origin = base.replace(/^([a-z][a-z0-9+.-]*:\/\/[^\/?#]+).*$/i, '$1');
        raw = raw.charAt(0) === '/' ? origin + raw : origin + '/' + raw;
      }
    }
    var m = /^([a-z][a-z0-9+.-]*):\/\/(?:([^:@\/]*)(?::([^@\/]*))?@)?([^\/?#:]+)(?::(\d+))?([^?#]*)(?:\?([^#]*))?(?:#(.*))?$/i.exec(raw);
    this._raw = raw;
    this.protocol = m ? m[1].toLowerCase() + ':' : '';
    this.host = m ? m[4] : '';
    this.port = m && m[5] ? Number(m[5]) : -1;
    this.path = m ? (m[6] || '/') : raw;
    this.file = this.path + (m && m[7] !== undefined ? '?' + m[7] : '');
    this.query = m && m[7] !== undefined ? m[7] : null;
    this.ref = m && m[8] !== undefined ? m[8] : null;
  }
  JavaURL.prototype.getProtocol = function () { return this.protocol; };
  JavaURL.prototype.getHost = function () { return this.host; };
  JavaURL.prototype.getPort = function () { return this.port; };
  JavaURL.prototype.getPath = function () { return this.path; };
  JavaURL.prototype.getFile = function () { return this.file; };
  JavaURL.prototype.getQuery = function () { return this.query; };
  JavaURL.prototype.getRef = function () { return this.ref; };
  JavaURL.prototype.toString = function () { return this._raw; };
  JavaURL.prototype.toExternalForm = function () { return this._raw; };

  // Rhino JavaImporter：配合 with (javaImport) 按短类名访问已导入的类
  function JavaImporter() {
    if (!(this instanceof JavaImporter)) return new JavaImporter();
    var self = this;
    var pkgPrefix = function (pkg) {
      if (pkg && typeof pkg === 'object' && typeof pkg.__path === 'string') return String(pkg.__path);
      return '';
    };
    self.importClass = function (cls) {
      var name = '';
      if (cls && typeof cls.__path === 'string') {
        name = cls.__path.split('.').pop();
      }
      if (!name && typeof cls === 'function' && cls.name) name = cls.name;
      if (name) self[name] = cls;
      return self;
    };
    self.importPackage = function (pkg) {
      var p = pkgPrefix(pkg);
      if (p) self[p.split('.').pop()] = pkg;
      return self;
    };
    return self;
  }

  var PACKAGES = {
    'java.net.URL': JavaURL,
    'java.util.ArrayList': ArrayList,
    'java.util.List': ArrayList,
    'java.util.HashMap': HashMap,
    'java.util.LinkedHashMap': HashMap,
    'java.util.Map': HashMap,
    'java.util.HashSet': HashSet,
    'java.util.Set': HashSet,
    'java.util.Arrays': Arrays,
    'java.util.regex.Pattern': Pattern,
    'java.util.regex.Matcher': Matcher,
    'java.lang.String': JavaStringCtor,
    'java.lang.StringBuilder': StringBuilderImpl,
    'java.lang.StringBuffer': StringBuilderImpl,
    'java.lang.System': System,
    'java.lang.Thread': { sleep: ThreadSleep },
    'java.lang.Math': MathStatic,
    'java.lang.Boolean': BooleanStatic,
    'java.lang.Integer': NumberType('Integer', function (v) { return parseInt(v, 10); }),
    'java.lang.Long': NumberType('Long', function (v) { return Number(v); }),
    'java.lang.Double': NumberType('Double', function (v) { return Number(v); }),
    'java.lang.Character': CharacterStatic,
    'java.lang.Thread.sleep': ThreadSleep,
    'java.net.URLEncoder': URLEncoderStatic,
    'java.net.URLDecoder': URLDecoderStatic,
    'java.text.SimpleDateFormat': SimpleDateFormat,
    'java.text.DecimalFormat': DecimalFormat,
    'javax.crypto.Cipher': Cipher,
    'javax.crypto.Mac': Mac,
    'javax.crypto.spec.SecretKeySpec': SecretKeySpec,
    'javax.crypto.spec.GCMParameterSpec': GCMParameterSpec,
    'javax.crypto.spec.IvParameterSpec': IvParameterSpec,
    'android.util.Base64': ANDROID_B64,
    'org.json.JSONObject': JSONObjectCtor,
    'org.json.JSONArray': JSONArrayCtor,
    'io.legato.kazusa.utils.TimeoutCancellationException': TimeoutCancellationException,
  };
  var UNSUPPORTED_PREFIXES = [
    'java.io', 'java.nio', 'java.security', 'java.sql', 'javax.script',
    'okhttp3', 'com.android', 'cn.hutool', 'java.lang.reflect', 'java.lang.invoke',
  ];
  var PACKAGE_KEYS = Object.keys(PACKAGES);
  // 给登记的类挂上全限定名，供 JavaImporter.importClass 取短类名（URL / String / Base64 ...）
  PACKAGE_KEYS.forEach(function (path) {
    var cls = PACKAGES[path];
    if (cls && (typeof cls === 'function' || typeof cls === 'object')) {
      try { if (!cls.__path) cls.__path = path; } catch (e) {}
    }
  });
  function makeStub(path) {
    var fn = function () { throw unsupported(path); };
    return new Proxy(fn, {
      get: function (t, prop) {
        if (prop === '__path') return path;
        if (typeof prop !== 'string') return undefined;
        if (prop === 'then') return undefined;
        return makeStub(path + '.' + prop);
      },
      apply: function () { throw unsupported(path); },
      construct: function () { throw unsupported(path); },
    });
  }
  function isUnsupportedPath(path) {
    for (var i = 0; i < UNSUPPORTED_PREFIXES.length; i++) {
      var p = UNSUPPORTED_PREFIXES[i];
      if (path === p || path.indexOf(p + '.') === 0) return true;
    }
    return false;
  }
  function hasPackageNode(path) {
    for (var i = 0; i < PACKAGE_KEYS.length; i++) {
      if (PACKAGE_KEYS[i] === path || PACKAGE_KEYS[i].indexOf(path + '.') === 0) return true;
    }
    return false;
  }
  function makeNamespace(path) {
    var fn = function () { throw unsupported(path); };
    return new Proxy(fn, {
      get: function (t, prop) {
        if (typeof prop !== 'string') return undefined;
        if (prop === 'then') return undefined;
        return resolvePackage(path, prop);
      },
      apply: function () { throw unsupported(path); },
      construct: function () { throw unsupported(path); },
    });
  }
  function resolvePackage(prefix, prop) {
    var path = prefix ? prefix + '.' + prop : prop;
    if (Object.prototype.hasOwnProperty.call(PACKAGES, path)) return PACKAGES[path];
    if (isUnsupportedPath(path)) return makeStub(path);
    if (hasPackageNode(path)) return makeNamespace(path);
    return makeStub(path);
  }
  var PackagesProxy = new Proxy({}, {
    get: function (t, prop) {
      if (typeof prop !== 'string') return undefined;
      if (prop === 'then') return undefined;
      return resolvePackage('', prop);
    },
  });

  function javaType(name) {
    var path = asText(name);
    if (Object.prototype.hasOwnProperty.call(PACKAGES, path)) return PACKAGES[path];
    var parts = path.split('.');
    var node = PackagesProxy;
    for (var i = 0; i < parts.length; i++) node = node[parts[i]];
    return node;
  }

  // ------------------------------------------------------------- polyfills

  function protoValue(proto, name, fn, overwrite) {
    if (!overwrite && typeof proto[name] === 'function') return;
    try {
      Object.defineProperty(proto, name, { value: fn, writable: true, configurable: true, enumerable: false });
    } catch (e) { /* 宿主锁定原型时忽略 */ }
  }

  protoValue(String.prototype, 'equals', function (other) { return String(this) === String(other); });
  protoValue(String.prototype, 'equalsIgnoreCase', function (other) {
    return String(this).toLowerCase() === String(other).toLowerCase();
  });
  protoValue(String.prototype, 'contains', function (other) { return String(this).indexOf(String(other)) >= 0; });
  protoValue(String.prototype, 'isEmpty', function () { return String(this).length === 0; });
  protoValue(String.prototype, 'compareTo', function (other) {
    var a = String(this), b = String(other);
    return a < b ? -1 : a > b ? 1 : 0;
  });
  protoValue(String.prototype, 'replaceAll', function (pattern, replacement) {
    var re = pattern instanceof RegExp ? pattern : new RegExp(String(pattern).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g');
    return String(this).replace(re, String(replacement));
  }, true);
  protoValue(String.prototype, 'matches', function (pattern) {
    return new RegExp('^(?:' + String(pattern) + ')$').test(String(this));
  });
  protoValue(String.prototype, 'toCharArray', function () { return String(this).split(''); });
  protoValue(String.prototype, 'getBytes', function (charset) {
    var cs = asText(charset || 'UTF-8').toUpperCase().replace(/_/g, '-');
    if (cs === 'UTF-8' || cs === 'UTF8') return new ByteArray(utf8Bytes(String(this)));
    if (cs === 'ISO-8859-1' || cs === 'LATIN1') {
      var raw = [];
      for (var i = 0; i < this.length; i++) raw.push(this.charCodeAt(i) & 0xff);
      return new ByteArray(raw);
    }
    throw unsupported('String.getBytes:' + cs);
  });
  protoValue(String.prototype, 'toString', function () { return String(this); });
  protoValue(Array.prototype, 'clone', function () { return this.slice(); });

  // ------------------------------------------------------------ time format

  function pad(n, w) {
    var s = String(n);
    while (s.length < w) s = '0' + s;
    return s;
  }
  function formatDate(d, pattern) {
    var p = pattern || 'yyyy/MM/dd HH:mm';
    var map = {
      yyyy: d.getFullYear(), MM: pad(d.getMonth() + 1, 2), dd: pad(d.getDate(), 2),
      HH: pad(d.getHours(), 2), mm: pad(d.getMinutes(), 2), ss: pad(d.getSeconds(), 2),
      SSS: pad(d.getMilliseconds(), 3), M: d.getMonth() + 1, d: d.getDate(),
      H: d.getHours(), m: d.getMinutes(), s: d.getSeconds(),
    };
    return p.replace(/yyyy|SSS|MM|dd|HH|mm|ss|M|d|H|m|s/g, function (k) { return String(map[k]); });
  }
  function timeFormat(time, pattern) {
    if (time === undefined || time === null || time === '') return '';
    var n = Number(time);
    if (isNaN(n)) {
      var d = new Date(String(time));
      return isNaN(d.getTime()) ? String(time) : formatDate(d, pattern);
    }
    return formatDate(new Date(n), pattern);
  }

  // ---------------------------------------------------------------- crypto

  function SymmetricCrypto(transformation, key, iv) {
    this.transformation = asText(transformation);
    this.key = key;
    this.iv = iv == null ? '' : iv;
  }
  SymmetricCrypto.prototype.encrypt = function (data) {
    return new ByteArray(cipherBytes('encrypt', this.transformation, this.key, this.iv, cipherInput(data)));
  };
  SymmetricCrypto.prototype.encryptBase64 = function (data) {
    return b64Encode(cipherBytes('encrypt', this.transformation, this.key, this.iv, cipherInput(data)));
  };
  SymmetricCrypto.prototype.decryptStr = function (data) {
    return bytesToStr(cipherBytes('decrypt', this.transformation, this.key, this.iv, { base64: asText(data) }));
  };
  SymmetricCrypto.prototype.decryptStrFromBase64 = SymmetricCrypto.prototype.decryptStr;

  // ------------------------------------------------------------------ java

  var java = {
    // 网络
    ajax: function (urlStr, extra) {
      var parsed = parseUrlOptions(urlStr);
      var opts = toRequestOptions(parsed.url, parsed.opts, extra && typeof extra === 'object' ? extra : null);
      var res = request(opts);
      return res.base64 ? bytesToStr(b64Decode(res.base64)) : (res.body == null ? '' : String(res.body));
    },
    ajaxAll: function (urls, headers) {
      var list = Array.isArray(urls) ? urls : [urls];
      return list.map(function (u) {
        var parsed = parseUrlOptions(u);
        var extra = headers ? { headers: headers } : null;
        var opts = toRequestOptions(parsed.url, parsed.opts, extra);
        return strResponse(request(opts));
      });
    },
    connect: function (urlStr) {
      var parsed = parseUrlOptions(urlStr);
      var cached = null;
      function load() {
        if (!cached) cached = request(toRequestOptions(parsed.url, parsed.opts, null));
        return cached;
      }
      return {
        getResponseCode: function () { return load().status; },
        getContent: function () { return load().body == null ? '' : String(load().body); },
        getInputStream: function () {
          var raw = utf8Bytes(asText(load().body));
          var pos = 0;
          return {
            read: function (buf) {
              if (pos >= raw.length) return -1;
              var n = Math.min(buf ? buf.length : 1, raw.length - pos);
              for (var i = 0; i < n; i++) if (buf) buf[i] = raw[pos + i] > 127 ? raw[pos + i] - 256 : raw[pos + i];
              pos += n;
              return n;
            },
            available: function () { return raw.length - pos; },
            readAllBytes: function () { var out = new ByteArray(raw.slice(pos)); pos = raw.length; return out; },
            close: function () {},
          };
        },
        disconnect: function () {},
      };
    },
    head: function (urlStr) {
      var parsed = parseUrlOptions(urlStr);
      return strResponse(request(toRequestOptions(parsed.url, parsed.opts, { method: 'HEAD' })));
    },
    post: function (url, body, header, charset, method) {
      var o = { method: method || 'POST' };
      if (header) o.headers = header;
      if (body !== undefined && body !== null) o.body = body;
      if (charset) o.charset = charset;
      return strResponse(request({ url: asText(url), method: o.method, headers: o.headers, body: o.body == null ? '' : toStr(o.body), charset: o.charset }));
    },

    // 编解码
    base64Encode: function (str) { return b64Encode(utf8Bytes(toStr(str))); },
    base64Decode: function (str) { return utf8String(b64Decode(asText(str))); },
    base64DecodeToByteArray: function (str) { return new ByteArray(b64Decode(asText(str))); },
    md5Encode: function (str) { return md5Hex(str); },
    md5Encode16: function (str) { return md5Hex(str).slice(8, 24); },
    hexDecodeToString: function (value) {
      var text = asText(value).trim();
      // 与 Legado/服务端运行时一致：本地 JSON 页面传递的是已解码的 JSON 文本，原样返回
      if (/^[[{]/.test(text)) return text;
      if (text.length % 2 || !/^[0-9a-fA-F]*$/.test(text)) throw new Error('无效的十六进制文本');
      return utf8String(hexDecode(text));
    },
    hexEncodeToString: function (str) { return hexEncode(utf8Bytes(toStr(str))); },
    strToBytes: function (str, charset) {
      var cs = asText(charset || 'UTF-8').toUpperCase().replace(/_/g, '-');
      if (cs === 'UTF-8' || cs === 'UTF8') return new ByteArray(utf8Bytes(toStr(str)));
      if (cs === 'ISO-8859-1' || cs === 'LATIN1') {
        var s = toStr(str), raw = [];
        for (var i = 0; i < s.length; i++) raw.push(s.charCodeAt(i) & 0xff);
        return new ByteArray(raw);
      }
      throw unsupported('strToBytes:' + cs);
    },
    bytesToStr: function (bytes, charset) { return bytesToStr(bytes, charset); },
    encodeURI: function (str) { return encodeURIComponent(toStr(str)); },
    randomUUID: function () {
      return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
        var r = Math.random() * 16 | 0;
        return (c === 'x' ? r : (r & 3 | 8)).toString(16);
      });
    },

    // 加密
    HMacHex: function (data, key, algorithm) { return hmac(algorithm || 'HmacMD5', data, key, 'hex'); },
    HMacBase64: function (data, key, algorithm) { return hmac(algorithm || 'HmacMD5', data, key, 'base64'); },
    digestHex: function (data, algorithm) { return digest(algorithm || 'md5', data, 'hex'); },
    createSymmetricCrypto: function (transformation, key, iv) {
      return new SymmetricCrypto(transformation, key, iv);
    },
    aesBase64DecodeToString: function (str, key, transformation, iv) {
      return bytesToStr(cipherBytes('decrypt', transformation || 'AES/ECB/PKCS5Padding', key, iv || '', { base64: asText(str) }));
    },
    desEncodeToBase64String: function (str, key, transformation, iv) {
      return b64Encode(cipherBytes('encrypt', transformation || 'DES/CBC/PKCS5Padding', key, iv || '', { text: asText(str) }));
    },
    createAsymmetricCrypto: function (transformation) {
      var t = asText(transformation);
      return {
        init: function () {},
        doFinal: function () { throw unsupported('createAsymmetricCrypto:' + t); },
      };
    },
    getZipStringContent: function (data, entry) {
      return codec('unzip', { data: Array.isArray(data) ? data : asText(data), entry: asText(entry) });
    },

    // 文本
    s2t: function (str) { return textOp('s2t', str); },
    t2s: function (str) { return textOp('t2s', str); },
    lang: function () { return device('lang'); },
    htmlFormat: function (str) {
      var s = toStr(str).replace(/&nbsp;/gi, ' ').replace(/<br\s*\/?>/gi, '\n');
      return s.split(/\r?\n/).map(function (line) { return line.replace(/^[ \t]+|[ \t]+$/g, ''); })
        .filter(function (line) { return line.length > 0; }).join('\n');
    },
    timeFormat: timeFormat,

    // 规则提取
    getString: function (rule) { return String(prim('extract')(asText(rule), 'string')); },
    getStringList: function (rule) {
      var raw = String(prim('extract')(asText(rule), 'list'));
      var arr = JSON.parse(raw || '[]');
      return new ArrayList(Array.isArray(arr) ? arr : []);
    },
    getElements: function (rule) {
      var raw = String(prim('extract')(asText(rule), 'elements'));
      var arr = JSON.parse(raw || '[]');
      return makeJSONArray(Array.isArray(arr) ? arr : []);
    },
    getElement: function (rule) { return String(prim('extract')(asText(rule), 'element')); },
    setContent: function (content) { prim('content', 'set')(toStr(content)); return ''; },

    // 键值
    put: function (key, value) { return storeSet('source', key, value); },
    get: function (key) { return storeGet('source', key); },

    // 界面
    toast: function (msg) { return uiCall('toast', [toStr(msg)]); },
    longToast: function (msg) { return uiCall('longToast', [toStr(msg)]); },
    log: function () { logLine(arguments); },
    open: function (url) { return uiCall('open', [toStr(url)]); },
    webView: function (html, ...rest) { return uiCall('webView', [toStr(html)].concat(rest)); },
    startBrowser: function (url, title) { return uiCall('startBrowser', [toStr(url), toStr(title)]); },
    startBrowserAwait: function (url, title, refetch, ...rest) {
      return uiResponse(uiCall('startBrowserAwait', [toStr(url), toStr(title), refetch === undefined ? true : !!refetch].concat(rest)));
    },
    startBrowserDp: function (url, title) { return uiCall('startBrowserDp', [toStr(url), toStr(title)]); },
    showBrowser: function (url, title) { return uiCall('showBrowser', [toStr(url), toStr(title)]); },
    showReadingBrowser: function (url, title) { return uiCall('showReadingBrowser', [toStr(url), toStr(title)]); },
    reLoginView: function (url) { return uiResponse(uiCall('reLoginView', [toStr(url)])); },
    refreshExplore: function () { return uiCall('refreshExplore', []); },
    searchBook: function (key) { return uiCall('searchBook', [toStr(key)]); },
    getVerificationCode: function () { return uiCall('getVerificationCode', []); },

    // 设备
    androidId: function () { return device('androidId'); },
    deviceID: function () { return device('deviceID'); },
    getWebViewUA: function () { return device('getWebViewUA'); },
    getAppVariant: function () { return device('getAppVariant'); },
    qread: function () { return device('qread') === 'true'; },
  };

  // 旧式 Cookie 接口挂在 java 上
  java.getCookie = function (url, name) {
    var raw = cookie.getCookie(url);
    if (!name) return raw;
    var parts = String(raw).split(';');
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i].trim();
      var eq = p.indexOf('=');
      if (eq > 0 && p.slice(0, eq).trim() === name) return p.slice(eq + 1).trim();
    }
    return '';
  };
  java.setCookie = function (url, value) { return cookie.setCookie(url, value); };
  java.removeCookie = function (url) { return cookie.removeCookie(url); };
  java.currentTimeMillis = function () { return Date.now(); };

  // ------------------------------------------------------------ 全局对象

  function defineGlobal(name, value) {
    try {
      Object.defineProperty(global, name, { value: value, writable: true, configurable: true, enumerable: false });
    } catch (e) {
      global[name] = value;
    }
  }

  // Rhino 里全局 `java` 既是扩展函数对象，也是 java.* 包命名空间根
  var javaGlobal = new Proxy(java, {
    get: function (target, prop) {
      if (typeof prop === 'symbol') return target[prop];
      if (prop === 'then') return undefined;
      if (Object.prototype.hasOwnProperty.call(target, prop)) return target[prop];
      return resolvePackage('java', prop);
    },
  });
  defineGlobal('java', javaGlobal);
  defineGlobal('Packages', PackagesProxy);
  defineGlobal('android', makeNamespace('android'));
  defineGlobal('javax', makeNamespace('javax'));
  defineGlobal('org', makeNamespace('org'));
  defineGlobal('Java', { type: javaType });
  defineGlobal('JavaImporter', JavaImporter);
  defineGlobal('importPackage', function () { return ''; });
  defineGlobal('importClass', function (cls) { return cls; });
  defineGlobal('source', source);
  defineGlobal('chapter', chapter);
  defineGlobal('cookie', cookie);
  defineGlobal('cache', cache);
  defineGlobal('book', book);
  defineGlobal('ArrayList', ArrayList);

  defineGlobal('console', {
    log: function () { logLine(arguments); },
    info: function () { logLine(arguments); },
    warn: function () { logLine(arguments); },
    error: function () { logLine(arguments); },
  });

  // 供补丁/调试读取
  defineGlobal('__legadoCompat', {
    version: '1.1.1', abi: '1.0',
    packages: PACKAGES,
    unsupported: unsupported,
    interaction: interaction,
    formValues: formValues,
  });
})(typeof globalThis !== 'undefined' ? globalThis : this);
