import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordWithLiveTranscription } from "../../src/cue/live-transcription";
import { transcribe } from "../../src/cue/stt";

let directory: string;
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "ein-live-test-")); });
afterEach(() => { rmSync(directory, { recursive: true, force: true }); });

function script(name: string, source: string) {
  const path = join(directory, name);
  writeFileSync(path, `#!${process.execPath}\nimport * as fs from "node:fs";\n${source}`, { mode: 0o700 });
  return path;
}

function setup(whisper: string) {
  const audio = join(directory, "record.wav");
  const modelPath = join(directory, "model.bin");
  writeFileSync(modelPath, "fixture");
  const binary = script("rec", `
    const output = process.argv.at(-4);
    const data = Buffer.alloc(44 + 16 * 32000);
    data.write("RIFF"); data.writeUInt32LE(0x7ffff000 + 36, 4);
    data.write("WAVEfmt ", 8); data.writeUInt32LE(16, 16);
    data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22);
    data.writeUInt32LE(16000, 24); data.writeUInt32LE(32000, 28);
    data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34);
    data.write("data", 36); data.writeUInt32LE(0x7ffff000, 40);
    data.writeInt16LE(987, 44);
    fs.writeFileSync(output, data);
    process.on("SIGINT", () => {
      data.writeUInt32LE(data.length - 8, 4); data.writeUInt32LE(data.length - 44, 40);
      fs.writeFileSync(output, data); process.exit(0);
    });
    setInterval(() => {}, 1000);
  `);
  const config = { kind: "whisper" as const, modelPath, binary: script("whisper", whisper) };
  return { audio, binary, config };
}

test("previews the whole recording before stop and transcribes the entire finalized WAV afterwards", async () => {
  const { audio, binary, config } = setup(`
    const wav = fs.readFileSync(process.argv[process.argv.indexOf("-f")+1]);
    if (wav.readUInt32LE(4) !== wav.length - 8 || wav.readUInt32LE(40) !== wav.length - 44) process.exit(1);
    console.log((wav.length - 44) / 32000, wav.readInt16LE(44));
  `);
  const stop = new AbortController();
  const partials: string[] = [];
  try {
    await recordWithLiveTranscription(audio, 20, { binary, stopSignal: stop.signal }, config, {}, async text => {
      partials.push(text);
      stop.abort();
    });
    expect(partials).toEqual(["16 987"]);
    expect(await transcribe(audio, config)).toBe("16 987");
    expect(readdirSync(directory).some(path => path.startsWith(".preview-"))).toBe(false);
  } finally {
    stop.abort();
  }
});

test.each(["cancel", "stop"])("%s terminates an in-flight Whisper process and suppresses its late text", async action => {
  const ready = join(directory, "started");
  const { audio, binary, config } = setup(`
    process.on("SIGTERM", () => { console.log("late text"); process.exit(0); });
    const readyFile = ${JSON.stringify(ready)};
    const readyTmp = readyFile + ".tmp." + process.pid;
    fs.writeFileSync(readyTmp, String(process.pid));
    fs.renameSync(readyTmp, readyFile);
    setInterval(() => {}, 1000);
  `);
  const controller = new AbortController();
  const partials: string[] = [];
  const options = action === "cancel" ? { signal: controller.signal } : { stopSignal: controller.signal };
  const recording = recordWithLiveTranscription(audio, 20, { binary, ...options }, config, {},
    async text => { partials.push(text); });
  try {
    for (let i = 0; i < 150 && !existsSync(ready); i++) await Bun.sleep(20);
  } finally {
    controller.abort();
    if (action === "cancel") await expect(recording).rejects.toThrow("취소");
    else await recording;
  }
  const pid = Number(readFileSync(ready, "utf8").trim());
  expect(Number.isInteger(pid) && pid > 0).toBe(true);
  expect(() => process.kill(pid, 0)).toThrow();
  expect(partials).toEqual([]);
  expect(readdirSync(directory).some(path => path.startsWith(".preview-"))).toBe(false);
});

test("a failed partial insertion cancels capture and propagates the binding error", async () => {
  const { audio, binary, config } = setup('console.log("preview");');
  await expect(recordWithLiveTranscription(audio, 20, { binary }, config, {}, async () => {
    throw new Error("pane changed");
  })).rejects.toThrow("pane changed");
  expect(readdirSync(directory).some(path => path.startsWith(".preview-"))).toBe(false);
});
