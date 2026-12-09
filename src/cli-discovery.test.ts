import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { defaultCliPath, registryRootsFromOutput, resolveCliPath } from "./cli-discovery.js";

const CLI_SEGMENTS = ["resources", "app.asar.unpacked", "cli", "bin", "codebuddy"];
const versionedCli = (root: string, version: string): string =>
  join(root, "versions", version, ...CLI_SEGMENTS);
const legacyCli = (root: string): string => join(root, ...CLI_SEGMENTS);
const noRegistry = (): string[] => [];

async function writeCli(path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, "// fake cli\n", "utf8");
}

async function withRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "workbuddy-cli-discovery-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("registryRootsFromOutput", () => {
  it("extracts the installation root from WorkBuddy uninstall entries", () => {
    const root = join(tmpdir(), "WorkBuddy-registry-test");
    const output = [
      "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\BFD",
      "    DisplayName    REG_SZ    WorkBuddy 5.12.3",
      `    DisplayIcon    REG_SZ    ${root}/WorkBuddy.exe,0`,
      `    UninstallString    REG_SZ    "${root}/Uninstall WorkBuddy.exe" /currentuser`
    ].join("\n");

    expect(registryRootsFromOutput(output)).toEqual([resolve(root)]);
  });

  it("ignores unrelated uninstall entries", () => {
    expect(registryRootsFromOutput("DisplayIcon REG_SZ C:\\Other\\Other.exe,0")).toEqual([]);
  });

  it("handles unquoted paths with spaces and InstallLocation", () => {
    const root = join(tmpdir(), "WorkBuddy unquoted test");
    const output = [
      `DisplayIcon REG_SZ ${root}/WorkBuddy.exe,0`,
      `UninstallString REG_SZ ${root}/Uninstall WorkBuddy.exe /currentuser`,
      `InstallLocation REG_SZ ${root}`
    ].join("\n");

    expect(registryRootsFromOutput(output)).toEqual([resolve(root)]);
  });
});

describe("resolveCliPath", () => {
  it("prefers an explicit valid CLI path", async () => {
    await withRoot(async (root) => {
      const explicit = join(root, "custom", "codebuddy");
      await writeCli(explicit);

      const result = resolveCliPath({
        env: { WORKBUDDY_CLI_PATH: explicit },
        registryRoots: noRegistry
      });

      expect(result.found).toBe(true);
      expect(result.source).toBe("explicit");
      expect(result.path).toBe(explicit);
    });
  });

  it("prefers an explicit valid CLI over a versioned install", async () => {
    await withRoot(async (root) => {
      const explicit = join(root, "custom", "codebuddy");
      await writeCli(explicit);
      await writeCli(versionedCli(root, "5.12.3"));

      const result = resolveCliPath({
        env: { WORKBUDDY_CLI_PATH: explicit, WORKBUDDY_HOME: root },
        registryRoots: noRegistry
      });

      expect(result.found).toBe(true);
      expect(result.path).toBe(explicit);
      expect(result.source).toBe("explicit");
    });
  });

  it("recovers a versioned CLI from a stale explicit path", async () => {
    await withRoot(async (root) => {
      const versioned = versionedCli(root, "5.12.3");
      await writeCli(versioned);

      const result = resolveCliPath({
        env: { WORKBUDDY_CLI_PATH: legacyCli(root) },
        registryRoots: noRegistry
      });

      expect(result.found).toBe(true);
      expect(result.source).toBe("versioned");
      expect(result.path).toBe(versioned);
      expect(result.installRoot).toBe(resolve(root));
      expect(result.version).toBe("5.12.3");
    });
  });

  it("falls back to the legacy layout", async () => {
    await withRoot(async (root) => {
      const legacy = legacyCli(root);
      await writeCli(legacy);

      const result = resolveCliPath({
        env: { WORKBUDDY_HOME: root },
        registryRoots: noRegistry
      });

      expect(result.found).toBe(true);
      expect(result.source).toBe("legacy");
      expect(result.path).toBe(legacy);
    });
  });

  it("chooses the highest valid version with numeric ordering", async () => {
    await withRoot(async (root) => {
      await writeCli(versionedCli(root, "5.9.0"));
      const latest = versionedCli(root, "5.12.3");
      await writeCli(latest);

      const result = resolveCliPath({
        env: { WORKBUDDY_HOME: root },
        registryRoots: noRegistry
      });

      expect(result.path).toBe(latest);
      expect(result.version).toBe("5.12.3");
    });
  });

  it("skips an incomplete newer version directory", async () => {
    await withRoot(async (root) => {
      const valid = versionedCli(root, "5.12.3");
      await writeCli(valid);
      await mkdir(join(root, "versions", "5.13.0"), { recursive: true });

      const result = resolveCliPath({
        env: { WORKBUDDY_HOME: root },
        registryRoots: noRegistry
      });

      expect(result.path).toBe(valid);
      expect(result.version).toBe("5.12.3");
    });
  });

  it("rescans a configured root before trusting a stale configured cliPath", async () => {
    await withRoot(async (root) => {
      const versioned = versionedCli(root, "5.12.3");
      await writeCli(versioned);

      const result = resolveCliPath({
        env: {},
        hints: { workbuddyHome: root, cliPath: legacyCli(root) },
        registryRoots: noRegistry
      });

      expect(result.found).toBe(true);
      expect(result.path).toBe(versioned);
      expect(result.source).toBe("versioned");
    });
  });

  it("prefers the configured root over an inherited WORKBUDDY_HOME", async () => {
    await withRoot(async (root) => {
      const oldRoot = join(root, "old", "WorkBuddy");
      const newRoot = join(root, "new", "WorkBuddy");
      const oldCli = versionedCli(oldRoot, "5.10.0");
      const newCli = versionedCli(newRoot, "5.12.3");
      await writeCli(oldCli);
      await writeCli(newCli);

      const result = resolveCliPath({
        env: { WORKBUDDY_HOME: oldRoot },
        hints: { workbuddyHome: newRoot },
        registryRoots: noRegistry
      });

      expect(result.path).toBe(newCli);
      expect(result.version).toBe("5.12.3");
    });
  });

  it("does not treat an ancestor directory named resources as the install root", async () => {
    await withRoot(async (root) => {
      const installRoot = join(root, "data", "resources", "WorkBuddy");
      const cli = versionedCli(installRoot, "5.12.3");
      await writeCli(cli);

      const result = resolveCliPath({
        env: { WORKBUDDY_HOME: installRoot },
        registryRoots: noRegistry
      });

      expect(result.found).toBe(true);
      expect(result.path).toBe(cli);
      expect(result.installRoot).toBe(resolve(installRoot));
    });
  });

  it("accepts a configured exact CLI outside the standard resources layout", async () => {
    await withRoot(async (root) => {
      const custom = join(root, "custom", "codebuddy");
      await writeCli(custom);

      const result = resolveCliPath({
        env: {},
        hints: { cliPath: custom },
        registryRoots: noRegistry
      });

      expect(result.found).toBe(true);
      expect(result.path).toBe(custom);
    });
  });

  it("uses registry-provided roots when normal discovery fails", async () => {
    await withRoot(async (root) => {
      const versioned = versionedCli(root, "5.12.3");
      await writeCli(versioned);

      const result = resolveCliPath({
        env: {},
        registryRoots: () => [root]
      });

      expect(result.found).toBe(true);
      expect(result.path).toBe(versioned);
      expect(result.source).toBe("registry");
    });
  });

  it("rejects a directory named codebuddy", async () => {
    await withRoot(async (root) => {
      const directory = versionedCli(root, "5.12.3");
      await mkdir(directory, { recursive: true });

      const result = resolveCliPath({
        env: { WORKBUDDY_HOME: root },
        registryRoots: noRegistry
      });

      expect(result.found).toBe(false);
      expect(result.source).toBe("fallback");
    });
  });

  it("reports attempted paths when nothing is found", async () => {
    await withRoot(async (root) => {
      const result = resolveCliPath({
        env: { WORKBUDDY_HOME: root },
        registryRoots: noRegistry
      });

      expect(result.found).toBe(false);
      expect(result.attempts.length).toBeGreaterThan(0);
    });
  });
});

describe("defaultCliPath", () => {
  it("keeps the legacy two-argument compatibility API", async () => {
    await withRoot(async (root) => {
      const legacy = legacyCli(root);
      await writeCli(legacy);

      expect(defaultCliPath({ WORKBUDDY_HOME: root }, undefined, noRegistry)).toBe(legacy);
    });
  });

  it("returns the explicit path when it is a valid file", async () => {
    await withRoot(async (root) => {
      const explicit = join(root, "custom", "codebuddy");
      await writeCli(explicit);

      expect(defaultCliPath({ WORKBUDDY_CLI_PATH: explicit }, undefined, noRegistry)).toBe(explicit);
    });
  });
});
