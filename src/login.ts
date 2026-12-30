import { AcpClient, AcpError, DEFAULT_ACP_REQUEST_TIMEOUT_MS } from "./acp-client.js";
import { saveStoredAuth } from "./auth-store.js";
import { defaultCliPath } from "./doctor.js";
import { isRecord } from "./utils.js";

export const DEFAULT_LOGIN_TIMEOUT_MS = 180_000;

export interface LoginOptions {
  cliPath?: string;
  methodId?: string;
  productConfigPath?: string | null;
  onAuthUrl?: (url: string) => void;
  timeoutMs?: number;
}

export interface LoginResult {
  methodId: string;
  saved: boolean;
  expiresAt?: string;
  user?: Record<string, unknown>;
}

function configuredTimeout(timeoutMs: number | undefined): number {
  if (timeoutMs !== undefined) return timeoutMs;
  const raw = process.env.WORKBUDDY_LOGIN_TIMEOUT_MS?.trim();
  const parsed = raw ? Number(raw) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_LOGIN_TIMEOUT_MS;
}

export async function login(options: LoginOptions = {}): Promise<LoginResult> {
  const methodId = options.methodId ?? "internal";
  const timeoutMs = configuredTimeout(options.timeoutMs);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error("Login timeout must be a positive number of milliseconds.");
  }
  const controller = new AbortController();
  let timedOut = false;
  let interrupted = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onSigint = (): void => {
    interrupted = true;
    controller.abort();
  };
  process.once("SIGINT", onSigint);
  let client: AcpClient | undefined;
  let lastAuthUrl: string | undefined;
  const closeOnAbort = (): void => {
    void client?.close();
  };
  controller.signal.addEventListener("abort", closeOnAbort, { once: true });
  try {
    client = await AcpClient.start({
      cliPath: options.cliPath ?? defaultCliPath(),
      cwd: process.cwd(),
      permissionMode: "plan",
      productConfigPath: options.productConfigPath === undefined ? null : options.productConfigPath,
      noSessionPersistence: true,
      includeStoredAuth: false,
      requestTimeoutMs: Math.min(timeoutMs, DEFAULT_ACP_REQUEST_TIMEOUT_MS),
      signal: controller.signal,
      onNotification: (method, params) => {
        if (method !== "_codebuddy.ai/authUrl" || !isRecord(params) || typeof params.authUrl !== "string") return;
        if (!params.authUrl || params.authUrl === lastAuthUrl) return;
        lastAuthUrl = params.authUrl;
        options.onAuthUrl?.(params.authUrl);
      }
    });
    await client.authenticate(methodId);
    const info = await client.getUserInfo();
    const user = isRecord(info) && isRecord(info.userInfo) ? info.userInfo : undefined;
    const token = typeof user?.accessToken === "string"
      ? user.accessToken
      : typeof user?.token === "string"
        ? user.token
        : undefined;
    if (!token) throw new Error("WorkBuddy login succeeded but returned no access token; run login again");
    const userName = typeof user?.userName === "string" ? user.userName : undefined;
    const stored = await saveStoredAuth({ token, methodId, userName });
    const safeUser = Object.fromEntries(
      Object.entries(user ?? {}).filter(([key]) => !/(token|authorization|credential|secret)/i.test(key))
    );
    return {
      methodId,
      saved: true,
      ...(stored.expiresAt ? { expiresAt: stored.expiresAt } : {}),
      user: safeUser
    };
  } catch (error) {
    if (timedOut) {
      throw new Error(
        `WorkBuddy login timed out after ${Math.round(timeoutMs / 1000)}s waiting for authorization; no credentials were saved. Run login again when ready.`
      );
    }
    if (interrupted) throw new Error("WorkBuddy login cancelled; no credentials were saved.");
    if (error instanceof AcpError && error.timeout && error.method === "initialize") {
      throw new Error(`WorkBuddy login did not become ready: ${error.message}. No credentials were saved.`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    process.removeListener("SIGINT", onSigint);
    controller.signal.removeEventListener("abort", closeOnAbort);
    await client?.close();
  }
}
