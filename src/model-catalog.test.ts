import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { defaultCatalogModelId, defaultProductConfigPath, readFullModelCatalog, readLiveModelCatalog } from "./model-catalog.js";

describe("readLiveModelCatalog", () => {
  it("uses the cli agent order and ignores unrelated product fields", async () => {
    const directory = await mkdtemp(join(tmpdir(), "workbuddy-catalog-"));
    const path = join(directory, "acc-product-config-v3.json");
    try {
      await writeFile(path, JSON.stringify({
        authentication: { token: "secret-token" },
        endpoint: "https://example.invalid",
        agents: [
          { name: "Explore", models: ["lite"] },
          { name: "cli", models: ["fast-model", { id: "glm-5.3" }, "fast-model"] }
        ],
        models: [
          { id: "glm-5.3", name: "GLM-5.3", descriptionEn: "English", credits: "x0.69" },
          { id: "fast-model", name: "快速", descriptionZh: "优先速度", descriptionEn: "Speed", credits: "x0.21", isDefault: true, supportsImages: true }
        ]
      }), "utf8");
      const models = await readLiveModelCatalog(path);
      expect(models.map((model) => model.modelId)).toEqual(["fast-model", "glm-5.3"]);
      expect(defaultCatalogModelId(models)).toBe("fast-model");
      expect(models[0]).toMatchObject({ description: "优先速度", source: "workbuddy-product-config" });
      expect(models[1]).toMatchObject({ description: "English" });
      expect(JSON.stringify(models)).not.toContain("secret-token");
      expect(JSON.stringify(models)).not.toContain("example.invalid");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("returns an empty catalog when the file or cli agent is missing", async () => {
    const directory = await mkdtemp(join(tmpdir(), "workbuddy-catalog-"));
    try {
      await expect(readLiveModelCatalog(join(directory, "missing.json"))).resolves.toEqual([]);
      const path = join(directory, "acc-product-config-v3.json");
      await writeFile(path, JSON.stringify({ models: [{ id: "fast-model", name: "快速" }] }), "utf8");
      await expect(readLiveModelCatalog(path)).resolves.toEqual([]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("defaultProductConfigPath", () => {
  it("finds a live per-process spill file written by WorkBuddy 5.11", async () => {
    const directory = await mkdtemp(join(tmpdir(), "workbuddy-spill-"));
    const cache = join(directory, "cache");
    await mkdir(cache, { recursive: true });
    const older = join(cache, "acc-product-config-v3-111-aaaaaaaa-1111-1111-1111-111111111111.json");
    const newer = join(cache, `acc-product-config-v3-${process.pid}-bbbbbbbb-2222-2222-2222-222222222222.json`);
    const template = join(cache, "acc-product-config-v3-tpl-cccccccccccccccc.json");
    try {
      for (const path of [older, newer, template]) await writeFile(path, "{}", "utf8");
      await utimes(older, new Date("2026-01-01T00:00:00Z"), new Date("2026-01-01T00:00:00Z"));
      await utimes(newer, new Date("2026-01-02T00:00:00Z"), new Date("2026-01-02T00:00:00Z"));
      await utimes(template, new Date("2026-01-03T00:00:00Z"), new Date("2026-01-03T00:00:00Z"));
      expect(defaultProductConfigPath({ WORKBUDDY_DATA_DIR: directory })).toBe(newer);
      const legacy = join(cache, "acc-product-config-v3.json");
      await writeFile(legacy, "{}", "utf8");
      expect(defaultProductConfigPath({ WORKBUDDY_DATA_DIR: directory })).toBe(legacy);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("prefers an explicit path and returns null when no config exists", async () => {
    const directory = await mkdtemp(join(tmpdir(), "workbuddy-spill-"));
    try {
      expect(defaultProductConfigPath({ ACC_PRODUCT_CONFIG_PATH: "/explicit/config.json", WORKBUDDY_DATA_DIR: directory })).toBe("/explicit/config.json");
      expect(defaultProductConfigPath({ WORKBUDDY_DATA_DIR: directory })).toBeNull();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("readFullModelCatalog", () => {
  it("keeps the current picker order and adds the richest cached catalog", async () => {
    const directory = await mkdtemp(join(tmpdir(), "workbuddy-full-catalog-"));
    const cache = join(directory, "cache");
    await mkdir(cache, { recursive: true });
    const current = join(cache, "acc-product-config-v3-111-aaaaaaaa-1111-1111-1111-111111111111.json");
    const richer = join(cache, "acc-product-config-v3-222-bbbbbbbb-2222-2222-2222-222222222222.json");
    try {
      await writeFile(current, JSON.stringify({
        agents: [{ name: "cli", models: ["fast-model"] }],
        models: [{ id: "fast-model", name: "快速", credits: "x0.15", isDefault: true }]
      }), "utf8");
      await writeFile(richer, JSON.stringify({
        agents: [{ name: "cli", models: ["auto"] }],
        models: [
          { id: "fast-model", name: "快速" },
          { id: "deepseek-v4.1-flash", name: "DeepSeek-V4.1-Flash", credits: "x0.10", supportsToolCall: true },
          { id: "glm-5.4", name: "GLM-5.4", credits: "x0.69" }
        ]
      }), "utf8");
      await expect(readLiveModelCatalog(current)).resolves.toHaveLength(1);
      const models = await readFullModelCatalog(current);
      expect(models.map((model) => model.modelId)).toEqual(["fast-model", "deepseek-v4.1-flash", "glm-5.4"]);
      expect(models[0]).toMatchObject({ name: "快速", isDefault: true });
      expect(models[1]).toMatchObject({ name: "DeepSeek-V4.1-Flash", credits: "x0.10" });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
