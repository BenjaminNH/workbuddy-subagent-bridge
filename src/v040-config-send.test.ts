import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BridgeService, readServiceDefaultsFromEnv } from "./service.js";
import { TaskRegistry } from "./task-registry.js";
import {
  resultWithin,
  withIsolatedEnv,
  writeFakeCli
} from "./test-fixtures.js";

const configCli = String.raw`import readline from "node:readline";
if (process.argv.includes("-p")) {
  process.stdout.write(JSON.stringify({ result: "CLI_CONFIG_FALLBACK" }) + "\n");
  process.exit(0);
}
const output = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const modelArgIndex = process.argv.indexOf("--model");
const launchedModel = modelArgIndex >= 0 ? process.argv[modelArgIndex + 1] : "none";
const parseErrors = (raw) => {
  try {
    const value = JSON.parse(raw || "{}");
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
};
let loaded = false;
let effort = "unset";
let contextWindow = "unset";
const input = readline.createInterface({ input: process.stdin });
input.on("line", (line) => {
  const request = JSON.parse(line);
  if (request.method === "initialize") {
    output({ jsonrpc: "2.0", id: request.id, result: { protocolVersion: 1 } });
    return;
  }
  if (request.method === "session/new") {
    output({ jsonrpc: "2.0", id: request.id, result: { sessionId: "config-session" } });
    return;
  }
  if (request.method === "session/load") {
    loaded = true;
    output({ jsonrpc: "2.0", id: request.id, result: {} });
    return;
  }
  if (request.method === "session/set_config_option") {
    const errors = parseErrors(loaded ? process.env.FAKE_CONFIG_ERRORS_ON_LOAD : process.env.FAKE_CONFIG_ERRORS);
    const failure = errors[request.params.configId];
    if (failure) {
      output({ jsonrpc: "2.0", id: request.id, error: { code: failure.code ?? -32602, message: failure.message } });
      return;
    }
    if (request.params.configId === "thought_level") effort = request.params.value;
    if (request.params.configId === "context_window") contextWindow = request.params.value;
    output({ jsonrpc: "2.0", id: request.id, result: { configOptions: [{ id: request.params.configId, currentValue: request.params.value }] } });
    return;
  }
  if (request.method === "session/prompt") {
    output({ jsonrpc: "2.0", id: request.id, result: { content: [{ type: "text", text: launchedModel + "|" + effort + "|" + contextWindow }] } });
  }
});
`;

async function fixture(environment: { root: string; projectsRoot: string }, errors = "{}", loadErrors = "{}") {
  process.env.FAKE_CONFIG_ERRORS = errors;
  process.env.FAKE_CONFIG_ERRORS_ON_LOAD = loadErrors;
  const cliPath = await writeFakeCli(environment.root, "config-cli", configCli);
  const registry = new TaskRegistry(join(environment.root, "tasks.json"));
  const service = new BridgeService(registry, cliPath, null, [environment.projectsRoot], readServiceDefaultsFromEnv(process.env));
  return { service, cliPath, registry };
}

describe("v0.4.0 session_send config failure propagation", () => {
  it.each([
    {
      label: "reasoningEffort",
      start: { reasoningEffort: "high" },
      configId: "thought_level",
      message: "Unsupported config option: thought_level"
    },
    {
      label: "contextWindow",
      start: { contextWindow: 300000 },
      configId: "context_window",
      message: "Unsupported config option: context_window"
    }
  ])("propagates explicit $label rejection when session_send reloads the session", async ({ start, configId, message }) => {
    await withIsolatedEnv({}, async (environment) => {
      const loadErrors = JSON.stringify({ [configId]: { code: -32602, message } });
      const { service } = await fixture(environment, "{}", loadErrors);
      let taskId: string | undefined;
      try {
        const started = await service.start({
          cwd: environment.root,
          prompt: "first",
          modelId: "model-default",
          ...start,
          waitForCompletion: true
        });
        taskId = started.task.taskId;
        await service.close(taskId);

        const outcome = await resultWithin(service.send({ taskId, message: "follow up" }), 4000);

        expect(outcome.status).toBe("rejected");
        if (outcome.status === "rejected") {
          expect(outcome.error instanceof Error ? outcome.error.message : String(outcome.error)).toContain(message);
        }
      } finally {
        if (taskId) await service.close(taskId).catch(() => undefined);
      }
    });
  });

  it("clears an environment-default thought_level from the task record when start rejects it as unsupported", async () => {
    await withIsolatedEnv({ WORKBUDDY_DEFAULT_REASONING_EFFORT: "max" }, async (environment) => {
      const errors = JSON.stringify({ thought_level: { code: -32602, message: "Invalid thought_level value" } });
      const { service } = await fixture(environment, errors);
      try {
        const started = await service.start({
          cwd: environment.root,
          prompt: "run",
          modelId: "model-default",
          waitForCompletion: true
        });

        expect(started.text).toBe("model-default|unset|unset");
        expect(started.task.reasoningEffort).toBeUndefined();
        expect((await service.status(started.task.taskId)).reasoningEffort).toBeUndefined();
        await service.close(started.task.taskId);
      } finally {
        await service.close((await service.listTasks())[0]?.taskId ?? "").catch(() => undefined);
      }
    });
  });

  it("still skips an environment-default thought_level confirmed unsupported on session reload", async () => {
    await withIsolatedEnv({ WORKBUDDY_DEFAULT_REASONING_EFFORT: "max" }, async (environment) => {
      const loadErrors = JSON.stringify({ thought_level: { code: -32602, message: "Invalid thought_level value" } });
      const { service } = await fixture(environment, "{}", loadErrors);
      try {
        const started = await service.start({
          cwd: environment.root,
          prompt: "first",
          modelId: "model-default",
          waitForCompletion: true
        });
        expect(started.text).toBe("model-default|max|unset");
        await service.close(started.task.taskId);

        const resumed = await service.send({ taskId: started.task.taskId, message: "follow up" });

        expect(resumed.text).toBe("model-default|unset|unset");
        await service.close(started.task.taskId);
      } finally {
        await service.close((await service.listTasks())[0]?.taskId ?? "").catch(() => undefined);
      }
    });
  });

  it.each([
    { label: "thought_level", configId: "thought_level", envKey: "WORKBUDDY_DEFAULT_REASONING_EFFORT", value: "high" },
    { label: "context_window", configId: "context_window", envKey: "WORKBUDDY_DEFAULT_CONTEXT_WINDOW", value: "1000000" }
  ])("does not swallow network/protocol failures for environment-default $label", async ({ configId, envKey, value }) => {
    await withIsolatedEnv({ [envKey]: value }, async (environment) => {
      const errors = JSON.stringify({ [configId]: { code: -32000, message: "socket hang up while setting config" } });
      const { service } = await fixture(environment, errors);
      try {
        const outcome = await resultWithin(
          service.start({ cwd: environment.root, prompt: "run", modelId: "model-default", backend: "acp", waitForCompletion: true }),
          4000
        );

        expect(outcome.status).toBe("rejected");
        if (outcome.status === "rejected") {
          expect(outcome.error instanceof Error ? outcome.error.message : String(outcome.error)).toMatch(/socket hang up/i);
        }
        const task = (await service.listTasks())[0]!;
        expect(task.status).toBe("failed");
        expect(task.lastError).toMatch(/socket hang up/i);
      } finally {
        await service.close((await service.listTasks())[0]?.taskId ?? "").catch(() => undefined);
      }
    });
  });
});

describe("PR #2 regression: default model, reasoningEffort and contextWindow config", () => {
  it("applies env defaults on start and reload and lets explicit values override them", async () => {
    await withIsolatedEnv(
      {
        WORKBUDDY_DEFAULT_MODEL: "env-model",
        WORKBUDDY_DEFAULT_REASONING_EFFORT: "max",
        WORKBUDDY_DEFAULT_CONTEXT_WINDOW: "1000000"
      },
      async (environment) => {
        const { service } = await fixture(environment);
        try {
          const fromDefaults = await service.start({ cwd: environment.root, prompt: "defaults", waitForCompletion: true });
          expect(fromDefaults.text).toBe("env-model|max|1000000");
          expect(fromDefaults.task.modelId).toBe("env-model");
          expect(fromDefaults.task.reasoningEffort).toBe("max");
          expect(fromDefaults.task.contextWindow).toBe(1_000_000);
          await service.close(fromDefaults.task.taskId);

          const resumed = await service.send({ taskId: fromDefaults.task.taskId, message: "again" });
          expect(resumed.text).toBe("env-model|max|1000000");
          expect(resumed.task.status).toBe("awaiting_review");
          await service.close(fromDefaults.task.taskId);

          const explicit = await service.start({
            cwd: environment.root,
            prompt: "explicit",
            modelId: "explicit-model",
            reasoningEffort: "low",
            contextWindow: 300000,
            waitForCompletion: true
          });
          expect(explicit.text).toBe("explicit-model|low|300000");
          expect(explicit.task).toMatchObject({
            modelId: "explicit-model",
            reasoningEffort: "low",
            contextWindow: 300000
          });
          await service.close(explicit.task.taskId);
        } finally {
          for (const task of await service.listTasks()) await service.close(task.taskId).catch(() => undefined);
        }
      }
    );
  });

  it("clears an environment-default contextWindow confirmed unsupported on start", async () => {
    await withIsolatedEnv({ WORKBUDDY_DEFAULT_CONTEXT_WINDOW: "1000000" }, async (environment) => {
      const errors = JSON.stringify({ context_window: { code: -32602, message: "Invalid context_window value" } });
      const { service } = await fixture(environment, errors);
      try {
        const started = await service.start({ cwd: environment.root, prompt: "run", modelId: "model-default", waitForCompletion: true });
        expect(started.text).toBe("model-default|unset|unset");
        expect(started.task.contextWindow).toBeUndefined();
        await service.close(started.task.taskId);
      } finally {
        for (const task of await service.listTasks()) await service.close(task.taskId).catch(() => undefined);
      }
    });
  });

  it("propagates explicit config rejection on start", async () => {
    await withIsolatedEnv({}, async (environment) => {
      const errors = JSON.stringify({ thought_level: { code: -32602, message: "Invalid thought_level value" } });
      const { service } = await fixture(environment, errors);
      try {
        const outcome = await resultWithin(
          service.start({
            cwd: environment.root,
            prompt: "run",
            modelId: "model-default",
            backend: "acp",
            reasoningEffort: "high",
            waitForCompletion: true
          }),
          4000
        );
        expect(outcome.status).toBe("rejected");
        const task = (await service.listTasks())[0]!;
        expect(task.status).toBe("failed");
        expect(task.lastError).toMatch(/Invalid thought_level value/i);
      } finally {
        for (const task of await service.listTasks()) await service.close(task.taskId).catch(() => undefined);
      }
    });
  });
});

describe("v0.4.0 environment-default config error classification", () => {
  const propagationCases = [
    { label: "protocol error with -32602", configId: "thought_level", env: { WORKBUDDY_DEFAULT_REASONING_EFFORT: "high" }, code: -32602, message: "protocol error" },
    { label: "generic invalid params with -32602", configId: "thought_level", env: { WORKBUDDY_DEFAULT_REASONING_EFFORT: "high" }, code: -32602, message: "Invalid params" },
    { label: "service not available with -32602", configId: "thought_level", env: { WORKBUDDY_DEFAULT_REASONING_EFFORT: "high" }, code: -32602, message: "service not available" },
    { label: "service not available without -32602", configId: "thought_level", env: { WORKBUDDY_DEFAULT_REASONING_EFFORT: "high" }, code: -32000, message: "service not available" },
    { label: "protocol error for contextWindow", configId: "context_window", env: { WORKBUDDY_DEFAULT_CONTEXT_WINDOW: "1000000" }, code: -32602, message: "protocol error" }
  ];

  it.each(propagationCases)("propagates $label", async ({ configId, env, code, message }) => {
    await withIsolatedEnv(env, async (environment) => {
      const errors = JSON.stringify({ [configId]: { code, message } });
      const { service } = await fixture(environment, errors);
      try {
        const outcome = await resultWithin(
          service.start({ cwd: environment.root, prompt: "run", modelId: "model-default", backend: "acp", waitForCompletion: true }),
          4000
        );
        expect(outcome.status).toBe("rejected");
        if (outcome.status === "rejected") {
          const reported = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
          expect(reported.toLowerCase()).toContain(message.toLowerCase());
        }
        const task = (await service.listTasks())[0]!;
        expect(task.status).toBe("failed");
        expect((task.lastError ?? "").toLowerCase()).toContain(message.toLowerCase());
      } finally {
        for (const task of await service.listTasks()) await service.close(task.taskId).catch(() => undefined);
      }
    });
  });

  it("skips an environment-default config only for a confirmed unsupported option", async () => {
    await withIsolatedEnv({ WORKBUDDY_DEFAULT_REASONING_EFFORT: "high" }, async (environment) => {
      const errors = JSON.stringify({ thought_level: { code: -32602, message: "Unsupported config option: thought_level" } });
      const { service } = await fixture(environment, errors);
      try {
        const started = await service.start({ cwd: environment.root, prompt: "run", modelId: "model-default", backend: "acp", waitForCompletion: true });
        expect(started.text).toBe("model-default|unset|unset");
        expect(started.task.reasoningEffort).toBeUndefined();
      } finally {
        for (const task of await service.listTasks()) await service.close(task.taskId).catch(() => undefined);
      }
    });
  });
});
