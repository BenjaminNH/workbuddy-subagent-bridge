import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { isRecord, textFromContent } from "./utils.js";
import { readStoredAuthToken } from "./auth-store.js";

// WorkBuddy 5.8+ ships only dist/codebuddy-lite-wb.mjs. Without this variable,
// --acp and -p try to load the removed headless bundle and exit immediately.
export function codebuddyChildEnv(productConfigPath?: string | null): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, CODEBUDDY_FORCE_LITE_WB_BUNDLE: "1" };
  const token = readStoredAuthToken();
  if (token) env.CODEBUDDY_AUTH_TOKEN = token;
  // The GUI catalog lives in this cache. Stdio ACP still advertises the embedded
  // menu, but the child resolves model ids against the same file the app uses.
  if (productConfigPath) {
    env.ACC_PRODUCT_CONFIG_PATH = productConfigPath;
    // Since CodeBuddy 2.17x the CLI ignores ACC_PRODUCT_CONFIG_PATH unless it
    // identifies as a WorkBuddy desktop child.
    env.CODEBUDDY_HOST = "workbuddy-desktop";
  }
  return env;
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

export class AcpClient {
  private readonly process: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private readonly updates: AcpUpdate[] = [];
  private readonly lineReader;
  private closed = false;

  private constructor(private readonly options: AcpClientOptions, child: ChildProcessWithoutNullStreams) {
    this.process = child;
    this.lineReader = createInterface({ input: child.stdout });
    this.lineReader.on("line", (line) => this.onLine(line));
    child.on("error", (error) => {
      this.failPending(error);
      this.options.onExit?.(error);
    });
    child.on("exit", (code, signal) => {
      if (!this.closed) {
        const error = new Error(`ACP process exited (${code ?? "null"}/${signal ?? "none"})`);
        this.failPending(error);
        this.options.onExit?.(error);
      }
    });
  }

  static async start(options: AcpClientOptions): Promise<AcpClient> {
    // CodeBuddy 2.161 keeps stdio ACP inside the server-mode strategy.
    // --acp alone selects the headless one-shot path and exits 0.
    const args = [options.cliPath, "--serve", "--acp", "--permission-mode", options.permissionMode];
    if (options.modelId) args.push("--model", options.modelId);
    if (options.noSessionPersistence) args.push("--no-session-persistence");
    const child = spawn(process.execPath, args, {
      cwd: options.cwd,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: codebuddyChildEnv(options.productConfigPath)
    });
    const client = new AcpClient(options, child);
    await client.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "workbuddy-subagent-bridge", version: "0.1.0" }
    });
    return client;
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
    const result = await this.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: message }]
    });
    if (isRecord(result) && result.stopReason === "refusal") throw refusalError(result);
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

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.lineReader.close();
    const exited = this.process.exitCode !== null || this.process.signalCode !== null
      ? Promise.resolve()
      : new Promise<void>((resolve) => this.process.once("exit", () => resolve()));
    this.process.kill();
    this.failPending(new Error("ACP client closed"));
    // On Windows the child can keep its working directory locked briefly after
    // kill(). Await exit so callers can safely tear down temporary workspaces.
    await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, 1000))]);
  }

  private request(method: string, params: unknown): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.process.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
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
      const pending = this.pending.get(value.id)!;
      this.pending.delete(value.id);
      if (isRecord(value.error)) pending.reject(new Error(String(value.error.message ?? "ACP request failed")));
      else pending.resolve(value.result);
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
      this.process.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`);
    } catch (error) {
      this.process.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32601, message: error instanceof Error ? error.message : String(error) } })}\n`);
    }
  }

  private failPending(error: Error): void {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }
}

// ACP reports a rejected prompt as stopReason=refusal with the provider error in
// _meta. Left unhandled, session_start would look successful with empty text.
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
  const hint = /authentication required|not logged in|sign in/i.test(reason)
    ? " Run workbuddy-subagent login; the WorkBuddy desktop login is not shared with standalone ACP."
    : "";
  return new PromptRefusedError(`WorkBuddy refused the prompt: ${reason}.${hint}`);
}

export function extractUpdateText(updates: AcpUpdate[]): string {
  return updates
    .map((item) => {
      if (!isRecord(item.update)) return "";
      // WorkBuddy emits both private reasoning chunks and user-visible message
      // chunks through session/update. Only return the latter to the parent
      // agent; forwarding thoughts would leak internal reasoning into results.
      if (item.update.sessionUpdate !== "agent_message_chunk") return "";
      return textFromContent(item.update.content);
    })
    .filter(Boolean)
    .join("");
}

export function requestId(): string {
  return randomUUID();
}
