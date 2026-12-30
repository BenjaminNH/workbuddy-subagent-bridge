import { spawn, spawnSync, type ChildProcess } from "node:child_process";

const isWindows = process.platform === "win32";

function isExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

export function killProcessTreeSync(child: ChildProcess, signal: NodeJS.Signals = "SIGKILL"): void {
  if (isExited(child)) return;
  const pid = child.pid;
  try {
    if (isWindows) {
      if (pid) {
        spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
          windowsHide: true,
          stdio: "ignore",
          timeout: 2000
        });
      }
      child.kill();
      return;
    }
    if (pid) {
      try {
        process.kill(-pid, signal);
        return;
      } catch {
        // Fall back to the direct child when it has no process group.
      }
    }
    child.kill(signal);
  } catch {
    // Best-effort cleanup on process exit.
  }
}

export async function terminateProcessTree(
  child: ChildProcess,
  options: { graceMs?: number; timeoutMs?: number } = {}
): Promise<void> {
  if (isExited(child)) return;
  const timeoutMs = options.timeoutMs ?? 3000;
  const graceMs = options.graceMs ?? 500;
  let resolveExited!: () => void;
  const exited = new Promise<void>((resolve) => {
    resolveExited = resolve;
  });
  if (isExited(child)) resolveExited();
  else child.once("exit", () => resolveExited());

  if (isWindows) {
    const pid = child.pid;
    if (pid) {
      let resolveKiller!: () => void;
      const killerDone = new Promise<void>((resolve) => {
        resolveKiller = resolve;
      });
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore"
      });
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolveKiller();
      };
      const timer = setTimeout(() => {
        killer.kill();
        finish();
      }, timeoutMs);
      timer.unref?.();
      killer.once("exit", finish);
      killer.once("error", finish);
      await killerDone;
    }
    if (!isExited(child)) child.kill();
  } else {
    const signal = (value: NodeJS.Signals): void => {
      const pid = child.pid;
      try {
        if (pid) process.kill(-pid, value);
        else child.kill(value);
      } catch {
        try {
          child.kill(value);
        } catch {
          // The process may already have exited.
        }
      }
    };
    signal("SIGTERM");
    if (graceMs > 0) await Promise.race([exited, delay(graceMs)]);
    if (!isExited(child)) signal("SIGKILL");
  }

  await Promise.race([exited, delay(timeoutMs)]);
  if (!isExited(child)) child.kill();
}
