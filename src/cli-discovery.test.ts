import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { defaultCliPath } from "./cli-discovery.js";

const CLI_SEGMENTS = ["resources", "app.asar.unpacked", "cli", "bin", "codebuddy"];
const candidate = (root: string): string => resolve(root, ...CLI_SEGMENTS);
const never = (): boolean => false;

describe("defaultCliPath", () => {
  it("prefers an explicit CLI path", () => {
    expect(defaultCliPath({ WORKBUDDY_CLI_PATH: "C:\\custom\\codebuddy" }, never)).toBe("C:\\custom\\codebuddy");
    expect(defaultCliPath({ CODEBUDDY_CLI_PATH: "C:\\custom\\cbc" }, never)).toBe("C:\\custom\\cbc");
  });

  it("probes WORKBUDDY_HOME before Program Files", () => {
    const workbuddyHome = join(tmpdir(), "workbuddy-home");
    const programFiles = join(tmpdir(), "workbuddy-pf");
    const wanted = candidate(workbuddyHome);
    const programFilesCandidate = candidate(join(programFiles, "WorkBuddy"));
    expect(defaultCliPath(
      { WORKBUDDY_HOME: workbuddyHome, ProgramFiles: programFiles },
      (path) => path === wanted || path === programFilesCandidate
    )).toBe(wanted);
  });

  it("finds the Program Files copy", () => {
    const programFiles = join(tmpdir(), "workbuddy-pf");
    const wanted = candidate(join(programFiles, "WorkBuddy"));
    expect(defaultCliPath({ ProgramFiles: programFiles }, (path) => path === wanted)).toBe(wanted);
  });

  it("falls back to WORKBUDDY_HOME, then Program Files, then the user home", () => {
    const workbuddyHome = join(tmpdir(), "workbuddy-home");
    const programFiles = join(tmpdir(), "workbuddy-pf");
    expect(defaultCliPath({ WORKBUDDY_HOME: workbuddyHome, ProgramFiles: programFiles }, never))
      .toBe(candidate(workbuddyHome));
    expect(defaultCliPath({ ProgramFiles: programFiles }, never)).toBe(candidate(join(programFiles, "WorkBuddy")));
    expect(defaultCliPath({}, never)).toBe(candidate(join(homedir(), "WorkBuddy")));
  });
});
