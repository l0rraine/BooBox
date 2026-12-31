# TODO · 书源兼容与单站特判清理

交接基线为 BooBox 的 `6e88bfe`。以下均为待办，建议先做光遇，独立验证后再清理历史适配。

> 2027-01-01 更新：P0、P1、P2 已完成，验收记录见文末。

## 范围和现状

- 只改 BooBox。导入和阅读保持本地可用，不重新引入转换站依赖。不要操作转换器仓库、CNB、线上服务或 SSH。
- 番茄保留独立适配。其他站点的地址、选择器、线路和按钮由书源提供。引擎负责通用能力、权限检查和会话隔离。
- 已本地提交 `f773b2c`（前端测试）、`9cebf00`（本地转换）、`0c10897`（执行与授权）、`6e88bfe`（聚合回归）。接手前检查 git status，避免混入 README、package.json 和构建脚本的已有改动。
- 上轮 Rust 通过 254 项、忽略 14 项，前端通过 191 项。光遇、大灰狼的搜索、详情、目录、正文曾在临时会话通过，书山遇 HTTP 401 后停止。未验证光遇真实账号登录、后台和切线，也未在线验证下列三个历史站点。
- **上轮联网授权已失效。** 默认用脱敏样本和模拟响应。真实站点试跑另行取得授权，限定域名、请求方式和会话，遇登录或限流即停。禁止提交账号、Token、Cookie 或真实会话。

## P0 · 光遇登录与线路切换

- [x] 用脱敏原版书源核对 `loginUi`、`loginUrl`、`jsLib`、按钮动作和源变量。逐项记录账号登录、网页登录、用户后台和切线分别由哪个动作触发。先确认哪些入口确实由原书源提供。
- [x] 检查 [登录面板](../src/components/LoginDialog.tsx)、[Legado 导入器](../src-tauri/src/rules/legado.rs) 的 `extract_browser_login_url`、[脚本桥](../src-tauri/src/rules/runtime/legado-compat.js) 和 [后端](../src-tauri/src/lib.rs) 的 `script_browser_url`、`startBrowserAwait`。保留静态地址提取，动态地址优先复用用户点击后执行的沙箱动作。导入或打开面板时不运行登录脚本。
- [x] 若原版缺少某个入口，记录缺口，评估可选的通用登录动作配置。禁止靠识别脚本片段、按钮文案或站名推断目标地址。删除 `isGuangyuSource`、固定域名、线路键、路径拼接和专属文案。保留普通静态网页登录及账号表单。
- [x] 每次动作读取最新线路，检查旧草稿地址是否覆盖新线路。目标地址和重定向按实际授权校验。允许已授权 API 使用书源生成的认证头，禁止向未授权目标转发凭据。阅读授权与脚本授权分开，撤销后立即生效。
- [x] 在 `tests/frontend/` 和 Rust 测试中覆盖原版样本、改名换域的等价样本、静态登录、动态登录、切线、取消、拒绝授权、跨域重定向、注销及不同书源的会话隔离。验证桌面和 Android 返回行为，无法实测的项单列（见文末与[兼容性记录](legado-compatibility.md)）。

验收时分别报告原版导入、账号登录、后台入口、切线和阅读链路。仅跑通阅读不能证明登录兼容。

## P1 · 移除 legacy_sites 的常规导入特判

- [x] **先保护存量。** 检查 [current_source](../src-tauri/src/lib.rs) 在引擎版本变化时从 `raw_json` 重转的路径。用旧版已修正记录、同域自定义规则和新导入样本建立回归。设计幂等迁移，保留有效规则及用户修改，验证重复升级不会回退或覆盖。
- [x] **起点** 将 [qidian.json](../src-tauri/src/rules/qidian.json) 中的修正整理为可独立导入的完整规则或明确的更新方案。验证搜索链接、详情、目录和正文。失效旧规则给出更新提示。
- [x] **得奇** 对照 [deqi.json](../src-tauri/src/rules/deqi.json) 验证 POST 参数、等待选择器、滚动和多页正文。检查 `render.rs` 的 `page_url`、`page_numbers` 及 `engine.rs` 的拼页逻辑。优先使用已有下一页规则，确有缺口再增加通用配置。验证不重复、不漏页、不串章。
- [x] **书海阁** 复用 [frontGuard 配置](../src-tauri/src/models.rs) 与 [协议实现](../src-tauri/src/rules/front_guard.rs)，由规则显式启用。检查本地导入、保存及重新加载是否保留配置。未声明的同域书源不得自动启用协议或被改写正文规则。
- [x] 迁移测试通过后，清理 [legacy_sites.rs](../src-tauri/src/rules/legacy_sites.rs) 及其调用，包括 `legacy_layout`、`old_chapter_render`、`upgrade_render`、`front_guard_layout`。检查其他调用方，避免将特判转移到前端或 JS 桥。

## P2 · 回归与交付

- [x] 仓库根目录运行 `npm.cmd run test:frontend`、`npm.cmd run test:aggregate`、`npm.cmd run build`。在 `src-tauri` 运行 `cargo test --lib` 和 `cargo check --lib`。运行前确认聚合测试使用离线样本。
- [x] 更新 [兼容性记录](legado-compatibility.md) 和 [书源规则](source-rules.md)。分别标注离线回归、客户端交互和线上实测，列出尚未验证的项目。
- [x] 执行 `git diff --check`，复查生产代码中残留的站名和域名判断。按登录、迁移、规则清理分批提交，保留无关改动。

## 验收记录

2027-01-01 完成 P0、P1、P2。P0 提交 `3794ec5`；P1 迁移与规则清理、文档更新见后续分批提交。

- **P0**：原版样本导入、改名换域样本、静态/动态登录、账号表单、用户后台、切线、取消、拒绝授权、跨域重定向、注销及不同书源会话隔离均有离线用例（`tests/fixtures/login-source.json`、`tests/frontend/sourceLogin.test.mjs`、`rules/script.rs`）。桌面登录窗口返回与 Android 真机返回键/“获取登录状态”按钮未做界面实测。
- **P1**：旧版适配记录的幂等迁移、同域自定义规则、新导入旧版样本仅警告、用户修改保留、重复升级不回退或覆盖均有离线用例。起点/得奇/书海阁内置规则可独立导入；得奇 POST 参数与多页正文、书海阁显式 `frontGuard` 存取与重新转换通过离线测试。三站线上链路未实测。
- **P2**：`cargo test --lib` 270 通过、14 忽略；`npm.cmd run test:frontend` 194 通过；`npm.cmd run test:aggregate` 1 通过（本机回环 fixture，离线）；`npm.cmd run build` 与 `cargo check --lib` 通过；`git diff --check` 无问题。Windows 上 Rust 与聚合测试需设置 `CC_x86_64_pc_windows_msvc=cl.exe`、`CXX_x86_64_pc_windows_msvc=cl.exe`。
- **未实测项**：桌面/Android 登录返回与后台入口的真实界面交互；光遇真实账号登录、后台和切线；起点、得奇、书海阁线上搜索/详情/目录/正文；书海阁真实 FrontGuard 接口与得奇真实滚动/分页响应；Android 真机回归。
