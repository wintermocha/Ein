import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";

export type Prompt = {
  question(prompt: string): Promise<string>;
  close(): void;
};

/** Keep one line queue for the entire review, including lines pasted in a burst. */
export function createPrompt(input: Readable, output: Writable, signal?: AbortSignal, interrupt?: () => void): Prompt {
  const reader = createInterface({ input, output });
  const lines: string[] = [];
  let ended = false;
  let failure: Error | undefined;
  let listening = true;
  let pending: { resolve: (line: string) => void; reject: (error: Error) => void } | undefined;

  const eofError = () => new Error("입력이 종료되었습니다. 대화형 터미널에서 명령을 다시 실행하세요.");
  const cancelError = () => new DOMException("입력이 취소되었습니다. 계속하려면 명령을 다시 실행하세요.", "AbortError");

  function flush(): void {
    if (!pending) return;
    if (failure) {
      const waiter = pending;
      pending = undefined;
      waiter.reject(failure);
    } else if (lines.length > 0) {
      const waiter = pending;
      pending = undefined;
      waiter.resolve(lines.shift()!);
    } else if (ended) {
      const waiter = pending;
      pending = undefined;
      waiter.reject(eofError());
    }
  }

  function detach(): void {
    if (!listening) return;
    listening = false;
    reader.off("line", onLine);
    reader.off("close", onEnd);
    reader.off("SIGINT", onInterrupt);
    reader.off("error", onReadError);
    output.off("error", onWriteError);
    signal?.removeEventListener("abort", onAbort);
  }

  function stop(error: Error): void {
    if (failure) return;
    failure = error;
    lines.length = 0;
    flush();
    detach();
    reader.close();
  }

  function onLine(line: string): void {
    lines.push(line);
    flush();
  }

  function onEnd(): void {
    ended = true;
    detach();
    // EOF must not discard lines already received before it.
    flush();
  }

  function onAbort(): void {
    stop(cancelError());
  }

  function onInterrupt(): void {
    onAbort();
    interrupt?.();
  }

  function onReadError(): void {
    stop(new Error("터미널 입력을 읽을 수 없습니다. 터미널을 확인하고 다시 실행하세요."));
  }

  function onWriteError(): void {
    stop(new Error("터미널에 질문을 표시할 수 없습니다. 터미널을 확인하고 다시 실행하세요."));
  }

  reader.on("line", onLine);
  reader.on("close", onEnd);
  reader.on("SIGINT", onInterrupt);
  reader.on("error", onReadError);
  output.on("error", onWriteError);
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();

  return {
    question(prompt: string): Promise<string> {
      if (signal?.aborted && !failure) onAbort();
      if (failure) return Promise.reject(failure);
      if (pending) return Promise.reject(new Error("이전 질문의 입력을 완료한 뒤 다음 질문을 표시하세요."));
      if (ended && lines.length === 0) return Promise.reject(eofError());
      return new Promise((resolve, reject) => {
        pending = { resolve, reject };
        // readline also needs the prompt for cursor movement and line redraws.
        try { reader.setPrompt(prompt); output.write(prompt); }
        catch { onWriteError(); }
        flush();
      });
    },
    close(): void {
      stop(new Error("입력 창이 닫혔습니다. 계속하려면 명령을 다시 실행하세요."));
    },
  };
}
