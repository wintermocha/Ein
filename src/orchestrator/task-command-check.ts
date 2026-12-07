import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SetupError, type Config } from "../config";
import { commandSandbox } from "./command-sandbox";
import { stageBunReviewCache } from "./review-bun-cache";
import { isDeepStrictEqual, promisify } from "node:util";
import { redactCredentials } from "../redaction";
import type { CommandCheck, CommandEvidence } from "./task-checks";
import { guardWorker, terminateWorkerGroup, workerControl, WorkerCleanupError, type WorkerObserver } from "./worker-process";

const outputLimit = 256 * 1024;
const commandTimeout = 60_000;
const summaryLimit = 2000;
const exec = promisify(execFile);

async function checkStdout(pattern: string, stdout: Buffer, signal: AbortSignal) {
  // Match a POSIX extended expression in a bounded subprocess so an expensive expression
  // cannot stall the receiver's event loop. The pattern is data, including a leading '-'.
  const result = exec("/usr/bin/grep", ["-aEq", "-e", pattern], { env: { LC_ALL: "C" },
    signal, timeout: 1000, killSignal: "SIGKILL", maxBuffer: 4096 });
  result.child.stdin?.on("error", () => {}); // grep -q can stop reading at the first match.
  result.child.stdin?.end(stdout);
  try { await result; }
  catch (error) {
    signal.throwIfAborted();
    return error instanceof Error && "code" in error && error.code === 1
      ? "stdoutMatches와 일치하는 출력이 없습니다." : "stdoutMatches 정규식을 확인할 수 없습니다.";
  }
}

function summarize(bytes: Buffer) {
  const text = redactCredentials(Bun.stripANSI(bytes.toString("utf8"))).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/gu, "");
  return text.length <= summaryLimit ? text : text.slice(0, summaryLimit - 1) + "…";
}

export async function runCommandCheck(cwd: string, check: CommandCheck, signal: AbortSignal,
  observer?: WorkerObserver, config?: Config): Promise<CommandEvidence> {
  signal.throwIfAborted();
  const [executable, ...args] = check.command;
  if (!executable) throw new TypeError("command requires an executable");
  const home = await mkdtemp(join(tmpdir(), "ein-check-home-"));
  try {
    signal.throwIfAborted();
    const sandbox = await commandSandbox(cwd, home, executable, config);
    if (!sandbox) return { command: check.command, matched: false, exitCode: null, stdout: "", stderr: "",
      ...(check.stdoutMatches && { stdoutMatches: check.stdoutMatches }), failure: "검수 실행 파일을 찾을 수 없습니다." };
    signal.throwIfAborted();
    const cacheDir = isDeepStrictEqual(check.command, bunDependencyInstall.command) ? join(home, ".bun", "install", "cache") : undefined;
    if (cacheDir) await stageBunReviewCache(cwd, cacheDir, signal);
    signal.throwIfAborted();
    const child = spawn(sandbox.executable, [...sandbox.args, ...args], {
      cwd, detached: true, shell: false, stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: sandbox.path, HOME: home,
        ...(cacheDir && { BUN_INSTALL_CACHE_DIR: cacheDir }),
        TMPDIR: home, LANG: process.env.LANG ?? "C", EIN_SNIFFER_DELEGATION: "none", CI: "1" },
    });
    const pid = child.pid;
    const closed = once(child, "close").catch((error: unknown) => {
      if (error instanceof Error && "code" in error) return;
      throw error;
    });
    const guard = pid ? guardWorker(pid) : undefined;
    let termination: Promise<void> | undefined;
    const terminate = () => termination ??= (async () => {
      if (!pid) return;
      try { observer?.cleanupPending?.(pid); }
      finally { await terminateWorkerGroup(pid); }
    })();
    const stopped = Promise.withResolvers<void>();
    void stopped.promise.catch(() => {}); // Cleanup may reject before the guard is ready.
    let failure: string | undefined;
    const stop = (reason: string) => {
      if (failure) return;
      failure = reason;
      stopped.resolve();
    };
    const onAbort = () => stop("검수 명령이 취소됐습니다.");
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    let bytes = 0;
    const capture = (chunks: Buffer[], chunk: Buffer) => {
      if (failure) return;
      const remaining = outputLimit - bytes;
      chunks.push(chunk.subarray(0, remaining));
      bytes += chunk.byteLength;
      if (bytes > outputLimit) stop("검수 명령의 출력이 256 KiB를 초과했습니다.");
      else observer?.progress();
    };
    child.stdout.on("data", (chunk: Buffer) => capture(stdout, chunk));
    child.stderr.on("data", (chunk: Buffer) => capture(stderr, chunk));
    // Reap background descendants even if they keep their parent's output pipes open.
    child.once("exit", () => { void terminate().catch(stopped.reject); });
    let remainingMs = commandTimeout;
    let started = performance.now();
    const onTimeout = () => stop("검수 명령의 실행 시간이 60초를 초과했습니다.");
    let timer = setTimeout(onTimeout, remainingMs);
    try {
      if (observer && pid) {
        const control = workerControl(child, pid, () => {
          stopped.reject(new WorkerCleanupError());
          void terminate().catch(stopped.reject);
        });
        observer.process({ groupId: pid, async pause() {
          if (!await control.pause()) return false;
          clearTimeout(timer);
          remainingMs -= performance.now() - started;
          return true;
        }, async resume() {
          if (!await control.resume()) return false;
          started = performance.now();
          timer = setTimeout(onTimeout, Math.max(1, remainingMs));
          return true;
        } });
      }
      if (guard) await guard.ready;
      await Promise.race(guard ? [closed, stopped.promise, guard.lost] : [closed, stopped.promise]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      let confirmed = false;
      try {
        await terminate();
        confirmed = true;
        child.stdout.destroy();
        child.stderr.destroy();
        await closed;
      } catch (cause) {
        throw cause instanceof WorkerCleanupError ? cause : new WorkerCleanupError(cause);
      } finally {
        try { if (guard) await guard.close(confirmed); }
        catch (cause) { throw new WorkerCleanupError(cause); }
        finally { if (confirmed) observer?.process(undefined); }
      }
    }
    signal.throwIfAborted();
    const output = Buffer.concat(stdout);
    if (!failure && child.exitCode !== 0) failure = child.exitCode === null
      ? "검수 명령이 정상적으로 종료되지 않았습니다." : "검수 명령의 종료 코드가 0이 아닙니다.";
    if (!failure && check.stdoutMatches) failure = await checkStdout(check.stdoutMatches, output, signal);
    return { command: check.command, ...(check.stdoutMatches && { stdoutMatches: check.stdoutMatches }),
      matched: failure === undefined, exitCode: child.exitCode, stdout: summarize(output), stderr: summarize(Buffer.concat(stderr)),
      ...(failure && { failure }) };
  } finally { await rm(home, { recursive: true, force: true }); }
}

export const bunDependencyInstall: CommandCheck = {
  command: ["bun", "install", "--offline", "--frozen-lockfile", "--ignore-scripts", "--backend=copyfile"],
  reason: "검수 스냅샷의 Bun 잠금 파일로 임시 폴더에 의존성을 준비합니다.",
};

export async function prepareReviewDependencies(cwd: string, signal: AbortSignal, observer?: WorkerObserver, config?: Config) {
  const result = await runCommandCheck(cwd, bunDependencyInstall, signal, observer, config);
  if (!result.matched) {
    const detail = result.stderr.trim() || result.failure;
    throw new SetupError("검수 스냅샷의 잠금 파일에 맞는 의존성을 오프라인으로 준비할 수 없어 검수를 보류합니다." +
      (detail ? "\n" + detail : ""));
  }
}
