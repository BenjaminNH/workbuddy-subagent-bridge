import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { AcpClient } from "./acp-client.js";
import { BridgeService } from "./service.js";
import { TaskRegistry } from "./task-registry.js";
import { isRecord } from "./utils.js";
import {
  killProcessTree,
  resultWithin,
  sleep,
  spawnViteNode,
  waitFor,
  waitForProcessExit,
  withIsolatedEnv,
  writeFakeCli
} from "./test-fixtures.js";

const silentHandshakeCli = String.raw`import fs from "node:fs";
if (process.env.FAKE_PID_FILE) fs.writeFileSync(process.env.FAKE_PID_FILE, String(process.pid));
setInterval(() => {}, 1000);
`;

const slowConfigCli = String.raw`import fs from "node:fs";
import readline from "node:readline";
if (process.env.FAKE_PID_FILE) fs.writeFileSync(process.env.FAKE_PID_FILE, String(process.pid));
const output = (value) => process.stdout.write(JSON.stringify(value) + "\n");
let slowId = null;
const input = readline.createInterface({ input: process.stdin });
input.on("line", (line) => {
  const request = JSON.parse(line);
  if (request.method === "initialize") {
    output({ jsonrpc: "2.0", id: request.id, result: { protocolVersion: 1 } });
  } else if (request.method === "session/new") {
    output({ jsonrpc: "2.0", id: request.id, result: { sessionId: "slow-config-session" } });
  } else if (request.method === "session/set_config_option") {
    slowId = request.id;
    setTimeout(() => output({ jsonrpc: "2.0", id: slowId, result: { late: "old-config" } }), 450);
  } else if (request.method === "_codebuddy.ai/getUserInfo") {
    if (slowId !== null) output({ jsonrpc: "2.0", id: slowId, result: { latePoison: true } });
    output({ jsonrpc: "2.0", id: request.id, result: { userInfo: { userName: "fresh" } } });
  }
});
`;

const silentCancelCli = String.raw`import fs from "node:fs";
import readline from "node:readline";
if (process.env.FAKE_PID_FILE) fs.writeFileSync(process.env.FAKE_PID_FILE, String(process.pid));
const output = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const input = readline.createInterface({ input: process.stdin });
input.on("line", (line) => {
  const request = JSON.parse(line);
  if (request.method === "initialize") output({ jsonrpc: "2.0", id: request.id, result: { protocolVersion: 1 } });
  else if (request.method === "session/new") output({ jsonrpc: "2.0", id: request.id, result: { sessionId: "cancel-session" } });
});
setInterval(() => {}, 1000);
`;

const silentPromptCli = String.raw`import fs from "node:fs";
import readline from "node:readline";
const output = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const input = readline.createInterface({ input: process.stdin });
input.on("line", (line) => {
  const request = JSON.parse(line);
  if (request.method === "initialize") output({ jsonrpc: "2.0", id: request.id, result: { protocolVersion: 1 } });
  else if (request.method === "session/new") output({ jsonrpc: "2.0", id: request.id, result: { sessionId: "prompt-timeout-session" } });
  else if (request.method === "session/load") output({ jsonrpc: "2.0", id: request.id, result: {} });
  else if (request.method === "session/prompt") {
    if (process.env.FAKE_PROMPT_MARKER_FILE) fs.writeFileSync(process.env.FAKE_PROMPT_MARKER_FILE, String(request.id), "utf8");
    if (process.env.FAKE_PROMPT_COUNT_FILE) fs.appendFileSync(process.env.FAKE_PROMPT_COUNT_FILE, "1\n");
  } else if (request.method === "session/cancel") {
    output({ jsonrpc: "2.0", id: request.id, result: {} });
  } else if (request.method === "_codebuddy.ai/getUserInfo") {
    output({ jsonrpc: "2.0", id: request.id, result: { userInfo: { userName: "fresh" } } });
  }
});
setInterval(() => {}, 1000);
`;

async function waitForFileWithoutTimers(path: string, timeoutMs = 3000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const content = await readFile(path, "utf8").catch(() => "");
    if (content.length > 0) return content;
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${path}`);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

const mcpFakeCli = String.raw`import { spawn } from "node:child_process";
import fs from "node:fs";
import readline from "node:readline";
const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
if (process.env.FAKE_PID_FILE) {
  fs.writeFileSync(process.env.FAKE_PID_FILE, JSON.stringify({ cli: process.pid, grandchild: grandchild.pid }));
}
if (process.env.FAKE_GRANDCHILD_PID_FILE && grandchild.pid) {
  fs.writeFileSync(process.env.FAKE_GRANDCHILD_PID_FILE, String(grandchild.pid));
}
const output = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const input = readline.createInterface({ input: process.stdin });
input.on("line", (line) => {
  const request = JSON.parse(line);
  if (request.method === "initialize") output({ jsonrpc: "2.0", id: request.id, result: { protocolVersion: 1 } });
  else if (request.method === "session/new") output({ jsonrpc: "2.0", id: request.id, result: { sessionId: "mcp-shutdown-session" } });
});
setInterval(() => {}, 1000);
`;

describe("v0.4.0 bounded ACP requests", () => {
  it("bounds the default session/prompt timeout for a live silent CLI and keeps the client usable", async () => {
    await withIsolatedEnv({}, async (environment) => {
      const cliPath = await writeFakeCli(environment.root, "silent-prompt-cli", silentPromptCli);
      const client = await AcpClient.start({ cliPath, cwd: environment.root, permissionMode: "plan" });
      try {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const promptPromise = client.prompt("prompt-timeout-session", "long running prompt");
        let settled = false;
        promptPromise.then(() => { settled = true; }, () => { settled = true; });
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
        vi.useRealTimers();
        const outcome = await resultWithin(promptPromise, 1000);
        expect(outcome.status).toBe("rejected");
        if (outcome.status === "rejected") {
          expect(outcome.error instanceof Error ? outcome.error.message : String(outcome.error)).toMatch(/timed?\s*out|timeout|超时/i);
        }
        const info = await resultWithin(client.getUserInfo(), 1000);
        expect(info.status).toBe("fulfilled");
        if (info.status === "fulfilled") expect(info.value).toEqual({ userInfo: { userName: "fresh" } });
      } finally {
        vi.useRealTimers();
        await client.close().catch(() => undefined);
      }
    });
  });

  it("marks a submitted task uncertain after the default prompt timeout and refuses replay", async () => {
    await withIsolatedEnv({}, async (environment) => {
      const markerPath = join(environment.root, "prompt.marker");
      const countPath = join(environment.root, "prompt.count");
      process.env.FAKE_PROMPT_MARKER_FILE = markerPath;
      process.env.FAKE_PROMPT_COUNT_FILE = countPath;
      const cliPath = await writeFakeCli(environment.root, "silent-prompt-service-cli", silentPromptCli);
      const registry = new TaskRegistry(join(environment.root, "tasks.json"));
      const service = new BridgeService(registry, cliPath, null, [environment.projectsRoot]);
      try {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const started = await service.start({ cwd: environment.root, prompt: "long task", modelId: "model-default" });
        const taskId = started.task.taskId;
        await waitForFileWithoutTimers(markerPath);
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        expect((await service.status(taskId)).status).toBe("running");
        await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
        vi.useRealTimers();
        const timedOut = await waitFor(async () => {
          const task = await service.status(taskId);
          return task.status === "uncertain" ? task : undefined;
        }, 2000);
        expect(timedOut.lastError).toMatch(/timed?\s*out|timeout|超时/i);
        expect((await readFile(countPath, "utf8")).trim()).toBe("1");

        const replay = await resultWithin(service.send({ taskId, message: "replay" }), 1000);
        expect(replay.status).toBe("rejected");
        if (replay.status === "rejected") {
          expect(replay.error instanceof Error ? replay.error.message : String(replay.error)).toMatch(/uncertain/i);
        }
        expect((await readFile(countPath, "utf8")).trim()).toBe("1");
      } finally {
        vi.useRealTimers();
        for (const task of await service.listTasks()) await service.close(task.taskId).catch(() => undefined);
        await service.shutdown().catch(() => undefined);
      }
    });
  }, 10_000);

  it("rejects a silent initialize handshake within the timeout and terminates the child", async () => {
    await withIsolatedEnv({}, async (environment) => {
      const pidPath = join(environment.root, "handshake.pid");
      process.env.FAKE_PID_FILE = pidPath;
      const cliPath = await writeFakeCli(environment.root, "silent-handshake-cli", silentHandshakeCli);
      const startOptions = {
        cliPath,
        cwd: environment.root,
        permissionMode: "plan",
        requestTimeoutMs: 200
      };
      const pendingStart = AcpClient.start(startOptions);
      let childPid: number | undefined;
      try {
        const outcome = await resultWithin(pendingStart, 1200);
        expect(outcome.status).toBe("rejected");
        if (outcome.status === "rejected") {
          expect(outcome.error instanceof Error ? outcome.error.message : String(outcome.error)).toMatch(/timeout|timed out|超时/i);
        }
        childPid = Number((await waitFor(async () => {
          try {
            return (await readFile(pidPath, "utf8")).trim();
          } catch {
            return undefined;
          }
        }, 1500)).trim());
        expect(await waitForProcessExit(childPid, 1500)).toBe(true);
      } finally {
        if (!childPid) {
          try {
            childPid = Number((await readFile(pidPath, "utf8")).trim());
          } catch {
            childPid = undefined;
          }
        }
        if (childPid) killProcessTree(childPid);
      }
    });
  });

  it("clears a timed-out config request so a late response cannot pollute the next request", async () => {
    await withIsolatedEnv({}, async (environment) => {
      const pidPath = join(environment.root, "slow-config.pid");
      process.env.FAKE_PID_FILE = pidPath;
      const cliPath = await writeFakeCli(environment.root, "slow-config-cli", slowConfigCli);
      const startOptions = {
        cliPath,
        cwd: environment.root,
        permissionMode: "plan",
        requestTimeoutMs: 180
      };
      const client = await AcpClient.start(startOptions);
      try {
        const configPromise = client.setConfigOption("slow-config-session", "thought_level", "high");
        const configOutcome = await resultWithin(configPromise, 800);
        expect(configOutcome.status).toBe("rejected");
        if (configOutcome.status === "rejected") {
          expect(configOutcome.error instanceof Error ? configOutcome.error.message : String(configOutcome.error)).toMatch(/timeout|timed out|超时/i);
        }

        const info = await client.getUserInfo();
        expect(info).toEqual({ userInfo: { userName: "fresh" } });
        await sleep(500);
        await expect(configPromise).rejects.toThrow();
      } finally {
        await client.close().catch(() => undefined);
        try {
          const pid = Number((await readFile(pidPath, "utf8")).trim());
          killProcessTree(pid);
        } catch {
          // Child was already reaped by close().
        }
      }
    });
  });

  it("bounds a silent cancel request", async () => {
    await withIsolatedEnv({}, async (environment) => {
      const pidPath = join(environment.root, "silent-cancel.pid");
      process.env.FAKE_PID_FILE = pidPath;
      const cliPath = await writeFakeCli(environment.root, "silent-cancel-cli", silentCancelCli);
      const startOptions = {
        cliPath,
        cwd: environment.root,
        permissionMode: "plan",
        requestTimeoutMs: 180
      };
      const client = await AcpClient.start(startOptions);
      let childPid: number | undefined;
      try {
        const outcome = await resultWithin(client.cancel("cancel-session"), 900);
        expect(outcome.status).toBe("rejected");
        if (outcome.status === "rejected") {
          expect(outcome.error instanceof Error ? outcome.error.message : String(outcome.error)).toMatch(/timeout|timed out|超时/i);
        }
        childPid = Number((await readFile(pidPath, "utf8")).trim());
        await client.close();
        expect(await waitForProcessExit(childPid, 1500)).toBe(true);
      } finally {
        await client.close().catch(() => undefined);
        if (!childPid) {
          try {
            childPid = Number((await readFile(pidPath, "utf8")).trim());
          } catch {
            childPid = undefined;
          }
        }
        if (childPid) killProcessTree(childPid);
      }
    });
  });
});

interface McpProcess {
  child: ChildProcessWithoutNullStreams;
  stderr: () => string;
  request: (id: number, method: string, params?: unknown) => Promise<Record<string, unknown>>;
  waitForExit: (timeoutMs: number) => Promise<{ exited: boolean; code: number | null }>;
}

function parsePidRecord(raw: string): { cli: number; grandchild: number } | undefined {
  try {
    const value: unknown = JSON.parse(raw);
    if (isRecord(value) && typeof value.cli === "number" && typeof value.grandchild === "number") {
      return { cli: value.cli, grandchild: value.grandchild };
    }
  } catch {
    // PID file may still be being written.
  }
  return undefined;
}

function startMcpProcess(): McpProcess {
  const child = spawnViteNode("index.ts");
  let stdoutBuffer = "";
  let stderrText = "";
  const waiters = new Map<number, (value: Record<string, unknown>) => void>();
  const exitWaiters: Array<(value: { exited: boolean; code: number | null }) => void> = [];
  let exitState: { exited: boolean; code: number | null } | undefined;
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdoutBuffer += chunk;
    for (;;) {
      const newline = stdoutBuffer.indexOf("\n");
      if (newline < 0) break;
      const line = stdoutBuffer.slice(0, newline).trim();
      stdoutBuffer = stdoutBuffer.slice(newline + 1);
      if (!line) continue;
      try {
        const message = JSON.parse(line) as Record<string, unknown>;
        const id = typeof message.id === "number" ? message.id : undefined;
        if (id !== undefined && waiters.has(id)) {
          const resolve = waiters.get(id)!;
          waiters.delete(id);
          resolve(message);
        }
      } catch {
        // Ignore non-JSON diagnostics.
      }
    }
  });
  child.stderr.on("data", (chunk: string) => {
    stderrText += chunk;
  });
  child.once("close", (code) => {
    exitState = { exited: true, code };
    for (const resolve of exitWaiters.splice(0)) resolve(exitState);
  });
  return {
    child,
    stderr: () => stderrText,
    request: (id, method, params) => new Promise<Record<string, unknown>>((resolve) => {
      waiters.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    }),
    waitForExit: (timeoutMs) => {
      if (exitState) return Promise.resolve(exitState);
      return new Promise<{ exited: boolean; code: number | null }>((resolve) => {
        let settled = false;
        exitWaiters.push((value) => {
          if (settled) return;
          settled = true;
          resolve(value);
        });
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          resolve({ exited: false, code: null });
        }, timeoutMs);
        timer.unref?.();
      });
    }
  };
}

async function initializeMcp(process: McpProcess): Promise<void> {
  const response = await process.request(1, "initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "v040-test", version: "1.0.0" }
  });
  expect(response.result).toBeDefined();
  process.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
}

describe("v0.4.0 MCP shutdown and process-tree cleanup", () => {
  it("exits within the bound and reaps ACP child and grandchild after stdin ends", async () => {
    await withIsolatedEnv({}, async (environment) => {
      const pidPath = join(environment.root, "mcp-child.pid");
      process.env.FAKE_PID_FILE = pidPath;
      process.env.FAKE_GRANDCHILD_PID_FILE = join(environment.root, "mcp-grandchild.pid");
      const cliPath = await writeFakeCli(environment.root, "mcp-cli", mcpFakeCli);
      process.env.WORKBUDDY_CLI_PATH = cliPath;
      const server = startMcpProcess();
      let cliPid: number | undefined;
      let grandchildPid: number | undefined;
      try {
        await initializeMcp(server);
        const startResponse = await server.request(2, "tools/call", {
          name: "workbuddy_session_start",
          arguments: { cwd: environment.root, prompt: "long running task", modelId: "model-default" }
        });
        const resultValue = startResponse.result;
        const contentValue = isRecord(resultValue) && Array.isArray(resultValue.content) ? resultValue.content : [];
        const firstContent: unknown = contentValue[0];
        const text = isRecord(firstContent) && typeof firstContent.text === "string" ? firstContent.text : "{}";
        const payload: unknown = JSON.parse(text);
        const taskId = isRecord(payload) && isRecord(payload.task) && typeof payload.task.taskId === "string" ? payload.task.taskId : undefined;
        expect(taskId).toBeTruthy();

        const childRecord = await waitFor(async () => parsePidRecord(await readFile(pidPath, "utf8").catch(() => "")), 3000);
        cliPid = childRecord.cli;
        grandchildPid = childRecord.grandchild;

        const exitPromise = server.waitForExit(5000);
        server.child.stdin.end();
        const exit = await exitPromise;

        expect(exit.exited).toBe(true);
        expect(await waitForProcessExit(cliPid, 2000)).toBe(true);
        expect(await waitForProcessExit(grandchildPid, 2000)).toBe(true);
      } finally {
        if (!cliPid) {
          const fallbackRecord = parsePidRecord(await readFile(pidPath, "utf8").catch(() => ""));
          cliPid = fallbackRecord?.cli;
          grandchildPid = fallbackRecord?.grandchild;
        }
        if (!(await server.waitForExit(1)).exited) killProcessTree(server.child.pid);
        if (cliPid) killProcessTree(cliPid);
        if (grandchildPid) killProcessTree(grandchildPid);
      }
    });
  }, 15_000);

  it("handles stdin end while a session_start request is in flight without leaving children", async () => {
    await withIsolatedEnv({}, async (environment) => {
      const pidPath = join(environment.root, "mcp-race.pid");
      process.env.FAKE_PID_FILE = pidPath;
      process.env.FAKE_GRANDCHILD_PID_FILE = join(environment.root, "mcp-race-grandchild.pid");
      const cliPath = await writeFakeCli(environment.root, "mcp-race-cli", mcpFakeCli);
      process.env.WORKBUDDY_CLI_PATH = cliPath;
      const server = startMcpProcess();
      let cliPid: number | undefined;
      let grandchildPid: number | undefined;
      try {
        await initializeMcp(server);
        server.child.stdin.write(`${JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "workbuddy_session_start",
            arguments: { cwd: environment.root, prompt: "interrupted task", modelId: "model-default" }
          }
        })}\n`);

        const exitPromise = server.waitForExit(5000);
        server.child.stdin.end();
        const exit = await exitPromise;

        expect(exit.exited).toBe(true);
        const record = parsePidRecord(await readFile(pidPath, "utf8").catch(() => ""));
        cliPid = record?.cli;
        grandchildPid = record?.grandchild;
        if (cliPid) expect(await waitForProcessExit(cliPid, 2000)).toBe(true);
        if (grandchildPid) expect(await waitForProcessExit(grandchildPid, 2000)).toBe(true);
      } finally {
        if (!(await server.waitForExit(1)).exited) killProcessTree(server.child.pid);
        if (cliPid) killProcessTree(cliPid);
        if (grandchildPid) killProcessTree(grandchildPid);
      }
    });
  }, 15_000);
});
