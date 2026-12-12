import { spawn } from "node:child_process";
import { basename } from "node:path";

export type CommandOptions = {
  input?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
};

/** A command that ran and exited unsuccessfully; callers can branch on the exit code. */
export class CommandExitError extends Error {
  constructor(message: string, readonly exitCode: number | null) { super(message); }
}

/** Keep product authentication, but never inherit a live Ein memory session. */
export function childEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (/^(EIN_SNIFFER_|HERDR_)/.test(key)) continue;
    if (/^(EIN|HOGU|SLACK)_(APP|BOT)_TOKEN$/.test(key)) continue;
    if (["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CODEX_THREAD_ID"].includes(key)) continue;
    env[key] = value;
  }
  env.EIN_SNIFFER_DELEGATION = "none";
  return env;
}

/** Literal argv only. No shell, bounded output, deadline, and cancellation. */
export async function runCommand(argv: string[], options: CommandOptions = {}): Promise<string> {
  const executable = argv[0];
  if (!executable || argv.some(arg => typeof arg !== "string" || arg.includes("\0"))) {
    throw new Error("실행 파일과 인자를 올바른 argv 배열로 지정하세요.");
  }
  if (options.signal?.aborted) throw new Error("작업이 취소되었습니다.");
  const timeoutMs = options.timeoutMs ?? 120_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error("timeoutMs는 양수여야 합니다.");
  return new Promise((resolve, reject) => {
    const child = spawn(executable, argv.slice(1), {
      cwd: options.cwd,
      env: options.env ?? childEnvironment(),
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      detached: process.platform !== "win32",
    });
    let settled = false;
    let failure: Error | undefined;
    let bytes = 0;
    const stdout: Buffer[] = [];
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const kill = (signal: NodeJS.Signals) => {
      try {
        if (process.platform !== "win32" && child.pid) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch { /* Already exited. */ }
    };
    const stop = (error: Error) => {
      if (failure || settled) return;
      failure = error;
      kill("SIGTERM");
      killTimer = setTimeout(() => {
        kill("SIGKILL");
        // A helper outside the process group can keep our pipes open, so "close" may
        // never arrive. Close our ends and fail instead of waiting on it.
        killTimer = setTimeout(() => {
          child.stdin.destroy();
          child.stdout.destroy();
          child.stderr.destroy();
          child.unref();
          finish(error);
        }, 250);
      }, 250);
    };
    const timeout = setTimeout(() => stop(new Error(`${basename(executable)} 실행 시간이 초과되었습니다.`)), timeoutMs);
    const abort = () => stop(new Error("작업이 취소되었습니다."));
    options.signal?.addEventListener("abort", abort, { once: true });
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      // A parent can close its pipes before a SIGTERM-resistant descendant exits.
      // Finish cancellation for the whole process group before dropping the timer.
      if (error) kill("SIGKILL");
      if (killTimer) clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve(Buffer.concat(stdout).toString("utf8"));
    };
    const count = (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 1024 * 1024) stop(new Error(`${basename(executable)} 출력이 1 MiB 제한을 넘었습니다.`));
    };
    child.stdout.on("data", (chunk: Buffer) => { count(chunk); if (!failure) stdout.push(chunk); });
    // Drain but never put provider stderr (which can contain prompts/credentials) in errors.
    child.stderr.on("data", count);
    child.stdin.on("error", error => { if ((error as NodeJS.ErrnoException).code !== "EPIPE") stop(error); });
    child.once("error", error => {
      const code = (error as NodeJS.ErrnoException).code;
      finish(new Error(`${basename(executable)} 실행 불가${code ? ` (${code})` : ""}. 설치 경로를 확인하세요.`));
    });
    child.once("close", (code, signal) => finish(failure ?? (code === 0 ? undefined :
      new CommandExitError(`${basename(executable)} 실행 실패 (${signal ?? code ?? "unknown"}). 전송을 중단했습니다.`, code))));
    if (options.signal?.aborted) abort();
    child.stdin.end(options.input ?? "");
  });
}
