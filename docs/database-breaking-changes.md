# 数据库破坏性更新决策记录（2026-12-24）

这份文档记录栖页（BooBox）针对「会动用户数据的升级」所做的全部决定、每条决定的理由、
以及被明确否决的方案。**改库结构、动备份恢复、动迁移流程之前先读这份。**

规范条款在仓库根 `AGENT.md` 第一、二、三节；这份是决策背景和取舍，AGENT.md 是硬性约束。

---

## 一、起因：一次「书架被清空」事故

2026-12-24 用户报告书架清空、所有设置消失，随后自行恢复。

### 调查结论：数据从未丢失

- 桌面库 `%APPDATA%\com.boobox.reader\boobox.db`：338 本书 / 13 个书源 / 54878 章 / 1 条 `app_settings`
  （WebDAV 凭据、`shelfGroups`、`ttsMimoKey` 全在）
- 安卓端同样完好：WebDAV 上当天 13:14、13:15 两份 gzip 备份解压后也是 338 本书，
  `customFonts` 路径为 `/data/user/0/...`，证明是手机传的
- 桌面库结构是**旧的**：只有 `chapters`、没有 `chapter_lists`；设置里只有 `ttsSpeed` 没有 `ttsSpeeds`；
  备份是不压缩的 `.db`。说明当天 08:38–13:03 的所有提交**从未在这份库上运行过**
- 桌面跑的是 `src-tauri/target/fast/boobox.exe`（00:31 构建），当天所有提交都在 08:38 之后

### 真正的问题：四个代码缺陷

1. **`import_from` 只校验表存在，不校验行数。** 恢复一个结构合法但空的库会静默清空书架。
   活证据：数据目录里的 `boobox-before-restore-20261218-1854.db`，4096 字节、1 本书 1 个书源，
   完全通过当时的校验。
2. **`INSERT OR REPLACE INTO settings` 用备份整份覆盖当前设置。** 备份里是默认值 = 所有设置消失。
3. **恢复前没有任何自动快照。** 数据目录里那两个 `boobox-before-restore` / `boobox-snapshot`
   是 12-18 手动做的，不是程序生成的。
4. **新旧构建互不兼容（最大的坑）。** 新 `init()` 会 `DROP TABLE chapters` + `VACUUM`；
   旧 `init()` 有 `CREATE TABLE IF NOT EXISTS chapters`，旧版所有目录读写都走 `chapters`。
   先跑一次新构建再换回旧 exe，旧 exe 会重建一个空的 `chapters` 表，**所有书目录立刻变 0 章**。
   两版各写各的表，互相看不见。

### 用户的原话

> 「这种破坏更新你都不说一声的吗？」

由此确立第一条总原则，见下。

---

## 二、总原则

1. **先说明，再动手。** 任何可能清空、迁移、覆盖用户数据的改动，动手前必须说明：
   会发生什么、风险、备份建议、回滚方案。不要先改完再解释。
2. **迁移完成后不留废弃结构。** 数据搬进新结构后必须删掉旧表/旧列，迁移后的库要和全新库
   一模一样。回退靠迁移前的完整快照，不靠保留旧表。
   （2026-12-24 20:10 用户明确要求，取代了此前「旧结构只增不减」的决定）
3. **失败必须让用户知道，成功可以无感。** 迁移成功不打扰用户；失败必须告知，
   并且必须告诉用户备份已经做好了。
4. **不替用户做决定。** 该同步就同步，该删就删，但静默删东西必须提示。

---

## 三、决策清单

每条都标了「采纳 / 否决」。否决的方案不要重新提。

### 3.1 备份与恢复

| 决定 | 状态 | 说明 |
|---|---|---|
| 恢复前自动导出完整快照 | **采纳** | `export_full_to`（`VACUUM INTO` + gzip，**不裁剪**目录与缓存）写到 `backups/before-restore-<时间戳>.db.gz`，保留最新 5 份。**导出失败就取消恢复** |
| 设置恢复改为合并 | **采纳** | 按顶层键合并：备份有的键以备份为准，备份没有的键保留当前值。覆盖前把当前设置存为 `app_settings_prev` |
| 设置解析失败不写回默认值 | **采纳** | 原 `get_settings()` 反序列化失败时静默返回 `AppSettings::default()`，而启动时立刻 `save_settings` 写回——将来任何字段漏了 `#[serde(default)]` 就会一键清空设置。改用 `get_settings_checked()`，失败时只用于界面展示 |
| 校验备份文件自身的 `user_version` | **采纳** | 高于本程序就拒绝并提示更新；低于本程序的旧备份**必须放行**。只看当前库版本拦不住「新备份导进旧程序」——`import_from` 用显式列名 INSERT，新列会被静默丢掉。云端拉取走同一套校验 |
| 恢复旧备份时把备份里的目录/正文缓存一并灌回来 | **否决** | 2026-12-24 20:23 用户决定：「无所谓，用户可以自己换源，保证我们的 app 正确就行」。v0.1.7 及更早的备份是整库快照、含 `chapters` 与 `chapter_cache`，但 `import_from` 不读它们，**恢复后目录为空是既定行为**，不做兼容分支。详见 3.6 |
| 拒绝空备份（books/sources 行数为 0 就报错） | **否决** | 用户原话：「不要拒绝空备份」 |

### 3.2 库比程序新（旧程序打开新库）

| 决定 | 状态 | 说明 |
|---|---|---|
| 拒绝启动并弹错误框 | **否决** | 用户否决。理由：这是双端程序，不能把用户锁在门外 |
| 不拒绝启动，一个字节都不动 | **采纳** | `init()` 检测到 `user_version > DB_SCHEMA_VERSION` 直接返回，**不做任何 DDL、不改 PRAGMA** |
| 拦截备份导入与迁移 | **采纳** | `import_from` / `migrate_schema` 都返回「请先更新程序」 |
| 自动跳设置页提示更新 | **采纳** | 前端顶部挂提示条，说明备份导入已停用 |
| 整个数据库只读 | **否决** | 用户选择「只拦备份导入，其余放行」 |

### 3.3 库比程序旧（新程序打开旧库）—— 迁移

| 决定 | 状态 | 说明 |
|---|---|---|
| 版本守卫：拒绝启动 | **否决** | 用户否决，改为延迟迁移 |
| 迁移方式：新建表，把老表数据灌进去，**然后删掉老表** | **采纳** | 2026-12-24 20:10 用户修订：迁移后必须删掉废弃结构，让库和全新库完全相同 |
| 迁移后保留旧表以便回退旧版 | **否决** | 用户否决。回退改靠 `before-migration-*.db.gz` 完整快照 |
| 不回退读旧表 | **采纳** | 用户原话：「不显示就不显示」。`load_chapter_list` 只查 `chapter_lists`，不加 `chapters` 回退 |
| 逐级迁移链，支持跳版本 | **采纳** | `MIGRATIONS` 按 `from` 依次执行，v0 库会跑完 v0→v1→v2→…→最新。找不到 `from == current` 的步骤直接报错，链断了立刻暴露 |
| 单步幂等、独立事务、可观测 | **采纳** | 见 AGENT.md 1.3 |
| 补灌时不覆盖已有新数据 | **采纳** | 只填新结构里缺失的记录。用户迁移后可能已刷新过目录，用旧数据覆盖等于回退 |
| 迁移后 `VACUUM` 回收空间 | **采纳** | 删表只把页面标记为空闲，文件不会变小。所有步骤提交后在事务外 `VACUUM` 一次；失败只记日志 |
| 全屏遮罩 + 进度条 + 锁定界面 + 强制迁移 | **否决** | 用户否决。原话：迁移不到一秒，弹全屏遮罩没有意义。**不要再加回全屏遮罩或进度条** |
| `setup()` 里静默迁移，失败才提示 | **采纳** | 见下 |

#### 静默迁移的固定顺序（窗口显示前同步做完）

1. `export_full_to` 写完整快照到 `app_data_dir/migration/before-migration-<时间戳>.db.gz`，保留最新 5 份。
   **备份失败就不迁移**——没有兜底就动结构等于裸奔。
2. `migrate_schema()` 直接迁移。**成功时前端一个字都不提示。**
3. 失败时：失败的那一步已由事务回滚，库停在最后一个成功版本（迁移只做加法，旧结构仍可读），
   程序**照常启动**；同时把环境、版本、失败步骤、原始错误写进
   `app_data_dir/migration/migration-<时间戳>.log`（保留 20 份）。

前端只做两件不打断用户的事：

- 启动时读 `migration_outcome()`，失败则弹一条 toast：「已自动回滚，数据没有损坏；升级前已备份」
- 「设置 → 备份与恢复」底部列出迁移日志，可查看、复制、一键带到 GitHub issue，可手动重试

### 3.4 「必须写迁移」的强制机制

「改了结构就必须写迁移」原本只是 `AGENT.md` 里的约定，代码不检查。已补上两个测试：

- `migration_chain_covers_every_version_without_gaps` —— 从 0 到 `DB_SCHEMA_VERSION` 每一级都必须有步骤；
  `from` 不得超出当前版本、不得重复。改了版本号忘写迁移，测试直接红。
- `fresh_and_migrated_schemas_match` —— 全新库（`init()` 直接建最新结构、**从不走迁移链**）与旧库升级后的
  表和列必须完全一致，**升级库不许比新装库多任何一张表**（不再有 `LEGACY_TABLES` 豁免名单）。
  迁移建了表而 `init()` 忘了建、`init()` 加了列而 `ensure_columns` 没补、或迁移后没删掉废弃结构，都会红。

两个测试都做过变异验证（证明不是摆设）：

| 故意制造的错误 | 结果 |
|---|---|
| `DB_SCHEMA_VERSION` 改 3 不写步骤 | 链测试红：「迁移链缺少 v2 → v3 的步骤」 |
| `init()` 的 books 加一列，`ensure_columns` 不补 | 结构测试红：「表 books 的列在两条路径上不一致」 |

### 3.5 云端同步

| 决定 | 状态 | 说明 |
|---|---|---|
| 同步不询问用户 | **采纳** | 用户原话：「云端删你就删，增你就增，进度变了你就变，要不然为什么叫同步」。删掉勾选框和确认弹窗，只在**真的跟随云端删了东西**时 toast 告知 |
| 用 `change_log.updated_at` 判断云端是否更新 | **采纳** | **绝不能用 `rev`**——`rev` 是每台设备自己的计数器，跨设备比大小毫无意义 |
| 删书源不替用户拦 | **采纳** | 云端删了就删，删完把失去书源的书名记进 `orphaned_books` 告知用户 |
| 不替用户凭空补书源 | **采纳** | 云端备份里的书指向本地没有的书源时，跳过这本书并记进 `books_skipped` |

### 3.6 首次安装 + 恢复旧备份（回归用户）

回归用户（卸载重装、换设备、很久没开）的典型路径：**装最新版 → 全新库 → 从几个月前的旧备份恢复**。
这条路径不走迁移链，但必须保证不出错。

#### 全新库直接是最新结构

`init()`（`db.rs:519`）建完全部表后，若 `had_tables == false` 就直接写
`PRAGMA user_version = DB_SCHEMA_VERSION`，**整条迁移链一次都不跑**。
全新库与升级库结构逐字节一致，由 `fresh_and_migrated_schemas_match` 守住。

#### 三道守卫在这个场景下全部放行，且必须放行

| 守卫 | 首次安装(v5) + 旧备份 | 结果 |
|---|---|---|
| 本地 `db_version > DB_SCHEMA_VERSION` | `5 > 5` = 否 | 放行 |
| 本地 `db_version < DB_SCHEMA_VERSION` | `5 < 5` = 否 | 放行 |
| 备份 `bak.user_version > DB_SCHEMA_VERSION` | v0.1.1–v0.1.8 **从不写 `user_version`**，恒为 0 | 放行 |

#### 导入是纯数据投影，不动结构

`import_from` 只做 `DELETE` + 按列名 `INSERT`：备份缺的列用 `COALESCE` 或常量补齐
（`last_read_at` → `0`，`group_name` → `''`）。**全程不建表、不删表、不写 `user_version`**。
所以旧备份永远不会把本地库拖回旧结构，也不会触发迁移。

已用 v0.1.1 结构的备份实测恢复到 v5 全新库，全程无报错：

| 断言 | 结果 |
|---|---|
| 备份 `user_version` = 0，本地仍为 5 | ✅ 未被覆盖 |
| 备份 `books` 缺 `last_read_at` | ✅ 补 0 |
| 阅读进度（章节序号 / 页 / 滚动 / 目录同步时间） | ✅ 原样保留 |
| 本地 `backup_state` | ✅ 不被备份覆盖 |
| 本地表集合 | ✅ 无 `chapters` 残留 |
| 备份里的 `chapters` / `chapter_cache` | ⚠️ 不导入，见下 |

#### 已知行为：旧备份里的目录和正文缓存不恢复

- v0.1.7 及更早的 `export_to` 是纯 `VACUUM INTO` 整库快照，**备份里有 `chapters` 目录和 `chapter_cache` 正文缓存**；
  当时的 `import_from` 也确实会 `INSERT INTO chapters ... FROM bak.chapters` 把它们恢复回来。
- 当前 `import_from` 不读 `bak.chapters` / `bak.chapter_lists` / `bak.chapter_cache`，恢复后目录为空。
- v0.1.8 起 `export_to` 主动 `DELETE FROM chapter_lists / chapter_cache / cache_jobs`，新备份本来就不含目录——
  但**回归用户手里拿的恰恰是 v0.1.7 及更早的旧备份**。
- 同理，v0.1.8 从旧库升级来的实例若残留 `chapters` 表，`VACUUM INTO` 会把它带进备份（`export_to` 只 `DELETE` 三张表、
  没 `DROP chapters`），一样被忽略。

**这是明确接受的行为，不做兼容分支。** 用户 2026-12-24 20:23 决定：「无所谓，用户可以自己换源，
保证我们的 app 正确就行」。恢复后书架、书源、进度、设置全部回来，目录需联网刷新或换源重新获取。

界面已如实告知，不静默：恢复成功 toast 写明「书源、书架与设置已还原；目录与正文缓存需重新刷新」，
确认弹窗也写明「目录与正文缓存不会恢复，需联网刷新」。

---

## 四、当前实现地图

| 位置 | 内容 |
|---|---|
| `src-tauri/src/db.rs` | `DB_SCHEMA_VERSION = 5`；`MIGRATIONS`（v0→v1 补齐历史列、v1→v2 章节目录压缩并删旧表、v2→v3 变更追踪与本机备份状态、v3→v4 记录已处理的云端版本、v4→v5 清理残留旧表）；`init()`、`ensure_columns`、`schema_status`、`migrate_schema`、`run_migrations`（末尾事务外 `VACUUM`）、`export_to`、`export_full_to`、`import_from` |
| `src-tauri/src/lib.rs` | `setup()` 里 `run_migration_with_backup`；命令 `schema_status` / `migration_outcome` / `migration_logs` / `read_migration_log` / `retry_schema_migration`；`write_before_restore_snapshot`；常量 `MIGRATION_SNAPSHOT_KEEP = 5`、`MIGRATION_LOG_KEEP = 20`、`BEFORE_RESTORE_KEEP = 5` |
| `src/components/SchemaGate.tsx` | 只剩「库比程序新」提示条 + 迁移失败 toast。**不再有全屏遮罩、进度条、`start_schema_migration`** |
| `src/App.tsx` | 闸门 `onSettled` 放行后才挂载业务界面、`refreshAll` 放行后才跑 |
| `AGENT.md` | 一（库结构变更）、二（破坏性改动提前告知）、三（备份与恢复，含 3.1 云端同步） |

---

## 五、已知代价与未做的事

1. **迁移后不能回退旧版程序。** 删掉 `chapters` 后，旧版程序的 `init()` 里有
   `CREATE TABLE IF NOT EXISTS chapters`，会重建一张空表，所有书变 0 章。
   回退必须靠 `app_data_dir/migration/before-migration-<时间戳>.db.gz` 完整快照覆盖回去。
   这是「库要干净」换来的代价，用户已确认接受。
2. **迁移已真机跑过一次。** 2026-12-24 19:xx 用户启动新客户端，库已从 v0 迁到 v4
   （`chapter_lists` 88 本 / 54878 章，与 `chapters` 逐本一致）。v4→v5 的删表步骤尚未在真机上跑过。
3. **手工拷 `boobox.db` 得到的副本可能残缺。** 库开着 WAL（`journal_mode = WAL`），
   未 checkpoint 的写入留在 `boobox.db-wal` 里，只拷主文件会丢这部分。
   正确做法：`sqlite3.connect('file:...?mode=ro', uri=True).backup(dst)`，或连 `-wal` / `-shm` 一起拷。
   程序自己的备份走 `VACUUM INTO`，不受影响。
4. **从 v0.1.7 及更早的备份恢复后，目录和正文缓存是空的。** 那些备份里其实带着 `chapters` 与
   `chapter_cache`，但 `import_from` 不读它们。这是明确接受的取舍（用户可自行换源），
   **不要再提「把旧备份的目录灌回来」这个方案**，见 3.6。

---

## 六、回滚

| 场景 | 做法 |
|---|---|
| 迁移失败 | 不用手动回滚。失败步骤已由事务回滚，库停在最后一个成功版本，程序照常启动。设置页可看日志、可重试 |
| 迁移成功但行为异常 | 关掉程序 → 用 `app_data_dir/migration/before-migration-<时间戳>.db.gz` 解压覆盖 `boobox.db` → 删掉同目录 `-wal` / `-shm` |
| 恢复备份后数据不对 | 用 `backups/before-restore-<时间戳>.db.gz` 同法覆盖 |
| 手工调查时的临时快照 | 放在工作区 `.tmp-*` 目录，用完提示用户删除。**不要**把用户的数据库副本提交进仓库 |
