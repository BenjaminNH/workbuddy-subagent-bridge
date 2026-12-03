import { copyFile, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { atomicWriteJson, isRecord } from "./utils.js";

export const T3_PROVIDER_ID = "workbuddy";
const BACKUP_SUFFIX = "workbuddy-t3";

export interface T3ProviderEntry {
  driver: "acpRegistry";
  displayName: string;
  enabled: boolean;
  config: {
    source: "local";
    commandPath: string;
    commandArgs: string[];
  };
}

export interface T3Settings extends Record<string, unknown> {
  providerInstances?: Record<string, unknown>;
}

export function resolveT3Home(explicit?: string, env: NodeJS.ProcessEnv = process.env): string {
  const value = explicit?.trim() || env.T3CODE_HOME?.trim() || join(homedir(), ".t3");
  return resolve(value);
}

export function t3SettingsPath(t3Home: string): string {
  return join(t3Home, "userdata", "settings.json");
}

export function t3VersionPath(t3Home: string): string {
  return join(t3Home, "userdata", "desktop-last-started-version");
}

export async function readT3Settings(path: string): Promise<T3Settings> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    const code = isRecord(error) && typeof error.code === "string" ? error.code : "";
    if (code === "ENOENT") return {};
    throw new Error(`Unable to read T3 Code settings: ${path}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error(`T3 Code settings are not valid JSON: ${path}`);
  }
  if (!isRecord(parsed)) throw new Error(`T3 Code settings are not a JSON object: ${path}`);
  return parsed as T3Settings;
}

export async function writeT3Settings(path: string, settings: T3Settings): Promise<string | undefined> {
  let backup: string | undefined;
  if (existsSync(path)) {
    // Compare parsed objects, not text: a login or another writer may only
    // change formatting, which must not create another backup file.
    let unchanged = false;
    try {
      unchanged = isDeepStrictEqual(await readT3Settings(path), settings);
    } catch {
      // Unreadable or malformed settings still get a backup before replacement.
    }
    if (unchanged) return undefined;
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    backup = `${path}.${BACKUP_SUFFIX}.${stamp}.bak`;
    await copyFile(path, backup);
  }
  await atomicWriteJson(path, settings);
  return backup;
}

export function buildProviderEntry(commandPath: string, commandArgs: string[]): T3ProviderEntry {
  return {
    driver: "acpRegistry",
    displayName: "WorkBuddy",
    enabled: true,
    config: {
      source: "local",
      commandPath,
      commandArgs
    }
  };
}

export async function installT3Provider(
  settingsPath: string,
  entry: T3ProviderEntry
): Promise<{ settings: T3Settings; backup?: string }> {
  const settings = await readT3Settings(settingsPath);
  const providers = isRecord(settings.providerInstances) ? { ...settings.providerInstances } : {};
  providers[T3_PROVIDER_ID] = entry;
  const next: T3Settings = { ...settings, providerInstances: providers };
  const backup = await writeT3Settings(settingsPath, next);
  return { settings: next, backup };
}

export async function removeT3Provider(
  settingsPath: string
): Promise<{ removed: boolean; backup?: string }> {
  const settings = await readT3Settings(settingsPath);
  if (!isRecord(settings.providerInstances) || !(T3_PROVIDER_ID in settings.providerInstances)) {
    return { removed: false };
  }
  const providers = { ...settings.providerInstances };
  delete providers[T3_PROVIDER_ID];
  const next: T3Settings = { ...settings, providerInstances: providers };
  const backup = await writeT3Settings(settingsPath, next);
  return { removed: true, backup };
}
