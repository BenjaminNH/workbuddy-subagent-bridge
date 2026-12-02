import { AcpClient } from "./acp-client.js";
import { saveStoredAuth } from "./auth-store.js";
import { defaultCliPath } from "./doctor.js";
import { defaultProductConfigPath } from "./model-catalog.js";
import { isRecord } from "./utils.js";

export interface LoginOptions {
  cliPath?: string;
  methodId?: string;
  productConfigPath?: string | null;
  onAuthUrl?: (url: string) => void;
}

export interface LoginResult {
  methodId: string;
  saved: boolean;
  user?: Record<string, unknown>;
}

// WorkBuddy's bundled CLI has no interactive TUI, so /login is unreachable.
// The ACP authenticate method runs the same browser login, then getUserInfo
// returns the access token. The bridge stores that token and passes it to
// child processes via CODEBUDDY_AUTH_TOKEN: the CLI's own at-rest credential
// file cannot be decrypted by later standalone processes in 5.11.
export async function login(options: LoginOptions = {}): Promise<LoginResult> {
  const methodId = options.methodId ?? "internal";
  const client = await AcpClient.start({
    cliPath: options.cliPath ?? defaultCliPath(),
    cwd: process.cwd(),
    permissionMode: "plan",
    productConfigPath: options.productConfigPath === undefined ? defaultProductConfigPath() : options.productConfigPath,
    noSessionPersistence: true,
    onNotification: (method, params) => {
      if (method !== "_codebuddy.ai/authUrl" || !isRecord(params) || typeof params.authUrl !== "string") return;
      options.onAuthUrl?.(params.authUrl);
    }
  });
  const stop = (): void => {
    void client.close().finally(() => process.exit(130));
  };
  process.once("SIGINT", stop);
  try {
    await client.authenticate(methodId);
    const info = await client.getUserInfo();
    const user = isRecord(info) && isRecord(info.userInfo) ? info.userInfo : undefined;
    const token = typeof user?.accessToken === "string" ? user.accessToken : undefined;
    if (!token) throw new Error("WorkBuddy login succeeded but returned no access token; run login again");
    const userName = typeof user?.userName === "string" ? user.userName : undefined;
    await saveStoredAuth({ token, methodId, userName });
    const { token: _token, accessToken: _accessToken, ...safeUser } = user ?? {};
    return { methodId, saved: true, user: safeUser };
  } finally {
    process.removeListener("SIGINT", stop);
    await client.close();
  }
}
