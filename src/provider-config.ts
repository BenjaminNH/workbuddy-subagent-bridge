export interface ProviderConfig {
  version: 1 | 2;
  cliPath: string;
  workbuddyHome?: string;
  bridgeVersion?: string;
  authPath: string;
  workbuddyDataDir: string;
  homeDir: string;
  localAppData: string;
  appData: string;
}

export interface ProviderConfigHints {
  cliPath?: string;
  workbuddyHome?: string;
}

// T3 Code starts the wrapper with a filtered environment, so install writes the
// paths it discovered into provider-config.json and the wrapper replays them
// into its own process.env before any lookup runs.
//
// The recorded cliPath is deliberately not exposed as WORKBUDDY_CLI_PATH:
// that variable is the user's explicit override. The provider path is a hint
// for the resolver, which can recover when WorkBuddy upgrades to a versioned
// directory.
const ENV_BY_FIELD = {
  cliPath: "WORKBUDDY_CONFIG_CLI_PATH",
  workbuddyHome: "WORKBUDDY_HOME",
  authPath: "WORKBUDDY_SUBAGENT_AUTH_PATH",
  workbuddyDataDir: "WORKBUDDY_DATA_DIR",
  homeDir: "USERPROFILE",
  localAppData: "LOCALAPPDATA",
  appData: "APPDATA"
} as const satisfies Record<string, string>;

const CONFIG_FIELDS = Object.keys(ENV_BY_FIELD) as (keyof typeof ENV_BY_FIELD)[];

export function providerConfigHints(config: unknown): ProviderConfigHints {
  if (config === null || typeof config !== "object" || Array.isArray(config)) return {};
  const record = config as Record<string, unknown>;
  const hints: ProviderConfigHints = {};
  if (typeof record.cliPath === "string" && record.cliPath.trim()) hints.cliPath = record.cliPath;
  if (typeof record.workbuddyHome === "string" && record.workbuddyHome.trim()) {
    hints.workbuddyHome = record.workbuddyHome;
  }
  return hints;
}

/**
 * Apply a provider-config.json payload to an environment object.
 *
 * ACC_PRODUCT_CONFIG_PATH is cleared unconditionally: it points at the GUI
 * install, and a stale value from an outer shell would override the catalog the
 * provider was installed with even when no config file exists.
 */
export function applyProviderConfig(config: unknown, env: NodeJS.ProcessEnv): void {
  delete env.ACC_PRODUCT_CONFIG_PATH;
  if (config === null || typeof config !== "object" || Array.isArray(config)) return;
  const record = config as Record<string, unknown>;
  for (const field of CONFIG_FIELDS) {
    const value = record[field];
    // Missing, malformed, or empty fields keep the inherited environment; only a
    // real value from the config is authoritative.
    if (typeof value === "string" && value.trim()) env[ENV_BY_FIELD[field]] = value;
  }
}
