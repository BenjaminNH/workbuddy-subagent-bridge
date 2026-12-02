import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readStoredAuthToken } from "./auth-store.js";
import { login } from "./login.js";

const fakeCli = String.raw`import readline from "node:readline";
const output = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const input = readline.createInterface({ input: process.stdin });
input.on("line", (line) => {
  const request = JSON.parse(line);
  if (request.method === "initialize") output({ jsonrpc: "2.0", id: request.id, result: { protocolVersion: 1, authMethods: [] } });
  else if (request.method === "authenticate") {
    output({ jsonrpc: "2.0", method: "_codebuddy.ai/authUrl", params: { authUrl: "https://example.invalid/login?state=test", provider: "external" } });
    output({ jsonrpc: "2.0", id: request.id, result: { _meta: { "codebuddy.ai/userinfo": { userName: "tester" } } } });
  } else if (request.method === "_codebuddy.ai/getUserInfo") {
    output({ jsonrpc: "2.0", id: request.id, result: { userInfo: { userName: "tester", accessToken: "tok_test" } } });
  }
});`;

describe("login", () => {
  it("runs the ACP authenticate flow and forwards the auth URL", async () => {
    const directory = await mkdtemp(join(tmpdir(), "workbuddy-login-"));
    const cliPath = join(directory, "fake-cli.mjs");
    await writeFile(cliPath, fakeCli, "utf8");
    const urls: string[] = [];
    process.env.WORKBUDDY_SUBAGENT_AUTH_PATH = join(directory, "auth.json");
    try {
      const result = await login({ cliPath, productConfigPath: null, methodId: "internal", onAuthUrl: (url) => urls.push(url) });
      expect(urls).toEqual(["https://example.invalid/login?state=test"]);
      expect(result).toMatchObject({ methodId: "internal", saved: true, user: { userName: "tester" } });
      expect(result.user).not.toHaveProperty("accessToken");
      expect(readStoredAuthToken()).toBe("tok_test");
    } finally {
      delete process.env.WORKBUDDY_SUBAGENT_AUTH_PATH;
      await rm(directory, { recursive: true, force: true });
    }
  });
});
