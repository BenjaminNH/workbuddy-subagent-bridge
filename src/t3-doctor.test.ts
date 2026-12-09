import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { runT3Doctor } from "./t3-doctor.js";
import { bridgePackageVersion } from "./t3-install.js";

interface EnvSnapshot {
  WORKBUDDY_CLI_PATH?: string;
  WORKBUDDY_SUBAGENT_AUTH_PATH?: string;
}

function snapshotEnv(): EnvSnapshot {
  return {
    WORKBUDDY_CLI_PATH: process.env.WORKBUDDY_CLI_PATH,
    WORKBUDDY_SUBAGENT_AUTH_PATH: process.env.WORKBUDDY_SUBAGENT_AUTH_PATH
  };
}

function restoreEnv(snapshot: EnvSnapshot): void {
  if (snapshot.WORKBUDDY_CLI_PATH === undefined) delete process.env.WORKBUDDY_CLI_PATH;
  else process.env.WORKBUDDY_CLI_PATH = snapshot.WORKBUDDY_CLI_PATH;
  if (snapshot.WORKBUDDY_SUBAGENT_AUTH_PATH === undefined) delete process.env.WORKBUDDY_SUBAGENT_AUTH_PATH;
  else process.env.WORKBUDDY_SUBAGENT_AUTH_PATH = snapshot.WORKBUDDY_SUBAGENT_AUTH_PATH;
}

async function writeAuth(path: string): Promise<void> {
  await writeFile(path, JSON.stringify({
    version: 1,
    token: "tok_test",
    methodId: "internal",
    savedAt: new Date().toISOString()
  }), "utf8");
}

async function writeWrapper(providerDir: string): Promise<string> {
  const dist = join(providerDir, "dist");
  await mkdir(dist, { recursive: true });
  const wrapper = join(dist, "acp-provider.js");
  await writeFile(wrapper, "// wrapper\n", "utf8");
  return wrapper;
}

async function writeSettings(t3Home: string, wrapperPath: string): Promise<void> {
  await mkdir(join(t3Home, "userdata"), { recursive: true });
  await writeFile(join(t3Home, "userdata", "settings.json"), JSON.stringify({
    providerInstances: {
      workbuddy: {
        driver: "acpRegistry",
        displayName: "WorkBuddy",
        enabled: true,
        config: { source: "local", commandPath: process.execPath, commandArgs: [wrapperPath] }
      }
    }
  }), "utf8");
}

async function writeProviderConfig(providerDir: string, cliPath: string, authPath: string, workbuddyHome?: string, bridgeVersion = bridgePackageVersion()): Promise<void> {
  await writeFile(join(providerDir, "provider-config.json"), JSON.stringify({
    version: workbuddyHome ? 2 : 1,
    cliPath,
    ...(workbuddyHome ? { workbuddyHome } : {}),
    bridgeVersion,
    authPath,
    workbuddyDataDir: join(providerDir, "data"),
    homeDir: providerDir,
    localAppData: join(providerDir, "local"),
    appData: join(providerDir, "roaming")
  }), "utf8");
}

describe("T3 doctor", () => {
  it("reports the provider config cliPath as unhealthy even when the environment is valid", async () => {
    const root = await mkdtemp(join(tmpdir(), "workbuddy-t3-doctor-"));
    const snapshot = snapshotEnv();
    try {
      const t3Home = join(root, "t3");
      const providerDir = join(root, "provider");
      const wrapperPath = await writeWrapper(providerDir);
      await writeSettings(t3Home, wrapperPath);
      const validCli = join(root, "codebuddy");
      const validAuth = join(root, "auth.json");
      await writeFile(validCli, "// fake cli\n", "utf8");
      await writeAuth(validAuth);
      const configuredCli = join(root, "moved", "codebuddy");
      await writeProviderConfig(providerDir, configuredCli, validAuth);
      process.env.WORKBUDDY_CLI_PATH = validCli;
      process.env.WORKBUDDY_SUBAGENT_AUTH_PATH = validAuth;

      const report = await runT3Doctor({ t3Home });
      expect(report.provider.configStatus).toBe("loaded");
      expect(report.workbuddy.source).toBe("provider-config");
      expect(report.workbuddy.cliPath).toBe(configuredCli);
      expect(report.workbuddy.ok).toBe(false);
      expect(report.auth.ok).toBe(true);
      expect(report.ok).toBe(false);
    } finally {
      restoreEnv(snapshot);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("resolves a versioned CLI from a stale provider config", async () => {
    const root = await mkdtemp(join(tmpdir(), "workbuddy-t3-doctor-"));
    const snapshot = snapshotEnv();
    try {
      const t3Home = join(root, "t3");
      const providerDir = join(root, "provider");
      const installRoot = join(root, "WorkBuddy");
      const versionedCli = join(installRoot, "versions", "5.12.3", "resources", "app.asar.unpacked", "cli", "bin", "codebuddy");
      const wrapperPath = await writeWrapper(providerDir);
      await writeSettings(t3Home, wrapperPath);
      await mkdir(dirname(versionedCli), { recursive: true });
      await writeFile(versionedCli, "// fake cli\n", "utf8");
      const validAuth = join(root, "auth.json");
      await writeAuth(validAuth);
      const staleCli = join(installRoot, "resources", "app.asar.unpacked", "cli", "bin", "codebuddy");
      await writeProviderConfig(providerDir, staleCli, validAuth, installRoot);
      delete process.env.WORKBUDDY_CLI_PATH;
      process.env.WORKBUDDY_SUBAGENT_AUTH_PATH = validAuth;

      const report = await runT3Doctor({ t3Home });

      expect(report.workbuddy.ok).toBe(true);
      expect(report.workbuddy.cliPath).toBe(versionedCli);
      expect(report.workbuddy.configuredCliPath).toBe(staleCli);
      expect(report.workbuddy.source).toBe("provider-config");
      expect(report.workbuddy.version).toBe("5.12.3");
      expect(report.ok).toBe(true);
    } finally {
      restoreEnv(snapshot);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects a provider config from an older bridge package", async () => {
    const root = await mkdtemp(join(tmpdir(), "workbuddy-t3-doctor-"));
    const snapshot = snapshotEnv();
    try {
      const t3Home = join(root, "t3");
      const providerDir = join(root, "provider");
      const wrapperPath = await writeWrapper(providerDir);
      await writeSettings(t3Home, wrapperPath);
      const validCli = join(root, "codebuddy");
      const validAuth = join(root, "auth.json");
      await writeFile(validCli, "// fake cli\n", "utf8");
      await writeAuth(validAuth);
      await writeProviderConfig(providerDir, validCli, validAuth, undefined, "0.0.0");
      process.env.WORKBUDDY_CLI_PATH = validCli;
      process.env.WORKBUDDY_SUBAGENT_AUTH_PATH = validAuth;

      const report = await runT3Doctor({ t3Home });

      expect(report.provider.ok).toBe(false);
      expect(report.provider.bridgeVersion).toBe("0.0.0");
      expect(report.provider.bridgeVersionOk).toBe(false);
      expect(report.provider.error).toContain("workbuddy-t3 install");
      expect(report.ok).toBe(false);
    } finally {
      restoreEnv(snapshot);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reads the token from the provider config authPath", async () => {
    const root = await mkdtemp(join(tmpdir(), "workbuddy-t3-doctor-"));
    const snapshot = snapshotEnv();
    try {
      const t3Home = join(root, "t3");
      const providerDir = join(root, "provider");
      const wrapperPath = await writeWrapper(providerDir);
      await writeSettings(t3Home, wrapperPath);
      const validCli = join(root, "codebuddy");
      const environmentAuth = join(root, "environment-auth.json");
      await writeFile(validCli, "// fake cli\n", "utf8");
      await writeAuth(environmentAuth);
      await writeProviderConfig(providerDir, validCli, join(root, "missing-auth.json"));
      process.env.WORKBUDDY_CLI_PATH = join(root, "missing-cli");
      process.env.WORKBUDDY_SUBAGENT_AUTH_PATH = environmentAuth;

      const report = await runT3Doctor({ t3Home });
      expect(report.auth.source).toBe("provider-config");
      expect(report.auth.ok).toBe(false);
      expect(report.workbuddy.ok).toBe(true);
      expect(report.provider.ok).toBe(true);
      expect(report.ok).toBe(false);
    } finally {
      restoreEnv(snapshot);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("falls back to the environment and marks a missing provider config", async () => {
    const root = await mkdtemp(join(tmpdir(), "workbuddy-t3-doctor-"));
    const snapshot = snapshotEnv();
    try {
      const t3Home = join(root, "t3");
      const providerDir = join(root, "provider");
      const wrapperPath = await writeWrapper(providerDir);
      await writeSettings(t3Home, wrapperPath);
      const validCli = join(root, "codebuddy");
      const validAuth = join(root, "auth.json");
      await writeFile(validCli, "// fake cli\n", "utf8");
      await writeAuth(validAuth);
      process.env.WORKBUDDY_CLI_PATH = validCli;
      process.env.WORKBUDDY_SUBAGENT_AUTH_PATH = validAuth;

      const report = await runT3Doctor({ t3Home });
      expect(report.provider.configStatus).toBe("missing");
      expect(report.workbuddy.source).toBe("environment");
      expect(report.auth.source).toBe("environment");
      expect(report.workbuddy.cliPath).toBe(validCli);
      expect(report.ok).toBe(true);
    } finally {
      restoreEnv(snapshot);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("explains why the provider cannot be inspected when T3 home is missing", async () => {
    const root = await mkdtemp(join(tmpdir(), "workbuddy-t3-doctor-"));
    try {
      const report = await runT3Doctor({ t3Home: join(root, "missing-t3") });
      expect(report.t3.ok).toBe(false);
      expect(report.provider.ok).toBe(false);
      expect(report.provider.error).toContain("T3 Code home");
      expect(report.ok).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
