# Changelog

## 0.4.0 - 2026-12-30

### Added

- Add `workbuddy_session_trace` and enrich `workbuddy_session_status` / `workbuddy_session_report` with progress, usage, and trace summaries from PR #2 by @liuhengyuan666.
- Add default configuration environment variables: `WORKBUDDY_DEFAULT_MODEL`, `WORKBUDDY_DEFAULT_REASONING_EFFORT`, and `WORKBUDDY_DEFAULT_CONTEXT_WINDOW`.
- Add bounded login timeout via `--timeout <seconds>` or `WORKBUDDY_LOGIN_TIMEOUT_MS` (default 180 seconds).
- Add login guidance and token expiry metadata to `doctor`, `workbuddy-t3 doctor`, and login errors.

### Fixed

- `workbuddy-subagent login` and `workbuddy-t3 login` no longer inject the stored `auth.json` token or inherit `CODEBUDDY_AUTH_TOKEN` / `CODEBUDDY_API_KEY` and similar token environment variables, so first-time tokenless login reaches the WorkBuddy account-scoped login entry and emits its URL in roughly 2–4 seconds.
- Login waits are bounded and clean up the login child process and process tree on timeout, `Ctrl+C`, or startup interruption.
- Validate JWT `iat` / `exp` before saving login credentials: reject expired tokens, `iat` in the future, `exp` before `iat`, and abnormal lifetimes; failures leave the existing auth file intact and leave no temporary files. Successful saves replace the file atomically.
- Stop injecting an expired or invalid stored token snapshot at runtime; a JSON-RPC 401/authentication failure invalidates the snapshot for subsequent ACP children and returns re-login guidance. One-shot CLI fallback authentication failures invalidate only the snapshot injected into that child, so concurrent newly saved credentials remain usable; successful answers that merely mention 401 are not rejected as authentication failures.
- During `session_send`, explicit `reasoningEffort` / `contextWindow` configuration failures propagate instead of being skipped; environment defaults are skipped only when WorkBuddy explicitly reports the config method or parameter unsupported or invalid, while network, communication, protocol, and authentication errors are surfaced. Rejected startup default `thought_level` is cleared from the task record.
- Clear ACP preflight authentication failures that fall back to one-shot CLI: an `Authentication required` result with an empty or whitespace-only body now marks the task `failed`, keeps `reportAvailable=false`, preserves the explicit error and re-login hint, and never marks it `awaiting_review`.
- Mark pre-execution deterministic authentication rejections as `failed` instead of `uncertain`; only submitted prompts with potentially side-effecting but unconfirmed outcomes become `uncertain`, and they are not replayed.
- `workbuddy_session_close` now only releases local ACP resources, rejects pending permission waiters, clears residual pending permissions and live `runtimeTraces`, and preserves terminal statuses such as `cancelled`, `failed`, and `uncertain`.
- Add bounded timeouts for ACP initialize/session/config/cancel requests; timed-out pending requests are cleared so late responses cannot pollute later requests. A timed-out `session/prompt` (default 30-minute bound, override with `promptTimeoutMs`) clears pending state, releases the task ACP client and permission waiters, marks the submitted task `uncertain`, and refuses replay; `authenticate` remains governed by the total login deadline.
- Stop MCP intake idempotently on stdin `end`/`close` and exit signals, and reap active ACP clients and their child process trees within a bounded window, including Windows and in-flight startup races.
- Cache disk session JSONL reads by `mtime` and `size` with invalidation; out-of-range or invalid timestamps fall back safely without dropping the rest of the session history.
- Deduplicate usage across `providerData.messageId`, `message.id`, and a no-id fallback; a duplicate hit still records every ID alias from that record (handling A, A+B, B), and records without a message ID use independent `callId`s so identical content from separate calls is not merged; clamp `cacheHitRate` to `[0, 1]` across provider usage conventions.
- Clean up redundant PR #2 comments.

### Compatibility and validation

- Verified WorkBuddy 5.13.2 / CodeBuddy CLI 2.185.0 on Windows in an isolated profile: tokenless login entry/URL emission and timeout cleanup, real authorization issuing a new JWT, both `doctor` auth states reporting `valid`, cached model discovery, real task start and follow-up (`session_send`), report and `workbuddy_session_trace`, terminal status preservation, and MCP stdin EOF exit 0. T3 Code GUI and live server 401 were not part of this validation.
- Verified the latest cached model catalog snapshot (2026-12-30) from `%USERPROFILE%\.workbuddy\cache\acc-product-config-v3-<pid>-<uuid>.json` plus the richest sibling: 23 models in the `cli` picker and 67 in the full cached union.
- Historical full real-task validation was also performed on WorkBuddy 5.12.3 / CodeBuddy CLI 2.181.0.
- Upgrade by installing 0.4.0 and re-running `workbuddy-t3 install` so the copied T3 wrapper is updated.

## 0.3.1 - 2026-12-09

- Discover WorkBuddy's versioned CLI layout (`versions/<version>/resources/app.asar.unpacked/cli/bin/codebuddy`) as well as the legacy layout.
- Recover the installation root from a stale explicit or recorded `cliPath`, so a WorkBuddy upgrade no longer leaves the T3 provider pointing at a removed executable.
- Add `workbuddyHome` to provider config v2 and keep the recorded path as a hint rather than the sole authority.
- Record the installing bridge version in provider config and make `workbuddy-t3 doctor` reject a copied wrapper from an older package.
- Resolve the installed CLI from provider config in `workbuddy-t3 doctor`, reporting both configured and resolved paths.
- Prefer the configured install root over an inherited `WORKBUDDY_HOME`, and handle WorkBuddy roots containing a directory named `resources`.
- Add regression tests for versioned layouts, natural version ordering, incomplete versions, stale explicit paths, stale wrapper versions, and registry discovery.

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
