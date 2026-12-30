import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { codebuddyChildEnv } from "./acp-client.js";
import { saveStoredAuth } from "./auth-store.js";
import { login } from "./login.js";
import { runDoctor } from "./doctor.js";
import { runT3Doctor } from "./t3-doctor.js";
import { BridgeService } from "./service.js";
import { TaskRegistry } from "./task-registry.js";
import { isRecord } from "./utils.js";
import {
  combinedOutput,
  jwtExpiringIn,
  killProcessTree,
  makeJwt,
  readJsonFile,
  resultWithin,
  runViteNode,
  sleep,
  waitFor,
  waitForProcessExit,
  withIsolatedEnv,
  writeFakeCli
} from "./test-fixtures.js";

const fakeLoginCli = String.raw`import fs from "node:fs";
import readline from "node:readline";

const output = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const observedPath = process.env.FAKE_OBSERVED_ENV_FILE;
if (observedPath) {
  fs.writeFileSync(observedPath, JSON.stringify({
    token: process.env.CODEBUDDY_AUTH_TOKEN ?? null,
    apiKey: process.env.CODEBUDDY_API_KEY ?? null
  }));
}
const pidPath = process.env.FAKE_PID_FILE;
if (pidPath) fs.writeFileSync(pidPath, String(process.pid));
const hangAuth = process.env.FAKE_HANG_AUTH === "1";
const authUrl = process.env.FAKE_AUTH_URL;
const input = readline.createInterface({ input: process.stdin });
input.on("line", (line) => {
  const request = JSON.parse(line);
  if (request.method === "initialize") {
    output({ jsonrpc: "2.0", id: request.id, result: { protocolVersion: 1, authMethods: [{ id: "internal" }] } });
    return;
  }
  if (request.method === "authenticate") {
    if (authUrl) output({ jsonrpc: "2.0", method: "_codebuddy.ai/authUrl", params: { authUrl, provider: "external" } });
    if (hangAuth) return;
    setTimeout(() => output({ jsonrpc: "2.0", id: request.id, result: { _meta: { "codebuddy.ai/userinfo": { userName: "tester" } } } }), 20);
    return;
  }
  if (request.method === "_codebuddy.ai/getUserInfo") {
    const tokenPath = process.env.FAKE_TOKEN_FILE;
    const accessToken = tokenPath ? fs.readFileSync(tokenPath, "utf8").trim() : "missing-token";
    output({ jsonrpc: "2.0", id: request.id, result: { userInfo: { userName: "tester", accessToken } } });
  }
});
if (hangAuth) setInterval(() => {}, 1000);
`;

const fakeDoctorCli = String.raw`import readline from "node:readline";
if (process.argv.includes("--version")) {
  process.stdout.write("2.185.0-synthetic\n");
  process.exit(0);
}
const output = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const input = readline.createInterface({ input: process.stdin });
input.on("line", (line) => {
  const request = JSON.parse(line);
  if (request.method === "initialize") output({ jsonrpc: "2.0", id: request.id, result: { protocolVersion: 1 } });
  else if (request.method === "session/new") output({ jsonrpc: "2.0", id: request.id, result: { sessionId: "doctor-session", models: { availableModels: [{ modelId: "model-default", name: "Default" }] } } });
});
`;

const fallbackAuthCli = String.raw`import fs from "node:fs";
import readline from "node:readline";
const output = (value) => process.stdout.write(JSON.stringify(value) + "\n");
if (process.argv.includes("-p")) {
  const mode = process.env.FAKE_CLI_FAILURE_MODE;
  if (mode === "success-empty-401") {
    process.stderr.write("HTTP 401 Unauthorized\n");
    output({ result: "" });
  } else if (mode === "nonzero-empty-auth") {
    process.stderr.write("Authentication required. Please sign in with workbuddy-subagent login.\n");
    output({ result: "" });
    process.exitCode = 1;
  } else if (mode === "normal-report-401") {
    output({ result: "Handled the HTTP 401 retry and completed the report." });
  } else {
    process.exitCode = 2;
  }
} else {
  const observedPath = process.env.FAKE_OBSERVED_ENV_FILE;
  if (observedPath) {
    const tokenPresent = Object.prototype.hasOwnProperty.call(process.env, "CODEBUDDY_AUTH_TOKEN");
    fs.writeFileSync(observedPath, JSON.stringify({
      callId: process.env.FAKE_CALL_ID ?? null,
      tokenPresent,
      token: typeof process.env.CODEBUDDY_AUTH_TOKEN === "string" ? process.env.CODEBUDDY_AUTH_TOKEN : null
    }), "utf8");
  }
  const input = readline.createInterface({ input: process.stdin });
  input.on("line", (line) => {
    const request = JSON.parse(line);
    if (request.method === "initialize") output({ jsonrpc: "2.0", id: request.id, result: { protocolVersion: 1 } });
    else if (request.method === "session/new") output({ jsonrpc: "2.0", id: request.id, result: { sessionId: "fallback-auth-session" } });
    else if (request.method === "session/load") output({ jsonrpc: "2.0", id: request.id, result: {} });
    else if (request.method === "session/prompt") output({ jsonrpc: "2.0", id: request.id, result: { content: [{ type: "text", text: "ACP_OK" }] } });
  });
}
`;

const fakeTaskCli = String.raw`import fs from "node:fs";
import readline from "node:readline";
const observedPath = process.env.FAKE_OBSERVED_ENV_FILE;
if (observedPath) {
  const tokenPresent = Object.prototype.hasOwnProperty.call(process.env, "CODEBUDDY_AUTH_TOKEN");
  fs.writeFileSync(observedPath, JSON.stringify({
    callId: process.env.FAKE_CALL_ID ?? null,
    tokenPresent,
    token: typeof process.env.CODEBUDDY_AUTH_TOKEN === "string" ? process.env.CODEBUDDY_AUTH_TOKEN : null
  }), "utf8");
}
const output = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const input = readline.createInterface({ input: process.stdin });
input.on("line", (line) => {
  const request = JSON.parse(line);
  if (request.method === "initialize") output({ jsonrpc: "2.0", id: request.id, result: { protocolVersion: 1 } });
  else if (request.method === "session/new") output({ jsonrpc: "2.0", id: request.id, result: { sessionId: "auth-session" } });
  else if (request.method === "session/load") output({ jsonrpc: "2.0", id: request.id, result: {} });
  else if (request.method === "session/prompt") {
    if (process.env.FAKE_PROMPT_MODE === "ok") {
      output({ jsonrpc: "2.0", id: request.id, result: { content: [{ type: "text", text: "OK" }] } });
    } else {
      output({ jsonrpc: "2.0", id: request.id, error: { code: -32001, message: "HTTP 401 Unauthorized" } });
    }
  }
});
`;

interface LaunchObservation {
  callId: string;
  tokenPresent: boolean;
  token: string | null;
}

async function readLaunchObservation(path: string): Promise<LaunchObservation> {
  return await waitFor(async () => {
    try {
      const value: unknown = await readJsonFile(path);
      if (
        !isRecord(value) ||
        typeof value.callId !== "string" ||
        typeof value.tokenPresent !== "boolean" ||
        (value.token !== null && typeof value.token !== "string")
      ) {
        return undefined;
      }
      return { callId: value.callId, tokenPresent: value.tokenPresent, token: value.token };
    } catch {
      return undefined;
    }
  }, 3000);
}

describe("v0.4.0 login entrypoints without tokens", () => {
  it.each([
    ["src/cli.ts", "workbuddy-subagent"],
    ["src/t3-cli.ts", "workbuddy-t3"]
  ])("%s login strips inherited and stored tokens before starting the login child", async (entrypoint) => {
    const authUrl = "https://example.invalid/login?state=synthetic";
    const mountedToken = jwtExpiringIn(3600);
    await withIsolatedEnv(
      { CODEBUDDY_AUTH_TOKEN: "parent_decoy_token", CODEBUDDY_API_KEY: "parent_decoy_key", FAKE_AUTH_URL: authUrl },
      async (environment) => {
        const tokenPath = join(environment.root, "token.txt");
        const observedPath = join(environment.root, "observed.json");
        const pidPath = join(environment.root, "pid.txt");
        await writeFile(tokenPath, mountedToken, "utf8");
        await writeFile(
          environment.authPath,
          JSON.stringify({ version: 1, token: "stored_old_token", methodId: "internal", savedAt: "2020-01-01T00:00:00.000Z" }),
          "utf8"
        );
        process.env.FAKE_TOKEN_FILE = tokenPath;
        process.env.FAKE_OBSERVED_ENV_FILE = observedPath;
        process.env.FAKE_PID_FILE = pidPath;
        const cliPath = await writeFakeCli(environment.root, "login-cli", fakeLoginCli);

        const result = await runViteNode(entrypoint, {
          args: ["login", "--cli-path", cliPath],
          timeoutMs: 12_000
        });

        expect(result.timedOut).toBe(false);
        expect(result.code).toBe(0);
        expect(combinedOutput(result)).toContain(authUrl);
        const observed = await readJsonFile<{ token: string | null; apiKey: string | null }>(observedPath);
        expect(observed.token).toBeNull();
        expect(observed.apiKey).toBeNull();
        const saved = await readJsonFile<{ token: string }>(environment.authPath);
        expect(saved.token).toBe(mountedToken);
      }
    );
  });

  it.each([
    ["src/cli.ts", "workbuddy-subagent"],
    ["src/t3-cli.ts", "workbuddy-t3"]
  ])("%s login bounds a silent waitAuthSession and cleans up the login child", async (entrypoint) => {
    const authUrl = "https://example.invalid/login?state=wait";
    await withIsolatedEnv(
      {
        WORKBUDDY_LOGIN_TIMEOUT_MS: "500",
        FAKE_HANG_AUTH: "1",
        FAKE_AUTH_URL: authUrl
      },
      async (environment) => {
        const pidPath = join(environment.root, "hang-cli.pid");
        process.env.FAKE_PID_FILE = pidPath;
        const cliPath = await writeFakeCli(environment.root, "hang-login-cli", fakeLoginCli);
        let childPid: number | undefined;
        try {
          const result = await runViteNode(entrypoint, {
            args: ["login", "--cli-path", cliPath],
            timeoutMs: 3500
          });
          if (existsSync(pidPath)) childPid = Number((await readFile(pidPath, "utf8")).trim());
          expect(result.timedOut).toBe(false);
          expect(result.code).not.toBe(0);
          expect(combinedOutput(result)).toContain(authUrl);
          expect(combinedOutput(result)).toMatch(/timed?\s*out|timeout|超时/i);
          expect(childPid).toBeGreaterThan(0);
          expect(await waitForProcessExit(childPid!, 2000)).toBe(true);
        } finally {
          if (childPid) killProcessTree(childPid);
        }
      }
    );
  });
});

describe("v0.4.0 JWT validation before saving auth", () => {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const badPayloads: Array<[string, Record<string, unknown>]> = [
    ["expired exp", { iat: nowSeconds - 7200, exp: nowSeconds - 3600 }],
    ["iat in the future", { iat: nowSeconds + 3600, exp: nowSeconds + 7200 }],
    ["exp before iat", { iat: nowSeconds + 600, exp: nowSeconds + 300 }]
  ];

  it.each(badPayloads)("rejects a token with %s and keeps the previous auth file intact", async (_label, payload) => {
    await withIsolatedEnv({}, async (environment) => {
      const oldContent = `${JSON.stringify({
        version: 1,
        token: "previous_valid_token",
        methodId: "internal",
        savedAt: "2020-01-01T00:00:00.000Z"
      }, null, 2)}\n`;
      await writeFile(environment.authPath, oldContent, "utf8");
      const tokenPath = join(environment.root, "bad-token.txt");
      await writeFile(tokenPath, makeJwt(payload), "utf8");
      process.env.FAKE_TOKEN_FILE = tokenPath;
      const cliPath = await writeFakeCli(environment.root, "bad-login-cli", fakeLoginCli);

      const outcome = await resultWithin(login({ cliPath, productConfigPath: null, methodId: "internal" }), 4000);

      expect(outcome.status).toBe("rejected");
      expect(await readFile(environment.authPath, "utf8")).toBe(oldContent);
      const entries = await readdir(environment.root);
      expect(entries.filter((name) => name.startsWith("auth.json."))).toEqual([]);
    });
  });

  it("atomically replaces the auth file with a validated unexpired JWT", async () => {
    await withIsolatedEnv({}, async (environment) => {
      const token = jwtExpiringIn(3600);
      const tokenPath = join(environment.root, "good-token.txt");
      await writeFile(tokenPath, token, "utf8");
      await writeFile(
        environment.authPath,
        JSON.stringify({ version: 1, token: "old_token", methodId: "internal", savedAt: "2020-01-01T00:00:00.000Z" }),
        "utf8"
      );
      process.env.FAKE_TOKEN_FILE = tokenPath;
      const cliPath = await writeFakeCli(environment.root, "good-login-cli", fakeLoginCli);

      const result = await login({ cliPath, productConfigPath: null, methodId: "internal" });

      expect(result.saved).toBe(true);
      const saved = await readJsonFile<{ token: string }>(environment.authPath);
      expect(saved.token).toBe(token);
      const entries = await readdir(environment.root);
      expect(entries.filter((name) => name.startsWith("auth.json."))).toEqual([]);
    });
  });
});

describe("v0.4.0 runtime token snapshot handling", () => {
  it("does not inject an expired stored JWT into child environments", async () => {
    await withIsolatedEnv({ CODEBUDDY_AUTH_TOKEN: "parent_decoy_token" }, async (environment) => {
      const expired = makeJwt({ iat: Math.floor(Date.now() / 1000) - 7200, exp: Math.floor(Date.now() / 1000) - 3600 });
      await writeFile(
        environment.authPath,
        JSON.stringify({ version: 1, token: expired, methodId: "internal", savedAt: "2020-01-01T00:00:00.000Z" }),
        "utf8"
      );
      expect(codebuddyChildEnv(null).CODEBUDDY_AUTH_TOKEN).toBeUndefined();

      const valid = jwtExpiringIn(3600);
      await writeFile(
        environment.authPath,
        JSON.stringify({ version: 1, token: valid, methodId: "internal", savedAt: new Date().toISOString() }),
        "utf8"
      );
      expect(codebuddyChildEnv(null).CODEBUDDY_AUTH_TOKEN).toBe(valid);
    });
  });

  it("stops injecting a snapshot that expires while the bridge process is running", async () => {
    await withIsolatedEnv({}, async (environment) => {
      const nowSeconds = Math.floor(Date.now() / 1000);
      const token = makeJwt({ iat: nowSeconds - 60, exp: nowSeconds + 2 });
      await writeFile(
        environment.authPath,
        JSON.stringify({ version: 1, token, methodId: "internal", savedAt: new Date().toISOString() }),
        "utf8"
      );
      expect(codebuddyChildEnv(null).CODEBUDDY_AUTH_TOKEN).toBe(token);
      await sleep(2300);
      expect(codebuddyChildEnv(null).CODEBUDDY_AUTH_TOKEN).toBeUndefined();
    });
  });

  it("marks a runtime 401 as failed with re-login guidance instead of uncertain", async () => {
    await withIsolatedEnv({}, async (environment) => {
      const token = jwtExpiringIn(3600);
      await writeFile(
        environment.authPath,
        JSON.stringify({ version: 1, token, methodId: "internal", savedAt: new Date().toISOString() }),
        "utf8"
      );
      process.env.FAKE_PROMPT_MODE = "401";
      const cliPath = await writeFakeCli(environment.root, "unauthorized-cli", fakeTaskCli);
      const registry = new TaskRegistry(join(environment.root, "tasks.json"));
      const service = new BridgeService(registry, cliPath, null, [environment.projectsRoot]);

      const outcome = await resultWithin(
        service.start({ cwd: environment.root, prompt: "do work", modelId: "model-default", waitForCompletion: true }),
        4000
      );
      if (outcome.status === "rejected") {
        expect(outcome.error instanceof Error ? outcome.error.message : String(outcome.error)).toMatch(/login|登录/i);
      }
      const task = (await service.listTasks())[0];
      expect(task?.status).toBe("failed");
      expect(task?.lastError).toMatch(/401/);
      expect(task?.lastError).toMatch(/login|登录/i);
      const status = await service.statusSummary(task!.taskId);
      expect(status.reportAvailable).toBe(false);
    });
  });

  it("stops injecting the rejected token snapshot into subsequent ACP children", async () => {
    await withIsolatedEnv({}, async (environment) => {
      const token = jwtExpiringIn(3600);
      await writeFile(
        environment.authPath,
        JSON.stringify({ version: 1, token, methodId: "internal", savedAt: new Date().toISOString() }),
        "utf8"
      );
      const firstObservedPath = join(environment.root, "first-launch.observed.json");
      const secondObservedPath = join(environment.root, "second-launch.observed.json");
      const cliPath = await writeFakeCli(environment.root, "unauthorized-cli", fakeTaskCli);
      const registry = new TaskRegistry(join(environment.root, "tasks.json"));
      const service = new BridgeService(registry, cliPath, null, [environment.projectsRoot]);
      try {
        process.env.FAKE_PROMPT_MODE = "401";
        process.env.FAKE_OBSERVED_ENV_FILE = firstObservedPath;
        process.env.FAKE_CALL_ID = "first-launch";
        const firstOutcome = await resultWithin(
          service.start({ cwd: environment.root, prompt: "first", modelId: "model-default", waitForCompletion: true }),
          4000
        );
        expect(firstOutcome.status).toBe("rejected");
        if (firstOutcome.status === "rejected") {
          const message = firstOutcome.error instanceof Error ? firstOutcome.error.message : String(firstOutcome.error);
          expect(message).toMatch(/401/);
          expect(message).toMatch(/login|登录/i);
        }
        const firstTasks = await service.listTasks();
        expect(firstTasks).toHaveLength(1);
        const firstTask = firstTasks[0]!;
        expect(firstTask.status).toBe("failed");
        expect(firstTask.lastError).toMatch(/401/);
        expect(firstTask.lastError).toMatch(/login|登录/i);
        expect(await readLaunchObservation(firstObservedPath)).toEqual({
          callId: "first-launch",
          tokenPresent: true,
          token
        });

        process.env.FAKE_PROMPT_MODE = "ok";
        process.env.FAKE_OBSERVED_ENV_FILE = secondObservedPath;
        process.env.FAKE_CALL_ID = "second-launch";
        const secondOutcome = await resultWithin(
          service.start({ cwd: environment.root, prompt: "second", modelId: "model-default", waitForCompletion: true }),
          4000
        );
        expect(secondOutcome.status).toBe("fulfilled");
        if (secondOutcome.status === "fulfilled") {
          expect(secondOutcome.value.task.taskId).not.toBe(firstTask.taskId);
          expect(secondOutcome.value.text).toBe("OK");
          expect(await readLaunchObservation(secondObservedPath)).toEqual({
            callId: "second-launch",
            tokenPresent: false,
            token: null
          });
        }
      } finally {
        for (const task of await service.listTasks()) {
          await service.close(task.taskId).catch(() => undefined);
        }
      }
    });
  });
});

describe("v0.4.0 CLI fallback authentication snapshot handling", () => {
  it.each([
    ["successful exit with empty body and 401", "success-empty-401"],
    ["non-zero exit with empty body and auth refusal", "nonzero-empty-auth"]
  ])("invalidates the rejected token snapshot after %s and accepts a new snapshot", async (_label, mode) => {
    await withIsolatedEnv({}, async (environment) => {
      const originalToken = jwtExpiringIn(3600);
      await saveStoredAuth({ token: originalToken, methodId: "internal" });
      process.env.FAKE_CLI_FAILURE_MODE = mode;
      const cliPath = await writeFakeCli(environment.root, "fallback-auth-cli", fallbackAuthCli);
      const registry = new TaskRegistry(join(environment.root, "tasks.json"));
      const service = new BridgeService(registry, cliPath, null, [environment.projectsRoot]);
      try {
        const failure = await resultWithin(
          service.start({ cwd: environment.root, prompt: "run once", modelId: "model-default", backend: "cli", waitForCompletion: true }),
          4000
        );
        expect(failure.status).toBe("rejected");
        const tasksAfterFailure = await service.listTasks();
        expect(tasksAfterFailure).toHaveLength(1);
        const failedTask = tasksAfterFailure[0]!;
        expect(failedTask.backend).toBe("cli");
        expect(failedTask.status).toBe("failed");
        expect(failedTask.lastError).toMatch(/authentication required|401/i);
        expect(failedTask.lastError).toMatch(/login|登录/i);
        expect(service.hasReport(failedTask.taskId)).toBe(false);

        const afterFailurePath = join(environment.root, "after-cli-failure.observed.json");
        process.env.FAKE_OBSERVED_ENV_FILE = afterFailurePath;
        process.env.FAKE_CALL_ID = "after-cli-failure";
        const afterFailure = await service.start({
          cwd: environment.root,
          prompt: "check token after failure",
          modelId: "model-default",
          backend: "acp",
          waitForCompletion: true
        });
        expect(afterFailure.text).toBe("ACP_OK");
        expect(await readLaunchObservation(afterFailurePath)).toEqual({
          callId: "after-cli-failure",
          tokenPresent: false,
          token: null
        });

        const replacementToken = jwtExpiringIn(3600);
        await saveStoredAuth({ token: replacementToken, methodId: "internal" });
        const afterReloginPath = join(environment.root, "after-relogin.observed.json");
        process.env.FAKE_OBSERVED_ENV_FILE = afterReloginPath;
        process.env.FAKE_CALL_ID = "after-relogin";
        const afterRelogin = await service.start({
          cwd: environment.root,
          prompt: "check replacement token",
          modelId: "model-default",
          backend: "acp",
          waitForCompletion: true
        });
        expect(afterRelogin.text).toBe("ACP_OK");
        expect(await readLaunchObservation(afterReloginPath)).toEqual({
          callId: "after-relogin",
          tokenPresent: true,
          token: replacementToken
        });
      } finally {
        for (const task of await service.listTasks()) {
          await service.close(task.taskId).catch(() => undefined);
        }
        await service.shutdown().catch(() => undefined);
      }
    });
  });

  it("keeps a normal CLI report mentioning 401 and does not invalidate the snapshot", async () => {
    await withIsolatedEnv({}, async (environment) => {
      const token = jwtExpiringIn(3600);
      await saveStoredAuth({ token, methodId: "internal" });
      process.env.FAKE_CLI_FAILURE_MODE = "normal-report-401";
      const cliPath = await writeFakeCli(environment.root, "normal-report-cli", fallbackAuthCli);
      const registry = new TaskRegistry(join(environment.root, "tasks.json"));
      const service = new BridgeService(registry, cliPath, null, [environment.projectsRoot]);
      try {
        const normal = await service.start({
          cwd: environment.root,
          prompt: "normal report",
          modelId: "model-default",
          backend: "cli",
          waitForCompletion: true
        });
        expect(normal.task.status).toBe("awaiting_review");
        expect(normal.text).toContain("401");
        expect(service.hasReport(normal.task.taskId)).toBe(true);

        const observedPath = join(environment.root, "after-normal-report.observed.json");
        process.env.FAKE_OBSERVED_ENV_FILE = observedPath;
        process.env.FAKE_CALL_ID = "after-normal-report";
        const afterNormal = await service.start({
          cwd: environment.root,
          prompt: "check token after normal report",
          modelId: "model-default",
          backend: "acp",
          waitForCompletion: true
        });
        expect(afterNormal.text).toBe("ACP_OK");
        expect(await readLaunchObservation(observedPath)).toEqual({
          callId: "after-normal-report",
          tokenPresent: true,
          token
        });
      } finally {
        for (const task of await service.listTasks()) {
          await service.close(task.taskId).catch(() => undefined);
        }
        await service.shutdown().catch(() => undefined);
      }
    });
  });
});

describe("v0.4.0 doctor auth states", () => {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const cases: Array<[string, string | null, string]> = [
    ["missing", null, "missing"],
    ["expired", makeJwt({ iat: nowSeconds - 7200, exp: nowSeconds - 3600 }), "expired"],
    ["unknown", "opaque_non_jwt_token", "unknown"],
    ["locally unexpired", jwtExpiringIn(3600), "valid"]
  ];

  it.each(cases)("workbuddy-subagent doctor and t3 doctor report %s auth", async (_label, token, expectedStatus) => {
    await withIsolatedEnv({}, async (environment) => {
      if (token !== null) {
        await writeFile(
          environment.authPath,
          JSON.stringify({ version: 1, token, methodId: "internal", savedAt: new Date().toISOString() }),
          "utf8"
        );
      }
      const cliPath = await writeFakeCli(environment.root, "doctor-cli", fakeDoctorCli);
      process.env.WORKBUDDY_CLI_PATH = cliPath;
      await mkdir(join(environment.t3Home, "userdata"), { recursive: true });
      await writeFile(join(environment.t3Home, "userdata", "settings.json"), JSON.stringify({ providerInstances: {} }), "utf8");

      const doctor = await runDoctor(cliPath);
      const auth: Record<string, unknown> = isRecord(doctor.auth) ? doctor.auth : {};
      expect(auth.status).toBe(expectedStatus);
      if (expectedStatus === "valid") {
        expect(auth.ok).toBe(true);
      }
      if (expectedStatus === "missing") {
        expect(auth.ok).toBe(false);
      }
      const doctorAdvice = ["error", "hint", "suggestion", "advice", "guidance", "remedy", "message"]
        .map((key) => auth[key])
        .filter((value) => typeof value === "string")
        .join(" ");
      if (expectedStatus === "expired") {
        expect(auth.ok).toBe(false);
        const expectedExpiry = new Date((nowSeconds - 3600) * 1000).toISOString();
        const reportedExpiry = typeof auth.expiresAt === "string" ? auth.expiresAt : undefined;
        expect(reportedExpiry).toBeDefined();
        if (reportedExpiry) expect(Math.abs(Date.parse(reportedExpiry) - Date.parse(expectedExpiry))).toBeLessThan(2000);
        expect(doctorAdvice).toMatch(/login|登录/i);
      }

      const t3Report = await runT3Doctor({ t3Home: environment.t3Home });
      const t3Auth: Record<string, unknown> = isRecord(t3Report.auth) ? t3Report.auth : {};
      expect(t3Auth.status).toBe(expectedStatus);
      if (expectedStatus === "valid") expect(t3Auth.ok).toBe(true);
      const t3Advice = ["error", "hint", "suggestion", "advice", "guidance", "remedy", "message"]
        .map((key) => t3Auth[key])
        .filter((value) => typeof value === "string")
        .join(" ");
      if (expectedStatus === "expired") {
        expect(t3Auth.ok).toBe(false);
        const reportedExpiry = typeof t3Auth.expiresAt === "string" ? t3Auth.expiresAt : undefined;
        expect(reportedExpiry).toBeDefined();
        if (reportedExpiry) expect(Math.abs(Date.parse(reportedExpiry) - (nowSeconds - 3600) * 1000)).toBeLessThan(2000);
        expect(t3Advice).toMatch(/login|登录/i);
      }
    });
  });
});
