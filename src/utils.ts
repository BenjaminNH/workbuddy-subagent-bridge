import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export function now(): string {
  return new Date().toISOString();
}

export function newTaskId(): string {
  return `wb-${randomUUID()}`;
}

export async function atomicWriteJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

// T3 Code launches local agents with a filtered environment, so LOCALAPPDATA
// can be missing even though the bridge wrote its data under the normal
// location. Fall back to the directory the OS uses on each platform so every
// caller resolves the same user data root.
export function userDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const localAppData = env.LOCALAPPDATA?.trim();
  if (localAppData) return localAppData;
  if (process.platform === "win32") return join(homedir(), "AppData", "Local");
  if (process.platform === "darwin") return join(homedir(), "Library", "Application Support");
  return env.XDG_DATA_HOME?.trim() || join(homedir(), ".local", "share");
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function textFromContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (isRecord(value) && value.type === "text" && typeof value.text === "string") return value.text;
  if (!Array.isArray(value)) return "";
  return value
    .map((item) => {
      if (isRecord(item) && item.type === "text" && typeof item.text === "string") return item.text;
      return "";
    })
    .filter(Boolean)
    .join("");
}
