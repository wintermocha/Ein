import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test.each(["Enter", "Ctrl+C", "Ctrl+C after Enter"] as const)(
  "recording from Ein Cue responds to %s in a terminal", async key => {
    const root = mkdtempSync(join(tmpdir(), "ein-record-tty-"));
    const config = join(root, "voice.json");
    const draft = join(root, "draft.txt");
    const ready = join(root, "recorder.pid");
    const finalizing = join(root, "finalizing");
    const sttMarker = join(root, "transcription");
    // Finalized mono 16 kHz PCM WAV containing two signed 16-bit samples.
    const wav = "UklGRigAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQQAAAABAAIA";
    writeFileSync(join(root, "rec"), `#!${process.execPath}
import { renameSync, writeFileSync } from "node:fs";
const output = process.argv[process.argv.indexOf("trim") - 1];
process.on("SIGINT", async () => {
  writeFileSync(${JSON.stringify(finalizing)}, "stopping");
  if (${key === "Ctrl+C after Enter"}) await Bun.sleep(600);
  writeFileSync(output, Buffer.from("${wav}", "base64"));
  process.exit(0);
});
const readyFile = ${JSON.stringify(ready)};
const readyTmp = readyFile + ".tmp." + process.pid;
writeFileSync(readyTmp, String(process.pid));
renameSync(readyTmp, readyFile);
setInterval(() => {}, 1000);
`, { mode: 0o700 });
    writeFileSync(join(root, "stt"), `#!${process.execPath}
await Bun.write(${JSON.stringify(sttMarker)}, "called");
console.log("녹음 확인");
`, { mode: 0o700 });
    writeFileSync(config, JSON.stringify({ stt: { kind: "command", argv: [join(root, "stt")] }, cleanup: { kind: "none" } }));

    let output = "";
    const decoder = new TextDecoder();
    await using terminal = new Bun.Terminal({
      data(_term, data) { output += decoder.decode(data, { stream: true }); },
    });
    const child = Bun.spawn([process.execPath, "--no-env-file", "src/cli.ts", "cue",
      "record", "--config", config, "--write-draft", draft], {
      terminal, env: { ...process.env, PATH: root + ":" + process.env.PATH }, timeout: 6000, killSignal: "SIGKILL",
    });
    try {
      for (let i = 0; i < 300 && !existsSync(ready) && child.exitCode === null; i++) await Bun.sleep(10);
      expect(existsSync(ready)).toBe(true);
      terminal.write(key === "Ctrl+C" ? "\x03" : "\r");
      if (key === "Ctrl+C after Enter") {
        for (let i = 0; i < 100 && !existsSync(finalizing); i++) await Bun.sleep(10);
        expect(existsSync(finalizing)).toBe(true);
        terminal.write("\x03");
      }
      const code = await child.exited;
      if (key === "Enter") {
        expect(code).toBe(0);
        expect(readFileSync(draft, "utf8").trim()).toBe("녹음 확인");
      } else {
        expect(code).toBe(130);
        expect(child.signalCode).toBeNull();
        expect(output).toContain("취소");
        expect(existsSync(sttMarker)).toBe(false);
        expect(existsSync(draft)).toBe(false);
      }
      const recorderPid = Number(readFileSync(ready, "utf8").trim());
      expect(Number.isInteger(recorderPid) && recorderPid > 0).toBe(true);
      expect(() => process.kill(recorderPid, 0)).toThrow();
    } finally {
      child.kill();
      await child.exited;
      // If the CLI timed out, its detached recorder still belongs to this test.
      if (child.signalCode && existsSync(ready)) {
        const pid = Number(readFileSync(ready, "utf8").trim());
        if (Number.isInteger(pid) && pid > 0) {
          try { process.kill(pid, "SIGKILL"); }
          catch (e) { if (!(e instanceof Error && "code" in e && e.code === "ESRCH")) throw e; }
        }
      }
      rmSync(root, { recursive: true, force: true });
    }
  }, 9000);

test.each(["SIGINT", "SIGTERM", "SIGHUP"] as const)(
  "%s cancels a non-interactive recording, reaps the recorder and removes the temp folder", async name => {
    const root = mkdtempSync(join(tmpdir(), "ein-record-signal-"));
    const scratch = join(root, "tmp");
    mkdirSync(scratch);
    const ready = join(root, "recorder.pid");
    const downstream = join(root, "downstream");
    writeFileSync(join(root, "rec"), `#!${process.execPath}
import { renameSync, writeFileSync } from "node:fs";
const readyTmp = ${JSON.stringify(ready)} + ".tmp." + process.pid;
writeFileSync(readyTmp, String(process.pid));
renameSync(readyTmp, ${JSON.stringify(ready)});
setInterval(() => {}, 1000);
`, { mode: 0o700 });
    const marker = `#!${process.execPath}
await Bun.write(${JSON.stringify(downstream)}, "called");
console.log("녹음 확인");
`;
    writeFileSync(join(root, "stt"), marker, { mode: 0o700 });
    writeFileSync(join(root, "cleanup"), marker, { mode: 0o700 });
    const config = join(root, "voice.json");
    writeFileSync(config, JSON.stringify({ stt: { kind: "command", argv: [join(root, "stt")] },
      cleanup: { kind: "command", argv: [join(root, "cleanup")] } }));
    const draft = join(root, "draft.txt");
    const child = Bun.spawn([process.execPath, "--no-env-file", "src/cli.ts", "cue",
      "record", "--config", config, "--write-draft", draft], {
      stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 8000, killSignal: "SIGKILL",
      env: { ...process.env, PATH: root + ":" + process.env.PATH, TMPDIR: scratch },
    });
    let recorderPid = 0;
    try {
      for (let i = 0; i < 300 && !existsSync(ready) && child.exitCode === null; i++) await Bun.sleep(10);
      expect(existsSync(ready)).toBe(true);
      recorderPid = Number(readFileSync(ready, "utf8").trim());
      expect(readdirSync(scratch).some(entry => entry.startsWith("ein-voice-record-"))).toBe(true);
      child.kill(name);
      expect(await child.exited).toBe(130);
      expect(child.signalCode).toBeNull();
      expect(() => process.kill(recorderPid, 0)).toThrow();
      expect(readdirSync(scratch)).toEqual([]);
      expect(existsSync(downstream)).toBe(false);
      expect(existsSync(draft)).toBe(false);
    } finally {
      child.kill("SIGKILL");
      await child.exited;
      // Only the recorder this test spawned may be signalled.
      if (recorderPid > 0) {
        try { process.kill(recorderPid, "SIGKILL"); }
        catch (e) { if (!(e instanceof Error && "code" in e && e.code === "ESRCH")) throw e; }
      }
      rmSync(root, { recursive: true, force: true });
    }
  }, 12000);
