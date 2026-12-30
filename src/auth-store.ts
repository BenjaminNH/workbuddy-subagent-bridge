import { readFileSync } from "node:fs";
import { chmod } from "node:fs/promises";
import { resolve } from "node:path";
import { atomicWriteJson, isRecord, now, userDataDir } from "./utils.js";

export interface StoredAuth {
  version: 1;
  token: string;
  methodId: string;
  userName?: string;
  savedAt: string;
  expiresAt?: string;
}

export type AuthStatus = "missing" | "expired" | "unknown" | "valid";

export interface AuthInspection {
  status: AuthStatus;
  ok: boolean;
  path: string;
  savedAt?: string;
  expiresAt?: string;
  expiresInSeconds?: number;
  error?: string;
  advice?: string;
}

export interface AuthReport {
  ok: boolean;
  source: string;
  status: AuthStatus;
  expiresAt?: string;
  advice?: string;
  error?: string;
}

type JwtTiming =
  | { kind: "opaque" }
  | { kind: "valid"; iatMs: number; expMs: number; expiresAt: string }
  | { kind: "expired"; iatMs: number; expMs: number; expiresAt: string }
  | { kind: "invalid"; reason: string };

const AUTH_FILE_NAME = "auth.json";
const MAX_DATE_MS = 8_640_000_000_000_000;
const IAT_FUTURE_SKEW_SECONDS = 5 * 60;
const MAX_TOKEN_LIFETIME_SECONDS = 10 * 365 * 24 * 60 * 60;
const invalidatedSnapshots = new Set<string>();

function loginHint(): string {
  return "Run `workbuddy-subagent login` (or `workbuddy-t3 login` for T3 Code) to sign in again.";
}

export function authStorePath(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.WORKBUDDY_SUBAGENT_AUTH_PATH?.trim();
  if (explicit) return resolve(explicit);
  return resolve(userDataDir(env), "workbuddy-subagent-bridge", AUTH_FILE_NAME);
}

function decodeJwtPart(part: string): unknown {
  const text = Buffer.from(part, "base64url").toString("utf8");
  return JSON.parse(text);
}

export function validateJwtTokenTiming(token: string, nowMs = Date.now()): JwtTiming {
  const parts = token.split(".");
  if (parts.length !== 3) return { kind: "opaque" };
  let header: unknown;
  let payload: unknown;
  try {
    header = decodeJwtPart(parts[0]!);
    payload = decodeJwtPart(parts[1]!);
  } catch {
    return { kind: "invalid", reason: "JWT payload is not decodable" };
  }
  if (!isRecord(header) || !isRecord(payload)) {
    return { kind: "invalid", reason: "JWT payload is not a JSON object" };
  }
  const iat = payload.iat;
  const exp = payload.exp;
  if (typeof iat !== "number" || !Number.isFinite(iat) || iat <= 0) {
    return { kind: "invalid", reason: "JWT iat is missing or invalid" };
  }
  if (typeof exp !== "number" || !Number.isFinite(exp) || exp <= 0) {
    return { kind: "invalid", reason: "JWT exp is missing or invalid" };
  }
  if (exp <= iat) return { kind: "invalid", reason: "JWT exp must be later than iat" };
  const iatMs = iat * 1000;
  const expMs = exp * 1000;
  if (Math.abs(iatMs) > MAX_DATE_MS || Math.abs(expMs) > MAX_DATE_MS) {
    return { kind: "invalid", reason: "JWT timestamp is out of range" };
  }
  const expiresAt = new Date(expMs).toISOString();
  const nowSeconds = nowMs / 1000;
  if (exp <= nowSeconds) return { kind: "expired", iatMs, expMs, expiresAt };
  if (iat > nowSeconds + IAT_FUTURE_SKEW_SECONDS) {
    return { kind: "invalid", reason: "JWT iat is in the future" };
  }
  if (exp - iat > MAX_TOKEN_LIFETIME_SECONDS || exp > nowSeconds + MAX_TOKEN_LIFETIME_SECONDS) {
    return { kind: "invalid", reason: "JWT exp is unreasonably far in the future" };
  }
  return { kind: "valid", iatMs, expMs, expiresAt };
}

function inspectInternal(env: NodeJS.ProcessEnv, nowMs: number): { inspection: AuthInspection; token?: string } {
  const path = authStorePath(env);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    const code = isRecord(error) && typeof error.code === "string" ? error.code : "";
    if (code === "ENOENT") {
      return {
        inspection: {
          status: "missing",
          ok: false,
          path,
          error: `WorkBuddy is not logged in. ${loginHint()}`,
          advice: loginHint()
        }
      };
    }
    return {
      inspection: {
        status: "unknown",
        ok: false,
        path,
        error: `Stored auth file is unreadable. ${loginHint()}`,
        advice: loginHint()
      }
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return {
      inspection: {
        status: "unknown",
        ok: false,
        path,
        error: `Stored auth file is not valid JSON. ${loginHint()}`,
        advice: loginHint()
      }
    };
  }
  if (!isRecord(parsed) || parsed.version !== 1 || typeof parsed.token !== "string" || parsed.token.length === 0) {
    return {
      inspection: {
        status: "unknown",
        ok: false,
        path,
        error: `Stored auth file has an unsupported format. ${loginHint()}`,
        advice: loginHint()
      }
    };
  }
  const token = parsed.token;
  const savedAt = typeof parsed.savedAt === "string" ? parsed.savedAt : undefined;
  const timing = validateJwtTokenTiming(token, nowMs);
  if (timing.kind === "opaque") {
    return {
      token,
      inspection: {
        status: "unknown",
        ok: true,
        path,
        ...(savedAt ? { savedAt } : {}),
        advice: `Stored token has no readable JWT expiry; requests confirm validity. If they fail with 401, ${loginHint().replace(/^Run /, "run ")}`
      }
    };
  }
  if (timing.kind === "expired") {
    return {
      inspection: {
        status: "expired",
        ok: false,
        path,
        ...(savedAt ? { savedAt } : {}),
        expiresAt: timing.expiresAt,
        expiresInSeconds: 0,
        error: `Stored WorkBuddy token expired at ${timing.expiresAt}. ${loginHint()}`,
        advice: loginHint()
      }
    };
  }
  if (timing.kind === "invalid") {
    return {
      inspection: {
        status: "unknown",
        ok: false,
        path,
        ...(savedAt ? { savedAt } : {}),
        error: `Stored WorkBuddy token has abnormal timing: ${timing.reason}. ${loginHint()}`,
        advice: loginHint()
      }
    };
  }
  const expiresInSeconds = Math.max(0, Math.floor((timing.expMs - nowMs) / 1000));
  return {
    token,
    inspection: {
      status: "valid",
      ok: true,
      path,
      ...(savedAt ? { savedAt } : {}),
      expiresAt: timing.expiresAt,
      expiresInSeconds,
      advice: `Token is valid locally until ${timing.expiresAt}; run login again after it expires.`
    }
  };
}

export function inspectStoredAuth(env: NodeJS.ProcessEnv = process.env, nowMs = Date.now()): AuthInspection {
  return inspectInternal(env, nowMs).inspection;
}

export function authReport(inspection: AuthInspection, source: string): AuthReport {
  return {
    ok: inspection.ok,
    source,
    status: inspection.status,
    ...(inspection.expiresAt ? { expiresAt: inspection.expiresAt } : {}),
    ...(inspection.advice ? { advice: inspection.advice } : {}),
    ...(inspection.error ? { error: inspection.error } : {})
  };
}

export function invalidateStoredAuthSnapshot(token: string | undefined): void {
  if (token) invalidatedSnapshots.add(token);
}

export function readStoredAuthToken(env: NodeJS.ProcessEnv = process.env, nowMs = Date.now()): string | undefined {
  const result = inspectInternal(env, nowMs);
  if (!result.token || invalidatedSnapshots.has(result.token)) return undefined;
  if (result.inspection.status === "valid" || (result.inspection.status === "unknown" && result.inspection.ok)) {
    return result.token;
  }
  return undefined;
}

export async function saveStoredAuth(
  input: { token: string; methodId: string; userName?: string },
  env: NodeJS.ProcessEnv = process.env
): Promise<StoredAuth> {
  const timing = validateJwtTokenTiming(input.token);
  if (timing.kind === "expired") {
    throw new Error(`Refusing to save an expired WorkBuddy token (expired at ${timing.expiresAt}). ${loginHint()}`);
  }
  if (timing.kind === "invalid") {
    throw new Error(`Refusing to save a WorkBuddy token with abnormal timing: ${timing.reason}. ${loginHint()}`);
  }
  const record: StoredAuth = {
    version: 1,
    token: input.token,
    methodId: input.methodId,
    ...(input.userName !== undefined ? { userName: input.userName } : {}),
    savedAt: now(),
    ...(timing.kind === "valid" ? { expiresAt: timing.expiresAt } : {})
  };
  const path = authStorePath(env);
  await atomicWriteJson(path, record);
  await chmod(path, 0o600).catch(() => undefined);
  invalidatedSnapshots.delete(input.token);
  return record;
}
