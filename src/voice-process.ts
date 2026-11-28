import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { SetupError } from "./config";

export function voicePath(path: string): string {
  return path === "~" ? homedir() : path.startsWith("~/") ? join(homedir(), path.slice(2)) : resolve(path);
}

export function checkBinary(name: string): void {
  if (!Bun.which(name)) throw new SetupError(`실행 파일을 찾을 수 없습니다. 설치 또는 경로를 확인하세요 (${name}).`);
}

export function runVoiceProcess(argv: string[], signal: AbortSignal, options: { stdin?: string; cwd?: string } = {}): Promise<string> {
  signal.throwIfAborted();
  const [binary, ...args] = argv;
  if (!binary) throw new SetupError("실행 파일을 지정하세요.");
  const { EIN_APP_TOKEN, EIN_BOT_TOKEN, HOGU_APP_TOKEN, HOGU_BOT_TOKEN, ...env } = process.env;
  return new Promise((accept, reject) => {
    const child = execFile(binary, args, { cwd: options.cwd, env, signal, killSignal: "SIGKILL", maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        if (signal.aborted) return reject(signal.reason);
        if (!error) return accept(stdout);
        if (binary === "herdr") {
          const code = /"code"\s*:\s*"([a-z][a-z0-9_]{0,62})"/.exec(stderr)?.[1];
          return reject(new SetupError(`Herdr 실행 실패 (${code ?? error.code}). 세션과 대상 pane을 확인하세요.`));
        }
        reject(new SetupError(`${basename(binary)} 실행에 실패했습니다 (${error.code ?? error.signal ?? "error"}).`));
      });
    // A command can exit before consuming its input. Never include its argv or stderr in diagnostics.
    child.stdin?.on("error", error => {
      if (!("code" in error && error.code === "EPIPE")) reject(new SetupError("음성 입력을 실행기에 전달하지 못했습니다."));
    });
    child.stdin?.end(options.stdin);
  });
}
