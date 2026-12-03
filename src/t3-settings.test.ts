import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildProviderEntry, installT3Provider, readT3Settings, removeT3Provider } from "./t3-settings.js";

describe("T3 provider settings", () => {
  it("merges the WorkBuddy provider, backs up, and removes only its entry", async () => {
    const home = await mkdtemp(join(tmpdir(), "workbuddy-t3-settings-"));
    const settingsPath = join(home, "userdata", "settings.json");
    const entry = buildProviderEntry("C:\\Program Files\\nodejs\\node.exe", ["C:\\provider\\acp-provider.js"]);
    try {
      await mkdir(dirname(settingsPath), { recursive: true });
      await writeFile(settingsPath, JSON.stringify({
        providerInstances: { existing: { driver: "codex" } },
        other: 1
      }), "utf8");

      const installed = await installT3Provider(settingsPath, entry);
      expect(installed.backup).toEqual(expect.any(String));
      const parsed = JSON.parse(await readFile(settingsPath, "utf8")) as {
        providerInstances: Record<string, unknown>;
        other: number;
      };
      expect(parsed.providerInstances.workbuddy).toEqual(entry);
      expect(parsed.providerInstances.existing).toEqual({ driver: "codex" });
      expect(parsed.other).toBe(1);
      await expect(readFile(installed.backup!, "utf8")).resolves.toContain("existing");

      const removed = await removeT3Provider(settingsPath);
      expect(removed.removed).toBe(true);
      expect((await readT3Settings(settingsPath)).providerInstances).toEqual({ existing: { driver: "codex" } });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("creates providerInstances when the settings file has none", async () => {
    const home = await mkdtemp(join(tmpdir(), "workbuddy-t3-settings-"));
    const settingsPath = join(home, "userdata", "settings.json");
    try {
      await mkdir(dirname(settingsPath), { recursive: true });
      await writeFile(settingsPath, "{}", "utf8");
      await installT3Provider(settingsPath, buildProviderEntry("node", ["wrapper.js"]));
      expect((await readT3Settings(settingsPath)).providerInstances?.workbuddy).toBeDefined();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("skips the backup and rewrite when the parsed settings did not change", async () => {
    const home = await mkdtemp(join(tmpdir(), "workbuddy-t3-settings-"));
    const settingsPath = join(home, "userdata", "settings.json");
    const entry = buildProviderEntry("node", ["wrapper.js"]);
    try {
      await mkdir(dirname(settingsPath), { recursive: true });
      await writeFile(settingsPath, "{}", "utf8");
      const first = await installT3Provider(settingsPath, entry);
      expect(first.backup).toEqual(expect.any(String));

      // Another writer (login, the desktop app) may reformat the file without
      // changing its meaning; that must not produce another backup.
      await writeFile(settingsPath, JSON.stringify(await readT3Settings(settingsPath)), "utf8");
      const reformatted = await readFile(settingsPath, "utf8");
      const second = await installT3Provider(settingsPath, entry);
      expect(second.backup).toBeUndefined();
      expect(await readFile(settingsPath, "utf8")).toBe(reformatted);

      const removed = await removeT3Provider(settingsPath);
      expect(removed.removed).toBe(true);
      expect(removed.backup).toEqual(expect.any(String));
      const removedAgain = await removeT3Provider(settingsPath);
      expect(removedAgain).toEqual({ removed: false });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
