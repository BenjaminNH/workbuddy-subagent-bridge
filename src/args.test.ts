import { afterEach, describe, expect, it, vi } from "vitest";
import { ArgsError, readOption, reportArgsError } from "./args.js";

describe("readOption", () => {
  it("returns the value after a flag", () => {
    expect(readOption(["--t3-home", "C:\\t3", "--json"], "--t3-home")).toBe("C:\\t3");
  });

  it("returns undefined when the flag is absent", () => {
    expect(readOption(["--json"], "--t3-home")).toBeUndefined();
  });

  it("rejects a flag at the end of the arguments", () => {
    expect(() => readOption(["--t3-home"], "--t3-home")).toThrowError(ArgsError);
    expect(() => readOption(["--t3-home"], "--t3-home")).toThrow("Option --t3-home requires a value.");
  });

  it("rejects another flag as the value", () => {
    expect(() => readOption(["--t3-home", "--json"], "--t3-home")).toThrow("Option --t3-home requires a value.");
  });
});

describe("reportArgsError", () => {
  const previousExitCode = process.exitCode;

  afterEach(() => {
    process.exitCode = previousExitCode;
    vi.restoreAllMocks();
  });

  it("sets exit code 2 for usage errors", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    process.exitCode = undefined;
    expect(reportArgsError(new ArgsError("Option --t3-home requires a value."))).toBe(true);
    expect(process.exitCode).toBe(2);
    expect(logged).toHaveBeenCalledWith("Option --t3-home requires a value.");
  });

  it("ignores other errors", () => {
    expect(reportArgsError(new Error("other"))).toBe(false);
    expect(process.exitCode).toBe(previousExitCode);
  });
});
