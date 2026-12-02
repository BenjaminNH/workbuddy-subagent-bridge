# Changelog

## 0.2.0 - 2026-12-02

- Support WorkBuddy 5.11.3 / CodeBuddy CLI 2.176.0.
- Start ACP through server mode with the lite bundle and the desktop product config.
- Discover per-process `acc-product-config-v3-<pid>-<uuid>.json` files for the model catalog.
- Add `workbuddy-subagent login` (ACP `authenticate` + `_codebuddy.ai/getUserInfo` token store).
- Add `reasoningEffort` / `thought_level` on session start and later sends.
- Add `workbuddy_models { "all": true }` for the full cached product catalog.
- Report ACP prompt refusals as failed tasks instead of empty reports.
- Remove the unsupported `delegate` permission mode; reject unknown modes.
- Add `auth` to `workbuddy-subagent doctor`.
- Verify real `plan` and `default` tasks, Write/Edit permission approvals, file writes, `session_send`, and reports.
