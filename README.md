# CodeBuddy & Antigravity 账号切换插件 (Orca Plugin)

在 Orca 中无缝切换个人持有的**单个海外版 (`www.codebuddy.ai`) 与单个国内版 (`www.codebuddy.cn`)** CodeBuddy 账号并查看当前账号剩余积分，并支持 **Antigravity (`agy`)** 账号切换与剩余额度展示（免去反复拉起 CC Switch），同时支持 Orca 底部状态栏浮窗、右侧边栏面板与 Antigravity Hook 健康体检。

> **建议关闭 CC Switch，避免两个管理器同时维护同一个登录文件。** 本插件保存个人海外版/国内版账号登录态（`~/.codebuddy-switcher/accounts.json`）与 Antigravity 账号配置（`~/.codebuddy-switcher/agy-accounts.json`）；切换前会按最新时间戳回写 live token，启动时也会只读同步 CC Switch 中已有账号的更新令牌与备注名，防止旧代 refresh token 覆盖导致 401 掉登录。

---

## 安装

通过 Orca CLI 一键安装最新正式版（当前为 `v1.4.0`，会显示权限清单供确认）：

```bash
orca plugin install wegole/orca-codebuddy-switcher
```

安装指定版本：

```bash
orca plugin install wegole/orca-codebuddy-switcher@v1.4.0
```

从本地目录安装：

```bash
orca plugin install /path/to/orca-codebuddy-switcher
```

本地开发加载：

```bash
orca plugin dev load /path/to/orca-codebuddy-switcher
```

---

## 核心特性

1. **个人双账号配置与防掉登录同步**
   - 默认将个人海外版与国内版账号登录态保存在 `~/.codebuddy-switcher/accounts.json`（可在设置中修改路径）；
   - 启动时若配置文件不存在会自动从 CC Switch / 当前登录态读取；若已存在，则仅对已有账号按 `lastRefreshTime`（回退 `expiresAt` / `refreshExpiresAt`）同步更新的令牌；
   - 切换前自动将当前 live 文件中更新的 token 快照回配置，切向当前账号且内容一致时不重复写盘，切换后自动清除 `.logged-out` 标记。

2. **双账号无缝切换与每日签到**
   - 支持在个人海外版与国内版账号之间一键切换；支持「登录国内账号」/「登录海外账号」（暂存原账号、新终端运行 `/login`、自动捕获并恢复原账号）、「导入当前」、「从 CC Switch 导入」、以及带二次确认的「移除 / 清除当前账号」；
   - **每日签到**：国内站和海外站都走 `/billing/meter/daily-checkin` 纯 HTTP 请求；国内账号签到后额外发 `hi` 活跃请求（跑在临时 `HOME` 沙盒里，用凭据副本），海外账号只签到、不发 `hi`；签到均不写 live 登录文件。

3. **积分余额查看**
   - 直接请求官方 `/billing/meter/get-user-resource-summary`（异常自动回退 `get-user-resource`）；
   - 海外站 `.ai` 自动使用 IPv4 + Keep-Alive TLS 复用与自动重试；
   - 支持刷新当前与双账号积分余额，只读取余额，不修改任何凭据。

4. **底部状态栏浮窗**
   - 状态栏分左右两个独立标签：`cb-usage`（左侧 CodeBuddy 账号与积分）与 `agy-usage`（右侧 Antigravity 剩余额度与刷新时间），各自独立 text / tone / tooltip，额度颜色与告警互不影响；点击左侧标签打开浮窗并定位到 `CodeBuddy` 标签页（`codebuddy.openPopup`），点击右侧标签定位到 `Antigravity` 标签页（`codebuddy.openAgyPopup`），支持个人海外/国内账号一键切换、移除/清除二次确认、登录账号、导入当前与每日签到；
   - Windows 使用 PowerShell + WPF 浮窗：插件启动后延迟 3 秒预热一个隐藏的常驻浮窗进程并静默缓存状态，点击标签时通过信号文件即时显隐（热态约 40ms），同一标签再次点击关闭、另一标签直接切换；窗口以点击时的光标为锚点、底边固定在其上方 10px，内容高度变化时向上延伸不向下偏移；Antigravity 登录态缓存 30 秒避免点开时重复读取凭据库；macOS / Linux 打开侧边栏面板。

5. **启动环境自动对齐 Hook**
   - 通过 `agent.launch.before` 在 Orca 启动 `codebuddy` Agent（且未显式使用 `CODEBUDDY_API_KEY`）时，自动将 `CODEBUDDY_INTERNET_ENVIRONMENT` 设为当前账号对应的 `internal`（国内）或 `external`（海外）。

6. **429 持续限流提示（如海外版 deepseek 24 小时用量上限）**
   - 数据源：CodeBuddy CLI 日志 `~/.codebuddy/logs/<YYYY-MM-DD>/*.log`，只识别带 `usage will reset at ...` 的持续 429（`429 usage exceeds frequency limit`），忽略 `backing off and retrying` 类瞬时重试；
   - 显示位置：状态栏（`CB 海外·昵称 429限流 HH:mm恢复`，danger 色 + tooltip 明细）、浮窗账号卡片红色「429 限流中 · HH:mm 恢复 · 模型」行、侧边栏面板（Badge「429 限流中」、积分行说明、当前账号顶部 danger Callout），恢复时间到点自动消失。

7. **Antigravity 多账号切换与剩余额度展示**
   - 独立账号库 `~/.codebuddy-switcher/agy-accounts.json`，首次启动自动从 CC Switch `~/.cc-switch/agy_accounts.json` 导入并只读读取同目录 `cc-switch.db` 的自定义备注名；不会复制 `last_quota`，也不会复活已手动移除的账号；
   - 自动读取 Orca 自带的 `orca account list --json` 配额数据（CLI 不可用时回退只读 `~/.config/orca/orca-usage-readings.json` / `%APPDATA%\orca\orca-usage-readings.json`），按账号邮箱持久化记录 `Gemini 周 / 5h`、`3P 周 / 5h` 剩余量百分比与刷新时间；统一以紧凑格式展示 `周/5|【周剩余%】/【5h剩余%】\t 【周刷新时间】/【5h刷新时间】`（时间格式 `MM.DD HH:mm`，如 `周/5|62%/34%	 12.23 10:00/12.23 14:37`；状态栏右侧独立标签 `AGY …`、底部浮窗账号卡片与侧边栏面板同步显示）；某窗口剩余 `<= 5%`（已用 `>= 95%`，含耗尽 `100%`）且尚未到重置时间时，额度行标红加粗、状态栏 `agy-usage` 转 danger（tooltip 与同步通知附 `烧干` 提示，过重置时间自动消失），且不影响左侧 `cb-usage` 的颜色；
   - 防串号保护：切号后只接受 `updatedAt > switchedAt` 且未归属其他账号的 Orca 新采样；切号前先尽量抓一次旧账号刷新日期，切号后在 3s / 10s / 25s 及每 60s 自动补采，也可点击「刷新当前」手动同步；
   - 支持在右侧边栏面板「Antigravity 账号切换」和 Windows 底部状态栏浮窗的 `Antigravity` 标签页中一键切换、刷新当前登录态、导入当前登录账号、从 CC Switch 同步及带二次确认的移除（仅移出独立库，不注销系统当前登录）；
   - 跨平台写入系统凭据库：Windows 凭据管理器（`gemini:antigravity` / `gemini:antigravity-unified`，切号后自动清理桌面端 `credential-user-scope` 缓存）、macOS 钥匙串（`security -i`）、Linux 密钥环（`secret-tool`），以及 SSH/WSL/无 D-Bus 场景的 `0o600` 文件模式；切号前自动将更新的 live token 回写到独立库，写入后执行回读校验（新会话生效）。
   - 所有凭据仅通过 `stdin` 传递，绝不出现在命令行参数或临时脚本中。

8. **Antigravity Hook 健康体检与一键修复**
   - 启动时、`workspace.created` 时或手动点击面板「立即体检」/ 命令 `CodeBuddy / Agent: 体检 Antigravity Hook`，**默认纯只读扫描** `~/.gemini/config/hooks.json` 与所有本地 Orca 工作区的 `.agents/hooks.json`（及 `.agent/`、`_agents/`、`_agent/`）；
   - 自动检测：
     - 全局 `hooks.json` 非法 JSON / 未转义 Windows 路径 / 无 `/c` 参数的失效裸 `cmd.exe`（如旧 `orca-status` 残留）；
     - 匹配 `ask_question` 的 `PreToolUse` Hook 脚本返回裸 `{"decision":"ask"}`（会导致 Antigravity CLI `1.5.30+` 下 `ask_question` 卡片死锁）；
     - `PreInvocation` Python 脚本使用 `sys.stdin.read()`（Windows GBK 误解码中文）、使用已弃用 `ephemeralMessage`、缺少 `invocationNum == 0` 防重复注入；
     - 近期 `acp-server-*.log` 中报告的解析错误（仅在目标文件当前仍无法解析时提示，避免已修复后误报）。
   - **安全修复策略**：只有用户显式点击「一键修复（自动备份）」/「修复此项」或执行命令 `CodeBuddy / Agent: 一键修复检出的 Hook 问题` 才会写盘；修改前自动生成 `.bak-YYYYMMDD-HHmmss` 备份，保留 `deny` 与带 `reason` 的 `ask` 提醒；体检与修复全程绝不触碰 CodeBuddy 登录文件。

---

## 跨平台默认登录文件路径

插件留空 `authFilePath` 时会自动按系统识别 CodeBuddy CLI/插件登录文件：

| 平台 | 默认路径 |
| :--- | :--- |
| **Windows** | `%LOCALAPPDATA%\CodeBuddyExtension\Data\Public\auth\Tencent-Cloud.coding-copilot.info` |
| **macOS** | `~/Library/Application Support/CodeBuddyExtension/Data/Public/auth/Tencent-Cloud.coding-copilot.info` |
| **Linux** | `${XDG_DATA_HOME:-~/.local/share}/CodeBuddyExtension/Data/Public/auth/Tencent-Cloud.coding-copilot.info` |

也支持通过环境变量 `CODEBUDDY_AUTH_DIR`（或 `CC_SWITCH_CODEBUDDY_AUTH_DIR`）以及插件设置覆盖。

---

## 隐私与安全声明

- 插件仅读写本机 `~/.codebuddy-switcher/accounts.json`、`~/.codebuddy-switcher/agy-accounts.json`、本机官方 CodeBuddy 登录文件与 Antigravity 系统凭据库（用于切号、导入与令牌新鲜度同步；可选只读读取 CC Switch 的账号库与 `cc-switch.db` 备注名），且仅在用户显式点击「一键修复」时带 `.bak-*` 备份修改检出的本地 Hook 文件，**绝不上传任何数据到第三方服务器**；
- `accessToken` / `refresh_token` 仅在 Worker 进程内存中处理（CodeBuddy `accessToken` 用于向官方 `www.codebuddy.cn` / `www.codebuddy.ai` 查询余额与执行每日签到），不会透传给面板 UI 或打印到日志；
- Windows 浮窗与 Worker 之间的回环 HTTP 通信仅绑定 `127.0.0.1` 随机端口，并强制校验每次启动生成的 256-bit 随机 Bearer Token。
