import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { bridgePackageVersion, copyProviderDist, defaultProviderDir, installT3, planT3Install, uninstallT3 } from "./t3-install.js";
import { runT3Doctor } from "./t3-doctor.js";

describe("T3 install", () => {
  it("installs a copied provider wrapper and reports a healthy doctor", async () => {
    const root = await mkdtemp(join(tmpdir(), "workbuddy-t3-install-"));
    const t3Home = join(root, "t3");
    const providerDir = join(root, "provider");
    const sourceDist = join(root, "dist");
    const cliPath = join(root, "codebuddy");
    const authPath = join(root, "auth.json");
    const previousCli = process.env.WORKBUDDY_CLI_PATH;
    const previousAuth = process.env.WORKBUDDY_SUBAGENT_AUTH_PATH;
    try {
      await mkdir(join(t3Home, "userdata"), { recursive: true });
      await mkdir(sourceDist, { recursive: true });
      await writeFile(join(sourceDist, "acp-provider.js"), "// wrapper\n", "utf8");
      await writeFile(cliPath, "// fake cli\n", "utf8");
      await writeFile(authPath, JSON.stringify({ version: 1, token: "tok_test", methodId: "internal", savedAt: new Date().toISOString() }), "utf8");
      await writeFile(join(t3Home, "userdata", "settings.json"), JSON.stringify({ providerInstances: { existing: { driver: "codex" } } }), "utf8");
      process.env.WORKBUDDY_CLI_PATH = cliPath;
      process.env.WORKBUDDY_SUBAGENT_AUTH_PATH = authPath;

      const plan = planT3Install({ t3Home, providerDir, providerDistDir: sourceDist });
      expect(plan.commandArgs[0]).toBe(join(providerDir, "dist", "acp-provider.js"));

      const result = await installT3({ t3Home, providerDir, providerDistDir: sourceDist });
      expect(result.entry.config.source).toBe("local");
      expect(existsSync(result.commandArgs[0])).toBe(true);
      expect(existsSync(join(providerDir, "package.json"))).toBe(true);
      const providerConfig = JSON.parse(await readFile(join(providerDir, "provider-config.json"), "utf8")) as { version: number; cliPath: string; bridgeVersion: string; authPath: string; homeDir: string };
      expect(providerConfig.version).toBe(2);
      expect(providerConfig.cliPath).toBe(cliPath);
      expect(providerConfig.bridgeVersion).toBe(bridgePackageVersion());
      expect(providerConfig.authPath).toBe(authPath);
      expect(providerConfig.homeDir).toEqual(expect.any(String));
      const settings = JSON.parse(await readFile(join(t3Home, "userdata", "settings.json"), "utf8")) as {
        providerInstances: Record<string, unknown>;
      };
      expect(settings.providerInstances.workbuddy).toEqual(result.entry);
      expect(settings.providerInstances.existing).toEqual({ driver: "codex" });

      const doctor = await runT3Doctor({ t3Home });
      expect(doctor.ok).toBe(true);
      expect(doctor.provider.ok).toBe(true);

      const removed = await uninstallT3(t3Home);
      expect(removed.removed).toBe(true);
    } finally {
      if (previousCli === undefined) delete process.env.WORKBUDDY_CLI_PATH;
      else process.env.WORKBUDDY_CLI_PATH = previousCli;
      if (previousAuth === undefined) delete process.env.WORKBUDDY_SUBAGENT_AUTH_PATH;
      else process.env.WORKBUDDY_SUBAGENT_AUTH_PATH = previousAuth;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reuses the CLI path recorded by a previous install", async () => {
    const root = await mkdtemp(join(tmpdir(), "workbuddy-t3-install-"));
    const t3Home = join(root, "t3");
    const providerDir = join(root, "provider");
    const cliPath = join(root, "codebuddy");
    const authPath = join(root, "auth.json");
    const previousCli = process.env.WORKBUDDY_CLI_PATH;
    const previousAuth = process.env.WORKBUDDY_SUBAGENT_AUTH_PATH;
    try {
      await mkdir(join(t3Home, "userdata"), { recursive: true });
      await mkdir(providerDir, { recursive: true });
      await writeFile(cliPath, "// fake cli\n", "utf8");
      await writeFile(authPath, JSON.stringify({ version: 1, token: "tok_test", methodId: "internal", savedAt: new Date().toISOString() }), "utf8");
      await writeFile(join(providerDir, "provider-config.json"), JSON.stringify({
        version: 1,
        cliPath,
        authPath,
        workbuddyDataDir: join(root, "data"),
        homeDir: root,
        localAppData: root,
        appData: root
      }), "utf8");
      process.env.WORKBUDDY_CLI_PATH = join(root, "missing-cli");
      process.env.WORKBUDDY_SUBAGENT_AUTH_PATH = authPath;

      const plan = planT3Install({ t3Home, providerDir });

      expect(plan.cliPath).toBe(cliPath);
    } finally {
      if (previousCli === undefined) delete process.env.WORKBUDDY_CLI_PATH;
      else process.env.WORKBUDDY_CLI_PATH = previousCli;
      if (previousAuth === undefined) delete process.env.WORKBUDDY_SUBAGENT_AUTH_PATH;
      else process.env.WORKBUDDY_SUBAGENT_AUTH_PATH = previousAuth;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("recovers a stale v1 CLI path from a versioned WorkBuddy install", async () => {
    const root = await mkdtemp(join(tmpdir(), "workbuddy-t3-install-"));
    const t3Home = join(root, "t3");
    const providerDir = join(root, "provider");
    const installRoot = join(root, "WorkBuddy");
    const versionedCli = join(installRoot, "versions", "5.12.3", "resources", "app.asar.unpacked", "cli", "bin", "codebuddy");
    const authPath = join(root, "auth.json");
    const previousCli = process.env.WORKBUDDY_CLI_PATH;
    const previousAuth = process.env.WORKBUDDY_SUBAGENT_AUTH_PATH;
    try {
      await mkdir(join(t3Home, "userdata"), { recursive: true });
      await mkdir(providerDir, { recursive: true });
      await mkdir(dirname(versionedCli), { recursive: true });
      await writeFile(versionedCli, "// fake cli\n", "utf8");
      await writeFile(authPath, JSON.stringify({ version: 1, token: "tok_test", methodId: "internal", savedAt: new Date().toISOString() }), "utf8");
      await writeFile(join(providerDir, "provider-config.json"), JSON.stringify({
        version: 1,
        cliPath: join(installRoot, "resources", "app.asar.unpacked", "cli", "bin", "codebuddy"),
        authPath,
        workbuddyDataDir: join(root, "data"),
        homeDir: root,
        localAppData: root,
        appData: root
      }), "utf8");
      delete process.env.WORKBUDDY_CLI_PATH;
      process.env.WORKBUDDY_SUBAGENT_AUTH_PATH = authPath;

      const plan = planT3Install({ t3Home, providerDir });

      expect(plan.cliPath).toBe(versionedCli);
      expect(plan.workbuddyHome).toBe(resolve(installRoot));
    } finally {
      if (previousCli === undefined) delete process.env.WORKBUDDY_CLI_PATH;
      else process.env.WORKBUDDY_CLI_PATH = previousCli;
      if (previousAuth === undefined) delete process.env.WORKBUDDY_SUBAGENT_AUTH_PATH;
      else process.env.WORKBUDDY_SUBAGENT_AUTH_PATH = previousAuth;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("writes provider config v2 with the versioned install root", async () => {
    const root = await mkdtemp(join(tmpdir(), "workbuddy-t3-install-"));
    const t3Home = join(root, "t3");
    const providerDir = join(root, "provider");
    const sourceDist = join(root, "dist");
    const installRoot = join(root, "WorkBuddy");
    const versionedCli = join(installRoot, "versions", "5.12.3", "resources", "app.asar.unpacked", "cli", "bin", "codebuddy");
    const authPath = join(root, "auth.json");
    const previousCli = process.env.WORKBUDDY_CLI_PATH;
    const previousAuth = process.env.WORKBUDDY_SUBAGENT_AUTH_PATH;
    try {
      await mkdir(join(t3Home, "userdata"), { recursive: true });
      await mkdir(sourceDist, { recursive: true });
      await writeFile(join(sourceDist, "acp-provider.js"), "// wrapper\n", "utf8");
      await mkdir(dirname(versionedCli), { recursive: true });
      await writeFile(versionedCli, "// fake cli\n", "utf8");
      await writeFile(authPath, JSON.stringify({ version: 1, token: "tok_test", methodId: "internal", savedAt: new Date().toISOString() }), "utf8");
      await writeFile(join(t3Home, "userdata", "settings.json"), JSON.stringify({ providerInstances: {} }), "utf8");
      process.env.WORKBUDDY_CLI_PATH = join(installRoot, "resources", "app.asar.unpacked", "cli", "bin", "codebuddy");
      process.env.WORKBUDDY_SUBAGENT_AUTH_PATH = authPath;

      const result = await installT3({ t3Home, providerDir, providerDistDir: sourceDist });
      const providerConfig = JSON.parse(await readFile(join(providerDir, "provider-config.json"), "utf8")) as {
        version: number;
        cliPath: string;
        workbuddyHome: string;
        bridgeVersion: string;
      };

      expect(result.cliPath).toBe(versionedCli);
      expect(result.workbuddyHome).toBe(resolve(installRoot));
      expect(providerConfig.version).toBe(2);
      expect(providerConfig.cliPath).toBe(versionedCli);
      expect(providerConfig.workbuddyHome).toBe(resolve(installRoot));
      expect(providerConfig.bridgeVersion).toBe(bridgePackageVersion());
    } finally {
      if (previousCli === undefined) delete process.env.WORKBUDDY_CLI_PATH;
      else process.env.WORKBUDDY_CLI_PATH = previousCli;
      if (previousAuth === undefined) delete process.env.WORKBUDDY_SUBAGENT_AUTH_PATH;
      else process.env.WORKBUDDY_SUBAGENT_AUTH_PATH = previousAuth;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("refuses to plan without a login token", async () => {
    const root = await mkdtemp(join(tmpdir(), "workbuddy-t3-install-"));
    const t3Home = join(root, "t3");
    const cliPath = join(root, "codebuddy");
    const previousCli = process.env.WORKBUDDY_CLI_PATH;
    const previousAuth = process.env.WORKBUDDY_SUBAGENT_AUTH_PATH;
    try {
      await mkdir(join(t3Home, "userdata"), { recursive: true });
      await writeFile(cliPath, "// fake cli\n", "utf8");
      process.env.WORKBUDDY_CLI_PATH = cliPath;
      process.env.WORKBUDDY_SUBAGENT_AUTH_PATH = join(root, "missing-auth.json");
      expect(() => planT3Install({ t3Home })).toThrow(/login/i);
    } finally {
      if (previousCli === undefined) delete process.env.WORKBUDDY_CLI_PATH;
      else process.env.WORKBUDDY_CLI_PATH = previousCli;
      if (previousAuth === undefined) delete process.env.WORKBUDDY_SUBAGENT_AUTH_PATH;
      else process.env.WORKBUDDY_SUBAGENT_AUTH_PATH = previousAuth;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("defaults the provider dir to the platform user data directory", () => {
    const localAppData = join(tmpdir(), "workbuddy-localappdata");
    expect(defaultProviderDir({ LOCALAPPDATA: localAppData })).toBe(resolve(localAppData, "workbuddy-t3", "provider"));
    if (process.platform === "win32") {
      const temp = join(tmpdir(), "workbuddy-temp");
      expect(defaultProviderDir({ TEMP: temp })).toBe(resolve(join(homedir(), "AppData", "Local"), "workbuddy-t3", "provider"));
    }
  });

  it("swaps a complete provider dist into place and removes staging directories", async () => {
    const root = await mkdtemp(join(tmpdir(), "workbuddy-t3-install-"));
    const providerDir = join(root, "provider");
    const sourceDist = join(root, "dist");
    try {
      await mkdir(join(providerDir, "dist"), { recursive: true });
      await writeFile(join(providerDir, "dist", "stale.js"), "// stale\n", "utf8");
      await writeFile(join(providerDir, "dist", "acp-provider.js"), "// old\n", "utf8");
      await mkdir(sourceDist, { recursive: true });
      await writeFile(join(sourceDist, "acp-provider.js"), "// new\n", "utf8");
      await writeFile(join(sourceDist, "acp-provider.test.js"), "// test\n", "utf8");

      await copyProviderDist(sourceDist, providerDir);

      expect(await readFile(join(providerDir, "dist", "acp-provider.js"), "utf8")).toBe("// new\n");
      expect(existsSync(join(providerDir, "dist", "stale.js"))).toBe(false);
      expect(existsSync(join(providerDir, "dist", "acp-provider.test.js"))).toBe(false);
      const names = await readdir(providerDir);
      expect(names.sort()).toEqual(["dist", "package.json"]);
      const pkg = JSON.parse(await readFile(join(providerDir, "package.json"), "utf8")) as { type?: string };
      expect(pkg.type).toBe("module");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
