import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let directory: string;
let recorder: string;
let marker: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "ein-voice-doctor-"));
  marker = join(directory, "recorded");
  recorder = join(directory, "rec");
  writeFileSync(recorder, '#!/bin/sh\n: > "$EIN_VOICE_TEST_MARKER"\nexit 3\n', { mode: 0o700 });
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

function invoke(command: "doctor" | "record", stt: object, cleanup: object, herdr = process.execPath) {
  const file = join(directory, "voice.json");
  writeFileSync(file, JSON.stringify({ recording: { binary: recorder }, stt, cleanup, herdr: { binary: herdr } }));
  const run = Bun.spawnSync([process.execPath, join(import.meta.dir, "../../src/cli.ts"), "cue", command, "--config", file], {
    env: { ...process.env, EIN_VOICE_TEST_MARKER: marker, EIN_VOICE_DOCTOR_TEST_KEY: "" },
  });
  return { code: run.exitCode, output: run.stdout.toString() + run.stderr.toString() };
}

test("doctor rejects a directory, empty, and missing model, and accepts a readable nonempty file", () => {
  const empty = join(directory, "empty.bin");
  writeFileSync(empty, "");
  for (const modelPath of [directory, empty, join(directory, "missing.bin")]) {
    const result = invoke("doctor", { kind: "whisper", binary: process.execPath, modelPath }, { kind: "none" });
    expect(result.code).toBe(1);
    expect(result.output).toContain("modelPath");
  }
  writeFileSync(empty, "model fixture");
  expect(invoke("doctor", { kind: "whisper", binary: process.execPath, modelPath: empty }, { kind: "none" }).code).toBe(0);
  expect(existsSync(marker)).toBe(false);
});

test("doctor reports each missing dependency together", () => {
  const missing = join(directory, "missing");
  const result = invoke("doctor", { kind: "whisper", binary: missing + "-whisper", modelPath: directory },
    { kind: "command", argv: [missing + "-cleanup"] }, missing + "-herdr");
  expect(result.code).toBe(1);
  for (const dependency of ["modelPath", "missing-whisper", "missing-cleanup", "missing-herdr"])
    expect(result.output).toContain(dependency);
});

test("record stops before opening the microphone when any required provider or model is missing", () => {
  const missing = join(directory, "missing");
  for (const [stt, cleanup, diagnostic] of [
    [{ kind: "whisper", binary: process.execPath, modelPath: directory }, { kind: "none" }, "modelPath"],
    [{ kind: "command", argv: [missing] }, { kind: "none" }, "STT command"],
    [{ kind: "openai", apiKeyEnv: "EIN_VOICE_DOCTOR_TEST_KEY" }, { kind: "none" }, "EIN_VOICE_DOCTOR_TEST_KEY"],
    [{ kind: "command", argv: [process.execPath] }, { kind: "command", argv: [missing] }, "문장 정리"],
  ] as const) {
    const result = invoke("record", stt, cleanup);
    expect(result.code).toBe(1);
    expect(result.output).toContain(diagnostic);
    expect(existsSync(marker)).toBe(false);
  }
});
