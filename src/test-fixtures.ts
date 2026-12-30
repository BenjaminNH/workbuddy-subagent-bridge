import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const viteNodePath = join(repoRoot, "node_modules", "vite-node", "vite-node.mjs");

const SENSITIVE_ENV_PATTERN =
  /^(?:CODEBUDDY|WORKBUDDY|T3|OPENAI|ANTHROPIC|GEMINI).*(?:TOKEN|KEY|SECRET|PASSWORD|AUTH|COOKIE|SESSION)/i;

const MANAGED_ENV_KEYS = [
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "XDG_DATA_HOME",
  "WORKBUDDY_HOME",
  "WORKBUDDY_DATA_DIR",
  "WORKBUDDY_SUBAGENT_AUTH_PATH",
  "ACC_PRODUCT_CONFIG_PATH",
  "T3CODE_HOME",
  "WORKBUDDY_CLI_PATH",
  "CODEBUDDY_CLI_PATH",
  "WORKBUDDY_CONFIG_CLI_PATH",
  "CODEBUDDY_AUTH_TOKEN",
  "CODEBUDDY_HOST",
  "WORKBUDDY_DEFAULT_MODEL",
  "WORKBUDDY_DEFAULT_REASONING_EFFORT",
  "WORKBUDDY_DEFAULT_CONTEXT_WINDOW",
  "WORKBUDDY_LOGIN_TIMEOUT_MS"
];

export interface IsolatedEnvironment {
  root: string;
  home: string;
  appData: string;
  localAppData: string;
  workbuddyHome: string;
  workbuddyData: string;
  authPath: string;
  productConfigPath: string;
  t3Home: string;
  projectsRoot: string;
}

export async function withIsolatedEnv<T>(
  extraEnv: Record<string, string | undefined>,
  run: (environment: IsolatedEnvironment) => Promise<T>
): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "workbuddy-v040-"));
  const environment: IsolatedEnvironment = {
    root,
    home: join(root, "home"),
    appData: join(root, "appdata"),
    localAppData: join(root, "localappdata"),
    workbuddyHome: join(root, "workbuddy-home"),
    workbuddyData: join(root, "workbuddy-data"),
    authPath: join(root, "auth.json"),
    productConfigPath: join(root, "acc-product-config-v3.json"),
    t3Home: join(root, "t3"),
    projectsRoot: join(root, "projects")
  };
  await Promise.all([
    mkdir(environment.home, { recursive: true }),
    mkdir(environment.appData, { recursive: true }),
    mkdir(environment.localAppData, { recursive: true }),
    mkdir(environment.workbuddyHome, { recursive: true }),
    mkdir(environment.workbuddyData, { recursive: true }),
    mkdir(environment.t3Home, { recursive: true }),
    mkdir(environment.projectsRoot, { recursive: true })
  ]);
  await writeMinimalProductConfig(environment.productConfigPath);

  const snapshot = new Map<string, string | undefined>();
  const remember = (key: string): void => {
    if (!snapshot.has(key)) snapshot.set(key, process.env[key]);
  };
  for (const key of MANAGED_ENV_KEYS) remember(key);
  for (const key of Object.keys(process.env)) {
    if (SENSITIVE_ENV_PATTERN.test(key) || key.startsWith("FAKE_")) remember(key);
  }
  for (const key of Object.keys(extraEnv)) remember(key);

  for (const key of snapshot.keys()) delete process.env[key];
  Object.assign(process.env, {
    HOME: environment.home,
    USERPROFILE: environment.home,
    APPDATA: environment.appData,
    LOCALAPPDATA: environment.localAppData,
    XDG_DATA_HOME: join(environment.home, ".local", "share"),
    WORKBUDDY_HOME: environment.workbuddyHome,
    WORKBUDDY_DATA_DIR: environment.workbuddyData,
    WORKBUDDY_SUBAGENT_AUTH_PATH: environment.authPath,
    ACC_PRODUCT_CONFIG_PATH: environment.productConfigPath,
    T3CODE_HOME: environment.t3Home
  });
  for (const [key, value] of Object.entries(extraEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await run(environment);
  } finally {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("FAKE_") && !snapshot.has(key)) delete process.env[key];
    }
    for (const [key, value] of snapshot) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
  }
}

export async function writeMinimalProductConfig(path: string, defaultModel = "model-default"): Promise<void> {
  await writeFile(
    path,
    JSON.stringify({
      agents: [{ name: "cli", models: [defaultModel] }],
      models: [{ id: defaultModel, name: defaultModel, isDefault: true }]
    }),
    "utf8"
  );
}

export async function writeFakeCli(directory: string, name: string, source: string): Promise<string> {
  const path = join(directory, `${name}.mjs`);
  await writeFile(path, source, "utf8");
  return path;
}

export async function readJsonFile<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T;
}

export function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.synthetic-signature`;
}

export function jwtExpiringIn(seconds: number, extra: Record<string, unknown> = {}): string {
  const nowSeconds = Math.floor(Date.now() / 1000);
  return makeJwt({ iat: nowSeconds - 60, exp: nowSeconds + seconds, jti: `synthetic-${randomUUID()}`, ...extra });
}

export async function waitFor<T>(
  probe: () => Promise<T | undefined | null | false> | T | undefined | null | false,
  timeoutMs = 4000,
  intervalMs = 25
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined && value !== null && value !== false) return value as T;
    if (Date.now() >= deadline) throw new Error(`Condition not met within ${timeoutMs}ms`);
    await sleep(intervalMs);
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export type SettledResult<T> =
  | { status: "fulfilled"; value: T }
  | { status: "rejected"; error: unknown }
  | { status: "pending" };

export async function resultWithin<T>(promise: Promise<T>, timeoutMs: number): Promise<SettledResult<T>> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise.then(
        (value): SettledResult<T> => ({ status: "fulfilled", value }),
        (error): SettledResult<T> => ({ status: "rejected", error })
      ),
      new Promise<SettledResult<T>>((resolveRace) => {
        timer = setTimeout(() => resolveRace({ status: "pending" }), timeoutMs);
        timer.unref?.();
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function waitForProcessExit(pid: number, timeoutMs = 2500): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await sleep(30);
  }
  return !isProcessAlive(pid);
}

export function killProcessTree(pid: number | undefined): void {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    try {
      execFileSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 5000 });
    } catch {
      // Process already exited.
    }
  }
  try {
    process.kill(pid);
  } catch {
    // Process already exited.
  }
}

export interface ProcessResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  elapsedMs: number;
}

export interface SpawnViteNodeOptions {
  args?: string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  timeoutMs?: number;
}

export function spawnViteNode(scriptRelativeToSrc: string, options: SpawnViteNodeOptions = {}): ChildProcessWithoutNullStreams {
  const scriptPath = scriptRelativeToSrc.replace(/\\/g, "/").startsWith("src/")
    ? join(repoRoot, scriptRelativeToSrc)
    : join(repoRoot, "src", scriptRelativeToSrc);
  return spawn(process.execPath, [viteNodePath, scriptPath, ...(options.args ?? [])], {
    cwd: options.cwd ?? repoRoot,
    env: options.env ?? process.env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true
  });
}

export async function runViteNode(scriptRelativeToSrc: string, options: SpawnViteNodeOptions = {}): Promise<ProcessResult> {
  const startedAt = Date.now();
  const child = spawnViteNode(scriptRelativeToSrc, options);
  let stdout = "";
  let stderr = "";
  let timedOut = false;
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const timer = setTimeout(() => {
    timedOut = true;
    killProcessTree(child.pid);
  }, options.timeoutMs ?? 15000);
  timer.unref?.();
  return await new Promise<ProcessResult>((resolveRun) => {
    child.once("error", (error) => {
      clearTimeout(timer);
      resolveRun({ code: null, signal: null, stdout, stderr: `${stderr}${error.message}`, timedOut, elapsedMs: Date.now() - startedAt });
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolveRun({ code, signal, stdout, stderr, timedOut, elapsedMs: Date.now() - startedAt });
    });
  });
}

export function combinedOutput(result: Pick<ProcessResult, "stdout" | "stderr">): string {
  return `${result.stdout}\n${result.stderr}`;
}
