import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BridgeService } from "./service.js";
import { TaskRegistry } from "./task-registry.js";
import {
  resultWithin,
  waitFor,
  withIsolatedEnv,
  writeFakeCli
} from "./test-fixtures.js";

const permissionCancelCli = String.raw`import readline from "node:readline";
const output = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const input = readline.createInterface({ input: process.stdin });
input.on("line", (line) => {
  const request = JSON.parse(line);
  if (request.method === "initialize") output({ jsonrpc: "2.0", id: request.id, result: { protocolVersion: 1 } });
  else if (request.method === "session/new") output({ jsonrpc: "2.0", id: request.id, result: { sessionId: "lifecycle-cancel" } });
  else if (request.method === "session/cancel") output({ jsonrpc: "2.0", id: request.id, result: {} });
  else if (request.method === "session/prompt") {
    output({ jsonrpc: "2.0", method: "session/update", params: { sessionId: request.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "in progress" } } } });
    output({ jsonrpc: "2.0", method: "session/update", params: { sessionId: request.params.sessionId, update: { sessionUpdate: "tool_call", toolCallId: "tc-cancel", title: "Bash", status: "in_progress", rawInput: { command: "echo hi" }, _meta: { "codebuddy.ai/toolName": "Bash" } } } });
    output({ jsonrpc: "2.0", id: 900, method: "session/request_permission", params: { tool: "shell", command: "echo hi", options: [{ optionId: "allow_once" }, { optionId: "reject" }] } });
  }
});
`;

const refusalCli = String.raw`import readline from "node:readline";
const output = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const input = readline.createInterface({ input: process.stdin });
input.on("line", (line) => {
  const request = JSON.parse(line);
  if (request.method === "initialize") output({ jsonrpc: "2.0", id: request.id, result: { protocolVersion: 1 } });
  else if (request.method === "session/new") output({ jsonrpc: "2.0", id: request.id, result: { sessionId: "lifecycle-refusal" } });
  else if (request.method === "session/prompt") output({ jsonrpc: "2.0", id: request.id, result: { stopReason: "refusal", _meta: { "codebuddy.ai/errorMessage": JSON.stringify({ message: "Authentication required", data: { details: "Please use /login command to sign in" } }) } } });
});
`;

const sideEffectErrorCli = String.raw`import readline from "node:readline";
const output = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const input = readline.createInterface({ input: process.stdin });
input.on("line", (line) => {
  const request = JSON.parse(line);
  if (request.method === "initialize") output({ jsonrpc: "2.0", id: request.id, result: { protocolVersion: 1 } });
  else if (request.method === "session/new") output({ jsonrpc: "2.0", id: request.id, result: { sessionId: "lifecycle-uncertain" } });
  else if (request.method === "session/load") output({ jsonrpc: "2.0", id: request.id, result: {} });
  else if (request.method === "session/prompt") {
    output({ jsonrpc: "2.0", method: "session/update", params: { sessionId: request.params.sessionId, update: { sessionUpdate: "tool_call", toolCallId: "tc-write", title: "Write", status: "in_progress", rawInput: { file_path: "T:/work/out.txt", content: "x" }, _meta: { "codebuddy.ai/toolName": "Write" } } } });
    output({ jsonrpc: "2.0", id: request.id, error: { code: -32000, message: "connection dropped after side effect" } });
  } else if (request.method === "session/cancel") output({ jsonrpc: "2.0", id: request.id, result: {} });
});
`;

const fallbackEmptyAuthCli = String.raw`if (process.argv.includes("--serve") || process.argv.includes("--acp")) process.exit(2);
process.stderr.write("Authentication required\n");
process.stdout.write(JSON.stringify([
  { type: "error", message: "Authentication required" },
  { type: "result", result: "" }
]) + "\n");
process.exit(0);
`;

const fallbackExitAuthCli = String.raw`if (process.argv.includes("--serve") || process.argv.includes("--acp")) process.exit(2);
process.stderr.write("Authentication required\n");
process.exit(1);
`;

describe("v0.4.0 close semantics", () => {
  it("keeps cancelled status, clears pending permissions and runtime traces", async () => {
    await withIsolatedEnv({}, async (environment) => {
      const cliPath = await writeFakeCli(environment.root, "permission-cancel-cli", permissionCancelCli);
      const registry = new TaskRegistry(join(environment.root, "tasks.json"));
      const service = new BridgeService(registry, cliPath, null, [environment.projectsRoot]);
      const started = await service.start({ cwd: environment.root, prompt: "wait for permission", modelId: "model-default" });
      const taskId = started.task.taskId;
      try {
        await waitFor(async () => ((await service.status(taskId)).pendingPermissions?.length ? true : undefined));
        await waitFor(async () => ((await service.trace(taskId)).events.some((event) => event.type === "tool_call") ? true : undefined));
        const cancelled = await service.cancel(taskId);
        expect(cancelled.status).toBe("cancelled");
        expect(cancelled.pendingPermissions?.length).toBe(1);

        const closed = await service.close(taskId);

        expect(closed.status).toBe("cancelled");
        expect((await service.status(taskId)).status).toBe("cancelled");
        expect((await service.status(taskId)).pendingPermissions ?? []).toEqual([]);
        expect((await service.trace(taskId)).events).toEqual([]);
        await expect(service.replyPermission(taskId, "900", { outcome: { outcome: "selected", optionId: "allow_once" } })).rejects.toThrow();
      } finally {
        await service.close(taskId).catch(() => undefined);
      }
    });
  });

  it("keeps failed status when closing a refused task", async () => {
    await withIsolatedEnv({}, async (environment) => {
      const cliPath = await writeFakeCli(environment.root, "refusal-cli", refusalCli);
      const registry = new TaskRegistry(join(environment.root, "tasks.json"));
      const service = new BridgeService(registry, cliPath, null, [environment.projectsRoot]);
      const outcome = await resultWithin(
        service.start({ cwd: environment.root, prompt: "run", modelId: "model-default", waitForCompletion: true }),
        4000
      );
      expect(outcome.status).toBe("rejected");
      const task = (await service.listTasks())[0]!;
      expect(task.status).toBe("failed");

      const closed = await service.close(task.taskId);

      expect(closed.status).toBe("failed");
      expect((await service.statusSummary(task.taskId)).reportAvailable).toBe(false);
    });
  });

  it("keeps uncertain status and clears runtime traces when closing an executed task", async () => {
    await withIsolatedEnv({}, async (environment) => {
      const cliPath = await writeFakeCli(environment.root, "side-effect-cli", sideEffectErrorCli);
      const registry = new TaskRegistry(join(environment.root, "tasks.json"));
      const service = new BridgeService(registry, cliPath, null, [environment.projectsRoot]);
      const started = await service.start({ cwd: environment.root, prompt: "write file", modelId: "model-default" });
      const taskId = started.task.taskId;
      try {
        await waitFor(async () => ((await service.status(taskId)).status === "uncertain" ? true : undefined));
        const before = await service.trace(taskId);
        expect(before.events.some((event) => event.type === "tool_call")).toBe(true);
        await expect(service.send({ taskId, message: "replay" })).rejects.toThrow(/uncertain/i);

        const closed = await service.close(taskId);

        expect(closed.status).toBe("uncertain");
        expect((await service.status(taskId)).status).toBe("uncertain");
        expect((await service.trace(taskId)).events).toEqual([]);
      } finally {
        await service.close(taskId).catch(() => undefined);
      }
    });
  });
});

describe("v0.4.0 one-shot CLI fallback authentication failures", () => {
  it("marks empty-body Authentication required fallback as failed without a report", async () => {
    await withIsolatedEnv({}, async (environment) => {
      const cliPath = await writeFakeCli(environment.root, "fallback-empty-cli", fallbackEmptyAuthCli);
      const registry = new TaskRegistry(join(environment.root, "tasks.json"));
      const service = new BridgeService(registry, cliPath, null, [environment.projectsRoot]);

      const outcome = await resultWithin(
        service.start({ cwd: environment.root, prompt: "run once", modelId: "model-default" }),
        5000
      );
      if (outcome.status === "rejected") {
        expect(outcome.error instanceof Error ? outcome.error.message : String(outcome.error)).toMatch(/Authentication required/i);
      }

      const task = (await service.listTasks())[0]!;
      expect(task.backend).toBe("cli");
      expect(task.status).toBe("failed");
      expect(task.status).not.toBe("awaiting_review");
      expect(task.lastError).toMatch(/Authentication required/i);
      const summary = await service.statusSummary(task.taskId);
      expect(summary.reportAvailable).toBe(false);
      expect(service.hasReport(task.taskId)).toBe(false);
    });
  });

  it("marks a pre-execution CLI auth exit as failed with re-login guidance instead of uncertain", async () => {
    await withIsolatedEnv({}, async (environment) => {
      const cliPath = await writeFakeCli(environment.root, "fallback-exit-cli", fallbackExitAuthCli);
      const registry = new TaskRegistry(join(environment.root, "tasks.json"));
      const service = new BridgeService(registry, cliPath, null, [environment.projectsRoot]);

      const outcome = await resultWithin(
        service.start({ cwd: environment.root, prompt: "run once", modelId: "model-default" }),
        5000
      );
      if (outcome.status === "rejected") {
        expect(outcome.error instanceof Error ? outcome.error.message : String(outcome.error)).toMatch(/Authentication required/i);
      }

      const task = (await service.listTasks())[0]!;
      expect(task.status).toBe("failed");
      expect(task.lastError).toMatch(/Authentication required/i);
      expect(task.lastError).toMatch(/login|登录/i);
      expect(service.hasReport(task.taskId)).toBe(false);
    });
  });
});
