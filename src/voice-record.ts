import { SetupError } from "./config";

function startRecorder(binary: string, audioPath: string, maxSeconds: number) {
  try {
    return Bun.spawn([binary, "-q", "-r", "16000", "-c", "1", "-b", "16", "-e", "signed-integer",
      "-t", "wav", audioPath, "trim", "0", String(maxSeconds)], {
      stdin: "ignore", stdout: "ignore", stderr: "inherit",
    });
  } catch (cause) {
    throw new SetupError("SoX rec를 시작하지 못했습니다. 설치 상태를 확인하세요.", { cause });
  }
}

export async function recordVoice(binary: string, audioPath: string, maxSeconds: number, signal: AbortSignal): Promise<void> {
  if (!Number.isInteger(maxSeconds) || maxSeconds < 1 || maxSeconds > 120) {
    throw new SetupError("녹음 시간은 1초에서 120초 사이의 정수로 지정하세요.");
  }
  const cancelled = new DOMException("녹음을 취소했습니다.", "AbortError");
  if (signal.aborted) throw cancelled;

  const { stdin } = process;
  const interactive = stdin.isTTY;
  const wasRaw = stdin.isRaw;
  const wasFlowing = stdin.readableFlowing;
  const child = startRecorder(binary, audioPath, maxSeconds);
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let keyboardCancelled = false;
  function stop() {
    if (killTimer) return;
    child.kill("SIGINT");
    killTimer = setTimeout(() => child.kill("SIGKILL"), 1500);
  }
  function onData(data: Buffer | string) {
    const input = data.toString();
    if (input.includes("\x03")) keyboardCancelled = true;
    if (keyboardCancelled || /[\r\n]/.test(input)) stop();
  }
  const deadline = setTimeout(stop, maxSeconds * 1000);
  signal.addEventListener("abort", stop, { once: true });
  try {
    if (interactive) {
      if (!wasRaw) stdin.setRawMode(true);
      stdin.on("data", onData);
      stdin.resume();
    }
    const enterHint = interactive ? " Enter를 누르면 녹음을 마칩니다." : "";
    process.stderr.write(`녹음 중 (최대 ${maxSeconds}초).${enterHint} Ctrl+C로 취소할 수 있습니다.\n`);
    const exitCode = await child.exited;
    if (signal.aborted || keyboardCancelled) throw cancelled;
    if (exitCode !== 0) {
      throw new SetupError(`녹음에 실패했습니다 (${child.signalCode ?? exitCode}). 마이크 연결과 접근 권한을 확인하세요.`);
    }
    if (Bun.file(audioPath).size <= 44) throw new SetupError("녹음된 음성이 없습니다.");
  } finally {
    clearTimeout(deadline);
    clearTimeout(killTimer);
    signal.removeEventListener("abort", stop);
    if (interactive) {
      stdin.off("data", onData);
      if (!wasRaw) stdin.setRawMode(false);
      if (!wasFlowing) stdin.pause();
    }
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await child.exited;
    }
  }
}
