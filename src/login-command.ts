import { ArgsError, readOption, reportArgsError } from "./args.js";
import { login } from "./login.js";

export async function runLoginCommand(args: string[]): Promise<void> {
  try {
    const method = readOption(args, "--method") ?? "internal";
    const cliPath = readOption(args, "--cli-path");
    const rawTimeout = readOption(args, "--timeout");
    let timeoutMs: number | undefined;
    if (rawTimeout !== undefined) {
      const seconds = Number(rawTimeout);
      if (!Number.isFinite(seconds) || seconds <= 0) {
        throw new ArgsError("Option --timeout requires a positive number of seconds.");
      }
      timeoutMs = seconds * 1000;
    }
    const json = args.includes("--json");
    if (!json) {
      process.stdout.write("正在启动 WorkBuddy 登录...\n浏览器未自动打开时，下方会显示登录链接；完成授权前请保持窗口运行，按 Ctrl+C 取消。\n\n");
    }
    const result = await login({
      cliPath,
      methodId: method,
      timeoutMs,
      onAuthUrl: (url) => {
        if (json) process.stderr.write(JSON.stringify({ event: "auth_url", url }) + "\n");
        else process.stdout.write(`如果浏览器没有自动打开，请访问：\n${url}\n\n`);
      }
    });
    if (json) console.log(JSON.stringify(result, null, 2));
    else console.log(`登录成功${result.user?.userName ? `：${String(result.user.userName)}` : ""}（凭据已保存）`);
  } catch (error) {
    if (reportArgsError(error)) return;
    const message = error instanceof Error ? error.message : String(error);
    console.error(message);
    process.exitCode = /cancelled/i.test(message) ? 130 : 1;
  }
}
