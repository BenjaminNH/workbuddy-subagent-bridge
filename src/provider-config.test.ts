import { describe, expect, it } from "vitest";
import { applyProviderConfig, providerConfigHints, type ProviderConfig } from "./provider-config.js";

const CONFIG: ProviderConfig = {
  version: 2,
  cliPath: "D:\\WorkBuddy\\versions\\5.12.3\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy",
  workbuddyHome: "D:\\WorkBuddy",
  authPath: "D:\\auth\\auth.json",
  workbuddyDataDir: "D:\\data\\workbuddy",
  homeDir: "D:\\home",
  localAppData: "D:\\home\\AppData\\Local",
  appData: "D:\\home\\AppData\\Roaming"
};

describe("provider config env injection", () => {
  it("maps every field onto its environment variable", () => {
    const env: NodeJS.ProcessEnv = {};

    applyProviderConfig(CONFIG, env);

    expect(env.WORKBUDDY_CONFIG_CLI_PATH).toBe(CONFIG.cliPath);
    expect(env.WORKBUDDY_HOME).toBe(CONFIG.workbuddyHome);
    expect(env.WORKBUDDY_CLI_PATH).toBeUndefined();
    expect(env.WORKBUDDY_SUBAGENT_AUTH_PATH).toBe(CONFIG.authPath);
    expect(env.WORKBUDDY_DATA_DIR).toBe(CONFIG.workbuddyDataDir);
    expect(env.USERPROFILE).toBe(CONFIG.homeDir);
    expect(env.LOCALAPPDATA).toBe(CONFIG.localAppData);
    expect(env.APPDATA).toBe(CONFIG.appData);
  });

  it("leaves inherited values alone for malformed or empty fields", () => {
    const env: NodeJS.ProcessEnv = {
      WORKBUDDY_CLI_PATH: "D:\\inherited\\cli.js",
      USERPROFILE: "D:\\inherited\\home"
    };

    applyProviderConfig({
      version: 1,
      cliPath: "",
      workbuddyHome: 42,
      authPath: 42,
      workbuddyDataDir: null,
      homeDir: "   ",
      localAppData: {},
      appData: ["D:\\app"]
    }, env);

    expect(env.WORKBUDDY_CLI_PATH).toBe("D:\\inherited\\cli.js");
    expect(env.USERPROFILE).toBe("D:\\inherited\\home");
    expect(env.WORKBUDDY_CONFIG_CLI_PATH).toBeUndefined();
    expect(env.WORKBUDDY_HOME).toBeUndefined();
    expect(env.WORKBUDDY_SUBAGENT_AUTH_PATH).toBeUndefined();
    expect(env.WORKBUDDY_DATA_DIR).toBeUndefined();
    expect(env.LOCALAPPDATA).toBeUndefined();
    expect(env.APPDATA).toBeUndefined();
  });

  it("keeps an explicit user CLI path while exposing the config path as a hint", () => {
    const env: NodeJS.ProcessEnv = { WORKBUDDY_CLI_PATH: "D:\\inherited\\cli.js" };

    applyProviderConfig({ cliPath: CONFIG.cliPath, workbuddyHome: CONFIG.workbuddyHome }, env);

    expect(env.WORKBUDDY_CLI_PATH).toBe("D:\\inherited\\cli.js");
    expect(env.WORKBUDDY_CONFIG_CLI_PATH).toBe(CONFIG.cliPath);
    expect(env.WORKBUDDY_HOME).toBe(CONFIG.workbuddyHome);
  });

  it("clears ACC_PRODUCT_CONFIG_PATH even without a usable config", () => {
    for (const config of [CONFIG, undefined, null, "not an object", [1, 2]]) {
      const env: NodeJS.ProcessEnv = { ACC_PRODUCT_CONFIG_PATH: "D:\\gui\\config.json" };

      applyProviderConfig(config, env);

      expect(env.ACC_PRODUCT_CONFIG_PATH).toBeUndefined();
    }
  });
});

describe("providerConfigHints", () => {
  it("extracts only string CLI hints", () => {
    expect(providerConfigHints(CONFIG)).toEqual({
      cliPath: CONFIG.cliPath,
      workbuddyHome: CONFIG.workbuddyHome
    });
    expect(providerConfigHints({ cliPath: "", workbuddyHome: 42 })).toEqual({});
    expect(providerConfigHints(null)).toEqual({});
  });
});
