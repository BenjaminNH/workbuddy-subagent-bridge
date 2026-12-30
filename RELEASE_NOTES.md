v0.4.0 — 新增会话轨迹与默认配置，修复登录认证、终态与生命周期问题

## 0.4.0

### Added

- 合并 PR #2（感谢 @liuhengyuan666）：新增 `workbuddy_session_trace` 工具，用于读取标准化执行轨迹、涉及文件、Token 用量与模型参考倍率；`workbuddy_session_status` 新增 `progressSummary` 与 `usageSummary`；`workbuddy_session_report` 新增 `traceSummary`。
- 新增默认配置环境变量：`WORKBUDDY_DEFAULT_MODEL`、`WORKBUDDY_DEFAULT_REASONING_EFFORT`、`WORKBUDDY_DEFAULT_CONTEXT_WINDOW`，`workbuddy_session_start` 新增可选参数 `contextWindow`。
- 登录命令新增 `--timeout <秒>` 与 `WORKBUDDY_LOGIN_TIMEOUT_MS`（默认 180000 ms）超时控制。
- `workbuddy-subagent doctor` 与 `workbuddy-t3 doctor` 的 `auth` 字段新增 `status`（`missing` / `expired` / `unknown` / `valid`）、`expiresAt` 与处理建议。

### Fixed

- 修复 `workbuddy-subagent login` 与 `workbuddy-t3 login` 在重登时仍注入旧 `auth.json` 或继承父进程令牌导致写回过期凭据、以及无令牌首次登录静默卡死的问题；现统一走干净的登录入口并即时输出链接，超时或中断时限时回收子进程树。
- 保存登录凭据前校验 JWT `iat` / `exp` 并原子替换，拒绝写入已过期或异常凭据；运行时遇到过期或 401 自动停用失效快照并提示重新登录。
- 修复 `workbuddy_session_close` 将 `cancelled`、`failed`、`uncertain` 等终态改写为 `completed` 的问题；关闭仅释放本地 ACP 资源、权限等待与内存轨迹并保留原终态。
- 修复 ACP 预检失败回退一次性 CLI 遇认证拒绝返回空正文时被误标为 `awaiting_review` 与 `reportAvailable=true` 的问题；执行前认证拒绝统一标记为 `failed` 与 `reportAvailable=false`。
- 为 ACP 握手、会话、配置、取消及 `session/prompt` 补充有界超时保护并清理挂起请求；MCP 入口监听 stdin 关闭及退出信号，限时回收全部活跃 ACP 子进程树。
- 完善 `session_send` 显式配置失败传播与默认配置跳过边界，补充磁盘 JSONL 轻缓存、异常时间戳回退、用量去重与缓存命中率 `[0, 1]` 保护。

### Compatibility

- 已验证 WorkBuddy 5.13.2 / CodeBuddy CLI 2.185.0（隔离真实授权、模型发现、任务执行与续聊、报告与轨迹、终态保留及退出清理）
- T3 Code 当前验证环境（CLI 与凭据诊断已同步升级）
- Windows / Node.js 20+
- 保留原有 npm 包名、三个 bin、provider id 和数据目录

### Upgrade

```powershell
npm install -g workbuddy-subagent-bridge@0.4.0
workbuddy-subagent login
workbuddy-t3 install
```

如需在 T3 Code 中使用，执行 `workbuddy-t3 install` 后完全退出并重启 T3 Code 生效。
