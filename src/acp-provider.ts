#!/usr/bin/env node
import { spawn } from "node:child_process";
import { appendFileSync, createWriteStream, existsSync, readFileSync, renameSync, statSync, truncateSync, type WriteStream } from "node:fs";
import { createInterface } from "node:readline";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { codebuddyChildEnv } from "./acp-client.js";
import { inspectStoredAuth } from "./auth-store.js";
import { resolveCliPath } from "./cli-discovery.js";
import { defaultProductConfigPath } from "./model-catalog.js";
import { isAcpWireMessage } from "./acp-wire.js";
import { killProcessTreeSync } from "./process-tree.js";
import { applyProviderConfig, providerConfigHints } from "./provider-config.js";

// T3 Code launches this file with Node and speaks ACP over stdio. Keep stdout
// reserved for JSON-RPC; diagnostics go to stderr.
const moduleDir = dirname(fileURLToPath(import.meta.url));
const providerDir = join(moduleDir, "..");
const configPath = join(providerDir, "provider-config.json");
// Only an installed provider directory carries provider-config.json. A plain
// `workbuddy-acp` run from the npm package must not leave logs behind, so it
// writes diagnostics to stderr instead.
const installed = existsSync(configPath);
let providerConfig: unknown;
if (installed) {
  try {
    providerConfig = JSON.parse(readFileSync(configPath, "utf8"));
  } catch {
    // Fall back to the inherited environment if the provider config is unreadable.
  }
}
applyProviderConfig(providerConfig, process.env);

const LOG_LIMIT_BYTES = 1024 * 1024;
const SHUTDOWN_GRACE_MS = 3000;
const FORCE_EXIT_MS = 1000;
const FLUSH_TIMEOUT_MS = 200;

// CodeBuddy prints the local HTTP server password as `Password    <value>` and
// inside `?password=` URLs. Nothing reaches a log without passing this, because
// the same stream also carries tokens and stray environment dumps. The key may
// be quoted (`"token":"..."`) or suffixed (`AUTH_TOKEN=...`).
const SECRET_PATTERN = /(password|token)(?![a-z])("?\s*[=:]\s*"?|\s+)([^\s&"',;]+)/gi;

function redactSecrets(text: string): string {
  return text.replace(SECRET_PATTERN, (_match, label: string, separator: string) => `${label}${separator}[redacted]`);
}

function fileSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

// Renaming onto an existing `.1` replaces it on every platform; truncating is the
// fallback for the rare case where the file is still held open elsewhere.
function rotateFile(path: string): boolean {
  try {
    renameSync(path, `${path}.1`);
    return true;
  } catch {
    try {
      truncateSync(path, 0);
      return true;
    } catch {
      // Diagnostics must never block the ACP process.
      return false;
    }
  }
}

function appendLogSync(path: string, text: string): void {
  try {
    if (fileSize(path) > LOG_LIMIT_BYTES) rotateFile(path);
    appendFileSync(path, text);
  } catch {
    // Diagnostics must never block the ACP process.
  }
}

interface RotatingLog {
  write(text: string): void;
  close(done: () => void): void;
}

function createRotatingLog(path: string): RotatingLog {
  let stream: WriteStream | undefined;
  let bytes = fileSize(path);
  let rotating = false;
  // Set when the filesystem refuses to rotate; retrying per line would cost a
  // synchronous syscall per log write without ever succeeding.
  let rotationBlocked = false;

  const open = (): void => {
    try {
      bytes = fileSize(path);
      const created = createWriteStream(path, { flags: "a" });
      created.on("error", () => {
        if (stream === created) stream = undefined;
      });
      stream = created;
    } catch {
      stream = undefined;
    }
  };
  if (bytes > LOG_LIMIT_BYTES) rotateFile(path);
  open();

  const writeText = (text: string): void => {
    if (!stream) return;
    bytes += Buffer.byteLength(text);
    stream.write(text);
  };

  const rotate = (carry: string): void => {
    rotating = true;
    const current = stream;
    stream = undefined;
    if (!current) {
      rotating = false;
      return;
    }
    // Windows refuses to rename an open file, so the stream must be closed first;
    // lines that arrive during rotation are dropped rather than buffered.
    current.end(() => {
      if (!rotateFile(path)) rotationBlocked = true;
      bytes = 0;
      rotating = false;
      open();
      writeText(carry);
    });
  };

  return {
    write(text: string): void {
      if (!text || rotating || !stream) return;
      if (!rotationBlocked && bytes + Buffer.byteLength(text) > LOG_LIMIT_BYTES) rotate(text);
      else writeText(text);
    },
    close(done: () => void): void {
      const current = stream;
      stream = undefined;
      if (!current) {
        done();
        return;
      }
      current.end(done);
    }
  };
}

const resolution = resolveCliPath({ hints: providerConfigHints(providerConfig) });
const cliPath = resolution.path;
const startupRecord = `${JSON.stringify({
  at: new Date().toISOString(),
  cwd: process.cwd(),
  argv: process.argv.slice(2),
  cliPath,
  cliSource: resolution.source,
  cliFound: resolution.found,
  installRoot: resolution.installRoot,
  version: resolution.version,
  attempts: resolution.attempts.slice(-12)
})}\n`;
if (installed) appendLogSync(join(providerDir, "startup.log"), startupRecord);
else process.stderr.write(startupRecord);

if (!resolution.found) {
  const checked = resolution.attempts.slice(-12).map((path) => `  - ${path}`).join("\n");
  process.stderr.write(
    `WorkBuddy CLI not found.\n${checked ? `Checked:\n${checked}\n` : ""}`
      + "Set WORKBUDDY_CLI_PATH, set WORKBUDDY_HOME, or run `workbuddy-t3 doctor`.\n"
  );
  process.exit(1);
}
const childEnv = codebuddyChildEnv(defaultProductConfigPath());
if (!childEnv.CODEBUDDY_AUTH_TOKEN) {
  const auth = inspectStoredAuth();
  const message = auth.status === "expired"
    ? `WorkBuddy login expired at ${auth.expiresAt}. Run \`workbuddy-t3 login\` first.\n`
    : auth.ok === false && auth.error
      ? `${auth.error}\n`
      : "WorkBuddy is not logged in. Run `workbuddy-t3 login` first.\n";
  process.stderr.write(message);
  process.exit(1);
}

const childLog = installed ? createRotatingLog(join(providerDir, "child.log")) : undefined;
const logChild = (data: string | Buffer): void => {
  const text = redactSecrets(typeof data === "string" ? data : data.toString("utf8"));
  if (childLog) childLog.write(text);
  else process.stderr.write(text);
};

const child = spawn(process.execPath, [cliPath, "--serve", "--acp", ...process.argv.slice(2)], {
  cwd: process.cwd(),
  windowsHide: true,
  stdio: ["pipe", "pipe", "pipe"],
  env: childEnv
});

let finishing = false;
let shutdownExitCode = 0;
let graceTimer: NodeJS.Timeout | undefined;
let killTimer: NodeJS.Timeout | undefined;

// Flush before exiting so the final lines survive; the cap keeps a wedged log
// stream from holding the wrapper open.
function exitAfterFlush(code: number): void {
  let exited = false;
  const finish = (): void => {
    if (exited) return;
    exited = true;
    process.exit(code);
  };
  if (!childLog) {
    finish();
    return;
  }
  // A wedged log stream would otherwise hold the wrapper open for good.
  setTimeout(finish, FLUSH_TIMEOUT_MS);
  childLog.close(finish);
}

// stdin EOF, SIGINT, and SIGTERM all end up here: close the child's stdin, let it
// shut down on its own, then escalate. Without the escalation a child that keeps
// running after stdin EOF leaves the wrapper alive forever.
function shutdown(exitCode = 0): void {
  if (finishing) return;
  finishing = true;
  shutdownExitCode = exitCode;
  if (!child.stdin.destroyed) child.stdin.end();
  graceTimer = setTimeout(() => {
    graceTimer = undefined;
    if (child.exitCode === null && child.signalCode === null) killProcessTreeSync(child);
    killTimer = setTimeout(() => exitAfterFlush(exitCode), FORCE_EXIT_MS);
  }, SHUTDOWN_GRACE_MS);
}

const parentInput = createInterface({ input: process.stdin, crlfDelay: Infinity });
parentInput.on("line", (line) => {
  if (finishing || child.stdin.destroyed) return;
  child.stdin.write(`${line}\n`);
});
parentInput.on("close", () => shutdown(0));

const childOutput = createInterface({ input: child.stdout, crlfDelay: Infinity });
childOutput.on("line", (line) => {
  if (isAcpWireMessage(line)) process.stdout.write(`${line}\n`);
  else logChild(`${line}\n`);
});
child.stderr.on("data", logChild);
child.stdin.on("error", (error) => {
  if ((error as NodeJS.ErrnoException).code !== "EPIPE") logChild(`stdin: ${error.message}\n`);
});

process.once("SIGINT", () => shutdown(0));
process.once("SIGTERM", () => shutdown(0));
process.once("exit", () => {
  killProcessTreeSync(child);
});
child.once("error", (error) => {
  process.stderr.write(`Failed to start WorkBuddy: ${error.message}\n`);
  exitAfterFlush(1);
});
child.once("exit", (code, signal) => {
  clearTimeout(graceTimer);
  clearTimeout(killTimer);
  exitAfterFlush(finishing ? shutdownExitCode : signal ? 1 : code ?? 0);
});
