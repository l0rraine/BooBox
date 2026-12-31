# 栖页书源规则与 legado-rule-converter

手里有 Legado 书源时，可以直接在栖页导入。需要检查兼容性、生成可分发的原生规则或在服务器试跑时，再用独立的 `legado-rule-converter`。**导入成功只表示配置已保存。** 确认可读需要用同一本书走完搜索、详情、目录、正文，再核对目录末章和正文首尾。

- 编写规则可从[字段对照](#字段对照)和[完整转换示例](#完整转换示例)开始。
- 公共服务器的权限、限流、数据保护和应急操作见[书源转换服务安全说明](source-server-security.md)。
- 使用转换服务可看[转换器接口与验收](#转换器接口与验收)和[本地联调](#本地联调)。
- 排查动态书源可看[请求与分页](#请求与分页)、[单站垫片与内核](#单站垫片与内核)、[脚本联网授权](#脚本联网授权)和[阶段 WebView](#阶段-webview)。
- 校验失败可看[检测和修复](#检测和修复)、[实机样例](#实机样例)和[书源修复指南](source-repair.md)。[兼容设计与验收](legado-compatibility.md)记录演进过程，[早期协议](source-protocol/README.md)保留历史样本。

## 两条导入路径

| 入口 | 处理过程 | 交给 App 的内容 |
| --- | --- | --- |
| App 直接导入 | [导入命令](../src-tauri/src/lib.rs)在本机识别格式。Legado 规则默认由 [Rust 转换器](../src-tauri/src/rules/legado.rs)转换，原生规则直接反序列化 | 单个 JSON 对象或数组。ZIP 备份走「设置 → 备份与恢复」中的 Legado 合并导入 |
| 独立转换服务 | 同级仓库 `legado-rule-converter` 的 `src/pipeline.ts` 解析输入，`src/core/assemble.ts` 组装执行计划并生成原生规则，`src/core/standard.ts` 做交付检查 | 逐项核对报告，取 `data.items[i].rule` 对象。多源可把核对过的对象组成数组 |

两条路径最终都由 App 的 [Rust 引擎](../src-tauri/src/rules/engine.rs)读取规则。新设备默认在本机转换。两端的转换能力有差异，例如组合字段。排查时先记录实际导入的格式和规则版本。

**覆盖已有书源时保留身份。** Legado 按去除首尾空白的原始名称和地址生成 ID，地址末尾的 `/` 也参与计算。原生规则保留原有 `id` 和 `url`，同一 ID 对应不同网址会被拒绝。使用服务转换前另存原始 Legado 文件，App 收到的原生对象只包含交付内容。本机转换的规则可在后续检测中从保存的 `raw_json` 重新转换。服务器转换的规则保留原始 JSON 和服务器报告，后续本机校验沿用服务器规则。

### 在 App 中启用书源校验服务器

进入「设置 → 正文与缓存 → 书源校验服务器」，打开开关，选择「公共服务器」并点击「测试并保存」。公共服务器 `https://rule.1jia.life` 使用随应用分发的共享 Key，无需填写。选择「自定义服务器」时填写自己的 HTTPS 服务根地址和 API Token。App 用内嵌示例数据测试公共服务的搜索、详情、目录和正文，成功后才保存。自定义服务器仍通过 `POST /api/v1/convert` 测试静态转换。自定义 Token 明文保存在本机应用数据目录的 `source-server.json`，不随数据库备份同步。更换地址时需要重新填写。

启用后，粘贴、文件、链接和二维码导入中的 Legado 规则会分批发送给服务器。App 会移除常见凭据字段，但脚本、网址和自定义字段仍可能包含私密信息，请先检查。原生规则和 ZIP 备份仍由本机处理。

公共模式下，App 默认逐个提交至 `POST /api/v1/analyze`，使用「诡秘之主」作为关键词，执行规则转换、匿名探活和搜索、详情、目录、正文校验。前一步失败会停止后续阶段。详情页单独显示服务器结果，部分通过和未通过的书源如有完整规则仍可导入，在本机换关键词复核。服务器校验不改变本机的检测状态。自定义服务器仍使用静态转换。

公共任务提交限流时，App 按服务器给出的 1 至 5 秒等待时间重试一次。持续限流、连接失败、请求过大或服务器内部错误时，剩余批次转到本机转换。自定义服务器和连接测试不会自动切换。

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

下面的虚构站点用于离线核对转换结果。把第一段保存为 UTF-8 的 `source.json`，按[本地联调](#本地联调)运行。`books.example` 没有真实书库，无需开启探活。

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

下方是转换服务返回的 `data.items[0].rule`，仅调整缩进。这个例子中，搜索地址从站点根目录展开，目录列表已经选中 `a`，所以章名和链接直接读取当前元素。两个 `nextUrl` 分属不同页面。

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

## 转换器接口与验收

### 版本怎么看

| 值 | 用途 |
| --- | --- |
| `schemaVersion` 为 `1.0` | HTTP 响应外层格式。成功读 `data`，错误读 `error.code` 和 `error.message` |
| `manifestVersion` 为 `1.2.0` | 转换器公共规则和阶段约定的版本。`assembly` 是服务端执行计划 |
| `delivery.profile` 为 `boobox/v1`，`delivery.version` 为 `1.3.0` | 生成规则使用的交付标准。`minimumVersion` 表示该条规则需要的最低标准 |
| `runtime.abi` 为 `1.0` 或 `1.1` | 脚本所需的内核接口。请求的 `options.targetAbi` 默认 `1.0`，当前 Rust 内核支持两个版本 |
| `runtime.compat` | 公共 JS 兼容层的版本要求。App 内置 `1.1.0`，核对时以实际加载版本为准 |

转换器按用到的能力提高 `minimumVersion`。`1.0.0` 覆盖基础静态字段，`1.1.0` 增加组合字段，`1.2.0` 增加静态详情定位，`1.3.0` 支持脚本与运行时声明、登录配置及受限的静态 `Referer`。App 能在本地运行的选项可能超出服务端 Schema，例如阶段 `render`。发布前对照转换器的 `manifest/v1/standard.md` 和 `manifest/v1/boobox-static-1.3.schema.json`，再用目标客户端复验。

### 接口与执行范围

| 请求 | 用法 |
| --- | --- |
| `GET /healthz` | 查看 `data.ok`、规则清单版本、队列和可选功能开关。还需单独测试浏览器和 Rust 内核 |
| `GET /api/v1/standard`、`GET /api/v1/manifest` | 分别获取交付 Schema 和公共规则清单，可用 `schemaHash`、`manifestHash` 对照部署版本 |
| `POST /api/v1/convert` | `content` 接受对象、数组或 JSON 文本。默认只做转换，开启 `options.probe` 会访问站点。同步返回 `data.items` |
| `POST /api/v1/analyze` | 提交 `content`、`keyword` 和 `options`，HTTP 202 返回 `data.jobId`。`probe` 和 `verify` 默认开启，可能联网并执行规则脚本 |
| `GET /api/v1/jobs/{id}` | 按 `data.status` 跟踪 `queued`、`running`、`done`、`error`。失败时读 `data.error` |
| `GET /api/v1/jobs/{id}/result` | 任务完成后读取 `data.items`。`done` 仅表示作业结束，每个书源单独判断 |

服务设置 `API_TOKEN` 后，`/api/*` 需要 `Authorization: Bearer …` 或 `X-API-Key`。分析任务的脚本补充请求默认关闭。`options.scriptAjax` 另需管理员直连的 Bearer 凭据、`SCRIPT_AJAX_ORIGINS` 和阶段验证。`options.compareReader` 用于对照预装原源，另需配置 `READER_SERVER_ORIGIN` 和管理员鉴权。服务端配置与手机授权彼此独立。提交前清除凭据、私人地址和阅读记录。只对已获准的样本开启联网和脚本试跑。

### 判断一条规则能否交付

1. 先读 `delivery.status`。`candidate` 可进入试跑，`review` 需人工复核，`unsupported` 表示超出交付标准。缺少 `delivery` 按未检查处理。按 `delivery.reasons[].field` 和 `code` 定位字段，再看 `issues`、`warnings`。例如 `MISSING_FIELD` 要补齐字段，`RUNTIME_UNDECLARED` 要核对运行时声明，`ASSEMBLY_ONLY` 要检查原生输出丢失了哪一步。
2. 再读 `reachability` 和 `verification.steps`。依次定位 `search`、`detail`、`toc`、`content` 中第一个失败阶段。超时、认证、空结果和规则错误分开处理。探活成功只能证明被探测的地址可访问。
3. 查看 `kernelAcceptance`。服务配置 `BOOBOX_KERNEL_BIN` 且有原生规则时优先调用 Rust CLI。只有返回内核与兼容层版本、四个阶段全部成功才记 `passed`。实际验证失败记 `failed`，缺少内核证据记 `unverified`。未配置时可用 TypeScript 试跑 `assembly` 做诊断。已配置的内核调用出错时服务不会再用另一执行器重发。
4. 核对 `rule` 的身份、请求头、脚本和权限，再导入目标 App。用同一关键词、书址和章节复验。登录、授权弹窗和平台 WebView 需要在客户端检查。保留原源直到复验通过。

## 本地联调

示例假设两个仓库同级，使用 PowerShell 和 Node.js 24。已有可用转换服务时可以跳过启动步骤。转换器详细部署方式见同级仓库的 `DEPLOY-OBSCURA.md`。

在 `legado-rule-converter` 根目录启动仅监听本机的测试服务。需要 Rust 联调时，先按下方命令构建内核，并在启动服务的终端设置 `BOOBOX_KERNEL_BIN` 为可执行文件的绝对路径。

~~~powershell
npm.cmd ci --include=dev --include=optional
npm.cmd run build
$env:HOST = '127.0.0.1'
$env:PORT = '8787'
node dist/index.js
~~~

另开终端，在示例 `source.json` 所在目录执行。下面只读取一个规则并发起静态转换，确认候选后将原生对象保存到新文件。若服务开启了鉴权，先在当前终端提供匹配的 `API_TOKEN` 环境变量。

~~~powershell
$base = 'http://127.0.0.1:8787'
$headers = @{}
if ($env:API_TOKEN) { $headers.Authorization = "Bearer $env:API_TOKEN" }
$body = @{
    content = Get-Content -LiteralPath .\source.json -Raw -Encoding utf8
    options = @{ targetAbi = '1.1'; probe = $false }
} | ConvertTo-Json -Depth 10
$response = Invoke-RestMethod -Uri "$base/api/v1/convert" -Method Post -Headers $headers `
    -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($body))
if ($response.data.items.Count -ne 1) { throw '请提供一个书源' }
$item = $response.data.items[0]
$item.delivery | ConvertTo-Json -Depth 10
if ($item.delivery.status -ne 'candidate' -or !$item.rule) { throw '先检查交付报告' }
$out = Join-Path $PWD 'example.boobox.json'
if (Test-Path -LiteralPath $out) { throw '输出文件已存在' }
[IO.File]::WriteAllText($out, ($item.rule | ConvertTo-Json -Depth 100), [Text.UTF8Encoding]::new($false))
~~~

示例应得到 `candidate` 和 `minimumVersion = 1.0.0`。在 BooBox 根目录构建[独立内核](../src-tauri/src/kernel.rs)，将 `$out` 指向刚才导出的文件。以下检查不访问书站。

~~~powershell
$env:CC_x86_64_pc_windows_msvc = 'cl.exe'
$env:CXX_x86_64_pc_windows_msvc = 'cl.exe'
cargo build --manifest-path src-tauri/Cargo.toml --bin boobox-kernel --features kernel-cli
$kernel = (Resolve-Path .\src-tauri\target\debug\boobox-kernel.exe).Path
$OutputEncoding = [Text.UTF8Encoding]::new($false)
$rule = Get-Content -LiteralPath $out -Raw -Encoding utf8 | ConvertFrom-Json
@{ op = 'delivery-check'; rule = $rule } | ConvertTo-Json -Depth 100 -Compress | & $kernel
~~~

CLI 每次读取一份 JSON。`version` 查询版本，`delivery-check` 查看 [Rust 交付判定](../src-tauri/src/rules/delivery.rs)返回的 `delivery`，`runtime-check` 核对运行时依赖。对已获准联网的真实规则，可改用 `op = 'verify'` 并提供 `keyword`、`interactive = $false`、`scriptGet = $false`。顶层 `ok` 表示内核完成调用，阅读结果看 `result.ok` 和 `result.steps`。关闭补充请求时仍会发送主阅读请求。

在转换器根目录运行 `npm.cmd run check:boobox -- ../BooBox` 可用固定样本检查两仓库的配合。对照 BooBox `2bbc565` 和转换器 `a703e61` 时，聚合测试通过，`converter_static_contract` 停在搜索地址断言。转换器已输出 `https://test.invalid/r?x7=A%26B`，测试仍期待 `/r?x7=A%26B`。两者关键词编码一致，后续断言尚未跑完。

## 请求与分页

### 搜索与请求头

普通搜索默认使用 GET。原生表单搜索使用 `search.method` 为 `POST` 和非空的 `search.body`，例如 `q={{key}}&page={{page}}`，关键词默认按 UTF-8 编码，也可以指定 `search.charset`。转换器遇到以 `/` 开头的静态搜索地址时，按书源协议、主机和端口补全。排查特殊字符时可以用 `A&B` 检查编码，参数值应为 `A%26B`。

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
- 目录分页使用 `ruleToc.nextTocUrl`，Rust 最多读取 300 页。转换器的 TypeScript 试跑默认最多读取 3 页目录。核对分页边界是否缺章、重复、倒序，尤其要看末页和末章。
- 正文分页使用 `ruleContent.nextContentUrl`，每章含首页最多 20 页。选择器要限定到正文翻页区的“下一页”，避免拼入“下一章”。普通 HTTP 后续页获取失败时可能保留已有段落，所以非空正文也要核对结尾。

### XPath

常用 XPath 可转换为本地选择器，包括 `//*[contains(@class, 'bookbox')]`、`//dd[a]`、`@XPath:.//a/@href` 和字段末尾的 `contains(text(), '下一页')`。文本筛选会读取匹配元素的后代文本。复杂谓词、位置和组合仍需按页面核对。

## 原生静态标准 1.2 的详情定位

`bookInfo.init` 可省略。HTML 示例 `#info` 表示在第一个匹配元素内提取详情，JSON 示例 `json:$.data.book` 表示从该对象读取字段。裸路径 data 根据响应类型解释。详情中的相对链接仍以最终响应地址解析。

若指定的容器不存在或路径返回数组、标量，详情会报错。先核对响应中是否存在该容器，再检查字段是否仍使用了整页路径。多条并列的 meta 标签需要共同父节点。旧客户端可能忽略 init，转换服务返回的 minimumVersion 为 1.2.0 时请使用支持该版本的客户端。

直接导入 Legado 时，本地转换器支持常见静态 `ruleBookInfo.init`。遇到脚本或组合初始化会发出警告，改用整页提取。原生动态规则还可在 `scripts.fields` 中提供键名为 `ruleBookInfo.init` 的脚本，运行结果必须能解析成 JSON 对象。静态 `bookInfo.init` 里不能直接放脚本。

## 原生静态标准 1.1 的组合字段

转换服务可把 Legado 字段组合 `||`、`&&`、`%%` 分别映射为原生字段的 `fallback`（首个非空值）、`concat`（去空后换行合并）和 `interleave`（逐行交错）。例如 `{"kind":"fallback","expr":"","parts":[{"kind":"css","expr":"a","attr":"title"},{"kind":"css","expr":"a"}]}` 先读 title，缺失或清洗后为空时再读链接文字。每个分支读取同一行或文档，正文按各分支全部匹配项提取。原生每组 2 至 32 项，可嵌套。转换器从 Legado 解析 `||` 时最多取 12 个备选。组合后可再做一次父级正则清洗。

这项能力针对原生字段，列表仍沿用现有语法。直接导入 Legado 的本地转换器尚未生成这些组合字段。只在目标客户端已支持静态标准 1.1 时使用，旧版遇到未知 kind 会无法导入。验证命令见[本地联调](#本地联调)。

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

编写新规则时按下面的顺序选择实现，避免把站点特例累积进公共兼容层。

1. **先用声明式规则。** 普通请求、选择器、字段组合、JSON 模板和分页优先交给 Rust。原站已有直接可读的 HTML 或 JSON 时，先验证这条路径。只有网页本身要执行脚本才能生成数据时才考虑 WebView。
2. **复用已有能力。** 脚本通过公共兼容层调用受限的[内核接口](../src-tauri/src/rules/primitives.rs)。`runtime.abi` 和 `runtime.compat` 声明版本要求，`runtime.primitives` 列出所需能力，可用名称包括 `net.request`、`store`、`codec`、`device`、`text`、`ui`、`render`、`log`。声明能力不会授予联网或登录权限。
3. **单站差异随规则交付。** 当现有内核无法表达某站行为时，在转换器的 `src/core/site-shims.ts` 和 `manifest/v1/compat-registry.json` 核对适配条件。`runtime.patches` 随该规则进入隔离环境。[绑定检查](../src-tauri/src/rules/site_shim.rs)覆盖书源 ID、地址、脚本摘要、功能名和垫片代码。每源最多 32 段，每段最多 32 KiB，总量最多 64 KiB。匹配后仍需复核 `SITE_SHIM`，绑定错误报 `SITE_SHIM_INVALID`。
4. **多站重复使用时再提炼。** 用不同站点的输入和预期输出写回归测试。行为稳定后在 Rust 实现通用能力，随 App 发版，在转换器 `nativeFeatures` 登记最低 ABI 和依赖。为新内核生成规则时省去已接管的垫片，旧内核继续按原条件匹配。已导入的规则需要单独复验。

在转换器 `a703e61` 中，`siteShims` 清单为空。简繁转换 `java.t2s` 和 `java.s2t` 已登记在 `nativeFeatures` 中，由 Rust 的 `text` 能力提供。

[公共兼容层](../src-tauri/src/rules/runtime/legado-compat.js)负责脚本接口映射。隔离环境依次加载内核接口、公共兼容层、单站垫片、`jsLib` 和阶段脚本。旧脚本源可沿用本地导入路径，缺少 `runtime` 时无法满足新版动态交付要求。

App 随安装包提供兼容脚本，无需另填服务器地址。启动时只在本机[校验旧版本留下的缓存](../src-tauri/src/rules/shim.rs)，缺失或无效时使用内置版本。单站垫片始终按不可信书源脚本处理。

## 独立 JS 引擎

导入时保留原规则，把支持的脚本字段记录在 `scripts.fields`。静态阶段不启动 QuickJS。搜索入口、搜索结果、详情、每页目录、每页正文分别创建临时上下文。支持内联 `jsLib`、单段 `@js:` 和 `<js>`，例如 `b@text@js:result.trim()`。同页复用表达式，跨页不共享全局变量。脚本在工作线程运行，限制每个 JS 堆 32 MiB，栈 384 KiB，单段脚本 128 KiB，按页约 2 秒中断检查（不含补充请求等待）。原生解析时间不受 JS 中断机制的精确控制。

- 输入有 result、baseUrl、key、searchKey、page（当前首个搜索页为 1）、chapter.title、source.getKey()。单独脚本的 result 为原始页面或当前行文本，串接时为前一步的结果。replaceRegex 脚本接收已提取的正文。
- java.getString、getStringList、getElements、getElement 解析当前行或页面。元素为 HTML 字符串，不具备 Jsoup 对象的全部方法。支持同页 java.get、java.put、source.get、source.put。java.log 不记录私人数据。
- 阅读阶段支持受限的本地 JSON 交接地址。登录表单只在客户端按用户操作执行。书源脚本不能直接取得 Tauri、文件、任意 Java 类或网页 DOM。

### 脚本联网授权

[授权逻辑](../src-tauri/src/rules/consent.rs)按书源和目标站点检查。普通脚本和带单站垫片的脚本适用同一套规则。

- 普通阅读请求按用途和数据判断。搜索、详情、目录、正文和封面可直接访问其他公开站点，包括 img、novel、read、search 等子域名。常用搜索词、分页和书籍标识可用查询串、表单或 JSON 对象提交。引擎逐跳检查 HTTP 重定向，跨源时移除原站私有请求头。
- 目标为本地地址、查询串有常见凭据字段，或正文含未知字段、嵌套对象或不透明数据时，跨站访问仍需授权。普通图片不会为同站其他含敏感参数的图片授予权限。此判断依据地址和字段格式，无法识别伪装成搜索词的敏感值。
- 脚本主动发起的 ajax 等补充请求、打开网页和动态渲染仍走各自的权限检查。跨站授权按协议、主机和有效端口区分，书源网址与只差一个 www. 前缀的地址免重复跨站确认。脚本补充联网的授权独立于普通阅读。
- 前台需要授权时才弹窗，显示书源名、目标站点和操作。选择「允许一次」或「拒绝」，点「？ 更多」查看用途、请求方式及可用的长期授权选项。弹窗隐藏路径、请求参数和头值。关闭或取消不会新增授权。手动校验时，等待书源授权和人机验证共用 180 秒等待额度，不占普通请求时间。
- 主请求在「始终允许…」中选择「始终允许该站」，仅该书源访问这个精确站点免确认，覆盖不同路径和支持的请求方法。选择「所有站点…」需再次确认高风险警示，确认后替换已有的单站授权。该书源今后也能直接访问未知站点和未加密 HTTP 地址。跨站跳转重发可能包含敏感信息的 POST 正文仍需单独确认。
- 在「书源详情 → 已授权访问」查看和撤销。授权仅保存在本机，适用于前台和后台。更换书源地址、字段脚本、jsLib、登录脚本、单站垫片或公共兼容层代码后需重新确认。改名和修改超时不影响授权。删除书源会清理授权，栖页备份及同步不携带授权。
- 未获授权时，后台任务和无界面内核不会自动同意。独立命令行内核不读客户端授权，`scriptGetOrigins` 也不能代替跨站确认。需要确认的主请求返回 `SCRIPT_ORIGIN_CONFIRMATION_REQUIRED`。
- 发现含常见登录字段的本地 JSON 地址时，按当前书源的本次操作提示缓存、书架、备份和同步泄露风险。搜索时显示涉及的条数，取消只跳过这些结果。全部跳过时返回 `LOCAL_DATA_CONFIRMATION_REQUIRED`。格式和大小校验始终有效。
- 书源详情不再提供预授权开关。前台首次需要额外联网时，按实际操作询问。选择「？ 更多 → 始终允许」只允许当前书源版本对该站点使用本次请求方法。旧版已开启的授权仍可使用。同一站点的授权合并显示，撤销后再次需要时会重新询问。
- 每个脚本会话最多两次补充请求。不跟随跳转，不复用阅读 Cookie，仅允许 Accept、Accept-Language、User-Agent、Content-Type、Origin、Referer、xss、xst、data-decrypt 头。仅 POST 可发送正文，上限 256 KiB。响应上限 1 MiB。脚本能自行构造 URL 和正文，请只授权可信来源。主阅读请求自动合并的 loginHeader 限书源 HTTPS 原站。

## 正文需要登录

对于番茄，引擎在书源脚本改写正文之前，先读取站点响应自带的 `chapterData`（HTML 为 `window.__INITIAL_STATE__` 中的数据，也兼容直接返回 JSON）。当 `isChapterLock` 为真、`chapterWordNumber` 表明应返回完整字数，而 `content` 实际明显不足（低于声明字数的 60%）时，判定为网页版试读片段。`needPay` 或付费标记为正时归为付费章节。实测网页版登录后（`sessionid` 等 Cookie 已有效，`/api/user/info/v2` 也能返回用户信息）番茄仍只返回约 200 字试读，`/api/reader/full` 也不解锁。因此这里不显示登录按钮，只说明“番茄网页版第10章以后只提供试读片段，登录网页版也不能解锁”，建议换源或使用番茄 App。判定不依赖某个书源作者附加的提示文案，因此改用其他番茄书源、脚本没有提示时同样有效。正文不完整时不会进入正文缓存。旧版本已经缓存的登录截断片段会在读取时被忽略并重新请求，避免旧缓存挡住新的提示。

其他站点还会在正文请求返回 HTTP 401，或最终跳转到登录页时给出登录提示。阅读页不会自动跳出登录窗口，只在正文错误区显示“登录并继续”按钮。点按钮后才打开该书源的登录窗口，完成后自动重载当前章。Android 用主 WebView 打开登录页时，会把当前章节写入地址，返回后仍停在这一章并自动重试。Android 登录页底部提示条还提供“获取登录状态”按钮，点击后立即采集当前 WebView 的 Cookie，不必依赖系统返回键。按返回键的旧路径保留。番茄书源即使没有提取到 `loginUrl`，也内置了官方网页登录地址，因此仍可从书源详情登录。但该登录不能解锁网页版第10章后的正文。未配置登录地址的其他书源会提示先到书源详情填写。登录窗口会按窗口宽度缩放登录表单，并提供缩放按钮。桌面端还支持 `Ctrl` + 滚轮缩放。

登录窗口收集的是站点完整 Cookie（保留 Path，并按请求路径筛选发送）。桌面端从共享 WebView Cookie 存储读取整个站点的 Cookie，避免登录跳转后的子域或路径 Cookie 被漏掉。Android 则在登录跳转过程中累计当前 URL 可见的 Cookie。登录成功后只清除该书源的正文缓存，不退出其他书源的登录态。

番茄的来源调研、完整实现说明和已经踩过的坑见 [fanqienovel.md](fanqienovel.md)。

## 阶段 WebView

需要页面脚本执行的搜索、详情或目录，可以在对应规则上使用与正文相同的 `render` 选项。`boobox/v1` 写为 `search.render`、`bookInfo.render` 或 `toc.render`。未写 `waitFor` 时，搜索和目录试用 `search.list`、`toc.list` 中的标准 CSS 部分，详情试用书名选择器。复杂选择器请显式填写。

App 直接导入时，Legado 的 URL 选项 `{"webView":true}` 会在 `searchUrl`、`ruleSearch.bookUrl`、`ruleBookInfo.tocUrl`、`ruleToc.nextTocUrl` 或原有的章节规则处转换为对应阶段的 `render`。`webJs` 仍不执行。它需要注入网页并执行任意脚本，不属于声明式渲染。阶段渲染只在对应用到的页面运行站点自己的 JS，再由引擎内置轮询脚本读取渲染后的 HTML，不把书源脚本注入页面。

WebView 会启动浏览器内核、加载完整页面资源，比普通 HTTP 更耗时间和内存。只在页面确实依赖 JS 时开启。同一阶段的分页仍逐页执行，Android 的隐藏 WebView 始终串行。不要默认为所有书源打开。

### 转换器里的浏览器

转换服务的 TypeScript 试跑可选 Chromium、Lightpanda 或 Obscura。选择 Obscura 时，在服务所在机器运行 `obscura serve --host 127.0.0.1 --port 9222`，给转换服务设置 `BROWSER_ENGINE=obscura` 和 `OBSCURA_CDP_ENDPOINT=ws://127.0.0.1:9222/devtools/browser`。CDP 只在本机使用，无需对外开放 9222。内存有限时可从 `JOB_CONCURRENCY=1`、`MAX_BROWSER_CONTEXTS=1` 开始。

在相同环境变量下运行转换器的 `node scripts/check-obscura.mjs` 验证连接和页面加载。`/healthz` 成功只说明转换服务可响应。独立 Rust CLI 没有 App 的原生 WebView，服务端浏览器试跑也无法验证手机上的渲染、登录或用户确认。最终要在目标客户端核对等待条件、正文末段和分页。

### FrontGuard 目录 API

对于使用原生 FrontGuard 适配、且目录接口与章节接口共用浏览器证明会话的站点，可在 `frontGuard` 中声明 `tocApiPath`。可选 `tocApiLimit` 默认 5000，范围 1–50000。引擎复用同一签名会话请求目录 JSON，按 `data.total` 继续取后续页，再转换为 `#bookIndexList > li[data-index-id]` 的 HTML，因此现有 `toc.list`、`toc.name`、`toc.url` 选择器不变。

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

可选 `pageInfo` 指向显示“第 N/M 页”的标题元素。设置后仅跟随同章节的 `page` 参数逐页读取，页码异常、后续页为空或响应不完整时整章报错，不保存半章。只有正文静态内容为空且网页脚本确实会填充正文时才开启动态模式。

## 章名、正文净化与换源

- 目录、阅读页、书签和缓存统一整理章名，去掉章节标题前的书名、卷名与重复的正文标记，保留标题中的正常用语。例如 `廓晋>第12章勃勃生机` 显示为 `第12章 勃勃生机`，`第十三卷 第一百八十三节` 显示为 `第一百八十三节`。数据库保留原目录，显示时规范化。
- 阅读和朗读共用正文净化规则，过滤独立成行的站点广告、最新网址、催更页尾、重复章标题和“本章完／下一页”等提示，保留对话与正文中的正常句子。书源自带的静态 `replaceRegex` 仍先在其提取阶段应用，受限 QuickJS 清洗只对合法规则生效。
- 换源分为预览和确认。书源详情已保存同源搜索结果时可继续选择。没有记录时不再列出全部书源，只显示“重新搜索”。点击后在换源框内直接搜索全部已启用书源（当前源只作为进度基准），可修改书名并重新搜索。它与搜索页共用书源检索，每返回一个书源就即时显示该源的进度和结果，不必等全部书源结束，搜索页另外保留搜索历史与书架匹配，输入为空时直接展开搜索历史。点击结果后读取目标源完整目录，可用章名、规范化副标题和前后相邻章定位原进度，不直接按序号硬套。同名或缺少标题时交由预览选择。预览按先前的同源位置、可靠章名匹配、原书目录未加载时按当前阅读章节序号、末章的顺序定位。按序号定位时提示未找到可靠的对应章节。换源预览目录支持搜索和定位，并可用图标按钮跳到目录顶部或底部。预览保留搜索结果供返回。
- 搜索页和换源框每次完成的源检索都会按查询书名保存返回的公开书籍信息（最多 24 次查询、每次 100 条），并保留此前已确认换源的书源结果。再次打开换源时优先显示该书最新搜索结果，可直接点“预览切换”。关闭重开或重启应用后仍保留，不必重新搜索。停用的书源和当前书源不进入候选列表。该缓存只记录搜索结果，不改变书架、目录、阅读进度或正文缓存。搜索历史仍是单独的关键词列表。
- 搜索页点击书源结果进入书籍预览页，“加入书架”右侧有“目录”。目录从书源临时读取完整目录（已有书架的书直接读取已保存目录），搜索预览保持正序，可按章名或章序号搜索，并用定位跳到匹配章或当前进度章。书籍详情页的“目录预览”默认倒序（最后一章在前），也可切回正序。其“全部章节”和“打开完整目录”打开完整目录时沿用倒序，搜索预览的完整目录仍保持正序。搜索和换源目录不再显示排序按钮和当前进度面板，改用图标按钮到顶或到底。完整目录不再显示预览提示，章节操作统一称为“阅读”。搜索页的书源结果和换源搜索结果都显示最新章节。书籍详情页的“全部章节”和“打开完整目录”点击章节后直接进入阅读页并从该章开始，会正常保存阅读进度。搜索预览和换源预览的目录点击章节仍只在弹层内临时阅读，不加入书架、不切换书源，也不改变阅读进度或正文缓存。
- 搜索预览和换源预览的目录内阅读只读取目标章节，不写书架、目录、正文缓存或阅读进度。点击“选为起读章”只改变待确认位置，必须再点“确认换源”才入库。确认后原子切换目录和进度。旧位置按书源与书址保存，返回旧源时可恢复。旧源进度超出新源末尾时定位到末章并提示，可另选起读章。
- 阅读页右上角只保留一个“更多”（`⋯`）按钮，菜单内集中提供复制本章链接、换源、下载后续章节和重新加载本章。复制的是当前章节解析后的完整 URL。换源与书籍详情共用同一套搜索、预览目录、选起读章与确认流程，确认后重新加载新源目录并停留在所选章节，书签迁移规则一致，正在朗读时会先停止。
- 手动或批量检测会先比较保存的转换器版本。若导入的 Legado 原规则来自旧转换器，会从 `raw_json` 重新转换后检测，保留手动设置的启用状态、登录 Cookie、自定义 UA／请求头、超时及非旧版动态配置。原规则不丢弃，便于后续升级再次转换。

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
