import { existsSync, readdirSync, statSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ModelInfo } from "./types.js";
import { isRecord } from "./utils.js";

const PRODUCT_CONFIG_NAME = "acc-product-config-v3.json";
const CLI_AGENT_NAME = "cli";
// WorkBuddy 5.11 spills one config file per app process: <pid>-<uuid>.json.
// The no-suffix file above is only kept for older installs.
const SPILL_FILE_PATTERN = /^acc-product-config-v3-(\d+)-[0-9a-f-]+\.json$/;

// WorkBuddy's GUI picker is the `cli` agent inside this cache. The cloud
// `/v3/config` response does not carry models; the desktop app refreshes this file.
export function defaultProductConfigPath(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env.ACC_PRODUCT_CONFIG_PATH?.trim();
  if (explicit) return explicit;
  const dataDir = env.WORKBUDDY_DATA_DIR?.trim() || join(homedir(), ".workbuddy");
  const cacheDir = join(dataDir, "cache");
  const legacy = join(cacheDir, PRODUCT_CONFIG_NAME);
  if (existsSync(legacy)) return legacy;
  const spills = listSpillFiles(cacheDir);
  const live = spills.find((candidate) => isProcessAlive(candidate.pid));
  return (live ?? spills[0])?.path ?? null;
}

function listSpillFiles(cacheDir: string): { path: string; pid: number; mtimeMs: number }[] {
  let names: string[];
  try {
    names = readdirSync(cacheDir);
  } catch {
    return [];
  }
  const files: { path: string; pid: number; mtimeMs: number }[] = [];
  for (const name of names) {
    const match = SPILL_FILE_PATTERN.exec(name);
    if (!match) continue;
    const path = join(cacheDir, name);
    try {
      const info = statSync(path);
      if (info.isFile()) files.push({ path, pid: Number(match[1]), mtimeMs: info.mtimeMs });
    } catch {
      // The app may rotate the file between readdir and stat.
    }
  }
  return files.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isRecord(error) && error.code !== "ESRCH";
  }
}

export function defaultCatalogModelId(models: readonly ModelInfo[]): string | undefined {
  return models.find((model) => model.isDefault)?.modelId ?? models[0]?.modelId;
}

interface ParsedConfig {
  updatedAt: string;
  cliEntries: unknown[];
  models: Record<string, unknown>[];
}

async function readParsedConfig(path: string): Promise<ParsedConfig | null> {
  let text: string;
  let updatedAt: string;
  try {
    const [contents, info] = await Promise.all([readFile(path, "utf8"), stat(path)]);
    text = contents;
    updatedAt = info.mtime.toISOString();
  } catch (error) {
    const code = isRecord(error) && typeof error.code === "string" ? error.code : "";
    if (code === "ENOENT") return null;
    throw new Error("Unable to read the WorkBuddy product config");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error("WorkBuddy product config is not valid JSON");
  }
  if (!isRecord(parsed)) return null;
  const models = Array.isArray(parsed.models) ? parsed.models.filter(isRecord) : [];
  const agents = Array.isArray(parsed.agents) ? parsed.agents : [];
  const cliAgent = agents.find((agent) => isRecord(agent) && agent.name === CLI_AGENT_NAME);
  const cliEntries = isRecord(cliAgent) && Array.isArray(cliAgent.models) ? cliAgent.models : [];
  return { updatedAt, cliEntries, models };
}

export async function readLiveModelCatalog(path: string): Promise<ModelInfo[]> {
  const config = await readParsedConfig(path);
  return config ? catalogFromEntries(config.cliEntries, config.models, config.updatedAt) : [];
}

// WorkBuddy's picker only exposes the cli agent's declared models (currently
// three tiers), but the CLI accepts any id from the full product catalog. The
// richest sibling config in the cache keeps that catalog after the app shrinks
// the picker list.
export async function readFullModelCatalog(path: string): Promise<ModelInfo[]> {
  const current = await readParsedConfig(path);
  if (!current) return [];
  const richest = await readRichestSibling(path, current);
  const byId = new Map<string, Record<string, unknown>>();
  for (const model of [...richest.models, ...current.models]) {
    const id = modelIdOf(model);
    if (id) byId.set(id, model);
  }
  const seen = new Set<string>();
  const models: ModelInfo[] = [];
  const push = (modelId: string | null): void => {
    if (!modelId || seen.has(modelId)) return;
    seen.add(modelId);
    models.push(toModelInfo(modelId, byId.get(modelId), current.updatedAt));
  };
  for (const entry of current.cliEntries) push(modelIdOf(entry));
  for (const model of richest.models) push(modelIdOf(model));
  for (const model of current.models) push(modelIdOf(model));
  return models;
}

async function readRichestSibling(path: string, current: ParsedConfig): Promise<ParsedConfig> {
  const cacheDir = dirname(path);
  let names: string[];
  try {
    names = readdirSync(cacheDir);
  } catch {
    return current;
  }
  let richest = current;
  for (const name of names) {
    if (name === path || !name.startsWith("acc-product-config-v3-") || !name.endsWith(".json")) continue;
    try {
      const candidate = await readParsedConfig(join(cacheDir, name));
      if (candidate && candidate.models.length > richest.models.length) richest = candidate;
    } catch {
      // Ignore cache files that are being rewritten.
    }
  }
  return richest;
}

function catalogFromEntries(entries: unknown[], models: Record<string, unknown>[], updatedAt: string): ModelInfo[] {
  const byId = new Map<string, Record<string, unknown>>();
  for (const model of models) {
    const id = modelIdOf(model);
    if (id) byId.set(id, model);
  }
  const seen = new Set<string>();
  const result: ModelInfo[] = [];
  for (const entry of entries) {
    const modelId = modelIdOf(entry);
    if (!modelId || seen.has(modelId)) continue;
    seen.add(modelId);
    result.push(toModelInfo(modelId, byId.get(modelId), updatedAt));
  }
  return result;
}

function toModelInfo(modelId: string, model: Record<string, unknown> | undefined, fetchedAt: string): ModelInfo {
  const description = stringField(model, "descriptionZh") ?? stringField(model, "description") ?? stringField(model, "descriptionEn");
  return {
    modelId,
    name: stringField(model, "name") ?? modelId,
    description,
    credits: stringField(model, "credits"),
    maxInputTokens: typeof model?.maxInputTokens === "number" ? model.maxInputTokens : undefined,
    supportsImages: typeof model?.supportsImages === "boolean" ? model.supportsImages : undefined,
    supportsReasoning: typeof model?.supportsReasoning === "boolean" ? model.supportsReasoning : undefined,
    isDefault: model?.isDefault === true ? true : undefined,
    source: "workbuddy-product-config",
    fetchedAt
  };
}

function stringField(model: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = model?.[key];
  return typeof value === "string" && value.length ? value : undefined;
}

function modelIdOf(value: unknown): string | null {
  if (typeof value === "string" && value.length) return value;
  if (!isRecord(value)) return null;
  if (typeof value.id === "string" && value.id.length) return value.id;
  if (typeof value.modelId === "string" && value.modelId.length) return value.modelId;
  return null;
}
