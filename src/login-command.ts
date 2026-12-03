import { readOption, reportArgsError } from "./args.js";
import { login } from "./login.js";

// Both CLIs expose login with the same output; keep the wording identical.
export async function runLoginCommand(args: string[]): Promise<void> {
  try {
    const method = readOption(args, "--method") ?? "internal";
    const cliPath = readOption(args, "--cli-path");
    const json = args.includes("--json");
    const result = await login({
      cliPath,
      methodId: method,
      onAuthUrl: (url) => {
        if (json) process.stderr.write(JSON.stringify({ event: "auth_url", url }) + "\n");
        else console.log(`如果浏览器没有自动打开，请访问：\n${url}\n`);
      }
    });
    if (json) console.log(JSON.stringify(result, null, 2));
    else console.log(`登录成功${result.user?.userName ? `：${String(result.user.userName)}` : ""}（凭据已保存）`);
  } catch (error) {
    if (reportArgsError(error)) return;
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
