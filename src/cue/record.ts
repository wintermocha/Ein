import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { resolve } from "node:path";
import { childEnvironment } from "./process";

const BYTES_PER_SECOND = 16_000 * 2;
const STOP_GRACE_MS = 2_000;
const TERMINATE_GRACE_MS = 250;
const MAX_LOG_BYTES = 1024 * 1024;

export interface RecordOptions {
  binary?: string;
  /** Cancel the operation; a recording must never be submitted afterwards. */
  signal?: AbortSignal;
  /** Finish normally before maxSeconds, allowing SoX to finalize the WAV. */
  stopSignal?: AbortSignal;
}

function checkSignals(options: RecordOptions): void {
  if (options.signal?.aborted) throw new Error("녹음이 취소되었습니다.");
  if (options.stopSignal?.aborted) throw new Error("녹음을 시작하기 전에 중지되었습니다. 다시 녹음하세요.");
}

/** Reject empty, truncated, or unfinalized files even when a recorder exits 0. */
async function validateRecording(path: string, maxSeconds: number): Promise<void> {
  let file: Awaited<ReturnType<typeof open>>;
  try { file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK); }
  catch { throw new Error("녹음된 오디오가 없습니다. 잠시 말한 뒤 Enter로 마쳐 주세요."); }
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size < 44) {
      throw new Error("녹음된 오디오가 없습니다. 잠시 말한 뒤 Enter로 마쳐 주세요.");
    }
    if (info.size > maxSeconds * BYTES_PER_SECOND + MAX_LOG_BYTES) {
      throw new Error("녹음 파일이 허용된 크기를 넘었습니다.");
    }
    const bytes = Buffer.alloc(info.size + 1);
    let used = 0;
    while (used < bytes.length) {
      const { bytesRead } = await file.read(bytes, used, Math.min(65_536, bytes.length - used), used);
      if (!bytesRead) break;
      used += bytesRead;
    }
    const invalid = () => new Error("녹음 파일이 정상적인 16 kHz mono PCM WAV로 마무리되지 않았습니다.");
    if (used !== info.size || bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 8, 12) !== "WAVE" || bytes.readUInt32LE(4) + 8 !== used) {
      throw invalid();
    }
    let offset = 12;
    let hasFormat = false;
    let audioBytes = 0;
    while (offset + 8 <= used) {
      const name = bytes.toString("ascii", offset, offset + 4);
      const size = bytes.readUInt32LE(offset + 4);
      const start = offset + 8;
      if (start + size > used) throw invalid();
      if (name === "fmt ") {
        if (hasFormat || size < 16 || bytes.readUInt16LE(start) !== 1 ||
          bytes.readUInt16LE(start + 2) !== 1 || bytes.readUInt32LE(start + 4) !== 16_000 ||
          bytes.readUInt32LE(start + 8) !== BYTES_PER_SECOND || bytes.readUInt16LE(start + 12) !== 2 ||
          bytes.readUInt16LE(start + 14) !== 16) throw invalid();
        hasFormat = true;
      } else if (name === "data") {
        if (!hasFormat || size % 2 !== 0) throw invalid();
        audioBytes += size;
      }
      offset = start + size + (size % 2);
    }
    if (offset !== used || !hasFormat) throw invalid();
    if (!audioBytes) throw new Error("녹음된 오디오가 없습니다. 잠시 말한 뒤 Enter로 마쳐 주세요.");
    if (audioBytes > maxSeconds * BYTES_PER_SECOND) throw new Error("녹음이 최대 길이를 넘었습니다.");
  } finally {
    await file.close();
  }
}

/** Record until Enter/stopSignal or the upper bound; signal is cancellation. */
export async function recordAudio(path: string, maxSeconds: number, options: RecordOptions = {}): Promise<void> {
  if (!Number.isInteger(maxSeconds) || maxSeconds < 1 || maxSeconds > 120) {
    throw new Error("최대 녹음 길이는 1~120초의 정수로 지정하세요.");
  }
  const binary = options.binary ?? "rec";
  if (typeof binary !== "string" || !binary.trim() || /[\x00-\x1f\x7f]/.test(binary) ||
    typeof path !== "string" || !path.trim() || path.includes("\0")) {
    throw new Error("녹음 프로그램과 출력 경로를 올바르게 지정하세요.");
  }
  checkSignals(options);
  const outputPath = resolve(path);
  try {
    await lstat(outputPath);
    throw new Error("녹음 출력 파일이 이미 존재합니다. 새 경로를 지정하세요.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  checkSignals(options);

  await new Promise<void>((done, reject) => {
    const child = spawn(binary, [
      "-q", "-r", "16000", "-c", "1", "-b", "16", "-e", "signed-integer",
      outputPath, "trim", "0", String(maxSeconds),
    ], {
      env: childEnvironment(), stdio: ["ignore", "pipe", "pipe"],
      shell: false, detached: process.platform !== "win32",
    });
    let settled = false;
    let stopping = false;
    let failure: Error | undefined;
    let logBytes = 0;
    let stopTimer: ReturnType<typeof setTimeout> | undefined;
    let forceTimer: ReturnType<typeof setTimeout> | undefined;
    let reapTimer: ReturnType<typeof setTimeout> | undefined;

    const kill = (signal: NodeJS.Signals) => {
      try {
        if (process.platform !== "win32" && child.pid) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch { /* Already exited or not yet spawned. */ }
    };
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      if (stopTimer) clearTimeout(stopTimer);
      if (forceTimer) clearTimeout(forceTimer);
      if (reapTimer) clearTimeout(reapTimer);
      options.signal?.removeEventListener("abort", cancel);
      options.stopSignal?.removeEventListener("abort", stop);
      // A wrapper may close before its descendants. Never leave a microphone
      // helper in this operation's private process group after completion.
      kill("SIGKILL");
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (error) reject(error);
      else done();
    };
    const fail = (error: Error) => {
      if (settled || failure) return;
      failure = error;
      if (stopTimer) clearTimeout(stopTimer);
      kill("SIGTERM");
      forceTimer = setTimeout(() => kill("SIGKILL"), TERMINATE_GRACE_MS);
      // Bound cleanup even if a broken wrapper leaves inherited pipes open.
      reapTimer = setTimeout(() => { child.unref(); finish(failure); }, TERMINATE_GRACE_MS + 1_000);
    };
    const cancel = () => fail(new Error("녹음이 취소되었습니다."));
    const stop = () => {
      if (settled || failure || stopping) return;
      stopping = true;
      kill("SIGINT");
      stopTimer = setTimeout(() => fail(new Error("녹음 파일을 마무리하는 시간이 초과되었습니다.")), STOP_GRACE_MS);
    };
    // SoX's trim limits recorded samples. This only catches a stalled device
    // or recorder after allowing a short startup/finalization margin.
    const watchdog = setTimeout(() => fail(new Error("녹음 제한 시간이 초과되었습니다.")), maxSeconds * 1000 + 5_000);
    const drain = (chunk: Buffer) => {
      logBytes += chunk.length;
      if (logBytes > MAX_LOG_BYTES) fail(new Error("녹음 프로그램의 출력이 허용된 크기를 넘었습니다."));
    };
    child.stdout?.on("data", drain);
    child.stderr?.on("data", drain);
    child.once("spawn", () => {
      if (failure) kill("SIGTERM");
      else if (stopping) kill("SIGINT");
    });
    child.once("error", () => finish(new Error("녹음 프로그램을 실행할 수 없습니다. 설치 경로를 확인하세요.")));
    child.once("close", (code, signal) => {
      if (options.signal?.aborted) return finish(new Error("녹음이 취소되었습니다."));
      const successful = code === 0 || (stopping && (code === 130 || signal === "SIGINT"));
      finish(failure ?? (successful ? undefined : new Error("녹음 프로그램이 정상적으로 완료되지 않았습니다.")));
    });
    options.signal?.addEventListener("abort", cancel, { once: true });
    options.stopSignal?.addEventListener("abort", stop, { once: true });
    if (options.signal?.aborted) cancel();
    else if (options.stopSignal?.aborted) stop();
  });
  if (options.signal?.aborted) throw new Error("녹음이 취소되었습니다.");
  await validateRecording(outputPath, maxSeconds);
  if (options.signal?.aborted) throw new Error("녹음이 취소되었습니다.");
}
