# fanqie-lite

BooBox Android 原型使用的**裁剪版**番茄设备注册和单章正文客户端。

这是 GPL-3.0-only 衍生代码，不是公开上游项目的完整副本。原始 `LICENSE` 与
`NOTICE` 随本目录保留；来源和修改范围如下。

## 来源

- 上游：`Maicy0609/fanqie-api-collection`，版本 v0.6.0，提交
  `692fea56f1b687b2cefee2abedf572f41cae7c0b`。
- 2026-12-26 又对照了 v0.7.0（`401f78c355`）的 `endpoints/content.rs`，补上
  `content == "Invalid"` 哨兵、`crypt_status == 2` 明文直通和设备被业务层软拒绝时的
  换设备自愈；没有引入 `full/mget` 或 `novel` DH 备份链。
- 只取 `crates/fqapi-core` 中以下链路需要的代码：设备注册/设备池（`device/`）、
  请求签名（`sign/`）、基础加解密（`crypto.rs`）、时间和 JSON 小工具，以及最小
  HTTPS 传输与单章请求。
- 原始项目的 NOTICE 保留其与 `ch6vip/fqapp` 的衍生关系及上游版权声明。

## 修改（GPL-3.0 §5(a)）

相对上游不是逐字节相同：

- `chapter.rs` 是单独提取的单章入口，只请求一个正文接口，不包含备用正文链或接口路由。
- `upstream/http.rs` 是精简的 HTTPS 传输，去掉了播放追踪、账号传输和其他调用者。
- `upstream/client.rs` 只保留设备请求、签名注入和最小重试；没有播放、视频或备用链。
- `config.rs` 只保留注册身份版本字段；删除服务配置、代理、过滤和反爬配置。
- `sign/v5.rs` 只保留章节信封需要的数学函数和 `chapter_envelope_url`，删除播放签名
  入口、相关测试和仅播放使用的常量。仍与播放实现共用的变换原语按依赖闭包保留。
- `device/` 保留设备池及其注册和加密；未引入任何账号、书架、推荐、评论、短剧、漫画、
  听书、管理页、服务器或端点目录代码。

## 公开接口

```rust
let client = fanqie_lite::FanqieLite::open(pool_path, key_32_bytes).await?;
let count = client.ensure_devices().await?;
let chapter = client.fetch_chapter(book_id, item_id).await?;
```

`fetch_chapter` 返回解密后的正文 HTML 和声明字数/付费标记。纯文本段落提取、PUA/缺失
检查以及缓存写入由 BooBox 的 `fanqie_app` 模块负责。第一版只面向 Android 独立原型。

上游有时对一台已注册设备返回 HTTP 200 + `code=0`、但 `content` 为 `"Invalid"` 或空：
这不是密文，旧设备被拒绝时就会出现。`fetch_chapter` 把这类响应归为可重试，调用
`DevicePool::replace_failed` 换一台新设备再试（最多换满当前池大小）；一整轮都失败后
进入进程内 10 分钟冷却，避免真正的书级哨兵反复触发注册。`code=110` 同样可重试，
其它非零 code（如 `101004`）是致命错误，不换设备。`crypt_status == 2` 的正文按明文使用。
`fetch_chapter` 的错误文案保持简短分类，不带请求 URL、device id 或 install id。

## 测试

- 普通单元测试：`cargo test --manifest-path src-tauri/fanqie-lite/Cargo.toml --lib`
- 需要真实网络并会临时注册匿名设备池的测试：

```text
cargo test --manifest-path src-tauri/fanqie-lite/Cargo.toml --test live_android_core -- --ignored --nocapture
```

真实测试只在系统临时目录写入设备池，结束后删除；不要把它指向生产设备池。
