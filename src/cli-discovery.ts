import { execFileSync } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

const CLI_SEGMENTS = ["resources", "app.asar.unpacked", "cli", "bin", "codebuddy"];
const VERSIONS_DIR = "versions";

export type CliSource = "explicit" | "versioned" | "legacy" | "registry" | "fallback";

export interface CliResolution {
  path: string;
  found: boolean;
  source: CliSource;
  installRoot?: string;
  version?: string;
  attempts: string[];
}

export interface CliHints {
  cliPath?: string;
  workbuddyHome?: string;
}

export interface CliResolveOptions {
  env?: NodeJS.ProcessEnv;
  hints?: CliHints;
  isFile?: (path: string) => boolean;
  readdir?: (path: string) => string[];
  registryRoots?: () => string[];
}

function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function readDirectory(path: string): string[] {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}

function normalizeRoot(root: string): string {
  const fromCli = workbuddyHomeFromCliPath(root);
  return resolve(fromCli ?? root);
}

/**
 * Extract the WorkBuddy installation root from either supported CLI layout:
 *   <root>/resources/app.asar.unpacked/cli/bin/codebuddy
 *   <root>/versions/<version>/resources/app.asar.unpacked/cli/bin/codebuddy
 */
export function workbuddyHomeFromCliPath(path: string): string | undefined {
  const match = /^(.*?)[\\/](?:versions[\\/][^\\/]+[\\/])?resources[\\/]app\.asar\.unpacked[\\/]cli[\\/]bin[\\/]codebuddy$/i.exec(path);
  return match?.[1] ? resolve(match[1]) : undefined;
}

function installRootFromExecutable(path: string): string | undefined {
  const fromCli = workbuddyHomeFromCliPath(path);
  if (fromCli) return fromCli;
  const match = /^(.*?)[\\/](?:versions[\\/][^\\/]+[\\/])?[^\\/]+$/i.exec(path);
  return match?.[1] ? resolve(match[1]) : undefined;
}

function compareVersions(a: string, b: string): number {
  return a.localeCompare(b, "en", { numeric: true, sensitivity: "base" });
}

interface RootCandidate {
  root: string;
  registry: boolean;
}

function pushRoot(roots: RootCandidate[], root: string | undefined, registry = false): void {
  const value = root?.trim();
  if (!value) return;
  const normalized = normalizeRoot(value);
  const duplicate = roots.some((entry) =>
    process.platform === "win32"
      ? entry.root.toLowerCase() === normalized.toLowerCase()
      : entry.root === normalized
  );
  if (duplicate) return;
  roots.push({ root: normalized, registry });
}

function scanRoot(
  root: string,
  isFile: (path: string) => boolean,
  readdir: (path: string) => string[],
  attempts: string[]
): Omit<CliResolution, "attempts"> | undefined {
  const versions = readdir(join(root, VERSIONS_DIR))
    .slice()
    .sort(compareVersions)
    .reverse();
  for (const version of versions) {
    const candidate = join(root, VERSIONS_DIR, version, ...CLI_SEGMENTS);
    attempts.push(candidate);
    if (isFile(candidate)) {
      return {
        path: candidate,
        found: true,
        source: "versioned",
        installRoot: root,
        version
      };
    }
  }
  const legacy = join(root, ...CLI_SEGMENTS);
  attempts.push(legacy);
  if (isFile(legacy)) {
    return { path: legacy, found: true, source: "legacy", installRoot: root };
  }
  return undefined;
}

export function registryRootsFromOutput(output: string): string[] {
  const roots = new Set<string>();
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*(DisplayIcon|UninstallString|InstallLocation)\s+REG_(?:SZ|EXPAND_SZ)\s+(.+)$/i.exec(line);
    if (!match) continue;
    const kind = match[1].toLowerCase();
    const raw = match[2].trim();
    const unquoted = raw.startsWith('"')
      ? raw.slice(1, raw.indexOf('"', 1))
      : kind === "installlocation"
        ? raw
        : kind === "displayicon"
          ? raw.replace(/,\d+$/, "").trim()
          : raw.replace(/\s+\/.*$/, "").trim();
    if (kind === "installlocation") {
      if (unquoted) roots.add(resolve(unquoted));
      continue;
    }
    const clean = unquoted.replace(/,\d+$/, "");
    if (!/(?:^|[\\/])(?:WorkBuddy(?:-app)?|Uninstall WorkBuddy)\.exe$/i.test(clean)) continue;
    const root = installRootFromExecutable(clean);
    if (root) roots.add(root);
  }
  return [...roots];
}

function windowsRegistryRoots(): string[] {
  if (process.platform !== "win32") return [];
  const keys = [
    "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
    "HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall"
  ];
  const roots = new Set<string>();
  for (const key of keys) {
    try {
      const output = execFileSync("reg.exe", ["query", key, "/s", "/f", "WorkBuddy", "/d"], {
        encoding: "utf8",
        timeout: 2000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"]
      });
      const expanded = output.replace(/%([^%]+)%/g, (match, name: string) => process.env[name] ?? match);
      for (const root of registryRootsFromOutput(expanded)) {
        roots.add(root);
      }
    } catch {
      // Registry discovery is best-effort; normal roots and explicit paths remain.
    }
  }
  return [...roots];
}

/**
 * Resolve the WorkBuddy CLI without assuming a single install layout.
 *
 * Explicit environment paths win, but a stale explicit path is still useful as
 * a hint: WorkBuddy moves its CLI under <root>/versions/<version> after an
 * upgrade. provider-config paths are hints, never the final authority.
 */
export function resolveCliPath(options: CliResolveOptions = {}): CliResolution {
  const env = options.env ?? process.env;
  const isFile = options.isFile ?? isRegularFile;
  const readdir = options.readdir ?? readDirectory;
  const registryRoots = options.registryRoots ?? windowsRegistryRoots;
  const hints = options.hints ?? {};
  const attempts: string[] = [];
  const roots: RootCandidate[] = [];
  const explicit = env.WORKBUDDY_CLI_PATH?.trim() || env.CODEBUDDY_CLI_PATH?.trim();
  const configured = env.WORKBUDDY_CONFIG_CLI_PATH?.trim() || hints.cliPath?.trim();

  if (explicit) {
    attempts.push(explicit);
    if (isFile(explicit)) {
      return {
        path: explicit,
        found: true,
        source: "explicit",
        installRoot: workbuddyHomeFromCliPath(explicit),
        attempts
      };
    }
  }

  // Configuration roots and paths are hints. Scanning the root before using a
  // recorded exact path prevents an old-but-still-existing CLI from winning
  // over a newer versioned installation.
  pushRoot(roots, hints.workbuddyHome);
  pushRoot(roots, workbuddyHomeFromCliPath(configured ?? ""));
  pushRoot(roots, workbuddyHomeFromCliPath(explicit ?? ""));
  pushRoot(roots, env.WORKBUDDY_HOME);
  for (const root of [
    env.ProgramFiles ? join(env.ProgramFiles, "WorkBuddy") : undefined,
    env["ProgramFiles(x86)"] ? join(env["ProgramFiles(x86)"], "WorkBuddy") : undefined,
    env.LOCALAPPDATA ? join(env.LOCALAPPDATA, "Programs", "WorkBuddy") : undefined,
    env.LOCALAPPDATA ? join(env.LOCALAPPDATA, "WorkBuddy") : undefined,
    join(homedir(), "WorkBuddy")
  ]) {
    pushRoot(roots, root);
  }

  for (const entry of roots) {
    const found = scanRoot(entry.root, isFile, readdir, attempts);
    if (found) {
      return {
        ...found,
        source: entry.registry ? "registry" : found.source,
        attempts
      };
    }
  }

  // A configured exact path that is not under a standard resources layout is
  // still valid when it points at a regular file.
  if (configured && isFile(configured)) {
    return {
      path: configured,
      found: true,
      source: "explicit",
      installRoot: workbuddyHomeFromCliPath(configured),
      attempts
    };
  }

  for (const root of registryRoots()) {
    pushRoot(roots, root, true);
  }
  for (const entry of roots.filter((value) => value.registry)) {
    const found = scanRoot(entry.root, isFile, readdir, attempts);
    if (found) {
      return {
        ...found,
        source: "registry",
        attempts
      };
    }
  }

  const fallbackRoot =
    roots[0]?.root
    ?? (env.WORKBUDDY_HOME ? normalizeRoot(env.WORKBUDDY_HOME) : join(homedir(), "WorkBuddy"));
  const fallbackPath = join(fallbackRoot, ...CLI_SEGMENTS);
  attempts.push(fallbackPath);
  return {
    path: explicit || configured || fallbackPath,
    found: false,
    source: "fallback",
    attempts
  };
}

/**
 * Compatibility entry point for callers that only need the path.
 *
 * Existing callers pass an injected isFile function. The third argument is a
 * registry lookup hook so unit tests never read the host registry.
 */
export function defaultCliPath(
  env: NodeJS.ProcessEnv = process.env,
  isFile: (path: string) => boolean = isRegularFile,
  registryRoots: () => string[] = windowsRegistryRoots
): string {
  return resolveCliPath({ env, isFile, registryRoots }).path;
}
