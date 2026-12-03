// Shared CLI option parsing. A missing value used to become undefined and a
// following flag such as `--json` silently became the value, so `--t3-home
// --json` turned into a bogus path. Treat both cases as usage errors.
export class ArgsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArgsError";
  }
}

export function readOption(argv: string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  if (index < 0) return undefined;
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new ArgsError(`Option ${flag} requires a value.`);
  }
  return value;
}

export function reportArgsError(error: unknown): boolean {
  if (!(error instanceof ArgsError)) return false;
  console.error(error.message);
  process.exitCode = 2;
  return true;
}
