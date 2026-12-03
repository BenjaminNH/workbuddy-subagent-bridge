# Changelog

## 0.3.0 - 2026-12-02

- Add a local T3 Code ACP provider (`workbuddy-t3 install`).
- Add `workbuddy-acp`, a wrapper that starts the bundled CodeBuddy CLI with the bridge token, product config, and lite-bundle environment.
- Add `workbuddy-t3 login`, `doctor`, `print-config`, `uninstall`, and `models`.
- Discover the WorkBuddy CLI under common Windows install roots and `WORKBUDDY_CLI_PATH` / `CODEBUDDY_CLI_PATH`.
- Copy the ACP wrapper to a stable user directory so T3 Code does not depend on an npm cache path.
- Back up T3 Code settings before writing and remove only the WorkBuddy provider on uninstall.
- Add unit tests for CLI discovery, T3 settings merge/backup/removal, install, and doctor.
- Resolve the bridge token when T3 Code launches the provider with a filtered environment (no `LOCALAPPDATA`).
- Bake the CLI, token, and WorkBuddy data paths into the installed provider config so T3 environment filtering cannot redirect them.
- Filter WorkBuddy child stdout so startup banners never corrupt T3's ACP JSON-RPC stream.
- Exit the ACP wrapper when T3 Code closes stdin, escalating to a kill after a grace period.
- Redact passwords and tokens in the wrapper's logs and rotate them at 1 MiB.
- Make `workbuddy-t3 doctor` validate the paths baked into the installed provider config instead of the current environment.
- Use one user data directory fallback for the token store, provider directory, and task state.
- Copy the wrapper through a staging directory and swap it in atomically; back up T3 settings only when their content changes.
- Reject CLI options that are missing a value.
- Show an explicit success or failure status in `workbuddy-t3 install` output.
- Validate the release notes before publishing to npm.
- Document `workbuddy-acp` and the `workbuddy-t3` options.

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
