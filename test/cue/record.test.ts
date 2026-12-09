import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordAudio } from "../../src/cue/record";

let directory: string;
const controllers: AbortController[] = [];
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "ein-voice-record-test-")); });
afterEach(() => {
  for (const controller of controllers.splice(0)) controller.abort();
  rmSync(directory, { recursive: true, force: true });
});

function controller(): AbortController {
  const value = new AbortController();
  controllers.push(value);
  return value;
}

function wav(audioBytes = 320): Buffer {
  const bytes = Buffer.alloc(44 + audioBytes);
  bytes.write("RIFF", 0); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(16_000, 24); bytes.writeUInt32LE(32_000, 28);
  bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36); bytes.writeUInt32LE(audioBytes, 40);
  return bytes;
}

function recorder(body: string, bytes = wav()): { binary: string; ready: string; path: string } {
  const binary = join(directory, "fake-rec");
  const ready = join(directory, "ready.json");
  const path = join(directory, "record.wav");
  const prelude = `#!${process.execPath}
import { renameSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const output = args[args.indexOf("trim") - 1];
const audio = Buffer.from(${JSON.stringify(bytes.toString("base64"))}, "base64");
const writeAtomic = (file, value) => {
  const tmp = file + ".tmp." + process.pid;
  writeFileSync(tmp, value);
  renameSync(tmp, file);
};
const markReady = () => writeAtomic(${JSON.stringify(ready)}, JSON.stringify({pid: process.pid, args, delegation: process.env.EIN_SNIFFER_DELEGATION}));
`;
  writeFileSync(binary, prelude + body, { mode: 0o700 });
  return { binary, ready, path };
}

async function waitFor(path: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!existsSync(path) && Date.now() < deadline) await Bun.sleep(5);
  if (!existsSync(path)) throw new Error("Fake recorder did not become ready.");
}

function readPid(path: string): number {
  const pid = Number(readFileSync(path, "utf8").trim());
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`Invalid PID in ${path}: ${String(pid)}`);
  }
  return pid;
}

function isRunning(pid: number): boolean {
  try { process.kill(pid, 0); } catch { return false; }
  if (process.platform !== "linux") return true;
  try { return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8")); }
  catch { return false; }
}

async function waitForExit(pid: number): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`Invalid recorder PID: ${String(pid)}`);
  }
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    if (!isRunning(pid)) return;
    await Bun.sleep(10);
  }
  throw new Error("Fake recorder process was left running.");
}

test("records a valid PCM WAV and passes 120 seconds as the SoX trim upper bound", async () => {
  const fixture = recorder("markReady(); writeFileSync(output, audio);");
  await recordAudio(fixture.path, 120, { binary: fixture.binary });
  const meta = JSON.parse(readFileSync(fixture.ready, "utf8"));
  expect(meta.args).toEqual(["-q", "-r", "16000", "-c", "1", "-b", "16", "-e", "signed-integer", fixture.path, "trim", "0", "120"]);
  expect(meta.delegation).toBe("none");
  expect(readFileSync(fixture.path).length).toBe(wav().length);
});

test("Enter-style stop finalizes a WAV and accepts intentional exit 130", async () => {
  const fixture = recorder('process.on("SIGINT", () => { writeFileSync(output, audio); process.exit(130); }); markReady(); setInterval(() => {}, 1000);');
  const stop = controller();
  const cancel = controller();
  const recording = recordAudio(fixture.path, 120, { binary: fixture.binary, signal: cancel.signal, stopSignal: stop.signal });
  await waitFor(fixture.ready);
  stop.abort();
  await recording;
  expect(readFileSync(fixture.path).length).toBe(wav().length);
  await waitForExit(JSON.parse(readFileSync(fixture.ready, "utf8")).pid);
});

test("intentional SIGINT termination is accepted only after a complete WAV exists", async () => {
  const fixture = recorder('process.on("SIGINT", () => { writeFileSync(output, audio); process.removeAllListeners("SIGINT"); process.kill(process.pid, "SIGINT"); }); markReady(); setInterval(() => {}, 1000);');
  const stop = controller();
  const recording = recordAudio(fixture.path, 120, { binary: fixture.binary, stopSignal: stop.signal });
  await waitFor(fixture.ready);
  stop.abort();
  await recording;
  expect(existsSync(fixture.path)).toBe(true);
});

test("exit 130 without an intentional stop is a failure even with a valid WAV", async () => {
  const fixture = recorder("writeFileSync(output, audio); process.exit(130);");
  await expect(recordAudio(fixture.path, 120, { binary: fixture.binary })).rejects.toThrow("정상적으로 완료되지");
});

test("an immediate stop with no recorded frames never returns success", async () => {
  const fixture = recorder('process.on("SIGINT", () => { writeFileSync(output, audio); process.exit(0); }); markReady(); setInterval(() => {}, 1000);', wav(0));
  const stop = controller();
  const recording = recordAudio(fixture.path, 120, { binary: fixture.binary, stopSignal: stop.signal });
  await waitFor(fixture.ready);
  stop.abort();
  await expect(recording).rejects.toThrow("녹음된 오디오가 없습니다");
});

test("a pre-aborted stop or cancel never starts the recorder", async () => {
  const fixture = recorder("markReady(); writeFileSync(output, audio);");
  const stop = controller(); stop.abort();
  await expect(recordAudio(fixture.path, 120, { binary: fixture.binary, stopSignal: stop.signal })).rejects.toThrow("시작하기 전에 중지");
  const cancel = controller(); cancel.abort();
  await expect(recordAudio(fixture.path, 120, { binary: fixture.binary, signal: cancel.signal, stopSignal: stop.signal })).rejects.toThrow("취소");
  expect(existsSync(fixture.ready)).toBe(false);
  expect(existsSync(fixture.path)).toBe(false);
});

test("cancellation wins over a finalized file and prevents any next transcription step", async () => {
  const fixture = recorder('process.on("SIGTERM", () => { writeFileSync(output, audio); process.exit(0); }); markReady(); setInterval(() => {}, 1000);');
  const cancel = controller();
  let transcriptions = 0;
  const recording = recordAudio(fixture.path, 120, { binary: fixture.binary, signal: cancel.signal }).then(() => { transcriptions++; });
  await waitFor(fixture.ready);
  cancel.abort("secret cancellation reason");
  await expect(recording).rejects.toThrow("취소");
  expect(transcriptions).toBe(0);
  await waitForExit(JSON.parse(readFileSync(fixture.ready, "utf8")).pid);
});

test("cancellation also terminates a SIGTERM-resistant recorder descendant", async () => {
  const childReady = join(directory, "child-ready");
  const childStop = join(directory, "child-stop");
  const childCode = `import {existsSync, renameSync, writeFileSync} from "node:fs"; process.on("SIGTERM",()=>{}); const ready=${JSON.stringify(childReady)}; const stop=${JSON.stringify(childStop)}; const tmp=ready+".tmp."+process.pid; writeFileSync(tmp, String(process.pid)); renameSync(tmp, ready); setInterval(()=>{ if (!existsSync(ready) || existsSync(stop)) process.exit(0); }, 25); setTimeout(()=>process.exit(0), 15_000);`;
  const fixture = recorder(`import {spawn} from "node:child_process"; spawn(process.execPath,["-e",${JSON.stringify(childCode)}],{stdio:"ignore"}); process.on("SIGTERM",()=>process.exit(0)); markReady(); setInterval(()=>{},1000);`);
  const cancel = controller();
  const recording = recordAudio(fixture.path, 120, { binary: fixture.binary, signal: cancel.signal });
  let childExited = false;
  try {
    await waitFor(fixture.ready);
    await waitFor(childReady);
    const childPid = readPid(childReady);
    cancel.abort();
    await expect(recording).rejects.toThrow("취소");
    await waitForExit(childPid);
    childExited = true;
  } finally {
    cancel.abort();
    await recording.catch(() => {});
    if (!childExited) {
      try { writeFileSync(childStop, "stop"); } catch { /* Test directory already removed. */ }
    }
  }
});

test("a recorder which ignores normal stop is terminated instead of returning a draft", async () => {
  const fixture = recorder('process.on("SIGINT", () => {}); process.on("SIGTERM", () => {}); markReady(); setInterval(() => {}, 1000);');
  const stop = controller();
  const recording = recordAudio(fixture.path, 120, { binary: fixture.binary, stopSignal: stop.signal });
  await waitFor(fixture.ready);
  stop.abort();
  await expect(recording).rejects.toThrow("마무리하는 시간이 초과");
  await waitForExit(JSON.parse(readFileSync(fixture.ready, "utf8")).pid);
});

test("the deadline terminates a recorder which ignores its trim duration", async () => {
  const fixture = recorder('process.on("SIGTERM", () => {}); markReady(); setInterval(() => {}, 1000);');
  await expect(recordAudio(fixture.path, 1, { binary: fixture.binary })).rejects.toThrow("녹음 제한 시간이 초과");
  await waitForExit(JSON.parse(readFileSync(fixture.ready, "utf8")).pid);
}, 8_000);

test("rejects an invalid or unfinalized WAV after natural recorder completion", async () => {
  const bytes = wav(); bytes.writeUInt32LE(0xfffffff0, 4);
  const fixture = recorder("writeFileSync(output, audio);", bytes);
  await expect(recordAudio(fixture.path, 120, { binary: fixture.binary })).rejects.toThrow("마무리되지");
});

test("bounded recorder logs are discarded and never included in failure messages", async () => {
  const secret = "private-recorder-log";
  const fixture = recorder(`process.stderr.write(${JSON.stringify(secret)}.repeat(100000)); setInterval(()=>{},1000);`);
  const error = await recordAudio(fixture.path, 120, { binary: fixture.binary }).catch((value: unknown) => value);
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toContain("출력이 허용된 크기");
  expect((error as Error).message).not.toContain(secret);
});

test("rejects invalid duration and existing output without overwriting it", async () => {
  const fixture = recorder("markReady(); writeFileSync(output, audio);");
  for (const duration of [0, 121, 0.5, Number.NaN]) {
    await expect(recordAudio(fixture.path, duration, { binary: fixture.binary })).rejects.toThrow("1~120");
  }
  writeFileSync(fixture.path, "existing");
  await expect(recordAudio(fixture.path, 120, { binary: fixture.binary })).rejects.toThrow("이미 존재");
  expect(readFileSync(fixture.path, "utf8")).toBe("existing");
  expect(existsSync(fixture.ready)).toBe(false);
});
