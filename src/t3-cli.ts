#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readOption, reportArgsError } from "./args.js";
import { runLoginCommand } from "./login-command.js";
import { defaultProductConfigPath, readFullModelCatalog, readLiveModelCatalog } from "./model-catalog.js";
import { installT3, planT3Install, uninstallT3 } from "./t3-install.js";
import { buildProviderEntry } from "./t3-settings.js";
import { runT3Doctor } from "./t3-doctor.js";

const command = process.argv[2] ?? "help";
const args = process.argv.slice(3);
const json = args.includes("--json");

if (command === "install") {
  await runInstall();
} else if (command === "uninstall") {
  await runUninstall();
} else if (command === "print-config") {
  await runPrintConfig();
} else if (command === "doctor") {
  await runDoctorCommand();
} else if (command === "login") {
  await runLoginCommand(args);
} else if (command === "models") {
  await runModels();
} else if (command === "version") {
  await runVersion();
} else if (command === "help" || command === "--help" || command === "-h") {
  printHelp();
} else {
  console.error(`Unknown command: ${command}`);
  printHelp();
  process.exitCode = 2;
}

async function runInstall(): Promise<void> {
  try {
    const dryRun = args.includes("--dry-run");
    const result = await installT3({
      t3Home: readOption(args, "--t3-home"),
      providerDir: readOption(args, "--provider-dir"),
      copyProvider: !args.includes("--no-copy"),
      dryRun
    });
    if (json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(dryRun
        ? "Success: dry run completed; no files were changed."
        : "Success: WorkBuddy provider installed.");
      console.log("");
      console.log(`T3 settings: ${result.settingsPath}`);
      if (result.backup) console.log(`Backup: ${result.backup}`);
      console.log(`Provider: ${result.entry.displayName} (${result.entry.driver})`);
      console.log(`Command: ${result.commandPath} ${result.commandArgs.join(" ")}`);
      if (!dryRun) console.log("\nNext: quit and restart T3 Code, then select WorkBuddy as a provider.");
    }
  } catch (error) {
    if (reportArgsError(error)) return;
    fail(error, "WorkBuddy provider installation");
  }
}

async function runUninstall(): Promise<void> {
  try {
    const result = await uninstallT3(readOption(args, "--t3-home"));
    if (json) console.log(JSON.stringify(result, null, 2));
    else {
      console.log(result.removed ? `Removed provider from ${result.settingsPath}` : `Provider is not installed in ${result.settingsPath}`);
      if (result.backup) console.log(`Backup: ${result.backup}`);
      if (result.removed) console.log("Restart T3 Code to apply the change.");
    }
  } catch (error) {
    if (reportArgsError(error)) return;
    fail(error);
  }
}

async function runPrintConfig(): Promise<void> {
  try {
    const plan = planT3Install({
      t3Home: readOption(args, "--t3-home"),
      providerDir: readOption(args, "--provider-dir"),
      copyProvider: !args.includes("--no-copy")
    });
    const entry = buildProviderEntry(plan.commandPath, plan.commandArgs);
    console.log(JSON.stringify(entry, null, 2));
    if (!json) {
      console.error(`\nAdd this under providerInstances.workbuddy in ${plan.settingsPath}.`);
      if (plan.copyProvider) console.error("Run `workbuddy-t3 install` first to copy the provider wrapper.");
    }
  } catch (error) {
    if (reportArgsError(error)) return;
    fail(error);
  }
}

async function runDoctorCommand(): Promise<void> {
  try {
    const report = await runT3Doctor({ t3Home: readOption(args, "--t3-home") });
    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) process.exitCode = 1;
  } catch (error) {
    if (reportArgsError(error)) return;
    fail(error);
  }
}

async function runModels(): Promise<void> {
  try {
    const configPath = defaultProductConfigPath();
    if (!configPath) throw new Error("WorkBuddy product config not found; start WorkBuddy once.");
    const models = args.includes("--all")
      ? await readFullModelCatalog(configPath)
      : await readLiveModelCatalog(configPath);
    if (json) console.log(JSON.stringify(models, null, 2));
    else for (const model of models) console.log(`${model.modelId}\t${model.name}${model.isDefault ? "\t(default)" : ""}`);
  } catch (error) {
    fail(error);
  }
}

async function runVersion(): Promise<void> {
  const packagePath = join(dirname(fileURLToPath(import.meta.url)), "..", "package.json");
  const pkg = JSON.parse(await readFile(packagePath, "utf8")) as { version?: string };
  console.log(pkg.version ?? "unknown");
}

function fail(error: unknown, action?: string): void {
  const message = error instanceof Error ? error.message : String(error);
  console.error(action ? `Error: ${action} failed: ${message}` : message);
  process.exitCode = 1;
}

function printHelp(): void {
  console.log(`Usage: workbuddy-t3 <command> [options]

Commands:
  login                 Sign in to WorkBuddy and save the bridge token
  doctor                Check WorkBuddy, T3 Code settings, and the provider entry
  install               Install the WorkBuddy provider into T3 Code
  uninstall             Remove the WorkBuddy provider from T3 Code
  print-config          Print the T3 Code provider JSON without writing it
  models [--all]        List WorkBuddy models
  version               Print the package version

Options:
  --t3-home <path>      T3 Code home (default: T3CODE_HOME or ~/.t3)
  --provider-dir <path> Stable directory for the copied ACP wrapper
  --no-copy             Point at the installed package instead of copying the wrapper
  --dry-run             Show install output without changing files
  --method <id>         Login method: internal, external, iOA, selfhosted
  --json                Machine-readable output`);
}
