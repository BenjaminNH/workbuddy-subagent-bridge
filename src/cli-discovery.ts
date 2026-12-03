import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const CLI_SEGMENTS = ["resources", "app.asar.unpacked", "cli", "bin", "codebuddy"];

// WorkBuddy is a Windows desktop app; its bundled CLI lives under the install
// root. Distribution users may install it in any of the common locations, so
// probe those in order instead of assuming a development checkout exists.
export function defaultCliPath(
  env: NodeJS.ProcessEnv = process.env,
  isFile: (path: string) => boolean = existsSync
): string {
  const explicit = env.WORKBUDDY_CLI_PATH?.trim() || env.CODEBUDDY_CLI_PATH?.trim();
  if (explicit) return explicit;
  const workbuddyHome = env.WORKBUDDY_HOME?.trim();
  const programFilesRoot = env.ProgramFiles ? join(env.ProgramFiles, "WorkBuddy") : undefined;
  const roots = [
    workbuddyHome,
    programFilesRoot,
    env["ProgramFiles(x86)"] ? join(env["ProgramFiles(x86)"], "WorkBuddy") : undefined,
    env.LOCALAPPDATA ? join(env.LOCALAPPDATA, "Programs", "WorkBuddy") : undefined,
    env.LOCALAPPDATA ? join(env.LOCALAPPDATA, "WorkBuddy") : undefined,
    join(homedir(), "WorkBuddy")
  ].filter((root): root is string => Boolean(root));
  for (const root of roots) {
    const candidate = resolve(root, ...CLI_SEGMENTS);
    if (isFile(candidate)) return candidate;
  }
  // Nothing found: still return the most likely path so callers report a
  // concrete location instead of an empty string.
  return resolve(workbuddyHome ?? programFilesRoot ?? join(homedir(), "WorkBuddy"), ...CLI_SEGMENTS);
}
