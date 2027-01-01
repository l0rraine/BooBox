# 栖页书源规则

栖页在本机导入和转换书源，校验与阅读由同一套 Rust 引擎执行。链接导入需要下载原始文件，搜索和阅读会访问书源指定的网站。应用不再把规则上传给转换站。

**导入成功只表示配置已保存。** 确认可读需要用同一本书走完搜索、详情、目录、正文，再核对目录末章和正文首尾。

## 本机导入

- 粘贴、文件、链接和二维码导入共用[导入命令](../src-tauri/src/lib.rs)，支持单个 JSON 对象或数组。Legado 由 [Rust 转换器](../src-tauri/src/rules/legado.rs)解析，原生 `boobox/v1` 直接反序列化。ZIP 备份走「设置 → 备份与恢复」中的 Legado 合并导入。
- Legado 按去除首尾空白的原始名称和地址生成 ID，地址末尾的 `/` 也参与计算。原生规则保留已有 ID 和地址，同一 ID 对应不同网址时拒绝覆盖。
- 本地导入保留原始 JSON，后续校验可按新版解析器重新转换。旧版通过服务器导入的书源一般仍使用已保存的规则和历史报告，手动重新导入原始 Legado 并确认覆盖后才会改用本地结果；旧版内置站点自动适配记录例外，见下条。
- 内置规则 [qidian.json](../src-tauri/src/rules/qidian.json)、[deqi.json](../src-tauri/src/rules/deqi.json)、[washai.json](../src-tauri/src/rules/washai.json) 都是可独立导入的完整 Legado 书源，普通导入不再按站名或选择器片段自动改写规则。直接导入旧版失效规则时，转换报告只给出更新提示。旧版自动适配生成的有效记录在打开详情、校验或启动修复时一次性迁移到内置规则，保留用户改过的规则分组以及登录、Cookie、请求头、超时等字段；重复执行不回退、不覆盖。同域自定义规则不会被改写，也不会被启用 FrontGuard。
- 旧版 `source-server.json` 不再读取。曾配置自定义服务器的用户请注意，旧文件可能保留明文 Token，可在「设置 → 正文与缓存」确认清理该文件。

编写规则可参考[字段对照](#字段对照)和[完整转换示例](#完整转换示例)。排查问题可参考[书源修复指南](source-repair.md)和[兼容设计与验收](legado-compatibility.md)。

## 字段对照

下表按阅读顺序列出文字书源的主要字段。原生 JSON 使用小驼峰命名，结构见 [BookSource 和字段模型](../src-tauri/src/models.rs)。

| 环节 | Legado | 原生 `boobox/v1` | 提取范围与检查点 |
| --- | --- | --- | --- |
| 来源 | `bookSourceName`、`bookSourceUrl`、`enabled` | `format`、`id`、`name`、`url`、`enabled` | `url` 也是脚本判断原站的依据 |
| 搜索请求 | `searchUrl` 及尾部请求选项 | `search.url`、`method`、`body`、`charset` | 展开 `{{key}}` 和 `{{page}}`，检查实际请求方法和编码 |
| 结果列表 | `ruleSearch.bookList`、`name`、`bookUrl` | `search.list`、`name`、`bookUrl` | 先选结果行，逐行提取。缺书名或书址的行会跳过 |
| 详情 | `ruleBookInfo.init`、`name`、`intro`、`tocUrl` 等 | `bookInfo.init`、`name`、`intro`、`tocUrl` 等 | `bookInfo` 可写 `{}`。未给出目录地址时使用详情页。搜索和详情都可提取 `author`、`kind`、`wordCount`、`lastChapter`、`coverUrl` |
| 目录 | `ruleToc.chapterList`、`chapterName`、`chapterUrl`、`nextTocUrl` | `toc.list`、`name`、`url`、`nextUrl`、`reverse` | 章名和链接相对每行读取，下一页链接从整页读取。列表前的 `-` 表示倒序 |
| 正文 | `ruleContent.title`、`content`、`nextContentUrl` | `content.title`、`content.content`、`content.nextUrl` | 章名可省略。正文可取 `textNodes`、`text` 或 `html`，分页只追踪同章的下一页 |

原生列表和 `bookInfo.init` 用字符串定位范围。普通字段用对象描述，`kind` 决定如何解释 `expr`。`css` 选择元素，省略 `attr` 时读取文本，空 `expr` 可直接读取当前行。`json` 读取路径，`template` 拼接字段，`const` 返回固定值。可配 `regex` 和 `replacement` 做一次清洗。组合字段使用 `parts`。具体提取行为见[提取器](../src-tauri/src/rules/extract.rs)。

## 完整转换示例

下面是虚构站点的规则示例，可粘贴到书源页检查导入结果。books.example 没有真实书库。

### Legado 输入

~~~json
{
  "bookSourceName": "示例书站",
  "bookSourceUrl": "https://books.example",
  "searchUrl": "/search?q={{key}}&page={{page}}",
  "ruleSearch": {
    "bookList": ".result li",
    "name": "a@text",
    "bookUrl": "a@href"
  },
  "ruleBookInfo": { "name": "h1@text", "tocUrl": ".all@href" },
  "ruleToc": {
    "chapterList": "#catalog li a",
    "chapterName": "text",
    "chapterUrl": "href",
    "nextTocUrl": "@css:.pager a:contains(下一页)@href"
  },
  "ruleContent": {
    "content": "#nr@html",
    "nextContentUrl": "@css:.nr_page a:contains(下一页)@href"
  }
}
~~~

### 原生输出

下面给出等价的原生规则。这个例子中，搜索地址从站点根目录展开，目录列表已经选中 `a`，所以章名和链接直接读取当前元素。两个 `nextUrl` 分属不同页面。

~~~json
{
  "format": "boobox/v1",
  "id": "src_a17c705d6355f073",
  "name": "示例书站",
  "url": "https://books.example",
  "enabled": true,
  "search": {
    "url": "https://books.example/search?q={{key}}&page={{page}}",
    "list": ".result li",
    "name": { "kind": "css", "expr": "a" },
    "bookUrl": { "kind": "css", "expr": "a", "attr": "href" }
  },
  "bookInfo": {
    "name": { "kind": "css", "expr": "h1" },
    "tocUrl": { "kind": "css", "expr": ".all", "attr": "href" }
  },
  "toc": {
    "list": "#catalog li a",
    "name": { "kind": "css", "expr": "" },
    "url": { "kind": "css", "expr": "", "attr": "href" },
    "nextUrl": { "kind": "css", "expr": ".pager a:contains(下一页)", "attr": "href" }
  },
  "content": {
    "content": { "kind": "css", "expr": "#nr", "attr": "html" },
    "nextUrl": { "kind": "css", "expr": ".nr_page a:contains(下一页)", "attr": "href" }
  },
  "cookies": []
}
~~~

## 本地联调

在 BooBox 根目录运行以下命令，无需启动转换站或检出其他仓库。

- `cargo test --manifest-path src-tauri/Cargo.toml --lib` 包含[六条静态样本](../tests/fixtures/standard.json)的本地转换和四阶段提取，覆盖 HTML、JSON、字段组合、详情定位和最终请求地址。
- `npm run test:aggregate` 启动临时回环服务，使用[三条虚构聚合书源](../tests/fixtures/aggregate.json)测试 GET、POST、动态请求头、简繁转换、本地数据地址、目录、缓存和正文。运行结束关闭服务。
- `npm run test:frontend` 运行前端回归。上述样本不包含真实账号，测试通过不能证明某一线上站点可读。

## 请求与分页

### 搜索与请求头

普通搜索默认使用 GET。原生表单搜索使用 `search.method` 为 `POST` 和非空的 `search.body`，例如 `q={{key}}&page={{page}}`，关键词默认按 UTF-8 编码，也可以指定 `search.charset`。请求引擎遇到以 `/` 开头的静态搜索地址时，按书源协议、主机和端口补全。排查特殊字符时可以用 `A&B` 检查编码，参数值应为 `A%26B`。

交付规则的静态 `header` 支持 `User-Agent`、`Accept`、`Accept-Language` 和受限的 `Referer`。书源为 `https://books.example/path` 时，`Referer` 只能写 `https://books.example/`，必须是同源 HTTPS 根地址，保留末尾斜杠，不能附路径、查询串或凭据。不要把 `Cookie`、`Authorization` 或登录状态写进交付文件。`cookies` 省略或写 `[]`。动态请求头由 `scripts.fields.header` 提供，静态头值中不能嵌脚本。

动态搜索脚本可返回 `/search,{"method":"POST","headers":{"Content-Type":"application/json"},"body":"{\"q\":\"demo\"}"}`。选项按 JSON 解析，仅本次主搜索有效。GET 不接受正文。动态 GET 和 POST 发往原站以外的目标前都会核对授权。名称型标识没有默认原站。正文为字符串，未指定 Content-Type 时沿用表单类型。动态搜索选项仅允许 Accept、Accept-Language、Content-Type、User-Agent、xss、xst、data-decrypt，空 Cookie 占位符会被忽略。非法选项报 `SCRIPT_SEARCH_ADDRESS`，不会退回 GET。受限本地 JSON 地址单独解析。

搜索首请求支持 `{{encodeURIComponent(key)}}`（按 UTF-8 编码，空格为 %20）和 `{{page > 1 ? '/' + page : ''}}`（首页不附加页码）。模板中还可使用只含 `page`、整数、括号和 `+ - *` 的纯整数表达式，例如 `{{(page-1)*10}}`。这里不会求值任意 JavaScript。搜索地址或请求体仍有未展开的双花括号时，先报模板错误，避免发送无效请求。

### 动态目录和后续页

假设详情返回 `{"title":"示例小说","gid":42}`，目录端点需要表单字段 `gid`。可将上面 Legado 示例的 `ruleBookInfo` 换成下列对象。

~~~json
{
  "name": "$.title",
  "tocUrl": "$.gid@js:'/list,'+JSON.stringify({method:'POST',body:'gid='+result})"
}
~~~

转换后的原生规则中，对应的三个顶层字段如下。这是局部示例，需与搜索、目录和正文等字段一起使用。`useRaw: false` 表示脚本接收前一步提取的 `gid`。本例需要交付标准 `1.3.0`，使用的脚本能力在 ABI `1.0` 已可用。

~~~json
{
  "bookInfo": {
    "name": { "kind": "json", "expr": "title" },
    "tocUrl": { "kind": "json", "expr": "gid" }
  },
  "scripts": {
    "library": "",
    "fields": {
      "ruleBookInfo.tocUrl": {
        "code": "'/list,'+JSON.stringify({method:'POST',body:'gid='+result})",
        "useRaw": false
      }
    }
  },
  "runtime": { "abi": "1.0", "compat": ">=1.0 <2", "primitives": [], "patches": [] }
}
~~~

这个详情脚本返回 `/list,{"method":"POST","body":"gid=42"}`。引擎先拆分请求选项，再相对详情响应地址解析 `/list`。POST 需要字符串请求体，默认使用表单类型，头字段受动态搜索相同的限制。这里发出的是目录主请求，书源使用以下按需授权流程调用 `java.ajax` 等接口。

- 请求体和这次请求的专用头只在内存中交给目录首页。刷新需要重新取详情来生成请求。后续 `toc.nextUrl` 使用 GET，不沿用首页请求体或专用头。目录 POST 不能与 `toc.render` 或 `frontGuard` 联用。这种写法不适用于章节 POST。
- 目录分页使用 `ruleToc.nextTocUrl`，Rust 最多读取 300 页。核对分页边界是否缺章、重复、倒序，尤其要看末页和末章。
- 正文分页使用 `ruleContent.nextContentUrl`，每章含首页最多 20 页。选择器要限定到正文翻页区的“下一页”，避免拼入“下一章”。普通 HTTP 后续页获取失败时可能保留已有段落，所以非空正文也要核对结尾。

### XPath

常用 XPath 可转换为本地选择器，包括 `//*[contains(@class, 'bookbox')]`、`//dd[a]`、`@XPath:.//a/@href` 和字段末尾的 `contains(text(), '下一页')`。文本筛选会读取匹配元素的后代文本。复杂谓词、位置和组合仍需按页面核对。

## 原生静态标准 1.2 的详情定位

`bookInfo.init` 可省略。HTML 示例 `#info` 表示在第一个匹配元素内提取详情，JSON 示例 `json:$.data.book` 表示从该对象读取字段。裸路径 data 根据响应类型解释。详情中的相对链接仍以最终响应地址解析。

若指定的容器不存在或路径返回数组、标量，详情会报错。先核对响应中是否存在该容器，再检查字段是否仍使用了整页路径。多条并列的 meta 标签需要共同父节点。使用详情定位需要支持静态标准 1.2 的客户端。

直接导入 Legado 时，本地转换器支持常见静态 `ruleBookInfo.init`。脚本初始化由独立 JS 引擎执行，无法识别的组合初始化会产生警告。原生动态规则还可在 `scripts.fields` 中提供键名为 `ruleBookInfo.init` 的脚本，运行结果必须能解析成 JSON 对象。静态 `bookInfo.init` 里不能直接放脚本。

## 原生静态标准 1.1 的组合字段

本地转换器把 Legado 字段组合 `||`、`&&`、`%%` 分别映射为原生字段的 `fallback`（首个非空值）、`concat`（去空后换行合并）和 `interleave`（逐行交错）。例如 `{"kind":"fallback","expr":"","parts":[{"kind":"css","expr":"a","attr":"title"},{"kind":"css","expr":"a"}]}` 先读 title，缺失或清洗后为空时再读链接文字。每个分支读取同一行或文档，正文按各分支全部匹配项提取。原生每组 2 至 32 项，可嵌套。转换器从 Legado 解析 `||` 时最多取 12 个备选。组合后可再做一次父级正则清洗。

组合仅适用于标量字段，列表沿用原有语法。先按顶层 `||` 分备选，再处理 `&&` 和 `%%`。引号、括号、过滤器和模板内的运算符不会拆分字段。每组最多 12 个备选或 32 个合并分支。验证命令见[本地联调](#本地联调)。

## 字段模板

JSON 列表可用 `$.data.list[*]`，原生列表路径写作 `json:$.data.list[*]`。`$.data.chapterListWithVolume[*][*]` 和 `$.volumes[*].items[*]` 会逐层展开数组。字段相对单条记录读取。裸键名如 `title` 取决于上下文，容易与 HTML 属性混淆时显式使用 `$.title`。

| 模板原文 | 含义 |
| --- | --- |
| `/book/{{$.bookId}}/{{$.chapterId\|\|$.id}}` | `chapterId` 缺失或为空时尝试 `id` |
| `{{baseUrl}}`、`{{@json:id}}` | 当前响应网址、当前记录的 `id` |
| `{{$.items[0].id}}`、`{{$.items[-1].title}}` | 数组第一项的 ID、最后一项的标题。负索引仅支持 `-1` |
| `{{$..score}}` | 递归查找第一个同名键，深度上限 32，最多检查 8192 个节点 |
| `{{$.kind##_##,}}` | 把下划线替换为逗号 |
| `{{$.intro##\s+##<br>}}` | 把连续空白替换为 `<br>`。写入 JSON 字符串时反斜杠要写成 `\\s+` |

[字段模板实现](../src-tauri/src/rules/template.rs)每个模板最多处理 32 个占位符，只拼接非空字符串、数值和布尔值。必要字段没有可用值时返回空值。占位符内的清洗支持有限的字面替换和连续空白，不执行任意正则或 JS。跨页面变量、`@get:`、`@put:` 及带 POST 参数的章节模板超出此语法。

## 选择器示例

- `.chapter.1@li a[-1]` 取第二个章节区中最后一个匹配链接。索引从 0 起算。`li!0:-1` 排除同级首尾两项。
- `class.s2 wid@a@href` 转为 `.s2.wid a`，取链接的 href。两项类名在同一元素上。
- `class.novelslist2@li!0` 排除第一个同级 li。`id.list@tag.dd!0:1:2@a` 排除前三个同级 dd，再选择链接。如果目录分多个父节点，CSS 位置按各自父节点计算，可能与原始列表索引不同。
- a.1、tag.a.1 和 tag.a.-1 会按当前范围的匹配顺序取第二个、第二个和最后一个元素。转换后的 :eq(n) 仅供栖页提取器使用，waitFor 仍需填写标准 CSS。
- 如果列表已经选中链接，用 `text` 和 `href` 直接读取当前元素。
- 可用 `@css:.item a@href` 显式指定 CSS。支持部分 JSON 字段路径和 `##正则##替换`，复杂组合请逐项核对。

## 书源运行模式

设置 → 正文与缓存可选择运行模式。同站点仍按序请求。已有请求不会因降低并发而中断。章节预取取用户设置和下表上限的较小值。离开阅读页或页面转入后台会停止自动预取，手动批量缓存单独管理。

| 模式 | 网络并发 | JS 任务 | 普通预取 | 动态预取 | 桌面动态页面 |
|---|---:|---:|---:|---:|---:|
| 省电 | 4 | 1 | 1 | 0 | 1 |
| 均衡（默认） | 8 | 2 | 3 | 1 | 1 |
| 高性能 | 16 | 4 | 5 | 2 | 2 |

Android 的动态网页共用一个原生通道，始终串行。数值为调度上限，不代表功耗实测结果。

## 单站垫片与内核

内置历史站点规则以完整 Legado 书源保存在 [qidian.json](../src-tauri/src/rules/qidian.json)、[deqi.json](../src-tauri/src/rules/deqi.json) 和 [washai.json](../src-tauri/src/rules/washai.json)，可直接导入，不依赖转换器特判。番茄的登录地址、试读与付费识别保留在 [fanqie.rs](../src-tauri/src/rules/fanqie.rs)。[builtin_rules.rs](../src-tauri/src/rules/builtin_rules.rs) 只负责旧版自动适配记录的幂等迁移和旧版失效规则的更新提示，不参与普通导入改写。编写新规则时按下面的顺序选择实现，避免把站点特例累积进公共兼容层。

1. **先用声明式规则。** 普通请求、选择器、字段组合、JSON 模板和分页优先交给 Rust。原站已有直接可读的 HTML 或 JSON 时，先验证这条路径。只有网页本身要执行脚本才能生成数据时才考虑 WebView。
2. **复用已有能力。** 脚本通过公共兼容层调用受限的[内核接口](../src-tauri/src/rules/primitives.rs)。`runtime.abi` 和 `runtime.compat` 声明版本要求，`runtime.primitives` 列出所需能力，可用名称包括 `net.request`、`store`、`codec`、`device`、`text`、`ui`、`render`、`log`。声明能力不会授予联网或登录权限。
3. **单站差异随规则交付。** 优先用书源自身的字段和脚本表达差异，确有必要时在原生规则中绑定单站垫片。`runtime.patches` 随该规则进入隔离环境。[绑定检查](../src-tauri/src/rules/site_shim.rs)覆盖书源 ID、地址、脚本摘要、功能名和垫片代码。每源最多 32 段，每段最多 32 KiB，总量最多 64 KiB。匹配后仍需复核 `SITE_SHIM`，绑定错误报 `SITE_SHIM_INVALID`。
4. **多站重复使用时再提炼。** 用不同站点的输入和预期输出写回归测试。行为稳定后在 Rust 实现通用能力，随 App 发版。旧规则和已导入的垫片需要单独复验。

简繁转换 java.t2s 和 java.s2t 由 Rust 的 `text` 能力提供。

[公共兼容层](../src-tauri/src/rules/runtime/legado-compat.js)负责脚本接口映射。隔离环境依次加载内核接口、公共兼容层、单站垫片、`jsLib` 和阶段脚本。旧脚本源可沿用本地导入路径，缺少 `runtime` 时无法满足新版动态交付要求。

App 随安装包提供兼容脚本，无需另填服务器地址。启动时只在本机[校验旧版本留下的缓存](../src-tauri/src/rules/shim.rs)，缺失或无效时使用内置版本。单站垫片始终按不可信书源脚本处理。

## 独立 JS 引擎

导入时保留原规则，把支持的脚本字段记录在 `scripts.fields`。静态阶段不启动 QuickJS。搜索入口、搜索结果、详情、每页目录、每页正文分别创建临时上下文。支持内联 `jsLib`、单段 `@js:` 和 `<js>`，例如 `b@text@js:result.trim()`。同页复用表达式，跨页不共享全局变量。脚本在工作线程运行，限制每个 JS 堆 32 MiB，栈 384 KiB，单段脚本 128 KiB，按页约 2 秒中断检查（不含补充请求等待）。原生解析时间不受 JS 中断机制的精确控制。

- 输入有 result、baseUrl、key、searchKey、page（当前首个搜索页为 1）、chapter.title、source.getKey()。单独脚本的 result 为原始页面或当前行文本，串接时为前一步的结果。replaceRegex 脚本接收已提取的正文。
- java.getString、getStringList、getElements、getElement 解析当前行或页面。元素为 HTML 字符串，不具备 Jsoup 对象的全部方法。支持同页 java.get、java.put、source.get、source.put。java.log 不记录私人数据。
- 阅读阶段支持受限的本地 JSON 交接地址。登录表单只在客户端按用户操作执行。书源脚本不能直接取得 Tauri、文件、任意 Java 类或网页 DOM。

### 脚本联网授权

[授权实现](../src-tauri/src/rules/consent.rs)以书源 ID、脚本版本和目标站点为单位，原生弹窗由前台操作触发。书源声明、后台任务和 WebView 页面不能替用户授权。站点按协议、主机和有效端口区分。

| 操作 | 客户端行为 |
| --- | --- |
| 普通搜索和章节请求 | 常规公网阅读可以跨站。敏感参数、未知结构或转发正文可能需要确认。新授权同时覆盖脚本补充请求和跨源 HTTPS 动态认证头。 |
| 脚本补充请求 | 精确同源、匿名 HTTPS GET 和 HEAD 默认允许。跨站、POST 或自定义请求头按书源申请脚本信任。 |
| 动态认证头 | 可在 HTTPS 请求中使用脚本计算的签名和 Token。跨源时要求脚本信任，包含 www 与裸域名之间的变化。静态登录头和未绑定域名的 Cookie 仅发送至原站 HTTPS。 |
| 无界面 CLI | 默认禁止脚本补充请求。显式打开 scriptGet 后只接受原站或明确目标的匿名 HTTPS GET。不会读取客户端授权。 |

「同意此地址」限定当前站点。「同意所有地址」包含今后新增的公网目标。两种选择都覆盖对应范围内的阅读、脚本请求和后台访问。旧版仅阅读授权保持原范围。敏感地址保存与跨站转发敏感正文仍单独确认。用户授权所有地址后，能读取令牌的脚本有能力把它发往其他 HTTPS 站点。请只对可信书源使用。

书源详情显示阅读和脚本授权、撤销入口以及本次启动内最近请求的最多 12 个站点。本次启动内最近一次预读授权受阻的站点和原因也会显示在这里。记录不包含路径、参数、正文或头值。授权仅保存在本机，不随备份或同步传输。更换站点、字段脚本、登录脚本、垫片或公共兼容层后需要重新确认。

普通阅读使用按书源隔离的内存 Cookie，HTTP 不发送登录 Cookie。脚本补充请求不复用阅读会话，不跟随跳转，禁止 HTTP 携带敏感头或正文。每个脚本会话最多 16 次补充请求，正文上限 256 KiB，响应上限 1 MiB。普通 HTTP 客户端直接连接经校验的公网地址，不使用系统代理。WebView 与既有站点适配器是单独的执行路径。

## 正文需要登录

对于番茄，引擎在书源脚本改写正文之前，先读取站点响应自带的 `chapterData`（HTML 为 `window.__INITIAL_STATE__` 中的数据，也兼容直接返回 JSON）。当 `isChapterLock` 为真、`chapterWordNumber` 表明应返回完整字数，而 `content` 实际明显不足（低于声明字数的 60%）时，判定为网页版试读片段。`needPay` 或付费标记为正时归为付费章节。实测网页版登录后（`sessionid` 等 Cookie 已有效，`/api/user/info/v2` 也能返回用户信息）番茄仍只返回约 200 字试读，`/api/reader/full` 也不解锁。因此这里不显示登录按钮，只说明“番茄网页版第10章以后只提供试读片段，登录网页版也不能解锁”，建议换源或使用番茄 App。判定不依赖某个书源作者附加的提示文案，因此改用其他番茄书源、脚本没有提示时同样有效。正文不完整时不会进入正文缓存。旧版本已经缓存的登录截断片段会在读取时被忽略并重新请求，避免旧缓存挡住新的提示。

其他站点还会在正文请求返回 HTTP 401，或最终跳转到登录页时给出登录提示。阅读页不会自动跳出登录窗口，只在正文错误区显示“登录并继续”按钮。点按钮后才打开该书源的登录窗口，完成后自动重载当前章。Android 用主 WebView 打开登录页时，会把当前章节写入地址，返回后仍停在这一章并自动重试。Android 登录页底部提示条还提供“获取登录状态”按钮，点击后立即采集当前 WebView 的 Cookie，不必依赖系统返回键。按返回键的旧路径保留。番茄书源即使没有提取到 `loginUrl`，也内置了官方网页登录地址，因此仍可从书源详情登录。但该登录不能解锁网页版第10章后的正文。未配置登录地址的其他书源会提示先到书源详情填写。登录窗口会按窗口宽度缩放登录表单，并提供缩放按钮。桌面端还支持 `Ctrl` + 滚轮缩放。

登录窗口收集的是站点完整 Cookie（保留 Path，并按请求路径筛选发送）。桌面端从共享 WebView Cookie 存储读取整个站点的 Cookie，避免登录跳转后的子域或路径 Cookie 被漏掉。Android 则在登录跳转过程中累计当前 URL 可见的 Cookie。登录成功后只清除该书源的正文缓存，不退出其他书源的登录态。

番茄的来源调研、完整实现说明和已经踩过的坑见 [fanqienovel.md](fanqienovel.md)。

## 阶段 WebView

需要页面脚本执行的搜索、详情或目录，可以在对应规则上使用与正文相同的 `render` 选项。`boobox/v1` 写为 `search.render`、`bookInfo.render` 或 `toc.render`。未写 `waitFor` 时，搜索和目录试用 `search.list`、`toc.list` 中的标准 CSS 部分，详情试用书名选择器。复杂选择器请显式填写。

App 直接导入时，Legado 的 URL 选项 `{"webView":true}` 会在 `searchUrl`、`ruleSearch.bookUrl`、`ruleBookInfo.tocUrl`、`ruleToc.nextTocUrl` 或原有的章节规则处转换为对应阶段的 `render`。`webJs` 仍不执行。它需要注入网页并执行任意脚本，不属于声明式渲染。阶段渲染只在对应用到的页面运行站点自己的 JS，再由引擎内置轮询脚本读取渲染后的 HTML，不把书源脚本注入页面。

WebView 会启动浏览器内核、加载完整页面资源，比普通 HTTP 更耗时间和内存。只在页面确实依赖 JS 时开启。同一阶段的分页仍逐页执行，Android 的隐藏 WebView 始终串行。不要默认为所有书源打开。

### FrontGuard 目录 API

对于使用原生 FrontGuard 适配、且目录接口与章节接口共用浏览器证明会话的站点，可在 `frontGuard` 中声明 `tocApiPath`，并在规则里显式提供 `frontGuard` 配置。内置 [washai.json](../src-tauri/src/rules/washai.json) 即通过 `frontGuard.baseUrl` 显式启用。`frontGuard` 不再按域名自动开启：导入时校验 `baseUrl` 为 HTTP(S) 地址且与书源网址同站，否则给出警告并忽略；配置格式错误同样忽略并警告。本地导入、保存、重新加载及按新版转换器重新转换都会保留该声明，未声明的同域书源不会启用 FrontGuard，也不会被改写正文规则。可选 `tocApiLimit` 默认 5000，范围 1–50000。引擎复用同一签名会话请求目录 JSON，按 `data.total` 继续取后续页，再转换为 `#bookIndexList > li[data-index-id]` 的 HTML，因此现有 `toc.list`、`toc.name`、`toc.url` 选择器不变。

当前适配的请求参数为 `bookId`、空 `indexId`、`curr`、`limit` 和 `orderBy=index_num asc`。`bookId` 从 `indexList-<bookId>.html` 或 `indexList/<bookId>/<page>.html` 目录地址解析。服务端可能把 `limit` 压到自身页大小。书海阁实测请求 5000 时仍返回 `pageSize=100`，所以大目录依然需要多页请求，不会自动变成一次请求。其他站点需要自己的适配器或使用上面的阶段 WebView。启用后首次目录请求由该适配器完成。`toc.render` 同时存在时目录 API 优先。

## 动态正文

默认使用普通 HTTP。动态模式要求 HTTP(S) 地址。静态规则限同源，含脚本的书源经用户确认可加载其他站点，渲染结果必须和本次目标同源。下方示例是 Legado 的 `ruleContent` 对象。原生 `boobox/v1` 把相同的 `render` 放进 `content` 对象，正文提取仍使用字段对象。章节链接或正文选择器尾部的 `,{"webView":true}` 也会启用，显式 render 优先。此设置只影响正文及其分页。

~~~json
{
  "content": "@css:#chapter-content@html",
  "render": {
    "mode": "webview",
    "waitFor": "#chapter-content",
    "minTextLength": 1,
    "stableMs": 1500,
    "timeoutMs": 20000,
    "autoScroll": true
  }
}
~~~

独立 WebView 加载网站脚本。waitFor 默认取正文 CSS，必须是浏览器可用的 CSS。其余默认值如示例，autoScroll 默认关闭。WebView 超时范围 1–300 秒。请求超时设置和单源 `timeoutMs` 的可选范围为 3–300 秒。仅分块加载的页面建议开启滚动。文本和页面高度稳定后再按已有规则提取，稳定并不能保证内容完整。核对首尾段，遇到登录或验证请停止检测。渲染后由独立 JS 环境处理书源脚本。WebView 导航不转发自定义请求头，也不支持 POST 章节。跨站目标遵循上面的[脚本联网授权](#脚本联网授权)规则。

可选 `pageInfo` 指向显示“第 N/M 页”的标题元素。设置后仅跟随同章节的 `page` 参数逐页读取：首页必须为第 1 页且总页数不超过 20 页上限，后续页逐一核对页码、总页数和是否重复。页码不符、跳页、缺页、总页数变化、后续页为空或串章时整章报错，不保存半章。只有正文静态内容为空且网页脚本确实会填充正文时才开启动态模式。

## 章名、正文净化与换源

- 目录、阅读页、书签和缓存统一整理章名，去掉章节标题前的书名、卷名与重复的正文标记，保留标题中的正常用语。例如 `廓晋>第12章勃勃生机` 显示为 `第12章 勃勃生机`，`第十三卷 第一百八十三节` 显示为 `第一百八十三节`。数据库保留原目录，显示时规范化。
- 阅读和朗读共用正文净化规则，过滤独立成行的站点广告、最新网址、催更页尾、重复章标题和“本章完／下一页”等提示，保留对话与正文中的正常句子。书源自带的静态 `replaceRegex` 仍先在其提取阶段应用，受限 QuickJS 清洗只对合法规则生效。
- 换源分为预览和确认。书源详情已保存同源搜索结果时可继续选择。没有记录时不再列出全部书源，只显示“重新搜索”。点击后在换源框内直接搜索全部已启用书源（当前源只作为进度基准），可修改书名并重新搜索。它与搜索页共用书源检索，每返回一个书源就即时显示该源的进度和结果，不必等全部书源结束，搜索页另外保留搜索历史与书架匹配，输入为空时直接展开搜索历史。点击结果后读取目标源完整目录，可用章名、规范化副标题和前后相邻章定位原进度，不直接按序号硬套。同名或缺少标题时交由预览选择。预览按先前的同源位置、可靠章名匹配、原书目录未加载时按当前阅读章节序号、末章的顺序定位。按序号定位时提示未找到可靠的对应章节。换源预览目录支持搜索和定位，并可用图标按钮跳到目录顶部或底部。预览保留搜索结果供返回。
- 搜索页和换源框每次完成的源检索都会按查询书名保存返回的公开书籍信息（最多 24 次查询、每次 100 条），并保留此前已确认换源的书源结果。再次打开换源时优先显示该书最新搜索结果，可直接点“预览切换”。关闭重开或重启应用后仍保留，不必重新搜索。停用的书源和当前书源不进入候选列表。该缓存只记录搜索结果，不改变书架、目录、阅读进度或正文缓存。搜索历史仍是单独的关键词列表。
- 搜索页点击书源结果进入书籍预览页，“加入书架”右侧有“目录”。目录从书源临时读取完整目录（已有书架的书直接读取已保存目录），搜索预览保持正序，可按章名或章序号搜索，并用定位跳到匹配章或当前进度章。书籍详情页的“目录预览”默认倒序（最后一章在前），也可切回正序。其“全部章节”和“打开完整目录”打开完整目录时沿用倒序，搜索预览的完整目录仍保持正序。搜索和换源目录不再显示排序按钮和当前进度面板，改用图标按钮到顶或到底。完整目录不再显示预览提示，章节操作统一称为“阅读”。搜索页的书源结果和换源搜索结果都显示最新章节。书籍详情页的“全部章节”和“打开完整目录”点击章节后直接进入阅读页并从该章开始，会正常保存阅读进度。搜索预览和换源预览的目录点击章节仍只在弹层内临时阅读，不加入书架、不切换书源，也不改变阅读进度或正文缓存。
- 搜索预览和换源预览的目录内阅读只读取目标章节，不写书架、目录、正文缓存或阅读进度。点击“选为起读章”只改变待确认位置，必须再点“确认换源”才入库。确认后原子切换目录和进度。旧位置按书源与书址保存，返回旧源时可恢复。旧源进度超出新源末尾时定位到末章并提示，可另选起读章。
- 阅读页右上角只保留一个“更多”（`⋯`）按钮，菜单内集中提供复制本章链接、换源、下载后续章节和重新加载本章。复制的是当前章节解析后的完整 URL。换源与书籍详情共用同一套搜索、预览目录、选起读章与确认流程，确认后重新加载新源目录并停留在所选章节，书签迁移规则一致，正在朗读时会先停止。
- 手动或批量检测会先比较保存的转换器版本。若导入的 Legado 原规则来自旧版本地转换器，会从 `raw_json` 重新转换后检测，保留手动设置的启用状态、登录 Cookie、自定义 UA／请求头、超时及非旧版动态配置。原规则不丢弃，便于后续升级再次转换。旧版内置适配的起点、得奇、书海阁记录会在此步骤幂等迁移为内置规则并写回 `raw_json`，保留用户改过的规则分组和其他字段；之后重复检测不会再次改写。

## 实机样例

以下记录来自 Android 真机独立目录中的 Rust 内核，未替换手机上安装的栖页。样例只反映当次页面和指定规则，未开启脚本补充请求。

| 样例 | 实际验证内容 | 仍需核对 |
| --- | --- | --- |
| 156 中文网 | 人工改为静态规则，用「斗罗天幕」搜索命中 1 本。目录 7 页共 137 条，包含公告。首章 87 段、2002 字，与当次公开页面核对一致 | 首章只有一页。两页拼接和排除“下一章”用模拟页面验证。宽泛关键词「斗罗」曾超时 |
| 百度小说 | 用单独编写的目录验证规则搜索「三国」，命中 10 本。《三国演义》通过动态 POST 取得 120 条目录记录 | 未执行原源脚本，实际章节正文未验证。只能确认这条目录请求可行 |

156 中文网这次使用 `https://m.156zwdd.cc/Search/{{key}}` 搜索，封面取 `.xsfm img@src`，目录翻页限定为 `@css:#zjlb .pagelink a:contains(下一页)@href`，正文取 `#nr@html`，正文翻页限定为 `@css:.nr_page a:contains(下一页)@href`。这些选择器来自人工核对页面，直接转换原源时仍需检查实际输出。

## 兼容性抽样

在 `src-tauri` 下将 `BOOBOX_CORPUS` 设为本地 JSON 数组文件路径，多个路径用系统路径分隔符分开，再运行 `cargo test --lib corpus_audit -- --ignored --nocapture`。按原名称和地址去重，统计搜索入口、搜索列表和必需字段、目录与正文字段的静态候选数。各失败类别可重叠。另列生成 JS 计划的书源总数，以及原静态检查缺失项均能对应到脚本的待验证数。后者没有执行脚本，不能计为通过。此检查不访问站点，不判断详情、脚本后处理、模板、认证与正文完整性，不能据此推算全部书源可读率。

## 常见限制

仅兼容部分 Legado 脚本接口。复杂 XPath、动态请求、依赖脚本计算的字段和复杂索引不能保证等价。超时、登录要求和站点限流应先处理网络或账户问题。不要把账号、密钥、Cookie、完整请求头或私人阅读记录提供给第三方。复制诊断后先核对内容，再交给助手。

参考 [Legado-E 源规则帮助](https://github.com/Luoyacheng/legado-E/blob/main/app/src/main/assets/web/help/md/ruleHelp.md)、[转换器](../src-tauri/src/rules/legado.rs) 和 [提取器](../src-tauri/src/rules/extract.rs)。

## 检测和修复

在书源详情点击「使用」后面的书名选择检测书名，再点击「校验」。点击「查看日志」展开校验信息。校验书名默认是「诡秘之主」，超过 5 个字时显示省略号。列表的「校验通过」表示搜索、详情、目录均成功且获取了非空正文。「网站人机验证」单独控制网站要求输入验证码时的行为。

「检测全部书源」按顺序使用各书源上次校验的书名，没有历史时默认使用「诡秘之主」。加入书架只会更新未检测的书源，不会覆盖已有失败记录。

校验失败时，在日志面板底部点击「复制修复提示词」。分享前检查原规则中是否含私人地址或脚本内的凭据。[书源修复技能](../skills/boobox-source-repair/SKILL.md) 会指导 Agent 检查规则并返回完整 JSON。静态检查通过后仍要在栖页用原书名验证。

粘贴修复结果后核对覆盖提示。Legado 按原始名称和地址识别，栖页自有格式按 ID 识别并核对地址。确认后保留书架关联和启用状态，清空旧检测结果。没有出现覆盖提示时，请检查原始名称和地址是否被改动。
