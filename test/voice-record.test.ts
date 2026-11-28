import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SetupError } from "../src/config";
import { recordVoice } from "../src/voice-record";

let root: string;
let binary: string;
let audio: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ein-rec-test-"));
  binary = join(root, "rec");
  audio = join(root, "voice.wav");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function recorder(body: string) {
  writeFileSync(binary, `#!${process.execPath}
import { writeFileSync } from "node:fs";
const output = process.argv[process.argv.indexOf("-t") + 2];
${body}
writeFileSync(output + ".pid", String(process.pid));
setInterval(() => {}, 1000);
`, { mode: 0o700 });
}

async function waitForRecorder() {
  for (let i = 0; i < 200; i++) {
    if (existsSync(audio + ".pid")) return Number(readFileSync(audio + ".pid", "utf8"));
    await Bun.sleep(10);
  }
  throw new Error("Recorder failed to start");
}

const finalize = 'process.on("SIGINT", () => { writeFileSync(output, Buffer.alloc(64)); process.exit(0); });';

test.each([["Enter", "\r", 0], ["Ctrl+C", "\x03", 130]] as const)(
  "the recording terminal responds to %s and releases stdin", async (_key, input, expectedCode) => {
    recorder(finalize);
    let transcript = "";
    await using terminal = new Bun.Terminal({
      data(_term, data) { transcript += Buffer.from(data).toString(); },
    });
    const driver = `
      import { recordVoice } from "./src/voice-record";
      const controller = new AbortController();
      process.on("SIGINT", () => controller.abort());
      try { await recordVoice(process.env.REC, process.env.WAV, 120, controller.signal); }
      catch (e) { console.error(e.message); process.exitCode = e.name === "AbortError" ? 130 : 3; }
      if (process.stdin.readableFlowing || process.stdin.isRaw) process.exitCode = 4;
    `;
    const child = Bun.spawn([process.execPath, "-e", driver], {
      terminal, env: { ...process.env, REC: binary, WAV: audio }, timeout: 4000, killSignal: "SIGKILL",
    });
    try {
      await waitForRecorder();
      terminal.write(input);
      expect(await child.exited).toBe(expectedCode);
      if (expectedCode === 130) expect(transcript).toContain("취소");
      else expect(Bun.file(audio).size).toBe(64);
    } finally {
      child.kill();
      await child.exited;
    }
  });

test("the recording deadline finalizes the audio without terminal input", async () => {
  recorder(finalize);
  await recordVoice(binary, audio, 1, new AbortController().signal);
  expect(Bun.file(audio).size).toBe(64);
});

test("abort reaps an unresponsive recorder before rejecting", async () => {
  recorder('process.on("SIGINT", () => {});');
  const controller = new AbortController();
  const recording = recordVoice(binary, audio, 120, controller.signal);
  const pid = await waitForRecorder();
  controller.abort();
  await expect(recording).rejects.toMatchObject({ name: "AbortError" });
  expect(() => process.kill(pid, 0)).toThrow();
});

test("recorder failure reports a setup error", async () => {
  recorder("process.exit(3);");
  await expect(recordVoice(binary, audio, 120, new AbortController().signal)).rejects.toBeInstanceOf(SetupError);
});
