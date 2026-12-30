v0.4.0 — 登录、认证、生命周期与执行轨迹修复

## 0.4.0

### Added

- 合并 PR #2（感谢 @liuhengyuan666）：新增 `workbuddy_session_trace`；`workbuddy_session_status` 返回 `progressSummary` 与 `usageSummary`，`workbuddy_session_report` 附带 `traceSummary`。
- 新增默认配置环境变量：`WORKBUDDY_DEFAULT_MODEL`、`WORKBUDDY_DEFAULT_REASONING_EFFORT`、`WORKBUDDY_DEFAULT_CONTEXT_WINDOW`。
- 登录新增 `--timeout <秒>` 与 `WORKBUDDY_LOGIN_TIMEOUT_MS`（默认 180000 ms）。
- `doctor` 与 `workbuddy-t3 doctor` 的 `auth` 增加 `status`（`missing` / `expired` / `unknown` / `valid`）、`expiresAt` 与处理建议。

### Fixed

- `workbuddy-subagent login` 和 `workbuddy-t3 login` 启动登录子进程时不再注入旧 `auth.json`，也不再继承 `CODEBUDDY_AUTH_TOKEN`、`CODEBUDDY_API_KEY` 等父进程令牌；无令牌首次登录进入 account-scoped 登录入口，约 2–4 秒给出链接。
- 登录超时、`Ctrl+C` 或启动中断会限时清理登录子进程树，不写入凭据。
- 保存登录 token 前校验 JWT `iat` / `exp`：拒绝已过期、`iat` 异常未来、`exp` 早于 `iat` 及异常有效期；失败不损坏旧 `auth.json` 且不留临时文件，校验通过后原子替换。
- 运行时过期或 401/认证拒绝不再继续向新的 ACP 子进程注入旧 token 快照，并返回重登指引；一次性 CLI 回退的认证拒绝只失效本次实际注入的快照，不影响并发新凭据；正常成功回答中提及 401 不会被当作认证拒绝。
- `session_send` 显式 `reasoningEffort` / `contextWindow` 设置失败会向上传递；仅环境默认值在 WorkBuddy 明确表明配置方法或参数不支持/无效时才记录跳过并清理任务记录；网络、通信、协议、认证异常不吞。启动默认 `thought_level` 被拒时同步清除任务记录。
- ACP 预检失败回退一次性 CLI 时，`Authentication required` 且正文为空或仅空白的返回标记为 `failed`、`reportAvailable=false`，保留明确错误与重登提示，不进入 `awaiting_review`。
- 执行前确定的认证拒绝为 `failed`，不标为 `uncertain`；仅已提交且可能产生副作用、结果无法确认的 prompt 才标为 `uncertain` 且不重放。
- `workbuddy_session_close` 只释放本地 ACP 资源、清理残留权限等待与内存 `runtimeTraces`，保留 `cancelled`、`failed`、`uncertain` 等原终态。
- ACP 握手、配置、取消等请求有界超时并清理 pending，迟到响应不会污染后续请求；`session/prompt` 默认 30 分钟有界超时（可用 `promptTimeoutMs` 缩短验证），超时清理 pending、释放任务 ACP 客户端与权限等待，任务标记 `uncertain` 且防重放；`authenticate` 保持登录总期限保护。
- MCP stdin `end`/`close` 与退出信号幂等停止接单，在限时内回收活跃 ACP 客户端及子进程树（含 Windows 与启动中断竞态）。
- 磁盘 JSONL 按 `mtime + size` 轻缓存并正确失效；越界或非法时间戳安全回退且不丢整份历史；用量跨 `providerData.messageId` / `message.id` 去重，命中时仍记录全部 ID 别名（处理 A、A+B、B），无消息 ID 时按独立 `callId` 区分调用并保留兜底去重；`cacheHitRate` 限制在 `[0, 1]`。
- 清理 PR #2 中复述代码的多余注释。

### Compatibility and validation

- 已验证 WorkBuddy 5.13.2 / CodeBuddy CLI 2.185.0（Windows）：版本化 CLI 发现、`--version`、隔离环境无令牌首次登录入口链接输出（约 2–4 秒）、超时退出与子进程清理；未在本次交付中完成真实账号授权或完整任务 E2E。
- 2026-12-30 核对模型缓存快照（`%USERPROFILE%\.workbuddy\cache\acc-product-config-v3-<pid>-<uuid>.json` 及同目录最丰富 sibling）：`cli` 选择器 23 个模型，完整缓存并集 67 个模型；数量随 WorkBuddy 更新变化。
- 最近一次完整真实任务验证记录仍为 WorkBuddy 5.12.3 / CodeBuddy CLI 2.181.0。
- `doctor` / `workbuddy-t3 doctor` 凭据状态：`missing` 未登录；`expired` 已过期（显示 `expiresAt` 与重登建议）；`unknown` 为不透明 token 无法本地解析过期时间，或凭据格式/时间异常；`valid` 为本地未过期。
- Windows / Node.js 20+；保留 npm 包名、三个 bin、provider id 与数据目录。

### 真机安全验收步骤（Windows，WorkBuddy 5.13.2 / CLI 2.185.0）

以下步骤不修改真实桌面凭据，不替用户扫码；真实授权由用户本人完成。

1. **隔离观测首次登录入口与清理**（不完成授权）
   - 新建临时根目录 `R`，设置隔离环境：`HOME=R\home`、`USERPROFILE=R\home`、`LOCALAPPDATA=R\local`、`APPDATA=R\roaming`、`WORKBUDDY_DATA_DIR=R\home\.workbuddy`、`WORKBUDDY_SUBAGENT_AUTH_PATH=R\auth.json`；保留 `PATH`、`SystemRoot`、`SystemDrive`、`windir`、`ComSpec`、`PATHEXT`、`TEMP`、`TMP` 等系统变量，清除 `CODEBUDDY_AUTH_TOKEN`、`CODEBUDDY_API_KEY` 等令牌变量。
   - 确认 `R\auth.json` 不存在；运行 `node dist\cli.js login --method internal --cli-path "D:\WorkBuddy\versions\5.13.2\resources\app.asar.unpacked\cli\bin\codebuddy" --timeout 15`（或 `workbuddy-t3 login` 同参数）。
   - 预期：终端先出现“正在启动 WorkBuddy 登录...”即时提示；约 2–4 秒输出登录链接；15 秒后以非 0 退出并提示超时；`R\auth.json` 未生成；任务管理器中无残留 `codebuddy` 登录子进程。不要完成授权。
   - 虚拟假 CLI 回归可运行 `npm test` 覆盖令牌剥离、JWT 校验、超时清理和 401 快照失效。
2. **用户真机完成授权**
   - 在自己的正常 Windows 用户环境运行 `workbuddy-subagent login`（或 `workbuddy-t3 login`），由用户扫码/浏览器确认；成功后 `%LOCALAPPDATA%\workbuddy-subagent-bridge\auth.json` 由 Bridge 原子写入，权限为仅用户可读写。
   - 运行 `workbuddy-subagent doctor` 与 `workbuddy-t3 doctor`：确认 `auth.status` 为 `valid` 或 `unknown`，`expiresAt` 与建议可读；`workbuddy-t3 install` 更新复制包装器。
   - 退出并重启 T3 Code；确认 provider `WorkBuddy` 出现；发送只读 `plan` 任务做最小烟雾验证；在模型选择器核对当前模型数量来源。
3. **退出与清理观测**
   - 关闭 MCP 客户端 stdin 或向 MCP 进程发送 `SIGINT`/`SIGTERM`，确认进程在数秒内退出，且任务管理器无残留 ACP 子进程树。
   - 不复用或分享 `auth.json`；如出现 `401`/过期提示，重新执行对应 `login` 命令。

### Upgrade

```powershell
npm install -g workbuddy-subagent-bridge@0.4.0
workbuddy-t3 install
```

完全退出并重启 T3 Code 后生效。
