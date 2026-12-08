import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cli = [process.execPath, "--no-env-file", join(import.meta.dir, "../../src/cli.ts"), "cue"];
const configured = ["SharedTerm"];
let dir: string;
let project: string;
let command: string[];
let env: Record<string, string>;
let lookupStarted: string;
let transcriptionStarted: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "ein-cue-terms-")));
  const home = join(dir, "ein");
  project = join(dir, "project");
  mkdirSync(join(home, "bin"), { recursive: true });
  mkdirSync(join(home, "cue"), { mode: 0o700 });
  expect(Bun.spawnSync(["git", "init", "--quiet", project]).exitCode).toBe(0);
  // A saved vocabulary makes Cue resolve the project scope before it starts transcribing.
  const terms = join(home, "cue", "terms.sqlite");
  writeFileSync(terms, "", { mode: 0o600 });
  {
    using db = new Database(terms);
    db.exec("CREATE TABLE terms (project TEXT NOT NULL, term TEXT NOT NULL, UNIQUE(project, term))");
    db.query("INSERT INTO terms (project, term) VALUES (?, ?)").run("git:" + project, "GuessedScopeTerm");
  }
  lookupStarted = join(dir, "lookup-started");
  transcriptionStarted = join(dir, "transcription-started");
  writeFileSync(join(home, "bin", "sniffer"), `#!/bin/sh\n: > ${JSON.stringify(lookupStarted)}\nexec sleep 30\n`, { mode: 0o700 });
  const audio = join(dir, "sample.wav");
  writeFileSync(audio, Buffer.from("UklGRiYAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQIAAAABAA==", "base64"));
  const cleaner = join(dir, "cleanup.ts");
  writeFileSync(cleaner, `
    const input = await Bun.stdin.text();
    const { hints, transcript } = JSON.parse(input.slice(input.lastIndexOf("\\n{") + 1));
    console.log(JSON.stringify({ stt: JSON.parse(transcript), cleanup: hints }));
  `);
  const config = join(dir, "voice.json");
  writeFileSync(config, JSON.stringify({ hints: configured,
    stt: { kind: "command", argv: [process.execPath, "-e",
      `require("node:fs").writeFileSync(${JSON.stringify(transcriptionStarted)}, ""); console.log(process.env.EIN_VOICE_HINTS_JSON)`] },
    cleanup: { kind: "command", argv: [process.execPath, cleaner] },
  }));
  command = [...cli, "file", "--config", config, "--audio", audio];
  env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("HERDR_"))) as Record<string, string>,
    EIN_HOME: home, EIN_CONFIG: join(dir, "ein.json"), HOME: dir };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("an unresponsive Sniffer lookup is abandoned within its budget and Cue continues with configured hints only", () => {
  const started = performance.now();
  const result = Bun.spawnSync(command, { cwd: project, env, timeout: 8000 });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(existsSync(lookupStarted)).toBe(true);
  expect(performance.now() - started).toBeLessThan(6000);
  expect(JSON.parse(result.stdout.toString())).toEqual({ stt: configured, cleanup: configured });
});

test("Ctrl+C during the project lookup ends Cue before transcription starts", async () => {
  const child = Bun.spawn(command, { cwd: project, env, stdout: "pipe", stderr: "pipe", timeout: 8000 });
  const deadline = performance.now() + 4000;
  while (!existsSync(lookupStarted) && performance.now() < deadline) await Bun.sleep(10);
  expect(existsSync(lookupStarted)).toBe(true);
  child.kill("SIGINT");
  expect(await child.exited).toBe(130);
  expect(existsSync(transcriptionStarted)).toBe(false);
});
