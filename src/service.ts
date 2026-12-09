import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import { einArgv, einCommand } from "./cli-invocation";
import { PublicSetupError } from "./config";
import { snifferEnvironment } from "./memory/sniffer";
import { ensurePrivateDirectory } from "./private-directory";
import { redactCredentials } from "./redaction";

const label = "com.wintermocha.ein.orchestrate";
const actions = z.enum(["install", "uninstall", "status", "restart", "logs"]);
const usage = `사용법: ${einCommand} service install|uninstall|status|restart|logs`;
const serviceMissing = 113; // launchctl print: failed to find the specified service.

function launchctl(...args: string[]) {
  const child = Bun.spawnSync(["launchctl", ...args], {
    env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 10_000,
  });
  if (child.exitCode === 0 || child.exitCode === serviceMissing) return child;
  throw new PublicSetupError("launchctl 명령에 실패했습니다. macOS에 로그인한 계정에서 서비스 상태와 로그를 확인하세요.", {
    cause: child.stderr.toString(),
  });
}

function xmlString(value: string): string {
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/u.test(value)) {
    throw new PublicSetupError("서비스 경로 또는 환경 변수에 사용할 수 없는 문자가 있습니다.");
  }
  return `<string>${value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll("\r", "&#13;")}</string>`;
}

function install(plist: string, domain: string, logs: readonly [string, string]) {
  if (existsSync(plist)) {
    throw new PublicSetupError("서비스 설정 파일이 이미 있습니다. 다시 설치하려면 먼저 service uninstall을 실행하세요.");
  }
  const [stdout, stderr] = logs;
  const home = homedir();
  const environment = {
    ...snifferEnvironment(),
    HOME: home,
    PATH: (process.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin").split(":").filter(isAbsolute).join(":"),
  };
  const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${xmlString(label)}
  <key>ProgramArguments</key><array>${[...einArgv(), "orchestrate"].map(xmlString).join("")}</array>
  <key>WorkingDirectory</key>${xmlString(home)}
  <key>EnvironmentVariables</key><dict>
    ${Object.entries(environment).map(([key, value]) => `<key>${key}</key>${xmlString(value)}`).join("\n    ")}
  </dict>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key>${xmlString(stdout)}
  <key>StandardErrorPath</key>${xmlString(stderr)}
</dict>
</plist>
`;
  mkdirSync(dirname(plist), { recursive: true, mode: 0o700 });
  mkdirSync(dirname(dirname(stdout)), { recursive: true, mode: 0o700 });
  ensurePrivateDirectory(dirname(stdout));
  writeFileSync(plist, content, { flag: "wx", mode: 0o600 });
  try {
    if (launchctl("bootstrap", domain, plist).exitCode !== 0) throw new Error("launchctl bootstrap found no service");
  } catch (cause) {
    // Leave nothing behind so the next install can start over.
    rmSync(plist, { force: true });
    throw new PublicSetupError("서비스를 등록하지 못해 설정 파일을 제거했습니다. macOS GUI 로그인 상태를 확인한 뒤 다시 설치하세요.", { cause });
  }
  console.log("Ein 서비스를 설치했습니다.");
}

export async function serviceCommand(args: readonly string[]): Promise<void> {
  if (args.length === 0 || (args.length === 1 && (args[0] === "--help" || args[0] === "-h"))) {
    console.log(usage);
    return;
  }
  const action = actions.safeParse(args[0]);
  if (!action.success || args.length !== 1) throw new PublicSetupError(usage);
  const uid = process.getuid?.();
  if (process.platform !== "darwin" || !uid) {
    throw new PublicSetupError("Ein 서비스는 macOS 로그인 계정에서 sudo 없이 사용할 수 있습니다.");
  }
  const home = homedir();
  const domain = `gui/${uid}`;
  const target = `${domain}/${label}`;
  const plist = join(home, "Library", "LaunchAgents", `${label}.plist`);
  const logDir = join(home, "Library", "Logs", "ein");
  const logs = [join(logDir, "orchestrate.stdout.log"), join(logDir, "orchestrate.stderr.log")] as const;
  switch (action.data) {
    case "install":
      return install(plist, domain, logs);
    case "status": {
      const result = launchctl("print", target);
      if (result.exitCode === 0) process.stdout.write(redactCredentials(result.stdout.toString()));
      else console.log(existsSync(plist) ? "서비스가 설치되어 있지만 등록되지 않았습니다." : "서비스가 설치되어 있지 않습니다.");
      return;
    }
    case "uninstall":
      // bootout exiting 113 means the service was already unloaded; other failures throw and keep the plist.
      if (launchctl("print", target).exitCode === 0) {
        try { launchctl("bootout", target); } catch (cause) {
          throw new PublicSetupError("서비스를 중지할 수 없어 설정 파일을 보존했습니다.", { cause });
        }
      }
      rmSync(plist, { force: true });
      console.log("Ein 서비스를 제거했습니다. 로그와 상태 데이터는 보존했습니다.");
      return;
    case "restart":
      if (launchctl("kickstart", "-k", target).exitCode !== 0) {
        throw new PublicSetupError("서비스가 등록되지 않았습니다. service install로 설치하세요.");
      }
      console.log("Ein 서비스를 다시 시작했습니다.");
      return;
    case "logs":
      for (const path of logs) {
        const log = Bun.file(path);
        console.log(`==> ${path} <==`);
        if (!(await log.exists())) { console.log("아직 로그가 없습니다."); continue; }
        const start = Math.max(0, log.size - 64 * 1024);
        const text = await log.slice(start).text();
        // Drop the partial first line of a truncated tail unless it is the only line there is.
        const firstBreak = text.indexOf("\n");
        const tail = start && firstBreak !== -1 ? text.slice(firstBreak + 1) : text;
        process.stdout.write(redactCredentials(tail.endsWith("\n") || !tail ? tail : `${tail}\n`));
      }
  }
}
