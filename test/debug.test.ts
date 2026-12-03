import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { debugTrace } from "../src/debug";

let dir: string;
const secret = "xoxb-PRIVATE-TOKEN";
const prompt = "PRIVATE-REQUEST";
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "ein-debug-PRIVATE-REQUEST-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function cli(args: string[], debug = "") {
  const result = Bun.spawnSync([process.execPath, "--no-env-file", "src/cli.ts", ...args], {
    env: { EIN_CONFIG: join(dir, prompt), EIN_HOME: dir, EIN_BOT_TOKEN: secret, EIN_DEBUG: debug },
  });
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
}

test("flag and environment opt in to sanitized causes and stack locations", () => {
  const missing = cli(["check"]);
  expect(missing.code).toBe(1);
  expect(missing.err).toContain("설정 파일이 없습니다");
  expect(missing.err).not.toMatch(/\[debug\]|ENOENT|PRIVATE/);
  const verbose = cli(["--debug", "check"]);
  expect(verbose.out).toBe("");
  expect(verbose.err).toContain("ENOENT");
  expect(verbose.err).not.toContain(prompt);
  writeFileSync(join(dir, prompt), `${secret} ${prompt}\nAuthorization: Bearer PRIVATE-HEADER`);
  const malformed = cli(["check"], "1");
  expect(malformed.code).toBe(1);
  expect(malformed.out).toBe("");
  expect(malformed.err).toContain("원인: SyntaxError");
  expect(malformed.err).toMatch(/at config\.ts:\d+:\d+/);
  expect(malformed.err).not.toMatch(/PRIVATE|Authorization/);
});

test("debug hides arbitrary paths in existing SetupError messages", () => {
  mkdirSync(join(dir, "voice"));
  writeFileSync(join(dir, "voice/activation"), secret);
  const result = cli(["--debug", "cue", "status"]);
  expect(result.code).toBe(1);
  expect(result.out).toBe("");
  expect(result.err).toContain("오류: SetupError");
  expect(result.err).not.toMatch(/PRIVATE|voice\/activation/);
});

test("a formatted stack, exception name, unknown code and message cannot inject diagnostics", () => {
  const cause = Object.assign(new Error(prompt), { code: "PRIVATE", name: secret });
  cause.stack = `${secret}\n    at forged (/src/PRIVATE.ts:12:34)\nhttps://socket.invalid/?token=PRIVATE`;
  const trace = debugTrace(new Error("Authorization: Bearer PRIVATE", { cause }));
  expect(trace).toContain("원인: Error");
  expect(trace).not.toMatch(/PRIVATE|socket.invalid|forged|Authorization/);
});

test("flags belonging to delegated commands and native arguments are preserved", () => {
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin/sniffer"), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o700 });
  expect(cli(["--debug", "run", "codex", "--", "--debug", prompt])).toEqual({
    code: 0, out: `run\ncodex\n--\n--debug\n${prompt}\n`, err: "",
  });
});
