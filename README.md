# CodeBuddy 账号与积分 (Orca Plugin)

独立管理与切换 **CodeBuddy 国内站 (`www.codebuddy.cn`) / 海外站 (`www.codebuddy.ai`)** 多账号，并实时扫描各账号剩余积分，支持 Orca 底部状态栏浮窗与右侧边栏面板。

> **无需依赖任何第三方切号工具**：自带独立账号库（`~/.codebuddy-switcher/accounts.json`）与「添加国内/海外新账号」登录流；如果本机已使用 CC Switch，首次启动会自动平滑导入已有账号，也可随时一键同步。

---

## 安装

通过 Orca CLI 一键安装（会显示权限清单供确认）：

```bash
orca plugin install wegole/orca-codebuddy-switcher
```

本地开发加载：

```bash
orca plugin dev load /path/to/orca-codebuddy-switcher
```

---

## 核心特性

1. **底部状态栏浮窗（防误触设计）**
   - 底部状态栏仅展示当前账号名称与剩余积分，点击不会盲目切号；
   - **Windows**：点击状态栏会在光标正上方弹出深色浮窗，列出全部账号区域、套餐、基础/赠送积分明细，由每行独立的 **`切换`** 按钮确认切换；
   - **macOS / Linux**：点击状态栏自动打开右侧边栏原生面板进行操作。
2. **独立多账号登录与管理**
   - 点击 **`+ 国内账号`** 或 **`+ 海外账号`**：自动将当前账号备份至账号库并暂存登录态，随后打开配置好 `CODEBUDDY_INTERNET_ENVIRONMENT` 的终端引导运行 `/login`；登录成功后自动捕获保存并扫描积分；
   - 若中途取消登录，可点击 **`恢复原账号`** 一键还原。
3. **安全原子切换、清除当前账号与 Token 保活**
   - 切换前检测 CodeBuddy 写入锁文件 `.Tencent-Cloud.coding-copilot.info.workbuddy.lock`；
   - 自动将当前正在使用的账号（含刷新后的新 token）回存进独立账号库，清理 `.logged-out` 标记，再以临时文件 + `rename` 原子替换登录文件；
   - 支持**双次确认清除账号**：每行账号均有独立的「移除 / 清除」按钮，底部与侧边栏均提供「清除当前账号」按钮（需点击两次确认防误删），清除当前账号会同时从账号库移除并删除本地登录文件（不自动切到别的号）。
4. **精准积分扫描与全账号每日签到（含 `GLM-5.3-Flash` 保活发信）**
   - 直接请求官方 `/billing/meter/get-user-resource-summary`（异常自动回退 `get-user-resource`）；
   - 海外站 `.ai` 自动使用 IPv4 + Keep-Alive TLS 复用与自动重试；
   - 点击 **每日签到** 会自动为所有账号并发执行：**国内站**调用 `/billing/meter/daily-checkin` 并以独立临时沙盒通过 `codebuddy` CLI（模型 `glm-5.3-flash`）发送 `hi` 以触发 28 天连续签到收益；**海外站**以独立临时沙盒通过 `glm-5.3-flash` 发送 `hi` 满足次日活跃奖励条件（全程不修改当前正在使用的本地登录文件）。
5. **启动环境自动对齐 Hook**
   - 通过 `agent.launch.before` 在 Orca 启动 `codebuddy` Agent（且未显式使用 `CODEBUDDY_API_KEY`）时，自动将 `CODEBUDDY_INTERNET_ENVIRONMENT` 设为当前账号对应的 `internal`（国内）或 `external`（海外）。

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

- 所有账号凭据仅保存在本机 `~/.codebuddy-switcher/accounts.json` 与官方认证目录，**绝不上传任何第三方服务器**；
- `accessToken` / `refreshToken` 仅在 Worker 进程内存中用于向官方 `www.codebuddy.cn` / `www.codebuddy.ai` 查询余额，不会透传给面板 UI 或打印到日志；
- Windows 浮窗与 Worker 之间的回环 HTTP 通信仅绑定 `127.0.0.1` 随机端口，并强制校验每次启动生成的 256-bit 随机 Bearer Token。
