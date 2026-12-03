import { readFileSync } from "node:fs";
import { chmod } from "node:fs/promises";
import { resolve } from "node:path";
import { atomicWriteJson, now, userDataDir } from "./utils.js";

export interface StoredAuth {
  version: 1;
  token: string;
  methodId: string;
  userName?: string;
  savedAt: string;
}

const AUTH_FILE_NAME = "auth.json";

// WorkBuddy 5.11's standalone CLI cannot unwrap the desktop at-rest key, so its
// own auth file is unreadable to later processes. login captures the access
// token from _codebuddy.ai/getUserInfo and the bridge passes it to children via
// CODEBUDDY_AUTH_TOKEN instead.
export function authStorePath(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.WORKBUDDY_SUBAGENT_AUTH_PATH?.trim();
  if (explicit) return resolve(explicit);
  // T3 Code launches local agents with a filtered environment; LOCALAPPDATA can
  // be missing there even though the bridge login wrote to the normal location.
  return resolve(userDataDir(env), "workbuddy-subagent-bridge", AUTH_FILE_NAME);
}

export function readStoredAuthToken(env: NodeJS.ProcessEnv = process.env): string | undefined {
  try {
    const parsed = JSON.parse(readFileSync(authStorePath(env), "utf8")) as Partial<StoredAuth>;
    return parsed.version === 1 && typeof parsed.token === "string" && parsed.token.length ? parsed.token : undefined;
  } catch {
    return undefined;
  }
}

export async function saveStoredAuth(input: { token: string; methodId: string; userName?: string }): Promise<StoredAuth> {
  const record: StoredAuth = { version: 1, ...input, savedAt: now() };
  const path = authStorePath();
  await atomicWriteJson(path, record);
  await chmod(path, 0o600).catch(() => undefined);
  return record;
}
