import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isAbsolute, dirname, join } from "node:path";
import { readStoredAuthToken } from "./auth-store.js";
import { resolveCliPath } from "./cli-discovery.js";
import {
  readT3Settings,
  resolveT3Home,
  t3SettingsPath,
  t3VersionPath,
  T3_PROVIDER_ID,
  type T3Settings
} from "./t3-settings.js";
import { providerConfigHints } from "./provider-config.js";
import { bridgePackageVersion, type ProviderConfig } from "./t3-install.js";
import { isRecord } from "./utils.js";

export type T3DoctorCheckSource = "provider-config" | "environment";

export interface T3DoctorReport {
  ok: boolean;
  t3: { ok: boolean; home: string; version?: string; settingsPath: string; error?: string };
  provider: {
    ok: boolean;
    id: string;
    driver?: string;
    commandPath?: string;
    commandArgs?: string[];
    // provider-config.json is written next to the copied wrapper and records the
    // paths the wrapper actually uses; the current environment may differ.
    configPath?: string;
    configStatus?: "loaded" | "missing" | "invalid" | "unavailable";
    configError?: string;
    bridgeVersion?: string;
    bridgeVersionOk?: boolean;
    error?: string;
  };
  workbuddy: {
    ok: boolean;
    cliPath: string;
    configuredCliPath?: string;
    source: T3DoctorCheckSource;
    installRoot?: string;
    version?: string;
    error?: string;
  };
  auth: { ok: boolean; source: T3DoctorCheckSource; error?: string };
}

interface ProviderConfigRead {
  config?: ProviderConfig;
  status: "loaded" | "missing" | "invalid";
  error?: string;
}

async function readProviderConfig(path: string): Promise<ProviderConfigRead> {
  if (!existsSync(path)) return { status: "missing" };
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    if (
      !isRecord(parsed)
      || typeof parsed.cliPath !== "string"
      || !parsed.cliPath
      || typeof parsed.authPath !== "string"
      || !parsed.authPath
    ) {
      return { status: "invalid", error: "provider-config.json needs string cliPath and authPath fields." };
    }
    return { status: "loaded", config: parsed as unknown as ProviderConfig };
  } catch (error) {
    return { status: "invalid", error: error instanceof Error ? error.message : String(error) };
  }
}

export async function runT3Doctor(options: { t3Home?: string } = {}): Promise<T3DoctorReport> {
  const home = resolveT3Home(options.t3Home);
  const settingsPath = t3SettingsPath(home);
  const environmentResolution = resolveCliPath();
  const report: T3DoctorReport = {
    ok: false,
    t3: { ok: false, home, settingsPath },
    provider: { ok: false, id: T3_PROVIDER_ID },
    workbuddy: {
      ok: environmentResolution.found,
      cliPath: environmentResolution.path,
      source: "environment",
      installRoot: environmentResolution.installRoot,
      version: environmentResolution.version
    },
    auth: { ok: false, source: "environment" }
  };
  if (!report.workbuddy.ok) report.workbuddy.error = "WorkBuddy CLI not found; set WORKBUDDY_CLI_PATH.";
  report.auth = readStoredAuthToken()
    ? { ok: true, source: "environment" }
    : { ok: false, source: "environment", error: "Run workbuddy-t3 login first." };

  try {
    report.t3.version = (await readFile(t3VersionPath(home), "utf8")).trim() || undefined;
  } catch {
    // Version is informational; a fresh install may not have written it yet.
  }
  if (!existsSync(home)) {
    report.t3.error = `T3 Code home not found at ${home}.`;
    report.provider.error = `Cannot inspect the provider because T3 Code home was not found at ${home}.`;
    return report;
  }
  let settings: T3Settings;
  try {
    settings = await readT3Settings(settingsPath);
    report.t3.ok = true;
  } catch (error) {
    report.t3.error = error instanceof Error ? error.message : String(error);
    report.provider.error = `Cannot inspect the provider because T3 Code settings could not be read: ${report.t3.error}`;
    return report;
  }
  let configuredPaths: ProviderConfig | undefined;
  if (!isRecord(settings.providerInstances)) {
    report.provider.error = "T3 settings have no providerInstances.";
  } else {
    const entry = settings.providerInstances[T3_PROVIDER_ID];
    if (!isRecord(entry)) {
      report.provider.error = `Provider '${T3_PROVIDER_ID}' is not installed.`;
    } else {
      const config = isRecord(entry.config) ? entry.config : undefined;
      const commandPath = typeof config?.commandPath === "string" ? config.commandPath : undefined;
      const commandArgs = Array.isArray(config?.commandArgs)
        ? config.commandArgs.filter((value): value is string => typeof value === "string")
        : undefined;
      report.provider = {
        ok: false,
        id: T3_PROVIDER_ID,
        driver: typeof entry.driver === "string" ? entry.driver : undefined,
        commandPath,
        commandArgs
      };
      const wrapperPath = commandArgs?.[0];
      if (wrapperPath) {
        // The wrapper lives at <providerDir>/dist/acp-provider.js and reads
        // <providerDir>/provider-config.json.
        const configPath = join(dirname(dirname(wrapperPath)), "provider-config.json");
        report.provider.configPath = configPath;
        const loaded = await readProviderConfig(configPath);
        report.provider.configStatus = loaded.status;
        if (loaded.error) report.provider.configError = loaded.error;
        configuredPaths = loaded.config;
      } else {
        report.provider.configStatus = "unavailable";
      }
      if (entry.driver !== "acpRegistry") report.provider.error = "Provider driver must be acpRegistry.";
      else if (config?.source !== "local") report.provider.error = "Provider source must be local.";
      else if (!commandPath) report.provider.error = "Provider commandPath is missing.";
      else if (isAbsolute(commandPath) && !existsSync(commandPath)) report.provider.error = `Provider commandPath not found: ${commandPath}`;
      else if (!commandArgs?.[0]) report.provider.error = "Provider commandArgs[0] is missing.";
      else if (!existsSync(commandArgs[0])) report.provider.error = `Provider wrapper not found: ${commandArgs[0]}`;
      else report.provider.ok = true;
    }
  }
  if (configuredPaths) {
    // The wrapper is copied separately from npm. A config written by an older
    // package means T3 still launches the old resolver even if paths look valid.
    const currentBridgeVersion = bridgePackageVersion();
    report.provider.bridgeVersion = configuredPaths.bridgeVersion;
    report.provider.bridgeVersionOk = configuredPaths.bridgeVersion === currentBridgeVersion;
    if (!configuredPaths.bridgeVersion) {
      report.provider.ok = false;
      report.provider.error = "Provider wrapper version is missing; run `workbuddy-t3 install` to update the copied wrapper.";
    } else if (!report.provider.bridgeVersionOk) {
      report.provider.ok = false;
      report.provider.error = `Provider wrapper was installed by ${configuredPaths.bridgeVersion}; run \`workbuddy-t3 install\` to update it to ${currentBridgeVersion}.`;
    }
    // The wrapper loads provider-config.json and overrides its own environment,
    // so health must reflect the baked paths rather than the caller's env. The
    // recorded cliPath is only a hint: WorkBuddy upgrades may have moved the
    // executable under workbuddyHome/versions/<version>.
    const configEnv: NodeJS.ProcessEnv = { ...process.env };
    delete configEnv.WORKBUDDY_CLI_PATH;
    delete configEnv.CODEBUDDY_CLI_PATH;
    delete configEnv.WORKBUDDY_CONFIG_CLI_PATH;
    delete configEnv.WORKBUDDY_HOME;
    const resolution = resolveCliPath({
      env: configEnv,
      hints: providerConfigHints(configuredPaths),
      registryRoots: () => []
    });
    report.workbuddy = {
      ok: resolution.found,
      cliPath: resolution.path,
      configuredCliPath: configuredPaths.cliPath,
      source: "provider-config",
      installRoot: resolution.installRoot,
      version: resolution.version
    };
    if (!report.workbuddy.ok) {
      const checked = resolution.attempts.slice(-8).map((path) => `  - ${path}`).join("\n");
      report.workbuddy.error = `WorkBuddy CLI not found for the installed provider.${checked ? ` Checked:\n${checked}` : ""}`;
    }
    report.auth = readStoredAuthToken({ WORKBUDDY_SUBAGENT_AUTH_PATH: configuredPaths.authPath })
      ? { ok: true, source: "provider-config" }
      : { ok: false, source: "provider-config", error: "Run workbuddy-t3 login first." };
  }
  report.ok = report.t3.ok && report.provider.ok && report.workbuddy.ok && report.auth.ok;
  return report;
}
