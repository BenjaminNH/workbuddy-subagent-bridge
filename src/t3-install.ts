import { copyFile, mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { authStorePath, readStoredAuthToken } from "./auth-store.js";
import { resolveCliPath } from "./cli-discovery.js";
import { providerConfigHints, type ProviderConfig, type ProviderConfigHints } from "./provider-config.js";
import {
  buildProviderEntry,
  installT3Provider,
  removeT3Provider,
  resolveT3Home,
  t3SettingsPath,
  type T3ProviderEntry
} from "./t3-settings.js";
import { userDataDir } from "./utils.js";

export interface T3InstallOptions {
  t3Home?: string;
  providerDir?: string;
  providerDistDir?: string;
  copyProvider?: boolean;
  dryRun?: boolean;
}

export interface T3InstallPlan {
  t3Home: string;
  settingsPath: string;
  providerDir: string;
  sourceDist: string;
  providerDistDir: string;
  cliPath: string;
  workbuddyHome?: string;
  commandPath: string;
  commandArgs: string[];
  copyProvider: boolean;
}

export interface T3InstallResult extends T3InstallPlan {
  entry: T3ProviderEntry;
  backup?: string;
}

export function defaultProviderDir(env: NodeJS.ProcessEnv = process.env): string {
  // Keep the wrapper next to the other bridge data; TEMP is cleaned by Windows
  // and T3 launches the copied path later, so it must not be the fallback.
  return resolve(userDataDir(env), "workbuddy-t3", "provider");
}

function packageDistDir(): string {
  return dirname(fileURLToPath(import.meta.url));
}

export function bridgePackageVersion(): string {
  try {
    const parsed: unknown = JSON.parse(readFileSync(resolve(packageDistDir(), "..", "package.json"), "utf8"));
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const version = (parsed as Record<string, unknown>).version;
      if (typeof version === "string" && version.trim()) return version;
    }
  } catch {
    // The installed package always has package.json; a missing one is not fatal.
  }
  return "unknown";
}

function installedCliHints(providerDir: string): ProviderConfigHints {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(providerDir, "provider-config.json"), "utf8"));
    return providerConfigHints(parsed);
  } catch {
    return {};
  }
}

export function planT3Install(options: T3InstallOptions = {}): T3InstallPlan {
  const t3Home = resolveT3Home(options.t3Home);
  const settingsPath = t3SettingsPath(t3Home);
  if (!existsSync(t3Home)) {
    throw new Error(`T3 Code home not found at ${t3Home}. Start T3 Code once, or pass --t3-home.`);
  }
  const providerDir = resolve(options.providerDir?.trim() || defaultProviderDir());
  // A portable WorkBuddy install can live outside Program Files. Reinstalling
  // must use the old config as a hint, then rescan its installation root: a
  // WorkBuddy upgrade may remove the recorded legacy CLI path.
  const hints = installedCliHints(providerDir);
  const resolution = resolveCliPath({ hints });
  if (!resolution.found) {
    const checked = resolution.attempts.length
      ? `\nChecked:\n${resolution.attempts.map((path) => `  - ${path}`).join("\n")}`
      : "";
    throw new Error(`WorkBuddy CLI not found.${checked}\nSet WORKBUDDY_CLI_PATH or install WorkBuddy.`);
  }
  const cliPath = resolution.path;
  if (!readStoredAuthToken()) {
    throw new Error("WorkBuddy is not logged in. Run `workbuddy-t3 login` first.");
  }
  const sourceDist = options.providerDistDir?.trim() || packageDistDir();
  const copyProvider = options.copyProvider !== false;
  const providerDistDir = copyProvider ? join(providerDir, "dist") : sourceDist;
  return {
    t3Home,
    settingsPath,
    providerDir,
    sourceDist,
    providerDistDir,
    cliPath,
    workbuddyHome: resolution.installRoot,
    commandPath: process.execPath,
    commandArgs: [join(providerDistDir, "acp-provider.js")],
    copyProvider
  };
}

export type { ProviderConfig };

async function writeProviderConfig(
  providerDir: string,
  plan: T3InstallPlan,
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  const homeDir = homedir();
  const config: ProviderConfig = {
    version: 2,
    cliPath: plan.cliPath,
    ...(plan.workbuddyHome ? { workbuddyHome: plan.workbuddyHome } : {}),
    bridgeVersion: bridgePackageVersion(),
    authPath: authStorePath(env),
    workbuddyDataDir: env.WORKBUDDY_DATA_DIR?.trim() || join(homeDir, ".workbuddy"),
    homeDir,
    localAppData: userDataDir(env),
    appData: env.APPDATA?.trim() || join(homeDir, "AppData", "Roaming")
  };
  await writeFile(join(providerDir, "provider-config.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

export async function copyProviderDist(sourceDist: string, providerDir: string): Promise<void> {
  const targetDist = join(providerDir, "dist");
  if (resolve(sourceDist) === resolve(targetDist)) return;
  // T3 starts the provider every ~20 minutes; never expose a half-copied dist.
  // Stage a sibling directory, then swap the whole directory in one rename.
  const stamp = `${process.pid}-${randomUUID()}`;
  const stagedDist = join(providerDir, `dist.staging-${stamp}`);
  const replacedDist = join(providerDir, `dist.previous-${stamp}`);
  await mkdir(stagedDist, { recursive: true });
  try {
    const entries = await readdir(sourceDist, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".js") || entry.name.endsWith(".test.js")) continue;
      await copyFile(join(sourceDist, entry.name), join(stagedDist, entry.name));
    }
    await writeFile(
      join(providerDir, "package.json"),
      `${JSON.stringify({ name: "workbuddy-t3-provider", private: true, type: "module" }, null, 2)}\n`,
      "utf8"
    );
  } catch (error) {
    await rm(stagedDist, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  let movedPrevious = false;
  try {
    if (existsSync(targetDist)) {
      await rename(targetDist, replacedDist);
      movedPrevious = true;
    }
    await rename(stagedDist, targetDist);
  } catch (error) {
    if (movedPrevious) await rename(replacedDist, targetDist).catch(() => undefined);
    await rm(stagedDist, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  if (movedPrevious) await rm(replacedDist, { recursive: true, force: true }).catch(() => undefined);
}

export async function installT3(options: T3InstallOptions = {}): Promise<T3InstallResult> {
  const plan = planT3Install(options);
  const entry = buildProviderEntry(plan.commandPath, plan.commandArgs);
  if (options.dryRun) return { ...plan, entry };
  if (plan.copyProvider) {
    await copyProviderDist(plan.sourceDist, plan.providerDir);
    await writeProviderConfig(plan.providerDir, plan);
  }
  const { backup } = await installT3Provider(plan.settingsPath, entry);
  return { ...plan, entry, backup };
}

export async function uninstallT3(t3Home?: string): Promise<{ settingsPath: string; removed: boolean; backup?: string }> {
  const home = resolveT3Home(t3Home);
  const settingsPath = t3SettingsPath(home);
  const result = await removeT3Provider(settingsPath);
  return { settingsPath, ...result };
}
