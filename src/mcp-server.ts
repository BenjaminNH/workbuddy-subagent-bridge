import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { resolve } from "node:path";
import { AcpClient } from "./acp-client.js";
import { BridgeService } from "./service.js";
import { TaskRegistry } from "./task-registry.js";
import type { PermissionMode } from "./types.js";
import { userDataDir } from "./utils.js";

const reasoningEfforts = ["disabled", "minimal", "low", "medium", "high", "xhigh", "max", "enabled"];
const permissionModes: PermissionMode[] = ["plan", "default", "acceptEdits", "auto", "dontAsk", "bypassPermissions", "fullAccess"];
const permissionDescription = "WorkBuddy permission mode. Default plan: read/analyze only. default: ask the bridge before restricted operations. acceptEdits: auto-accept file edits. bypassPermissions: skip permission prompts (danger). fullAccess: skip all permission checks including dangerous commands (extreme danger). Unsupported values are rejected.";

export interface CreateMcpServerOptions {
  productConfigPath?: string | null;
  sessionProjectRoots?: readonly string[];
}

export interface BridgeServerHandle {
  server: Server;
  service: BridgeService;
}

export async function createBridgeServer(
  statePath: string,
  cliPath?: string,
  options: CreateMcpServerOptions = {}
): Promise<BridgeServerHandle> {
  const registry = new TaskRegistry(statePath);
  await registry.load();
  const service = new BridgeService(registry, cliPath, options.productConfigPath, options.sessionProjectRoots);
  const server = new Server({ name: "workbuddy-subagent-bridge", version: "0.4.0" }, { capabilities: { tools: {} } });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [
    { name: "workbuddy_session_start", description: "Start a current-version WorkBuddy session. ACP mode returns a taskId immediately by default; poll status and request the report after completion. Set waitForCompletion=true when a blocking report is preferred.", inputSchema: { type: "object", required: ["cwd", "prompt"], properties: { cwd: { type: "string", description: "Explicit existing workspace directory." }, prompt: { type: "string" }, modelId: { type: "string", description: "Optional model ID from workbuddy_models. When omitted, uses WORKBUDDY_DEFAULT_MODEL if set, otherwise the current WorkBuddy catalog default." }, backend: { type: "string", enum: ["auto", "acp", "cli"], default: "auto", description: "auto prefers ACP and may use one-shot CLI fallback only before a prompt is submitted." }, permissionMode: { type: "string", enum: permissionModes, default: "plan", description: permissionDescription }, reasoningEffort: { type: "string", enum: reasoningEfforts, description: "Optional WorkBuddy Deep Thinking effort (thought_level config), e.g. high, xhigh, or max. Defaults to WORKBUDDY_DEFAULT_REASONING_EFFORT if set." }, contextWindow: { type: "integer", minimum: 1, description: "Optional context window token budget (context_window config), e.g. 300000, 600000, or 1000000. Defaults to WORKBUDDY_DEFAULT_CONTEXT_WINDOW if set." }, acceptanceCriteria: { type: "string" }, waitForCompletion: { type: "boolean", default: false, description: "If true, wait for the first prompt report; otherwise return the taskId immediately." } } } },
    { name: "workbuddy_session_send", description: "Send a follow-up message to the same WorkBuddy session.", inputSchema: { type: "object", required: ["taskId", "message"], properties: { taskId: { type: "string" }, message: { type: "string" } } } },
    { name: "workbuddy_session_status", description: "Read task/session status and any pending ACP permission requests without sending a prompt.", inputSchema: { type: "object", required: ["taskId"], properties: { taskId: { type: "string" } } } },
    { name: "workbuddy_session_cancel", description: "Cancel the active WorkBuddy session.", inputSchema: { type: "object", required: ["taskId"], properties: { taskId: { type: "string" } } } },
    { name: "workbuddy_session_close", description: "Close the local ACP process, release pending permission waits, and clear live trace buffers without changing the task's existing status.", inputSchema: { type: "object", required: ["taskId"], properties: { taskId: { type: "string" } } } },
    { name: "workbuddy_session_permission_reply", description: "Reply to a pending ACP permission request. Inspect workbuddy_session_status first and pass the raw response payload expected by the current WorkBuddy version.", inputSchema: { type: "object", required: ["taskId", "requestId", "response"], properties: { taskId: { type: "string" }, requestId: { type: "string" }, response: { type: "object", description: "Raw ACP permission response payload; do not invent a format if the current WorkBuddy request provides an explicit choice schema." } } } },
    { name: "workbuddy_session_report", description: "Read the in-memory report produced by a completed prompt. Reports are not persisted in the task registry.", inputSchema: { type: "object", required: ["taskId"], properties: { taskId: { type: "string" } } } },
    { name: "workbuddy_session_trace", description: "Read standardized execution trace events, touched files, token usage, and reference model pricing for a WorkBuddy task (merges live ACP buffer with persisted disk session JSONL).", inputSchema: { type: "object", required: ["taskId"], properties: { taskId: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 100, default: 30, description: "Maximum number of recent events to return (default 30, max 100)." }, includeText: { type: "boolean", default: false, description: "Include concise assistant text snippets (default false; private reasoning is never included)." } } } },
    { name: "workbuddy_status", description: "List persisted WorkBuddy tasks and their current lifecycle status.", inputSchema: { type: "object", properties: {} } },
    { name: "workbuddy_models", description: "List the WorkBuddy model catalog. By default returns the cli picker subset; all=true adds the full cached product catalog. Any returned modelId can be used by workbuddy_session_start, including ids that are not in the current picker.", inputSchema: { type: "object", properties: { all: { type: "boolean", description: "Return the full cached product catalog instead of only the current cli picker subset." } } } },
    { name: "workbuddy_doctor", description: "Check Node, CodeBuddy CLI, and ACP stdio initialization.", inputSchema: { type: "object", properties: {} } }
  ] }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    if (service.isShuttingDown) {
      return {
        content: [{ type: "text", text: "Bridge is shutting down; not accepting new requests." }],
        isError: true
      };
    }
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;
    try {
      let result: unknown;
      switch (request.params.name) {
        case "workbuddy_session_start":
          result = await service.start({ cwd: String(args.cwd), prompt: String(args.prompt), modelId: optionalString(args.modelId), permissionMode: parsePermissionMode(args.permissionMode), reasoningEffort: parseReasoningEffort(args.reasoningEffort), contextWindow: parseContextWindow(args.contextWindow), backend: parseBackend(args.backend), acceptanceCriteria: optionalString(args.acceptanceCriteria), waitForCompletion: args.waitForCompletion === true });
          break;
        case "workbuddy_session_send": result = await service.send({ taskId: String(args.taskId), message: String(args.message) }); break;
        case "workbuddy_session_status": result = await service.statusSummary(String(args.taskId)); break;
        case "workbuddy_session_cancel": result = await service.cancel(String(args.taskId)); break;
        case "workbuddy_session_close": result = await service.close(String(args.taskId)); break;
        case "workbuddy_session_permission_reply":
          if (args.response === undefined) throw new Error("response is required for workbuddy_session_permission_reply");
          result = await service.replyPermission(String(args.taskId), String(args.requestId), args.response);
          break;
        case "workbuddy_session_report": {
          const report = await service.report(String(args.taskId));
          const traceSummary = await service.reportTraceSummary(String(args.taskId));
          result = { ...report, traceSummary };
          break;
        }
        case "workbuddy_session_trace":
          result = await service.trace(String(args.taskId), {
            limit: optionalInteger(args.limit),
            includeText: args.includeText === true
          });
          break;
        case "workbuddy_status": result = await service.listTasks(); break;
        case "workbuddy_models": result = await service.listModels(args.all === true); break;
        case "workbuddy_doctor": { const { runDoctor } = await import("./doctor.js"); result = await runDoctor(cliPath); break; }
        default: return { content: [{ type: "text", text: `Unknown tool: ${request.params.name}` }], isError: true };
      }
      if (request.params.name === "workbuddy_session_start" && isTaskResult(result)) {
        const risk = permissionRisk(result.task.permissionMode);
        result = { ...result, permissionRisk: risk.level, permissionWarning: risk.warning };
      }
      result = sanitizeSessionResult(result);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    } catch (error) {
      return { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], isError: true };
    }
  });
  return { server, service };
}

export async function createMcpServer(
  statePath: string,
  cliPath?: string,
  options: CreateMcpServerOptions = {}
): Promise<Server> {
  return (await createBridgeServer(statePath, cliPath, options)).server;
}

export async function startMcpServer(statePath = defaultStatePath(), cliPath?: string): Promise<void> {
  let handle: BridgeServerHandle | undefined;
  let requestedExitCode: number | undefined;
  let shutdownPromise: Promise<void> | undefined;
  const handlePromise = createBridgeServer(statePath, cliPath).then((created) => {
    handle = created;
    return created;
  });
  const shutdown = (code: number): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    requestedExitCode = code;
    shutdownPromise = (async () => {
      let created: BridgeServerHandle | undefined;
      try {
        created = handle ?? await handlePromise;
      } catch {
        created = undefined;
      }
      await Promise.race([
        (async () => {
          if (created) {
            await created.service.shutdown().catch(() => undefined);
            await created.server.close().catch(() => undefined);
          } else {
            await AcpClient.shutdownAll(3000).catch(() => undefined);
          }
        })(),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 4000);
          timer.unref?.();
        })
      ]);
      process.exit(requestedExitCode ?? code);
    })();
    return shutdownPromise;
  };
  process.stdin.once("end", () => {
    void shutdown(0);
  });
  process.stdin.once("close", () => {
    void shutdown(0);
  });
  process.once("SIGINT", () => {
    void shutdown(130);
  });
  process.once("SIGTERM", () => {
    void shutdown(143);
  });
  let created: BridgeServerHandle;
  try {
    created = await handlePromise;
  } catch (error) {
    void shutdown(1);
    throw error;
  }
  if (shutdownPromise) {
    await shutdownPromise;
    return;
  }
  try {
    await created.server.connect(new StdioServerTransport());
  } catch (error) {
    void shutdown(1);
    throw error;
  }
  if (shutdownPromise) await shutdownPromise;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length ? value : undefined;
}

function optionalInteger(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return Math.floor(value);
  return undefined;
}

function parsePermissionMode(value: unknown): PermissionMode | undefined {
  const mode = optionalString(value);
  if (!mode) return undefined;
  if (!permissionModes.includes(mode as PermissionMode)) throw new Error(`Unsupported permissionMode: ${mode}. Supported: ${permissionModes.join(", ")}`);
  return mode as PermissionMode;
}

function parseReasoningEffort(value: unknown): string | undefined {
  const effort = optionalString(value);
  if (!effort) return undefined;
  if (!reasoningEfforts.includes(effort)) throw new Error(`Unsupported reasoningEffort: ${effort}. Supported: ${reasoningEfforts.join(", ")}`);
  return effort;
}

function parseContextWindow(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const num = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw new Error(`Unsupported contextWindow: ${String(value)}. Expected a positive integer (e.g. 300000, 600000, 1000000).`);
  }
  return num;
}

function parseBackend(value: unknown): "auto" | "acp" | "cli" | undefined {
  const backend = optionalString(value);
  return backend === "auto" || backend === "acp" || backend === "cli" ? backend : undefined;
}

function isTaskResult(value: unknown): value is { task: { permissionMode: PermissionMode } } {
  return typeof value === "object" && value !== null && "task" in value && typeof (value as { task?: { permissionMode?: unknown } }).task?.permissionMode === "string";
}

function permissionRisk(mode: PermissionMode): { level: "normal" | "elevated" | "danger" | "extreme"; warning: string } {
  if (mode === "fullAccess") return { level: "extreme", warning: "Danger: fullAccess skips all permission checks, including dangerous commands." };
  if (mode === "bypassPermissions") return { level: "danger", warning: "Danger: bypassPermissions skips permission prompts and may allow commands, dependency installation, and network access." };
  if (mode === "acceptEdits") return { level: "elevated", warning: "File edits are automatically accepted; other side effects remain subject to WorkBuddy permissions." };
  return { level: "normal", warning: `WorkBuddy permission mode: ${mode}.` };
}

function defaultStatePath(): string {
  return resolve(userDataDir(), "workbuddy-subagent-bridge", "tasks.json");
}

function sanitizeSessionResult(value: unknown): unknown {
  if (!value || typeof value !== "object" || !("task" in value) || !("text" in value) || !("updates" in value)) return value;
  const result = value as { task: unknown; text: unknown; updates: unknown };
  const updates = Array.isArray(result.updates) ? result.updates : [];
  const updateKinds = [...new Set(updates.flatMap((item): string[] => {
    if (!item || typeof item !== "object" || !("update" in item)) return [];
    const update = (item as { update?: unknown }).update;
    if (!update || typeof update !== "object" || !("sessionUpdate" in update)) return [];
    const kind = (update as { sessionUpdate?: unknown }).sessionUpdate;
    return typeof kind === "string" ? [kind] : [];
  }))];
  const { updates: _updates, ...publicResult } = value as Record<string, unknown>;
  return { ...publicResult, updateCount: updates.length, updateKinds };
}
