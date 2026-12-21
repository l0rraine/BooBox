# 栖页的 Legado 书源兼容范围

导入单个书源 JSON 或数组。ZIP 备份请使用设置中的 Legado 合并导入。规则由本地转换器解析，导入成功只表示配置已保存。用已知书名验证搜索、详情、目录和正文，逐步检查第一处失败。

| 环节 | Legado 字段 | 栖页处理 |
| --- | --- | --- |
| 来源 | bookSourceName、bookSourceUrl | 名称和唯一来源地址 |
| 搜索 | searchUrl、ruleSearch | 替换 {{key}}、{{page}}。bookList 选择结果行，name、bookUrl 在每行内提取，缺少书名或地址会跳过该行 |
| 详情 | ruleBookInfo | 提取 intro、coverUrl、tocUrl 等。目录地址留空时使用详情页 |
| 目录 | ruleToc | chapterList 选择章节，chapterName 和 chapterUrl 相对每条记录提取。列表前的减号表示倒序 |
| 正文 | ruleContent | content 提取正文，可用 textNodes 或 text，再检查清洗规则 |

## 选择器示例

- `class.s2 wid@a@href` 转为 `.s2.wid a`，取链接的 href。两项类名在同一元素上。
- `class.novelslist2@li!0` 排除第一个同级 li。`id.list@tag.dd!0:1:2@a` 排除前三个同级 dd，再选择链接。如果目录分多个父节点，CSS 位置按各自父节点计算，可能与原始列表索引不同。
- 如果列表已经选中链接，用 `text` 和 `href` 直接读取当前元素。
- 可用 `@css:.item a@href` 显式指定 CSS。支持部分 JSON 字段路径和 `##正则##替换`，复杂组合请逐项核对。

## 常见限制

不执行任意 Legado JavaScript，部分常见脚本仅提取静态规则。XPath、动态请求、依赖脚本计算的字段和复杂索引不能保证等价。超时、登录要求和站点限流应先处理网络或账户问题。不要把账号、密钥、Cookie、完整请求头或私人阅读记录提供给第三方。复制诊断后先核对内容，再交给助手。

参考 [Legado-E 源规则帮助](https://github.com/Luoyacheng/legado-E/blob/main/app/src/main/assets/web/help/md/ruleHelp.md)、[转换器](../src-tauri/src/rules/legado.rs) 和 [提取器](../src-tauri/src/rules/extract.rs)。
