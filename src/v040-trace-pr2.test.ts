import { mkdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BridgeService } from "./service.js";
import { TaskRegistry } from "./task-registry.js";
import {
  computeCacheHitRate,
  mergeTraceSnapshots,
  parseSessionJsonl,
  readSessionTraceFromDisk
} from "./session-trace.js";
import { withIsolatedEnv, writeFakeCli } from "./test-fixtures.js";

describe("PR #2 regression: session trace and usage", () => {
  it("invalidates the disk jsonl cache when mtime or size changes", async () => {
    await withIsolatedEnv({}, async (environment) => {
      const projectDir = join(environment.projectsRoot, "cache-project");
      await mkdir(projectDir, { recursive: true });
      const logPath = join(projectDir, "sess-cache.jsonl");
      const baseMtime = Date.parse("2026-01-01T00:00:00.000Z");
      const lineFor = (command: string): string => `${JSON.stringify({
        type: "function_call",
        timestamp: 1700000000000,
        callId: "call-cache",
        name: "Bash",
        arguments: JSON.stringify({ command })
      })}\n`;
      const writeAt = async (content: string, mtimeMs: number): Promise<void> => {
        await writeFile(logPath, content, "utf8");
        const stamp = new Date(mtimeMs);
        await utimes(logPath, stamp, stamp);
      };

      await writeAt(lineFor("first-command"), baseMtime);
      const first = await readSessionTraceFromDisk("sess-cache", { projectRoots: [environment.projectsRoot] });
      expect(first.events[0]?.summary).toBe("first-command");

      await writeAt(lineFor("other-command"), baseMtime + 5000);
      const byMtime = await readSessionTraceFromDisk("sess-cache", { projectRoots: [environment.projectsRoot] });
      expect(byMtime.events[0]?.summary).toBe("other-command");

      await writeAt(lineFor("a-much-longer-third-command"), baseMtime + 5000);
      const bySize = await readSessionTraceFromDisk("sess-cache", { projectRoots: [environment.projectsRoot] });
      expect(bySize.events[0]?.summary).toBe("a-much-longer-third-command");
    });
  });

  it("falls back safely for out-of-range timestamps without dropping the rest of the history", async () => {
    const sample = [
      JSON.stringify({ type: "message", role: "assistant", timestamp: 1700000000200, content: [{ type: "output_text", text: "first visible event" }] }),
      JSON.stringify({ type: "function_call", timestamp: 9_007_199_254_740_000, callId: "huge", name: "Bash", arguments: JSON.stringify({ command: "huge-ts" }) }),
      JSON.stringify({ type: "function_call", timestamp: "not-a-date", callId: "invalid", name: "Bash", arguments: JSON.stringify({ command: "bad-ts" }) }),
      JSON.stringify({ type: "function_call", timestamp: -9_007_199_254_740_000, callId: "negative", name: "Bash", arguments: JSON.stringify({ command: "negative-ts" }) }),
      JSON.stringify({ type: "message", role: "assistant", timestamp: 1700000000500, content: [{ type: "output_text", text: "last visible event" }] })
    ].join("\n");

    const parsed = parseSessionJsonl(sample);

    expect(parsed.events.length).toBeGreaterThanOrEqual(5);
    expect(parsed.events[0]?.summary).toContain("first visible event");
    expect(parsed.events.some((event) => event.callId === "huge")).toBe(true);
    expect(parsed.events.some((event) => event.callId === "invalid")).toBe(true);
    expect(parsed.events.some((event) => event.callId === "negative")).toBe(true);
    expect(parsed.events[parsed.events.length - 1]?.summary).toContain("last visible event");
    for (const event of parsed.events) {
      expect(Number.isFinite(Date.parse(event.timestamp))).toBe(true);
    }
    if (parsed.lastEventMs !== null) {
      expect(Number.isFinite(new Date(parsed.lastEventMs).getTime())).toBe(true);
    }
  });

  it("deduplicates usage across providerData.messageId, message.id, and the no-id fallback", () => {
    const usage = { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 20 };
    const sample = [
      JSON.stringify({
        type: "function_call",
        timestamp: 1700000000000,
        callId: "call-1",
        name: "Bash",
        arguments: JSON.stringify({ command: "one" }),
        providerData: { messageId: "shared-message-id" },
        message: { usage }
      }),
      JSON.stringify({
        type: "function_call",
        timestamp: 1700000000100,
        callId: "call-2",
        name: "Bash",
        arguments: JSON.stringify({ command: "two" }),
        message: { id: "shared-message-id", usage }
      }),
      JSON.stringify({
        type: "function_call",
        timestamp: 1700000000200,
        callId: "fallback-call",
        name: "Bash",
        arguments: JSON.stringify({ command: "three" }),
        message: { usage: { input_tokens: 200, output_tokens: 20, cache_read_input_tokens: 0 } }
      }),
      JSON.stringify({
        type: "function_call",
        timestamp: 1700000000300,
        callId: "fallback-call",
        name: "Bash",
        arguments: JSON.stringify({ command: "three-retry" }),
        message: { usage: { input_tokens: 200, output_tokens: 20, cache_read_input_tokens: 0 } }
      })
    ].join("\n");

    const parsed = parseSessionJsonl(sample);

    expect(parsed.usage.apiCalls).toBe(2);
    expect(parsed.usage.inputTokens).toBe(300);
    expect(parsed.usage.outputTokens).toBe(30);
    expect(parsed.usage.cacheReadTokens).toBe(20);
  });

  it.each([
    ["only A, then A+B, then only B", ["A", "AB", "B"]],
    ["only B, then A+B, then only A", ["B", "AB", "A"]],
    ["A+B first, then only A and only B", ["AB", "A", "B"]]
  ])("deduplicates usage message aliases in order %s", (_label, order) => {
    const usage = { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 20 };
    const lines = order.map((kind, index) => JSON.stringify({
      type: "function_call",
      timestamp: 1700000000000 + index,
      callId: `call-${kind}-${index}`,
      name: "Bash",
      arguments: JSON.stringify({ command: `cmd-${index}` }),
      providerData: kind === "A" || kind === "AB" ? { messageId: "alias-a" } : {},
      message: {
        ...(kind === "B" || kind === "AB" ? { id: "alias-b" } : {}),
        usage
      }
    }));

    const parsed = parseSessionJsonl(lines.join("\n"));

    expect(parsed.usage.apiCalls).toBe(1);
    expect(parsed.usage.inputTokens).toBe(100);
    expect(parsed.usage.outputTokens).toBe(10);
    expect(parsed.usage.cacheReadTokens).toBe(20);
  });

  it("keeps independent no-message-id calls with different callIds and identical usage", () => {
    const usage = { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 20 };
    const line = (callId: string, index: number): string => JSON.stringify({
      type: "function_call",
      timestamp: 1700000000000 + index,
      callId,
      name: "Bash",
      arguments: JSON.stringify({ command: "same-command" }),
      message: { usage }
    });
    const sample = [line("call-alpha", 0), line("call-beta", 1), line("call-alpha", 2)].join("\n");

    const parsed = parseSessionJsonl(sample);

    expect(parsed.usage.apiCalls).toBe(2);
    expect(parsed.usage.inputTokens).toBe(200);
    expect(parsed.usage.outputTokens).toBe(20);
    expect(parsed.usage.cacheReadTokens).toBe(40);
  });

  it("clamps cacheHitRate to at most 1 across provider usage conventions", () => {
    expect(computeCacheHitRate(100, 250)).toBeLessThanOrEqual(1);
    expect(computeCacheHitRate(100, 250)).toBeGreaterThanOrEqual(0);
    expect(computeCacheHitRate(0, 50)).toBeLessThanOrEqual(1);

    const sample = [
      JSON.stringify({
        type: "function_call",
        timestamp: 1700000000000,
        callId: "call-a",
        name: "Bash",
        arguments: JSON.stringify({ command: "a" }),
        providerData: { messageId: "msg-a" },
        message: { usage: { input_tokens: 1000, output_tokens: 50, cache_read_input_tokens: 2500 } }
      }),
      JSON.stringify({
        type: "function_call",
        timestamp: 1700000000100,
        callId: "call-b",
        name: "Bash",
        arguments: JSON.stringify({ command: "b" }),
        providerData: {
          messageId: "msg-b",
          rawUsage: { prompt_tokens: 400, completion_tokens: 10, prompt_cache_hit_tokens: 800 }
        }
      })
    ].join("\n");
    const parsed = parseSessionJsonl(sample);
    expect(parsed.usage.cacheHitRate).toBeLessThanOrEqual(1);
    expect(parsed.usage.cacheHitRate).toBeGreaterThanOrEqual(0);

    const merged = mergeTraceSnapshots(
      {
        events: [],
        filesTouched: [],
        usage: { inputTokens: 100, outputTokens: 0, cacheReadTokens: 300, cacheHitRate: 3, apiCalls: 1 },
        lastEventMs: null
      },
      {
        logPath: null,
        mtimeMs: null,
        events: [],
        filesTouched: [],
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheHitRate: 0, apiCalls: 0 },
        lastEventMs: null
      }
    );
    expect(merged.usage.cacheHitRate).toBeLessThanOrEqual(1);
  });
});

const streamingCli = String.raw`import readline from "node:readline";
const output = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const input = readline.createInterface({ input: process.stdin });
input.on("line", (line) => {
  const request = JSON.parse(line);
  if (request.method === "initialize") output({ jsonrpc: "2.0", id: request.id, result: { protocolVersion: 1 } });
  else if (request.method === "session/new") output({ jsonrpc: "2.0", id: request.id, result: { sessionId: "trace-live-session" } });
  else if (request.method === "session/prompt") {
    const sid = request.params.sessionId;
    output({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "SECRET_THOUGHT" } } } });
    output({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Working on files." } } } });
    output({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "tc-1", title: "Write", status: "in_progress", rawInput: { file_path: "T:/work/out.json", content: "{}" }, _meta: { "codebuddy.ai/toolName": "Write" } } } });
    output({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed", content: [{ type: "text", text: "Wrote out.json" }], _meta: { "codebuddy.ai/toolName": "Write" } } } });
    output({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "usage_update", used: 12345, size: 960000 } } });
    output({ jsonrpc: "2.0", id: request.id, result: { content: [{ type: "text", text: "DONE_OK" }] } });
  }
});
`;

describe("PR #2 regression: progress, status and report summaries", () => {
  it("keeps statusSummary, reportTraceSummary, and filtered trace output intact", async () => {
    await withIsolatedEnv({}, async (environment) => {
      const cliPath = await writeFakeCli(environment.root, "streaming-cli", streamingCli);
      const registry = new TaskRegistry(join(environment.root, "tasks.json"));
      const service = new BridgeService(registry, cliPath, null, [environment.projectsRoot]);
      const started = await service.start({
        cwd: environment.root,
        prompt: "create file",
        modelId: "model-default",
        permissionMode: "acceptEdits",
        waitForCompletion: true
      });
      const taskId = started.task.taskId;
      try {
        expect(started.text).toBe("DONE_OK");
        const status = await service.statusSummary(taskId);
        expect(status.reportAvailable).toBe(true);
        expect(status.progressSummary.possiblyStalled).toBe(false);
        expect(status.progressSummary.recentTools.length).toBeGreaterThanOrEqual(2);
        expect(status.progressSummary.latestAction).toMatch(/Write|tool/i);
        expect(status.usageSummary.contextTokens).toBe(12345);

        const summary = await service.reportTraceSummary(taskId);
        expect(summary.toolCalls).toBe(1);
        expect(summary.filesTouched).toEqual(["T:/work/out.json"]);

        const hiddenText = await service.trace(taskId);
        expect(hiddenText.events.some((event) => event.type === "assistant_text")).toBe(false);
        expect(JSON.stringify(hiddenText)).not.toContain("SECRET_THOUGHT");
        const shownText = await service.trace(taskId, { includeText: true });
        expect(shownText.events.some((event) => event.type === "assistant_text" && event.summary.includes("Working on files."))).toBe(true);
        await service.close(taskId);
      } finally {
        await service.close(taskId).catch(() => undefined);
      }
    });
  });
});
