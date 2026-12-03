v0.3.0 — 支持在 T3 Code 中使用 WorkBuddy

## 0.3.0

### Added

- T3 Code 本地 ACP provider：使用 `workbuddy-t3 install` 将 WorkBuddy 注册到 T3 Code，出现在 provider 列表和模型选择器中。
- `workbuddy-t3` 命令：`login`、`doctor`、`install`、`uninstall`、`print-config`、`models --all`。
- `workbuddy-acp`：T3 启动 WorkBuddy 时注入 token、产品配置和 lite bundle 环境。
- WorkBuddy CLI 发现：支持 `WORKBUDDY_CLI_PATH`、`CODEBUDDY_CLI_PATH`、`WORKBUDDY_HOME` 和常见 Windows 安装目录。
- `install` 将包装器复制到稳定目录，写入 T3 设置前备份；`uninstall` 只移除 `workbuddy` provider。
- `install` 输出以明确的 `Success` / `Error` 开头，用户提醒与内部路径分开显示。

### Changed

- npm 包新增 `workbuddy-t3` 和 `workbuddy-acp` 两个 bin；原有 `workbuddy-subagent` 保持不变。
- README 增加 T3 Code 接入说明。
- 版本更新到 0.3.0。

### Fixed

- 在 T3 Code 过滤或重定向 `LOCALAPPDATA` 等环境变量时，仍使用安装时写入的绝对 CLI、凭据和数据路径；同时过滤 WorkBuddy 启动 banner，避免污染 ACP JSON-RPC 流。修复 provider 状态显示 “could not create a test session”、模型只有 `default` 的问题。
- T3 Code 关闭 stdin 后包装器会退出：先给子进程 3 秒自行结束，超时再强制结束。
- 包装器日志中的密码与 token 一律脱敏，单个日志文件超过 1 MiB 时轮转为 `.1`。
- `workbuddy-t3 doctor` 改为校验安装时写入的 `provider-config.json`（CLI 路径、凭据路径），而不是当前环境变量；报告新增 `provider.configStatus`。
- token、provider 目录和任务状态文件统一使用同一个用户数据目录回退规则。
- 复制包装器时先写临时目录再整体切换；T3 设置内容没有变化时不再重复备份。
- CLI 选项缺少值时报错并以退出码 2 结束（例如 `--t3-home --json`）。
- 发版流程在发布到 npm 之前校验 `RELEASE_NOTES.md`。

### Compatibility

- WorkBuddy 5.11.3 / CodeBuddy CLI 2.176.0
- T3 Code 0.1.13 Beta
- Windows / Node.js 20+
- 从 0.1.x 升级时包含 0.2.0 的 WorkBuddy 5.11、登录、模型目录和 reasoning 修复。

### Upgrade

```powershell
npm install -g workbuddy-subagent-bridge@0.3.0
workbuddy-t3 login
workbuddy-t3 install
```

重启 T3 Code 后生效。
