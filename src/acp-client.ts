import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface, type Interface } from "node:readline";
import { invalidateStoredAuthSnapshot, readStoredAuthToken } from "./auth-store.js";
import { killProcessTreeSync, terminateProcessTree } from "./process-tree.js";
import { isRecord, textFromContent } from "./utils.js";

export const DEFAULT_ACP_REQUEST_TIMEOUT_MS = 5000;
export const DEFAULT_ACP_CANCEL_TIMEOUT_MS = 3000;
export const DEFAULT_ACP_PROMPT_TIMEOUT_MS = 30 * 60 * 1000;
const AUTH_ENV_PATTERN = /^(?:CODEBUDDY|WORKBUDDY)_.*(?:TOKEN|API_KEY|SECRET|PASSWORD|CREDENTIAL)/i;
const STRIPPED_ENV_KEYS = [
  "ACC_PRODUCT_CONFIG_PATH",
  "ACC_PRODUCT_CONFIG_V2",
  "ACC_PRODUCT_CONFIG_V3",
  "CODEBUDDY_HOST"
];
const AUTH_FAILURE_PATTERN = /authentication required|not authenticated|not logged in|unauthorized|invalid token|token (?:has )?expired|expired token|login required|please .*login|sign in|\b401\b/i;

export function isAuthenticationFailure(code: unknown, message: string): boolean {
  return code === 401 || code === "401" || AUTH_FAILURE_PATTERN.test(message);
}

export function withLoginHint(message: string): string {
  if (/workbuddy-subagent login|workbuddy-t3 login/i.test(message)) return message;
  return `${message} Run \`workbuddy-subagent login\` (or \`workbuddy-t3 login\` for T3 Code) to sign in again.`;
}

export class AcpError extends Error {
  constructor(
    message: string,
    readonly method?: string,
    readonly code?: number | string,
    readonly timeout = false
  ) {
    super(message);
    this.name = "AcpError";
  }
}

export class PromptRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PromptRefusedError";
  }
}

export interface AcpClientOptions {
  cliPath: string;
  cwd: string;
  permissionMode: string;
  modelId?: string;
  productConfigPath?: string | null;
  noSessionPersistence?: boolean;
  includeStoredAuth?: boolean;
  requestTimeoutMs?: number;
  cancelTimeoutMs?: number;
  promptTimeoutMs?: number;
  closeTimeoutMs?: number;
  signal?: AbortSignal;
  onServerRequest?: (request: AcpServerRequest) => Promise<unknown>;
  onNotification?: (method: string, params: unknown) => void;
  onSessionUpdate?: (update: AcpUpdate) => void;
  onExit?: (error: Error) => void;
}

export interface AcpServerRequest {
  id: number | string;
  method: string;
  params?: unknown;
}

export interface AcpUpdate {
  sessionId?: string;
  update?: unknown;
  raw: unknown;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  method: string;
  timer?: NodeJS.Timeout;
}

function childEnvironment(productConfigPath?: string | null, options: { includeAuth?: boolean } = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || STRIPPED_ENV_KEYS.includes(key) || AUTH_ENV_PATTERN.test(key)) continue;
    env[key] = value;
  }
  env.CODEBUDDY_FORCE_LITE_WB_BUNDLE = "1";
  if (options.includeAuth !== false) {
    const token = readStoredAuthToken();
    if (token) env.CODEBUDDY_AUTH_TOKEN = token;
  }
  if (productConfigPath) {
    env.ACC_PRODUCT_CONFIG_PATH = productConfigPath;
    env.CODEBUDDY_HOST = "workbuddy-desktop";
  }
  return env;
}

export function codebuddyChildEnv(
  productConfigPath?: string | null,
  options: { includeAuth?: boolean } = {}
): NodeJS.ProcessEnv {
  return childEnvironment(productConfigPath, options);
}

export class AcpClient {
  private static readonly active = new Set<AcpClient>();
  private static exitHookInstalled = false;
  private readonly process: ChildProcessWithoutNullStreams;
  private readonly lineReader: Interface;
  private readonly authToken?: string;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly updates: AcpUpdate[] = [];
  private stderrTail = "";
  private closed = false;
  private closePromise?: Promise<void>;
  private exitNotified = false;

  private constructor(
    private readonly options: AcpClientOptions,
    child: ChildProcessWithoutNullStreams,
    authToken?: string
  ) {
    this.process = child;
    this.authToken = authToken;
    AcpClient.active.add(this);
    if (!AcpClient.exitHookInstalled) {
      AcpClient.exitHookInstalled = true;
      process.once("exit", () => {
        for (const client of AcpClient.active) killProcessTreeSync(client.process);
      });
    }
    this.lineReader = createInterface({ input: child.stdout });
    this.lineReader.on("line", (line) => this.onLine(line));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-4096);
    });
    child.stdin.on("error", (error) => {
      if (!this.closed) this.failPending(new AcpError(`ACP stdin error: ${error.message}`));
    });
    child.on("error", (error) => this.handleExit(error));
    child.on("exit", (code, signal) => {
      this.handleExit(new Error(`ACP process exited (${code ?? "null"}/${signal ?? "none"})`));
    });
  }

  static async start(options: AcpClientOptions): Promise<AcpClient> {
    if (options.signal?.aborted) throw new AcpError("ACP start aborted");
    const args = [options.cliPath, "--serve", "--acp", "--permission-mode", options.permissionMode];
    if (options.modelId) args.push("--model", options.modelId);
    if (options.noSessionPersistence) args.push("--no-session-persistence");
    const env = childEnvironment(options.productConfigPath, { includeAuth: options.includeStoredAuth !== false });
    const child = spawn(process.execPath, args, {
      cwd: options.cwd,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      env,
      detached: process.platform !== "win32"
    });
    const client = new AcpClient(options, child, env.CODEBUDDY_AUTH_TOKEN);
    const onAbort = (): void => {
      void client.close();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      await client.request(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "workbuddy-subagent-bridge", version: "0.4.0" }
        },
        { timeoutMs: options.requestTimeoutMs ?? DEFAULT_ACP_REQUEST_TIMEOUT_MS }
      );
      if (options.signal?.aborted) throw new AcpError("ACP start aborted");
      return client;
    } catch (error) {
      await client.close();
      if (options.signal?.aborted) throw new AcpError("ACP start aborted");
      throw error;
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
    }
  }

  static async shutdownAll(timeoutMs = 3000): Promise<void> {
    const clients = [...AcpClient.active];
    if (clients.length === 0) return;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
      timer.unref?.();
    });
    await Promise.race([
      Promise.allSettled(clients.map((client) => client.close())).then(() => undefined),
      timeout
    ]);
    clearTimeout(timer);
    for (const client of clients) {
      if (!AcpClient.active.has(client)) continue;
      killProcessTreeSync(client.process);
      client.lineReader.close();
      AcpClient.active.delete(client);
    }
  }

  async newSession(): Promise<{ sessionId: string; models?: unknown }> {
    const result = await this.request("session/new", { cwd: this.options.cwd, mcpServers: [] });
    if (!isRecord(result) || typeof result.sessionId !== "string") throw new Error("ACP session/new returned no sessionId");
    return { sessionId: result.sessionId, models: result.models };
  }

  async loadSession(sessionId: string): Promise<void> {
    await this.request("session/load", { sessionId, cwd: this.options.cwd, mcpServers: [] });
  }

  async prompt(sessionId: string, message: string): Promise<{ text: string; updates: AcpUpdate[] }> {
    this.updates.length = 0;
    let result: unknown;
    try {
      result = await this.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: message }]
      });
    } catch (error) {
      if (error instanceof AcpError && error.timeout) void this.close().catch(() => undefined);
      throw error;
    }
    if (isRecord(result) && result.stopReason === "refusal") {
      const error = refusalError(result);
      if (isAuthenticationFailure(undefined, error.message)) this.invalidateAuth();
      throw error;
    }
    const text = isRecord(result) ? textFromContent(result.content) || textFromContent(result.message) : "";
    return { text, updates: [...this.updates] };
  }

  async cancel(sessionId: string): Promise<void> {
    await this.request("session/cancel", { sessionId });
  }

  async authenticate(methodId: string): Promise<unknown> {
    return this.request("authenticate", { methodId });
  }

  async getUserInfo(): Promise<unknown> {
    return this.request("_codebuddy.ai/getUserInfo", {});
  }

  async setConfigOption(sessionId: string, configId: string, value: string): Promise<unknown> {
    return this.request("session/set_config_option", { sessionId, configId, value });
  }

  close(): Promise<void> {
    if (!this.closePromise) this.closePromise = this.performClose();
    return this.closePromise;
  }

  private async performClose(): Promise<void> {
    this.closed = true;
    this.lineReader.close();
    this.failPending(new AcpError("ACP client closed"));
    if (!this.exitNotified) {
      await terminateProcessTree(this.process, {
        graceMs: 300,
        timeoutMs: this.options.closeTimeoutMs ?? 3000
      });
    }
    AcpClient.active.delete(this);
  }

  private request(method: string, params: unknown, options: { timeoutMs?: number } = {}): Promise<unknown> {
    if (this.closed) return Promise.reject(new AcpError(`ACP client is closed before ${method}`, method));
    if (this.authToken && readStoredAuthToken() !== this.authToken) {
      this.invalidateAuth();
      return Promise.reject(
        new AcpError(
          withLoginHint("WorkBuddy authentication required: stored token is expired, invalidated, or replaced."),
          method,
          401
        )
      );
    }
    const id = this.nextId++;
    const timeoutMs = options.timeoutMs ?? this.timeoutFor(method);
    return new Promise((resolve, reject) => {
      const pending: PendingRequest = { resolve, reject, method };
      if (timeoutMs > 0) {
        pending.timer = setTimeout(() => {
          this.complete(id, (entry) => {
            entry.reject(new AcpError(`ACP request ${method} timed out after ${timeoutMs}ms`, method, undefined, true));
          });
        }, timeoutMs);
      }
      this.pending.set(id, pending);
      try {
        this.process.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`, (error) => {
          if (!error) return;
          this.complete(id, (entry) => {
            entry.reject(new AcpError(`ACP stdin write failed for ${method}: ${error.message}`, method));
          });
        });
      } catch (error) {
        this.complete(id, (entry) => {
          entry.reject(new AcpError(`ACP stdin write failed for ${method}: ${error instanceof Error ? error.message : String(error)}`, method));
        });
      }
    });
  }

  private timeoutFor(method: string): number {
    if (method === "authenticate") return 0;
    if (method === "session/prompt") {
      const configured = this.options.promptTimeoutMs;
      return typeof configured === "number" && Number.isFinite(configured) && configured > 0
        ? configured
        : DEFAULT_ACP_PROMPT_TIMEOUT_MS;
    }
    if (method === "session/cancel") {
      return this.options.cancelTimeoutMs ?? this.options.requestTimeoutMs ?? DEFAULT_ACP_CANCEL_TIMEOUT_MS;
    }
    return this.options.requestTimeoutMs ?? DEFAULT_ACP_REQUEST_TIMEOUT_MS;
  }

  private complete(id: number, action: (pending: PendingRequest) => void): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    action(pending);
  }

  private onLine(line: string): void {
    if (!line.trim()) return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return;
    }
    if (!isRecord(value)) return;
    if (typeof value.method === "string" && (typeof value.id === "number" || typeof value.id === "string")) {
      void this.handleServerRequest({ id: value.id, method: value.method, params: value.params });
      return;
    }
    if (typeof value.id === "number" && this.pending.has(value.id)) {
      this.complete(value.id, (pending) => {
        if (isRecord(value.error)) {
          const code = typeof value.error.code === "number" || typeof value.error.code === "string"
            ? value.error.code
            : undefined;
          const raw = typeof value.error.message === "string" ? value.error.message : "ACP request failed";
          const data = isRecord(value.error.data) ? JSON.stringify(value.error.data) : "";
          if (isAuthenticationFailure(code, `${raw} ${data}`)) {
            this.invalidateAuth();
            pending.reject(new AcpError(withLoginHint(`WorkBuddy authentication failed: ${raw}`), pending.method, code));
          } else {
            pending.reject(new AcpError(raw, pending.method, code));
          }
        } else {
          pending.resolve(value.result);
        }
      });
      return;
    }
    if (value.method === "session/update" && isRecord(value.params)) {
      const update: AcpUpdate = {
        sessionId: typeof value.params.sessionId === "string" ? value.params.sessionId : undefined,
        update: value.params.update,
        raw: value
      };
      this.updates.push(update);
      this.options.onSessionUpdate?.(update);
    }
    if (typeof value.method === "string" && value.id === undefined) {
      this.options.onNotification?.(value.method, value.params);
    }
  }

  private async handleServerRequest(request: AcpServerRequest): Promise<void> {
    try {
      if (!this.options.onServerRequest) throw new Error(`Unsupported ACP server request: ${request.method}`);
      const result = await this.options.onServerRequest(request);
      this.writeMessage({ jsonrpc: "2.0", id: request.id, result });
    } catch (error) {
      this.writeMessage({
        jsonrpc: "2.0",
        id: request.id,
        error: { code: -32601, message: error instanceof Error ? error.message : String(error) }
      });
    }
  }

  private writeMessage(value: unknown): void {
    if (this.closed || this.process.stdin.destroyed || !this.process.stdin.writable) return;
    try {
      this.process.stdin.write(`${JSON.stringify(value)}\n`);
    } catch {
      // The process may have exited while the response was being sent.
    }
  }

  private handleExit(error: Error): void {
    if (this.exitNotified) {
      this.failPending(error);
      return;
    }
    this.exitNotified = true;
    AcpClient.active.delete(this);
    let finalError = error;
    if (isAuthenticationFailure(undefined, this.stderrTail)) {
      this.invalidateAuth();
      finalError = new AcpError(withLoginHint("WorkBuddy authentication failed: Authentication required."), undefined, 401);
    }
    this.failPending(finalError);
    if (!this.closed) this.options.onExit?.(finalError);
  }

  private invalidateAuth(): void {
    if (this.authToken) invalidateStoredAuthSnapshot(this.authToken);
  }

  private failPending(error: Error): void {
    for (const [id, pending] of [...this.pending]) {
      this.complete(id, (entry) => entry.reject(error));
    }
  }
}

function refusalError(result: Record<string, unknown>): PromptRefusedError {
  const meta = isRecord(result._meta) ? result._meta : {};
  const raw = meta["codebuddy.ai/errorMessage"];
  let message = "no reason provided";
  let details = "";
  if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (isRecord(parsed) && typeof parsed.message === "string") message = parsed.message;
      if (isRecord(parsed) && isRecord(parsed.data) && typeof parsed.data.details === "string") details = parsed.data.details;
    } catch {
      message = raw;
    }
  }
  const reason = details ? `${message} (${details})` : message;
  const hint = isAuthenticationFailure(undefined, reason)
    ? " Run workbuddy-subagent login (or workbuddy-t3 login for T3 Code); the WorkBuddy desktop login is not shared with standalone ACP."
    : "";
  return new PromptRefusedError(`WorkBuddy refused the prompt: ${reason}.${hint}`);
}

export function extractUpdateText(updates: AcpUpdate[]): string {
  return updates
    .map((item) => {
      if (!isRecord(item.update)) return "";
      if (item.update.sessionUpdate !== "agent_message_chunk") return "";
      return textFromContent(item.update.content);
    })
    .filter(Boolean)
    .join("");
}

export function requestId(): string {
  return randomUUID();
}
