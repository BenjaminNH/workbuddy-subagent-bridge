import { resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { AcpClient, PromptRefusedError, codebuddyChildEnv, extractUpdateText, type AcpServerRequest, type AcpUpdate } from "./acp-client.js";
import { defaultCliPath } from "./doctor.js";
import { logEvent } from "./logger.js";
import { defaultCatalogModelId, defaultProductConfigPath, readFullModelCatalog, readLiveModelCatalog } from "./model-catalog.js";
import {
  DEFAULT_TRACE_LIMIT,
  MAX_MEMORY_TRACE_EVENTS,
  MAX_SUMMARY_LENGTH,
  MAX_TRACE_LIMIT,
  buildProgressSummary,
  buildReportTraceSummary,
  computeCacheHitRate,
  computeElapsedMs,
  emptyTraceUsage,
  extractTouchedFilePath,
  mergeTraceSnapshots,
  readSessionTraceFromDisk,
  redactAndTruncate,
  resolveModelPricing,
  summarizeToolInput,
  type ParsedSessionTrace
} from "./session-trace.js";
import { TaskRegistry } from "./task-registry.js";
import { newTaskId, now } from "./utils.js";
import type {
  ModelInfo,
  PermissionMode,
  PermissionRequestRecord,
  ProgressSummary,
  ReportTraceSummary,
  SessionMessageInput,
  SessionResult,
  SessionStartInput,
  SessionTraceOptions,
  SessionTraceResult,
  TaskRecord,
  TraceEvent,
  TraceUsage
} from "./types.js";
import { isRecord, textFromContent } from "./utils.js";

const execFileAsync = promisify(execFile);
// Used only when the WorkBuddy product cache is missing. That cache is the GUI list.
const LOCAL_TEST_MODEL_PRIORITY = ["auto", "glm-5v-turbo"];
const VALID_REASONING_EFFORTS = new Set(["disabled", "minimal", "low", "medium", "high", "xhigh", "max", "enabled"]);

export interface ServiceDefaults {
  modelId?: string;
  reasoningEffort?: string;
  contextWindow?: number;
}

export function readServiceDefaultsFromEnv(env: NodeJS.ProcessEnv = process.env): ServiceDefaults {
  const modelId = env.WORKBUDDY_DEFAULT_MODEL?.trim() || undefined;
  const rawEffort = env.WORKBUDDY_DEFAULT_REASONING_EFFORT?.trim() || undefined;
  const reasoningEffort = rawEffort && VALID_REASONING_EFFORTS.has(rawEffort) ? rawEffort : undefined;
  const rawContext = env.WORKBUDDY_DEFAULT_CONTEXT_WINDOW?.trim();
  const parsedContext = rawContext ? Number(rawContext) : NaN;
  const contextWindow = Number.isSafeInteger(parsedContext) && parsedContext > 0 ? parsedContext : undefined;
  return { modelId, reasoningEffort, contextWindow };
}

interface RuntimeTraceBuffer {
  events: TraceEvent[];
  callStartTimes: Map<string, number>;
  callToolNames: Map<string, string>;
  filesTouched: Set<string>;
  usage: TraceUsage;
  lastEventMs: number | null;
  pendingAssistantText: string;
  pendingAssistantTsMs: number | null;
}

export class BridgeService {
  private readonly clients = new Map<string, AcpClient>();
  private readonly permissionWaiters = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private readonly taskQueues = new Map<string, Promise<void>>();
  private readonly reports = new Map<string, { text: string; updates: unknown[] }>();
  private readonly runtimeTraces = new Map<string, RuntimeTraceBuffer>();

  constructor(
    private readonly registry: TaskRegistry,
    private readonly cliPath = defaultCliPath(),
    private readonly productConfigPath: string | null = defaultProductConfigPath(),
    private readonly sessionProjectRoots?: readonly string[],
    private readonly defaults: ServiceDefaults = readServiceDefaultsFromEnv()
  ) {}

  async start(input: SessionStartInput): Promise<SessionResult> {
    const cwd = resolve(input.cwd);
    const backend = input.backend === "cli" ? "cli" : "acp";
    const permissionMode = input.permissionMode ?? "plan";
    const effectiveModelId = input.modelId ?? this.defaults.modelId;
    const effectiveReasoningEffort = input.reasoningEffort ?? this.defaults.reasoningEffort;
    const explicitContextWindow = input.contextWindow !== undefined;
    const effectiveContextWindow = input.contextWindow ?? this.defaults.contextWindow;
    const task: TaskRecord = {
      taskId: newTaskId(),
      backend,
      cwd,
      modelId: effectiveModelId,
      permissionMode,
      reasoningEffort: effectiveReasoningEffort,
      contextWindow: effectiveContextWindow,
      status: "created",
      acceptanceCriteria: input.acceptanceCriteria,
      createdAt: now(),
      updatedAt: now(),
      submitted: false
    };
    await this.registry.put(task);
    logEvent("task_created", { taskId: task.taskId, backend, permissionMode });
    if (backend === "cli") return this.runCliFallback(task, input.prompt);
    let client: AcpClient | undefined;
    try {
      const models = await this.modelCandidates(effectiveModelId);
      let lastError: unknown;
      let selectedModel: string | undefined;
      for (const candidate of models) {
        try {
          client = await AcpClient.start({
            cliPath: this.cliPath,
            cwd,
            permissionMode,
            modelId: candidate,
            productConfigPath: this.productConfigPath,
            onServerRequest: (request) => this.handleServerRequest(task.taskId, request),
            onSessionUpdate: (update) => this.recordSessionUpdate(task.taskId, update),
            onExit: (error) => this.handleClientExit(task.taskId, error)
          });
          const session = await client.newSession();
          if (effectiveReasoningEffort) {
            await this.applySessionConfig(client, session.sessionId, "thought_level", effectiveReasoningEffort, input.reasoningEffort !== undefined);
          }
          if (effectiveContextWindow !== undefined) {
            const applied = await this.applySessionConfig(client, session.sessionId, "context_window", String(effectiveContextWindow), explicitContextWindow);
            if (!applied) task.contextWindow = undefined;
          }
          selectedModel = candidate;
          task.modelId = selectedModel;
          task.sessionId = session.sessionId;
          break;
        } catch (error) {
          lastError = error;
          if (client) await client.close();
          client = undefined;
        }
      }
      if (!client || !task.sessionId) throw lastError instanceof Error ? lastError : new Error("No configured WorkBuddy model is available");
      task.status = "running";
      await this.registry.put(task);
      this.clients.set(task.taskId, client);
      logEvent("task_session_started", { taskId: task.taskId, modelId: selectedModel, permissionMode });
      if (input.waitForCompletion) {
        const result = await this.runPrompt(task, client, input.prompt);
        this.reports.set(task.taskId, { text: result.text, updates: result.updates });
        return { ...result, task: (await this.registry.get(task.taskId))! };
      }
      void this.runPrompt(task, client, input.prompt)
        .then((result) => this.reports.set(task.taskId, { text: result.text, updates: result.updates }))
        .catch((error) => this.handleBackgroundPromptFailure(task.taskId, error));
      return { task: (await this.registry.get(task.taskId))!, text: "", updates: [] };
    } catch (error) {
      if (client) {
        this.clients.delete(task.taskId);
        await client.close();
      }
      const message = error instanceof Error ? error.message : String(error);
      const current = await this.registry.get(task.taskId);
      if (current?.submitted) {
        const status = error instanceof PromptRefusedError ? "failed" : "uncertain";
        await this.registry.update(task.taskId, { status, lastError: message });
        throw error;
      }
      if (input.backend !== "acp") return this.runCliFallback(task, input.prompt, message);
      await this.registry.update(task.taskId, { status: "failed", lastError: message });
      throw error;
    }
  }

  async send(input: SessionMessageInput): Promise<SessionResult> {
    const run = async (): Promise<SessionResult> => {
      const task = await this.requireTask(input.taskId);
      if (task.backend === "cli") throw new Error("CLI fallback tasks are one-shot and do not support session_send");
      if (!task.sessionId) throw new Error(`Task ${task.taskId} has no ACP session`);
      if (task.status === "uncertain") throw new Error("Task is uncertain; refusing to replay a prompt");
      let client = this.clients.get(task.taskId);
      if (!client) {
        client = await AcpClient.start({
          cliPath: this.cliPath,
          cwd: task.cwd,
          permissionMode: task.permissionMode,
          modelId: task.modelId,
          productConfigPath: this.productConfigPath,
          onServerRequest: (request) => this.handleServerRequest(task.taskId, request),
          onSessionUpdate: (update) => this.recordSessionUpdate(task.taskId, update),
          onExit: (error) => this.handleClientExit(task.taskId, error)
        });
        try {
          await client.loadSession(task.sessionId);
        } catch (error) {
          await client.close();
          await this.registry.update(task.taskId, { status: "uncertain", lastError: error instanceof Error ? error.message : String(error) });
          throw new Error(`Unable to load persisted ACP session; task marked uncertain`);
        }
        this.clients.set(task.taskId, client);
      }
      if (task.reasoningEffort) {
        await this.applySessionConfig(client, task.sessionId, "thought_level", task.reasoningEffort, false);
      }
      if (task.contextWindow !== undefined) {
        await this.applySessionConfig(client, task.sessionId, "context_window", String(task.contextWindow), false);
      }
      const result = await this.sendInternal(task, client, input.message);
      this.reports.set(task.taskId, { text: result.text, updates: result.updates });
      return result;
    };
    return this.withTaskLock(input.taskId, run);
  }

  async status(taskId: string): Promise<TaskRecord> {
    return this.requireTask(taskId);
  }

  async statusSummary(taskId: string): Promise<{
    task: TaskRecord;
    reportAvailable: boolean;
    progressSummary: ProgressSummary;
    usageSummary: TraceUsage;
  }> {
    const task = await this.requireTask(taskId);
    const merged = await this.mergedTraceForTask(task);
    return {
      task,
      reportAvailable: this.hasReport(taskId),
      progressSummary: buildProgressSummary(task, merged),
      usageSummary: merged.usage
    };
  }

  async reportTraceSummary(taskId: string): Promise<ReportTraceSummary> {
    const task = await this.requireTask(taskId);
    const merged = await this.mergedTraceForTask(task);
    return buildReportTraceSummary(task, merged);
  }

  async trace(taskId: string, options: SessionTraceOptions = {}): Promise<SessionTraceResult> {
    const task = await this.requireTask(taskId);
    const merged = await this.mergedTraceForTask(task);
    const includeText = options.includeText === true;
    const rawLimit = typeof options.limit === "number" && Number.isFinite(options.limit)
      ? Math.floor(options.limit)
      : DEFAULT_TRACE_LIMIT;
    const limit = Math.min(MAX_TRACE_LIMIT, Math.max(1, rawLimit));
    const filtered = includeText
      ? merged.events
      : merged.events.filter((event) => event.type !== "assistant_text");
    const modelPricing = await resolveModelPricing(task.modelId, this.productConfigPath);
    return {
      taskId: task.taskId,
      sessionId: task.sessionId ?? null,
      status: task.status,
      ...(task.modelId ? { modelId: task.modelId } : {}),
      elapsedMs: computeElapsedMs(task),
      filesTouched: merged.filesTouched,
      usage: merged.usage,
      modelPricing,
      events: filtered.slice(-limit)
    };
  }

  hasReport(taskId: string): boolean {
    return this.reports.has(taskId);
  }

  async report(taskId: string): Promise<SessionResult> {
    const task = await this.requireTask(taskId);
    const report = this.reports.get(taskId);
    if (!report) throw new Error(`No in-memory report is available for task ${taskId}`);
    return { task, text: report.text, updates: report.updates };
  }

  async listTasks(): Promise<TaskRecord[]> {
    return this.registry.list();
  }

  async cancel(taskId: string): Promise<TaskRecord> {
    const task = await this.requireTask(taskId);
    if (task.sessionId && this.clients.has(taskId)) {
      const client = this.clients.get(taskId)!;
      try {
        await client.cancel(task.sessionId);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!/method not found|session\/cancel/i.test(message)) throw error;
        // The current CLI exposes ACP prompt/session but rejects the
        // standard session/cancel method. Killing this task-local process is
        // the safe compatibility fallback; the persisted session can still
        // be loaded by the next session_send.
        this.rejectPermissionWaiters(taskId, new Error("ACP client cancelled"));
        await client.close();
        this.clients.delete(taskId);
        logEvent("task_cancel_fallback", { taskId });
      }
    }
    logEvent("task_cancelled", { taskId });
    return this.registry.update(taskId, { status: "cancelled" });
  }

  async close(taskId: string): Promise<TaskRecord> {
    const client = this.clients.get(taskId);
    if (client) {
      this.rejectPermissionWaiters(taskId, new Error("ACP client closed"));
      await client.close();
      this.clients.delete(taskId);
    }
    logEvent("task_closed", { taskId });
    return this.registry.update(taskId, { status: "completed" });
  }

  async replyPermission(taskId: string, requestId: string, response: unknown): Promise<TaskRecord> {
    const task = await this.requireTask(taskId);
    const key = permissionKey(taskId, requestId);
    const waiter = this.permissionWaiters.get(key);
    if (!waiter) throw new Error(`Permission request ${requestId} is not active in this Bridge process`);
    const pending = (task.pendingPermissions ?? []).filter((request) => request.requestId !== requestId);
    await this.registry.update(taskId, { pendingPermissions: pending.length ? pending : undefined });
    this.permissionWaiters.delete(key);
    waiter.resolve(response);
    logEvent("permission_replied", { taskId, requestId });
    return (await this.registry.get(taskId))!;
  }

  async listModels(all = false): Promise<ModelInfo[]> {
    const live = await this.liveCatalog();
    if (all && this.productConfigPath) {
      const full = await readFullModelCatalog(this.productConfigPath);
      if (full.length) return full;
    }
    if (live.length) return live;
    let lastError: unknown;
    for (const modelId of LOCAL_TEST_MODEL_PRIORITY) {
      let client: AcpClient | undefined;
      try {
        client = await AcpClient.start({ cliPath: this.cliPath, cwd: process.cwd(), permissionMode: "plan", modelId, productConfigPath: this.productConfigPath, noSessionPersistence: true });
        const session = await client.newSession();
        const models = normalizeModels(session.models, now());
        if (models.length) return models;
      } catch (error) {
        lastError = error;
      } finally {
        await client?.close();
      }
    }
    throw lastError instanceof Error ? lastError : new Error("Unable to load WorkBuddy models");
  }

  private async sendInternal(task: TaskRecord, client: AcpClient, message: string): Promise<SessionResult> {
    logEvent("task_prompt_submitted", { taskId: task.taskId, backend: task.backend });
    await this.registry.update(task.taskId, { status: "running", submitted: true });
    let response: { text: string; updates: AcpUpdate[] };
    try {
      response = await client.prompt(task.sessionId!, message);
    } catch (error) {
      this.flushAssistantText(task.taskId);
      // A refusal is deterministic: the prompt never ran, so it must not be
      // replayed and must not leave the task looking successfully reviewed.
      if (error instanceof PromptRefusedError) {
        await this.registry.update(task.taskId, { status: "failed", lastError: error.message });
      }
      throw error;
    }
    this.flushAssistantText(task.taskId);
    const text = response.text || extractUpdateText(response.updates);
    const current = await this.registry.get(task.taskId);
    if (current?.status !== "cancelled" && current?.status !== "completed") {
      await this.registry.update(task.taskId, { status: "awaiting_review" });
      logEvent("task_prompt_completed", { taskId: task.taskId, status: "awaiting_review" });
    }
    return { task: (await this.registry.get(task.taskId))!, text, updates: response.updates };
  }

  private async mergedTraceForTask(task: TaskRecord): Promise<ParsedSessionTrace> {
    const disk = await readSessionTraceFromDisk(task.sessionId, { projectRoots: this.sessionProjectRoots });
    const memory = this.snapshotMemoryTrace(task.taskId);
    return mergeTraceSnapshots(memory, disk);
  }

  private getOrCreateRuntimeTrace(taskId: string): RuntimeTraceBuffer {
    let buffer = this.runtimeTraces.get(taskId);
    if (!buffer) {
      buffer = {
        events: [],
        callStartTimes: new Map(),
        callToolNames: new Map(),
        filesTouched: new Set(),
        usage: emptyTraceUsage(),
        lastEventMs: null,
        pendingAssistantText: "",
        pendingAssistantTsMs: null
      };
      this.runtimeTraces.set(taskId, buffer);
    }
    return buffer;
  }

  private pushMemoryEvent(buffer: RuntimeTraceBuffer, event: TraceEvent): void {
    buffer.events.push(event);
    if (buffer.events.length > MAX_MEMORY_TRACE_EVENTS) {
      buffer.events.splice(0, buffer.events.length - MAX_MEMORY_TRACE_EVENTS);
    }
  }

  private flushAssistantText(taskId: string): void {
    const buffer = this.runtimeTraces.get(taskId);
    if (!buffer || !buffer.pendingAssistantText.trim()) return;
    const timestamp = new Date(buffer.pendingAssistantTsMs ?? Date.now()).toISOString();
    this.pushMemoryEvent(buffer, {
      timestamp,
      type: "assistant_text",
      summary: redactAndTruncate(buffer.pendingAssistantText),
      source: "memory"
    });
    buffer.pendingAssistantText = "";
    buffer.pendingAssistantTsMs = null;
  }

  private snapshotMemoryTrace(taskId: string): ParsedSessionTrace | undefined {
    const buffer = this.runtimeTraces.get(taskId);
    if (!buffer) return undefined;
    const events = [...buffer.events];
    if (buffer.pendingAssistantText.trim()) {
      events.push({
        timestamp: new Date(buffer.pendingAssistantTsMs ?? Date.now()).toISOString(),
        type: "assistant_text",
        summary: redactAndTruncate(buffer.pendingAssistantText),
        source: "memory"
      });
    }
    return {
      events,
      filesTouched: [...buffer.filesTouched],
      usage: { ...buffer.usage },
      lastEventMs: buffer.lastEventMs
    };
  }

  private recordSessionUpdate(taskId: string, item: AcpUpdate): void {
    if (!isRecord(item.update)) return;
    const update = item.update;
    const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";
    // Never capture private thinking / reasoning chunks.
    if (!kind || kind === "agent_thought_chunk") return;

    const nowMs = Date.now();
    const buffer = this.getOrCreateRuntimeTrace(taskId);
    buffer.lastEventMs = nowMs;

    if (kind === "agent_message_chunk") {
      const chunk = textFromContent(update.content);
      if (chunk) {
        if (buffer.pendingAssistantTsMs === null) buffer.pendingAssistantTsMs = nowMs;
        if (buffer.pendingAssistantText.length < MAX_SUMMARY_LENGTH + 64) {
          buffer.pendingAssistantText += chunk;
        }
      }
      return;
    }

    if (kind === "usage_update") {
      if (typeof update.used === "number" && Number.isFinite(update.used) && update.used >= 0) {
        buffer.usage.contextTokens = update.used;
      }
      const meta = isRecord(update._meta) ? update._meta : undefined;
      const rawInput = typeof update.input_tokens === "number"
        ? update.input_tokens
        : typeof meta?.input_tokens === "number"
          ? meta.input_tokens
          : undefined;
      const rawOutput = typeof update.output_tokens === "number"
        ? update.output_tokens
        : typeof meta?.output_tokens === "number"
          ? meta.output_tokens
          : undefined;
      const rawCacheRead = typeof update.cache_read_input_tokens === "number"
        ? update.cache_read_input_tokens
        : typeof meta?.cache_read_input_tokens === "number"
          ? meta.cache_read_input_tokens
          : 0;
      if ((rawInput !== undefined && rawInput > 0) || (rawOutput !== undefined && rawOutput > 0)) {
        buffer.usage.inputTokens += rawInput ?? 0;
        buffer.usage.outputTokens += rawOutput ?? 0;
        buffer.usage.cacheReadTokens += rawCacheRead;
        buffer.usage.apiCalls += 1;
        buffer.usage.cacheHitRate = computeCacheHitRate(buffer.usage.inputTokens, buffer.usage.cacheReadTokens);
      }
      return;
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      this.flushAssistantText(taskId);
      const callId = typeof update.toolCallId === "string"
        ? update.toolCallId
        : typeof update.callId === "string"
          ? update.callId
          : undefined;
      const meta = isRecord(update._meta) ? update._meta : undefined;
      const toolName =
        (typeof meta?.["codebuddy.ai/toolName"] === "string" ? meta["codebuddy.ai/toolName"] : undefined) ??
        (typeof update.name === "string" ? update.name : undefined) ??
        (typeof update.title === "string" && update.title.length > 0 ? update.title : undefined) ??
        (callId ? buffer.callToolNames.get(callId) : undefined);
      const rawInput = update.rawInput ?? update.input;
      const status = typeof update.status === "string" ? update.status : undefined;
      const filePath = extractTouchedFilePath(toolName, rawInput);
      if (filePath) buffer.filesTouched.add(filePath);
      if (callId && toolName) buffer.callToolNames.set(callId, toolName);

      if (kind === "tool_call") {
        const summary = summarizeToolInput(toolName, rawInput);
        const existing = callId
          ? [...buffer.events].reverse().find((event) => event.type === "tool_call" && event.callId === callId)
          : undefined;
        if (existing) {
          if (toolName) existing.toolName = toolName;
          if (summary && (!existing.summary || existing.summary === existing.toolName)) existing.summary = summary;
          if (status) existing.status = status;
          if (filePath) existing.filePath = filePath;
        } else {
          if (callId && !buffer.callStartTimes.has(callId)) buffer.callStartTimes.set(callId, nowMs);
          this.pushMemoryEvent(buffer, {
            timestamp: new Date(nowMs).toISOString(),
            type: "tool_call",
            toolName,
            callId,
            summary,
            status: status ?? "in_progress",
            filePath,
            source: "memory"
          });
        }
        return;
      }

      // tool_call_update
      const normalizedStatus = (status ?? "").toLowerCase();
      const isTerminal =
        normalizedStatus === "completed" ||
        normalizedStatus === "failed" ||
        normalizedStatus === "error" ||
        normalizedStatus === "cancelled" ||
        normalizedStatus === "canceled";

      if (!isTerminal) {
        if (callId) {
          const existing = [...buffer.events].reverse().find((event) => event.type === "tool_call" && event.callId === callId);
          if (existing) {
            const richerSummary = summarizeToolInput(toolName, rawInput);
            if (richerSummary && (!existing.summary || existing.summary === existing.toolName)) {
              existing.summary = richerSummary;
            }
            if (filePath) existing.filePath = filePath;
            if (status) existing.status = status;
          }
        }
        return;
      }

      if (callId && buffer.events.some((event) => (event.type === "tool_result" || event.type === "error") && event.callId === callId)) {
        return;
      }
      const startMs = callId ? buffer.callStartTimes.get(callId) : undefined;
      const durationMs = startMs !== undefined ? Math.max(0, nowMs - startMs) : undefined;
      const failed = normalizedStatus === "failed" || normalizedStatus === "error" || normalizedStatus === "cancelled" || normalizedStatus === "canceled";
      const resultText =
        extractAcpResultText(update.content) ||
        extractAcpResultText(update.toolResult) ||
        (typeof meta?.["codebuddy.ai/toolFailReason"] === "string" ? meta["codebuddy.ai/toolFailReason"] : "") ||
        (typeof meta?.["codebuddy.ai/toolCancelReason"] === "string" ? meta["codebuddy.ai/toolCancelReason"] : "") ||
        (status ?? "completed");
      this.pushMemoryEvent(buffer, {
        timestamp: new Date(nowMs).toISOString(),
        type: failed ? "error" : "tool_result",
        toolName,
        callId,
        summary: redactAndTruncate(resultText),
        status: failed ? normalizedStatus : "completed",
        durationMs,
        source: "memory"
      });
    }
  }

  private async handleServerRequest(taskId: string, request: AcpServerRequest): Promise<unknown> {
    if (!request.method.toLowerCase().includes("permission")) {
      throw new Error(`Unsupported ACP server request: ${request.method}`);
    }
    const requestId = String(request.id);
    const record: PermissionRequestRecord = { requestId, method: request.method, params: request.params, createdAt: now() };
    const task = await this.requireTask(taskId);
    await this.registry.update(taskId, { pendingPermissions: [...(task.pendingPermissions ?? []), record] });
    logEvent("permission_requested", { taskId, requestId, method: request.method });
    return new Promise((resolve, reject) => {
      this.permissionWaiters.set(permissionKey(taskId, requestId), { resolve, reject });
    });
  }

  private handleClientExit(taskId: string, error: Error): void {
    this.rejectPermissionWaiters(taskId, error);
  }

  private rejectPermissionWaiters(taskId: string, error: Error): void {
    for (const [key, waiter] of this.permissionWaiters) {
      if (!key.startsWith(`${taskId}:`)) continue;
      this.permissionWaiters.delete(key);
      waiter.reject(error);
    }
  }

  private async withTaskLock<T>(taskId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.taskQueues.get(taskId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => (release = resolve));
    const queued = previous.then(() => current);
    this.taskQueues.set(taskId, queued);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.taskQueues.get(taskId) === queued) this.taskQueues.delete(taskId);
    }
  }

  private async requireTask(taskId: string): Promise<TaskRecord> {
    const task = await this.registry.get(taskId);
    if (!task) throw new Error(`Unknown task: ${taskId}`);
    return task;
  }

  private async applySessionConfig(
    client: AcpClient,
    sessionId: string,
    configId: string,
    value: string,
    strict: boolean
  ): Promise<boolean> {
    try {
      await client.setConfigOption(sessionId, configId, value);
      return true;
    } catch (error) {
      if (strict) throw error;
      logEvent("session_config_skipped", {
        configId,
        value,
        reason: error instanceof Error ? error.message : String(error)
      });
      return false;
    }
  }

  private async liveCatalog(): Promise<ModelInfo[]> {
    if (!this.productConfigPath) return [];
    return readLiveModelCatalog(this.productConfigPath);
  }

  private async modelCandidates(explicit?: string): Promise<string[]> {
    if (explicit) return [explicit];
    const preferred = defaultCatalogModelId(await this.liveCatalog());
    return preferred ? [preferred] : LOCAL_TEST_MODEL_PRIORITY;
  }

  private async runCliFallback(task: TaskRecord, prompt: string, preflightError?: string): Promise<SessionResult> {
    const modelId = task.modelId ?? defaultCatalogModelId(await this.liveCatalog()) ?? LOCAL_TEST_MODEL_PRIORITY[0];
    task.backend = "cli";
    task.modelId = modelId;
    await this.registry.put(task);
    await this.registry.update(task.taskId, { status: "running", submitted: true, lastError: preflightError });
    try {
      const commandResult = await execFileAsync(process.execPath, [this.cliPath, "-p", "--output-format", "json", "--no-session-persistence", "--permission-mode", task.permissionMode, "--model", modelId, prompt], { cwd: task.cwd, timeout: 30 * 60 * 1000, maxBuffer: 10 * 1024 * 1024, env: codebuddyChildEnv(this.productConfigPath) });
      let text = commandResult.stdout.trim();
      try {
        const parsed = JSON.parse(text) as unknown;
        if (Array.isArray(parsed)) {
          const resultEvent = [...parsed].reverse().find((item) => isRecord(item) && item.type === "result" && typeof item.result === "string");
          const messageEvent = [...parsed].reverse().find((item) => isRecord(item) && typeof item.text === "string");
          if (isRecord(resultEvent) && typeof resultEvent.result === "string") text = resultEvent.result;
          else if (isRecord(messageEvent) && typeof messageEvent.text === "string") text = messageEvent.text;
        } else if (isRecord(parsed)) {
          if (typeof parsed.result === "string") text = parsed.result;
          else if (typeof parsed.text === "string") text = parsed.text;
        }
      } catch {
        // Keep plain text output.
      }
      await this.registry.update(task.taskId, { status: "awaiting_review" });
      logEvent("cli_fallback_completed", { taskId: task.taskId, modelId });
      const result = { task: (await this.registry.get(task.taskId))!, text, updates: [] };
      this.reports.set(task.taskId, { text, updates: [] });
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.registry.update(task.taskId, { status: "uncertain", lastError: message });
      throw error;
    }
  }

  private async runPrompt(task: TaskRecord, client: AcpClient, message: string): Promise<SessionResult> {
    return this.withTaskLock(task.taskId, () => this.sendInternal(task, client, message));
  }

  private async handleBackgroundPromptFailure(taskId: string, error: unknown): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);
    const current = await this.registry.get(taskId);
    if (!current) return;
    if (current.status === "cancelled" || current.status === "completed") return;
    const status = error instanceof PromptRefusedError || !current.submitted ? "failed" : "uncertain";
    await this.registry.update(taskId, { status, lastError: message });
    logEvent("task_prompt_failed", { taskId, status });
  }
}

function normalizeModels(value: unknown, fetchedAt: string): ModelInfo[] {
  if (!isRecord(value) || !Array.isArray(value.availableModels)) return [];
  return value.availableModels.flatMap((item): ModelInfo[] => {
    if (!isRecord(item) || typeof item.modelId !== "string" || typeof item.name !== "string") return [];
    const meta = isRecord(item._meta) ? item._meta : {};
    return [{
      modelId: item.modelId,
      name: item.name,
      description: typeof item.description === "string" ? item.description : null,
      credits: typeof meta.credits === "string" ? meta.credits : undefined,
      maxInputTokens: typeof meta.maxInputTokens === "number" ? meta.maxInputTokens : undefined,
      supportsImages: typeof meta.supportsImages === "boolean" ? meta.supportsImages : undefined,
      supportsReasoning: typeof meta.supportsReasoning === "boolean" ? meta.supportsReasoning : undefined,
      source: "codebuddy-acp session/new",
      fetchedAt
    }];
  });
}

function permissionKey(taskId: string, requestId: string): string {
  return `${taskId}:${requestId}`;
}

function extractAcpResultText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (isRecord(value)) {
    if (typeof value.text === "string") return value.text.trim();
    if (isRecord(value.content) && typeof value.content.text === "string") return value.content.text.trim();
  }
  if (Array.isArray(value)) {
    return value
      .map((item) => extractAcpResultText(item))
      .filter(Boolean)
      .join(" ")
      .trim();
  }
  return "";
}
