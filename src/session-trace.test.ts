import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { createMcpServer } from "./mcp-server.js";
import {
  MAX_SUMMARY_LENGTH,
  buildProgressSummary,
  findSessionLogPath,
  parseSessionJsonl,
  readSessionTraceFromDisk,
  redactAndTruncate,
  resolveModelPricing
} from "./session-trace.js";
import { BridgeService } from "./service.js";
import { TaskRegistry } from "./task-registry.js";
import type { TaskRecord } from "./types.js";

describe("session-trace parser", () => {
  it("handles empty logs, missing files, and malformed trailing lines gracefully", async () => {
    const directory = await mkdtemp(join(tmpdir(), "workbuddy-trace-empty-"));
    try {
      const missing = await readSessionTraceFromDisk("non-existent-session", { projectRoots: [directory] });
      expect(missing.logPath).toBeNull();
      expect(missing.events).toEqual([]);
      expect(missing.filesTouched).toEqual([]);
      expect(missing.usage).toEqual({
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheHitRate: 0,
        apiCalls: 0
      });

      const parsedEmpty = parseSessionJsonl("");
      expect(parsedEmpty.events).toEqual([]);
      expect(parsedEmpty.usage.cacheHitRate).toBe(0);

      const parsedPartial = parseSessionJsonl('{"type":"session-meta","timestamp":1700000000000}\n{"broken":');
      expect(parsedPartial.events).toEqual([]);
      expect(parsedPartial.usage.apiCalls).toBe(0);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("extracts tool timeline, filesTouched, durations, errors, and excludes private reasoning", () => {
    const sample = [
      JSON.stringify({
        type: "reasoning",
        timestamp: 1700000000100,
        content: "PRIVATE CHAIN OF THOUGHT SHOULD NEVER APPEAR"
      }),
      JSON.stringify({
        type: "message",
        role: "assistant",
        timestamp: 1700000000200,
        content: [
          { type: "thinking", text: "HIDDEN THINKING BLOCK" },
          { type: "output_text", text: "Starting cleanup task." }
        ]
      }),
      JSON.stringify({
        type: "function_call",
        timestamp: 1700000001000,
        callId: "call-1",
        name: "Read",
        arguments: JSON.stringify({ file_path: "T:/work/demo/input.csv" }),
        providerData: { messageId: "msg-1" },
        message: { usage: { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 400 } }
      }),
      JSON.stringify({
        type: "function_call_result",
        timestamp: 1700000001250,
        callId: "call-1",
        name: "Read",
        status: "completed",
        output: { type: "text", text: "id,name\n1,Alice" }
      }),
      JSON.stringify({
        type: "function_call",
        timestamp: 1700000002000,
        callId: "call-2",
        name: "Write",
        arguments: JSON.stringify({ file_path: "T:/work/demo/clean.py", content: "print('ok')" }),
        providerData: { messageId: "msg-2" },
        message: { usage: { input_tokens: 2000, output_tokens: 200, cache_read_input_tokens: 1600 } }
      }),
      JSON.stringify({
        type: "function_call_result",
        timestamp: 1700000002050,
        callId: "call-2",
        name: "Write",
        status: "completed",
        output: { type: "text", text: "File written" }
      }),
      JSON.stringify({
        type: "function_call",
        timestamp: 1700000003000,
        callId: "call-3",
        name: "Edit",
        arguments: JSON.stringify({ file_path: "T:/work/demo/clean.py", old_string: "ok", new_string: "done" }),
        providerData: { messageId: "msg-2" },
        // Same messageId as call-2 (parallel tool call in one LLM turn) must not be double-counted.
        message: { usage: { input_tokens: 2000, output_tokens: 200, cache_read_input_tokens: 1600 } }
      }),
      JSON.stringify({
        type: "function_call_result",
        timestamp: 1700000003100,
        callId: "call-3",
        name: "Edit",
        status: "completed",
        output: { type: "text", text: "Edited" }
      }),
      JSON.stringify({
        type: "function_call",
        timestamp: 1700000004000,
        callId: "call-4",
        name: "Bash",
        arguments: JSON.stringify({ command: "python clean.py" }),
        providerData: { messageId: "msg-3" },
        message: { usage: { input_tokens: 3000, output_tokens: 50, cache_read_input_tokens: 2500 } }
      }),
      JSON.stringify({
        type: "function_call_result",
        timestamp: 1700000004600,
        callId: "call-4",
        name: "Bash",
        status: "completed",
        output: { type: "text", text: "Traceback: ZeroDivisionError" },
        providerData: { toolResult: { rawResponse: { exitCode: 1 } } }
      }),
      JSON.stringify({
        type: "context-usage",
        timestamp: 1700000005000,
        contextTokens: 3000
      })
    ].join("\n");

    const parsed = parseSessionJsonl(sample);
    const serialized = JSON.stringify(parsed);
    expect(serialized).not.toContain("PRIVATE CHAIN OF THOUGHT");
    expect(serialized).not.toContain("HIDDEN THINKING BLOCK");

    // filesTouched includes Write/Edit deduplicated, excludes Read.
    expect(parsed.filesTouched).toEqual(["T:/work/demo/clean.py"]);

    // Token usage: cache_read_input_tokens is a subset of input_tokens (never added on top),
    // and msg-2 is counted once despite 2 parallel tool calls.
    expect(parsed.usage.apiCalls).toBe(3);
    expect(parsed.usage.inputTokens).toBe(6000);
    expect(parsed.usage.outputTokens).toBe(350);
    expect(parsed.usage.cacheReadTokens).toBe(4500);
    expect(parsed.usage.cacheHitRate).toBeCloseTo(4500 / 6000, 6);
    expect(parsed.usage.contextTokens).toBe(3000);

    // Durations & error classification.
    const readResult = parsed.events.find((event) => event.callId === "call-1" && event.type === "tool_result");
    expect(readResult?.durationMs).toBe(250);
    const bashErr = parsed.events.find((event) => event.callId === "call-4" && event.type === "error");
    expect(bashErr).toBeDefined();
    expect(bashErr?.status).toBe("failed");
    expect(bashErr?.durationMs).toBe(600);
  });

  it("truncates long arguments to 200 chars and redacts sensitive credentials", () => {
    const longCmd = `curl -H "Authorization: Bearer super_secret_token_123456" -e CODEBUDDY_AUTH_TOKEN=my_token_999 ${"x".repeat(400)}`;
    const truncated = redactAndTruncate(longCmd);
    expect(truncated.length).toBeLessThanOrEqual(MAX_SUMMARY_LENGTH);
    expect(truncated.endsWith("...")).toBe(true);
    expect(truncated).not.toContain("super_secret_token_123456");
    expect(truncated).not.toContain("my_token_999");
    expect(truncated).toContain("[REDACTED]");

    const line = JSON.stringify({
      type: "function_call",
      timestamp: 1700000001000,
      callId: "call-secret",
      name: "Bash",
      arguments: JSON.stringify({ command: longCmd })
    });
    const parsed = parseSessionJsonl(line);
    expect(parsed.events[0]?.summary.length).toBeLessThanOrEqual(MAX_SUMMARY_LENGTH);
    expect(parsed.events[0]?.summary).not.toContain("super_secret_token_123456");
  });

  it("locates session logs in .codebuddy and falls back to .workbuddy", async () => {
    const root = await mkdtemp(join(tmpdir(), "workbuddy-trace-roots-"));
    try {
      const codebuddyProjects = join(root, ".codebuddy", "projects");
      const workbuddyProjects = join(root, ".workbuddy", "projects");
      await mkdir(join(workbuddyProjects, "t-work-demo"), { recursive: true });
      const wbLog = join(workbuddyProjects, "t-work-demo", "sess-wb.jsonl");
      await writeFile(wbLog, '{"type":"session-meta","timestamp":1700000000000}\n', "utf8");

      const found = await findSessionLogPath("sess-wb", { projectRoots: [codebuddyProjects, workbuddyProjects] });
      expect(found).toBe(wbLog);

      // Path traversal must be rejected.
      const unsafe = await findSessionLogPath("../sess-wb", { projectRoots: [codebuddyProjects, workbuddyProjects] });
      expect(unsafe).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("resolves model pricing multiplier from catalog with non-balance disclaimer", async () => {
    const dir = await mkdtemp(join(tmpdir(), "workbuddy-trace-pricing-"));
    try {
      const configPath = join(dir, "acc-product-config-v3.json");
      await writeFile(
        configPath,
        JSON.stringify({
          agents: [{ name: "cli", models: ["hy4.1-flash"] }],
          models: [{ id: "hy4.1-flash", name: "Hy4.1 flash", credits: "x0.00", isDefault: true }]
        }),
        "utf8"
      );
      const pricing = await resolveModelPricing("hy4.1-flash", configPath);
      expect(pricing.creditsMultiplier).toBe("x0.00");
      expect(pricing.modelName).toBe("Hy4.1 flash");
      expect(pricing.note).toContain("非官方账户积分余额");

      const unknown = await resolveModelPricing("unknown-model", configPath);
      expect(unknown.creditsMultiplier).toBeUndefined();
      expect(unknown.note).toContain("非官方账户积分余额");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("flags stalled running tasks in progressSummary", () => {
    const nowMs = Date.parse("2026-12-27T02:00:00.000Z");
    const stalledTask: TaskRecord = {
      taskId: "wb-stalled",
      sessionId: "sess-stalled",
      backend: "acp",
      cwd: "T:/work",
      permissionMode: "acceptEdits",
      status: "running",
      createdAt: "2026-12-27T01:55:00.000Z",
      updatedAt: "2026-12-27T01:56:00.000Z",
      submitted: true
    };
    const summary = buildProgressSummary(
      stalledTask,
      { events: [], filesTouched: [], usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheHitRate: 0, apiCalls: 0 }, lastEventMs: null },
      nowMs
    );
    expect(summary.possiblyStalled).toBe(true);
    expect(summary.stallHint).toBeTruthy();
    expect(summary.elapsedMs).toBe(300_000);
  });
});

const streamingToolCli = String.raw`import readline from "node:readline";
const output = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const input = readline.createInterface({ input: process.stdin });
input.on("line", (line) => {
  const request = JSON.parse(line);
  if (request.method === "initialize") {
    output({ jsonrpc: "2.0", id: request.id, result: { protocolVersion: 1 } });
  } else if (request.method === "session/new") {
    output({ jsonrpc: "2.0", id: request.id, result: { sessionId: "live-trace-session" } });
  } else if (request.method === "session/prompt") {
    const sid = request.params.sessionId;
    output({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "SECRET_THOUGHT_MUST_NOT_LEAK" } } } });
    output({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Working on files." } } } });
    output({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "tc-1", title: "Write", status: "in_progress", rawInput: { file_path: "T:/work/out.json", content: "{}" }, _meta: { "codebuddy.ai/toolName": "Write" } } } });
    output({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed", content: [{ type: "text", text: "Wrote out.json" }], _meta: { "codebuddy.ai/toolName": "Write" } } } });
    output({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "usage_update", used: 12345, size: 960000 } } });
    output({ jsonrpc: "2.0", id: request.id, result: { content: [{ type: "text", text: "DONE_OK" }] } });
  }
});`;

describe("MCP trace & restart fallback integration", () => {
  it("exposes workbuddy_session_trace and enriches status/report while staying backward compatible", async () => {
    const dir = await mkdtemp(join(tmpdir(), "workbuddy-mcp-trace-"));
    const cliPath = join(dir, "fake-cli.mjs");
    const statePath = join(dir, "tasks.json");
    const projectsRoot = join(dir, "projects");
    const configPath = join(dir, "acc-product-config-v3.json");
    await writeFile(cliPath, streamingToolCli, "utf8");
    await mkdir(projectsRoot, { recursive: true });
    await writeFile(
      configPath,
      JSON.stringify({
        agents: [{ name: "cli", models: ["hy4.1-flash"] }],
        models: [{ id: "hy4.1-flash", name: "Hy4.1 flash", credits: "x0.00", isDefault: true }]
      }),
      "utf8"
    );

    const server = await createMcpServer(statePath, cliPath, {
      productConfigPath: configPath,
      sessionProjectRoots: [projectsRoot]
    });
    const client = new Client({ name: "test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const tools = await client.listTools();
      expect(tools.tools.map((t) => t.name)).toContain("workbuddy_session_trace");

      const startedRaw = await client.callTool({
        name: "workbuddy_session_start",
        arguments: { cwd: dir, prompt: "create file", permissionMode: "acceptEdits", waitForCompletion: true }
      });
      const started = JSON.parse((startedRaw.content as { type: string; text: string }[])[0]!.text) as {
        task: TaskRecord;
        text: string;
      };
      expect(started.text).toBe("DONE_OK");
      const taskId = started.task.taskId;

      // workbuddy_session_status preserves task + reportAvailable and adds progressSummary + usageSummary.
      const statusRaw = await client.callTool({ name: "workbuddy_session_status", arguments: { taskId } });
      const statusPayload = JSON.parse((statusRaw.content as { type: string; text: string }[])[0]!.text) as {
        task: TaskRecord;
        reportAvailable: boolean;
        progressSummary: { elapsedMs: number; latestAction: string; recentTools: unknown[]; possiblyStalled: boolean };
        usageSummary: { contextTokens?: number };
      };
      expect(statusPayload.task.taskId).toBe(taskId);
      expect(statusPayload.reportAvailable).toBe(true);
      expect(statusPayload.progressSummary.recentTools.length).toBeGreaterThanOrEqual(2);
      expect(statusPayload.progressSummary.possiblyStalled).toBe(false);
      expect(statusPayload.usageSummary.contextTokens).toBe(12345);

      // workbuddy_session_report preserves report text and adds traceSummary.
      const reportRaw = await client.callTool({ name: "workbuddy_session_report", arguments: { taskId } });
      const reportPayload = JSON.parse((reportRaw.content as { type: string; text: string }[])[0]!.text) as {
        text: string;
        traceSummary: { toolCalls: number; filesTouched: string[]; elapsedMs: number };
      };
      expect(reportPayload.text).toBe("DONE_OK");
      expect(reportPayload.traceSummary.toolCalls).toBe(1);
      expect(reportPayload.traceSummary.filesTouched).toEqual(["T:/work/out.json"]);

      // workbuddy_session_trace defaults includeText=false and excludes reasoning.
      const traceRaw = await client.callTool({ name: "workbuddy_session_trace", arguments: { taskId } });
      const tracePayload = JSON.parse((traceRaw.content as { type: string; text: string }[])[0]!.text) as {
        taskId: string;
        sessionId: string | null;
        filesTouched: string[];
        modelPricing: { creditsMultiplier?: string; note: string };
        events: { type: string; summary: string }[];
      };
      expect(tracePayload.taskId).toBe(taskId);
      expect(tracePayload.sessionId).toBe("live-trace-session");
      expect(tracePayload.filesTouched).toEqual(["T:/work/out.json"]);
      expect(tracePayload.modelPricing.creditsMultiplier).toBe("x0.00");
      expect(tracePayload.events.some((e) => e.type === "assistant_text")).toBe(false);
      expect(JSON.stringify(tracePayload)).not.toContain("SECRET_THOUGHT_MUST_NOT_LEAK");

      // includeText=true includes concise assistant text snippets.
      const traceWithTextRaw = await client.callTool({
        name: "workbuddy_session_trace",
        arguments: { taskId, includeText: true, limit: 10 }
      });
      const traceWithText = JSON.parse((traceWithTextRaw.content as { type: string; text: string }[])[0]!.text) as {
        events: { type: string; summary: string }[];
      };
      expect(traceWithText.events.some((e) => e.type === "assistant_text" && e.summary.includes("Working on files."))).toBe(true);

      await client.callTool({ name: "workbuddy_session_close", arguments: { taskId } });

      // Simulate Bridge restart: write disk JSONL for that sessionId and construct a fresh BridgeService
      // with empty in-memory buffers. Trace & status must fall back seamlessly to disk.
      const sessionDir = join(projectsRoot, "t-work-restarted");
      await mkdir(sessionDir, { recursive: true });
      await writeFile(
        join(sessionDir, "live-trace-session.jsonl"),
        [
          JSON.stringify({
            type: "function_call",
            timestamp: 1700000010000,
            callId: "disk-call-1",
            name: "Edit",
            arguments: JSON.stringify({ file_path: "T:/work/persisted.py", old_string: "a", new_string: "b" }),
            providerData: { messageId: "disk-msg-1" },
            message: { usage: { input_tokens: 4000, output_tokens: 150, cache_read_input_tokens: 3000 } }
          }),
          JSON.stringify({
            type: "function_call_result",
            timestamp: 1700000010300,
            callId: "disk-call-1",
            name: "Edit",
            status: "completed",
            output: { type: "text", text: "Updated persisted.py" }
          })
        ].join("\n"),
        "utf8"
      );

      const restartedRegistry = new TaskRegistry(statePath);
      const restartedService = new BridgeService(restartedRegistry, cliPath, configPath, [projectsRoot]);
      const diskTrace = await restartedService.trace(taskId, { limit: 1 });
      expect(diskTrace.sessionId).toBe("live-trace-session");
      expect(diskTrace.filesTouched).toEqual(["T:/work/persisted.py"]);
      expect(diskTrace.usage).toMatchObject({
        inputTokens: 4000,
        outputTokens: 150,
        cacheReadTokens: 3000,
        cacheHitRate: 0.75,
        apiCalls: 1
      });
      // limit=1 keeps only the most recent 1 event.
      expect(diskTrace.events).toHaveLength(1);
      expect(diskTrace.events[0]?.type).toBe("tool_result");
      expect(diskTrace.events[0]?.durationMs).toBe(300);
    } finally {
      await client.close();
      await server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("caps in-memory trace buffer at 200 events and clamps limit to 100", async () => {
    const dir = await mkdtemp(join(tmpdir(), "workbuddy-mcp-ring-"));
    const cliPath = join(dir, "ring-cli.mjs");
    const statePath = join(dir, "tasks.json");
    const projectsRoot = join(dir, "projects");
    await mkdir(projectsRoot, { recursive: true });
    await writeFile(
      cliPath,
      String.raw`import readline from "node:readline";
const output = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const input = readline.createInterface({ input: process.stdin });
input.on("line", (line) => {
  const request = JSON.parse(line);
  if (request.method === "initialize") output({ jsonrpc: "2.0", id: request.id, result: { protocolVersion: 1 } });
  else if (request.method === "session/new") output({ jsonrpc: "2.0", id: request.id, result: { sessionId: "ring-session" } });
  else if (request.method === "session/prompt") {
    for (let i = 1; i <= 215; i += 1) {
      output({ jsonrpc: "2.0", method: "session/update", params: { sessionId: request.params.sessionId, update: { sessionUpdate: "tool_call", toolCallId: "tc-" + i, title: "Bash", status: "in_progress", rawInput: { command: "echo step-" + i }, _meta: { "codebuddy.ai/toolName": "Bash" } } } });
    }
    output({ jsonrpc: "2.0", id: request.id, result: { content: [{ type: "text", text: "RING_OK" }] } });
  }
});`,
      "utf8"
    );

    const registry = new TaskRegistry(statePath);
    const service = new BridgeService(registry, cliPath, null, [projectsRoot]);
    try {
      const started = await service.start({ cwd: dir, prompt: "many tools", modelId: "auto", waitForCompletion: true });
      const taskId = started.task.taskId;
      // Default limit is 30.
      const defaultTrace = await service.trace(taskId);
      expect(defaultTrace.events).toHaveLength(30);
      expect(defaultTrace.events[0]?.summary).toBe("echo step-186");
      expect(defaultTrace.events[29]?.summary).toBe("echo step-215");

      // Limit > 100 is clamped to 100.
      const maxTrace = await service.trace(taskId, { limit: 999 });
      expect(maxTrace.events).toHaveLength(100);
      expect(maxTrace.events[0]?.summary).toBe("echo step-116");
      expect(maxTrace.events[99]?.summary).toBe("echo step-215");

      // Report traceSummary reflects the 200-event ring buffer cap.
      const summary = await service.reportTraceSummary(taskId);
      expect(summary.toolCalls).toBe(200);

      await service.close(taskId);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
