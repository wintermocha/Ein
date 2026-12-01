import { describe, expect, test } from "bun:test";
import { getEventListeners } from "node:events";
import { PassThrough } from "node:stream";
import { createPrompt } from "../../src/cue/prompt";

function fixture(signal?: AbortSignal, terminal = false) {
  const input = new PassThrough();
  const output = new PassThrough();
  if (terminal) Object.assign(output, { isTTY: true, columns: 80 });
  let displayed = "";
  output.on("data", (chunk: Buffer) => { displayed += chunk.toString("utf8"); });
  const prompt = createPrompt(input, output, signal);
  return {
    input, output, prompt,
    displayed: () => displayed,
    close: () => { prompt.close(); input.destroy(); output.destroy(); },
  };
}

describe("voice review prompt", () => {
  test("keeps a pasted action, all edit lines, blank lines, and terminator in order", async () => {
    const io = fixture();
    try {
      const action = io.prompt.question("action> ");
      io.input.write("e\n첫째 줄\n\nsecond line\n.\n");
      expect(await action).toBe("e");
      expect(await io.prompt.question("edit> ")).toBe("첫째 줄");
      expect(await io.prompt.question("")).toBe("");
      expect(await io.prompt.question("")).toBe("second line");
      expect(await io.prompt.question("")).toBe(".");
      expect(io.displayed()).toBe("action> edit> ");
    } finally { io.close(); }
  });

  test("captures lines from construction even before the first question", async () => {
    const io = fixture();
    try {
      io.input.write("already queued\nanother\n");
      expect(await io.prompt.question("first> ")).toBe("already queued");
      expect(await io.prompt.question("second> ")).toBe("another");
      expect(io.displayed()).toBe("first> second> ");
    } finally { io.close(); }
  });

  test("EOF preserves queued lines and an unterminated last line, then rejects", async () => {
    const controller = new AbortController();
    const io = fixture(controller.signal);
    try {
      io.input.end("first\nlast without newline");
      expect(await io.prompt.question("")).toBe("first");
      expect(await io.prompt.question("")).toBe("last without newline");
      await expect(io.prompt.question("")).rejects.toThrow("입력이 종료");
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
      expect(io.output.listenerCount("error")).toBe(0);
    } finally { io.close(); }
  });

  test("EOF rejects a pending question instead of leaving it hanging", async () => {
    const io = fixture();
    try {
      const answer = io.prompt.question("answer> ");
      io.input.end();
      await expect(answer).rejects.toThrow("입력이 종료");
    } finally { io.close(); }
  });

  test("external abort rejects the pending question and removes listeners", async () => {
    const controller = new AbortController();
    const io = fixture(controller.signal);
    try {
      const answer = io.prompt.question("answer> ");
      controller.abort();
      await expect(answer).rejects.toThrow("입력이 취소");
      await expect(io.prompt.question("again> ")).rejects.toThrow("입력이 취소");
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
      expect(io.output.listenerCount("error")).toBe(0);
      expect(io.displayed()).toBe("answer> ");
    } finally { io.close(); }
  });

  test("an already aborted signal prevents prompting and queued answers", async () => {
    const controller = new AbortController();
    controller.abort();
    const io = fixture(controller.signal);
    try {
      io.input.write("stale answer\n");
      await expect(io.prompt.question("answer> ")).rejects.toThrow("입력이 취소");
      expect(io.displayed()).toBe("");
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    } finally { io.close(); }
  });

  test("terminal Ctrl+C closes the reader and rejects a pending question", async () => {
    const io = fixture(undefined, true);
    try {
      const answer = io.prompt.question("answer> ");
      io.input.write("\x03");
      await expect(answer).rejects.toThrow("입력이 취소");
    } finally { io.close(); }
  });

  test("explicit close is idempotent and rejects a pending question", async () => {
    const controller = new AbortController();
    const io = fixture(controller.signal);
    try {
      const answer = io.prompt.question("answer> ");
      io.prompt.close();
      io.prompt.close();
      await expect(answer).rejects.toThrow("입력 창이 닫혔");
      await expect(io.prompt.question("")).rejects.toThrow("입력 창이 닫혔");
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    } finally { io.close(); }
  });
});
