v0.3.1 — 修复 WorkBuddy 版本化 CLI 升级后的连接中断

## 0.3.1

### Fixed

- 支持 WorkBuddy 5.12.3 的版本化 CLI 布局：`versions/<version>/resources/app.asar.unpacked/cli/bin/codebuddy`；旧 `resources/...` 布局继续兼容。
- WorkBuddy 升级删除旧 CLI 路径后，provider 会从配置中的安装根或失效路径反推安装根，自动选择最新有效版本，不再停留在旧路径。
- `provider-config.json` 升级到 v2，记录稳定的 `workbuddyHome`、最近解析的 `cliPath` 和安装时的 `bridgeVersion`。
- `workbuddy-t3 doctor` 同时报告配置路径与解析路径，并检查已复制包装器版本；旧包装器会明确提示重新执行 `workbuddy-t3 install`。
- 安装时优先使用配置中的安装根，避免继承的 `WORKBUDDY_HOME` 覆盖；路径中包含祖先 `resources` 目录时也能正确解析。
- 注册表发现支持 `InstallLocation`、未加引号的带空格路径和 `REG_EXPAND_SZ`。
- 修正 `workbuddy-subagent doctor` 在版本化 CLI 下推导 WorkBuddy 根目录错误。
- 增加覆盖版本化布局、版本排序、不完整版本、失效路径、旧包装器版本和注册表的回归测试。

### Changed

- 运行时启动日志新增 `cliSource`、`cliFound`、`installRoot` 和 `version`，便于定位 WorkBuddy 升级问题。
- 安装 npm 包后仍需执行一次 `workbuddy-t3 install`，因为 T3 使用复制到 provider 目录的包装器。

### Compatibility

- 已验证 WorkBuddy 5.12.3 / CodeBuddy CLI 2.181.0
- T3 Code 当前验证环境
- Windows / Node.js 20+
- 保留原有 npm 包名、三个 bin、provider id 和数据目录

### Upgrade

```powershell
npm install -g workbuddy-subagent-bridge@0.3.1
workbuddy-t3 install
```

完全退出并重启 T3 Code 后生效。若仍看到旧的 provider 缓存，先重启 T3 让探针重新创建测试会话。
