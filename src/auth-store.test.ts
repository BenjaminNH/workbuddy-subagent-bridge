import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { authStorePath } from "./auth-store.js";

describe("authStorePath", () => {
  it("honors the explicit auth path override", () => {
    expect(authStorePath({ WORKBUDDY_SUBAGENT_AUTH_PATH: "C:\\custom\\auth.json" })).toBe(resolve("C:\\custom\\auth.json"));
  });

  it("falls back to the user data directory when T3 filters LOCALAPPDATA", () => {
    const base = process.platform === "win32"
      ? join(homedir(), "AppData", "Local")
      : process.platform === "darwin"
        ? join(homedir(), "Library", "Application Support")
        : join(homedir(), ".local", "share");
    expect(authStorePath({})).toBe(resolve(base, "workbuddy-subagent-bridge", "auth.json"));
  });
});
