import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { outlastEscapeTimer } from "./fixtures/escape-window";
import { commandCheck, fileCheck, inspectChecks, runCommandCheck } from "../src/orchestrator/task-checks";

test("checks the digest and JSON path against the exact file bytes and JSON value type", async () => {
  const root = await mkdtemp(join(tmpdir(), "ein-json-check-"));
  const path = "report.json";
  const text = '{"suites":[{"tests":2,"result":{"passed":true,"error":null}}]}\n';
  const sha256 = createHash("sha256").update(text).digest("hex");
  try {
    await writeFile(join(root, path), text);
    const checks = await inspectChecks(root, [
      { path, sha256, jsonPath: "$.suites[0].result", equals: { error: null, passed: true } },
      { path, sha256: "0".repeat(64) },
      { path, jsonPath: "$.suites[0].tests", equals: "2" },
      { path, jsonPath: "$.suites[0].prototype", equals: null },
      { path, jsonPath: "$.suites[0].result.error", equals: null },
    ]);
    expect(checks.map(result => result.matched)).toEqual([true, false, false, false, true]);
    expect(checks[0]?.hash).toBe(sha256);
    await writeFile(join(root, path), "not json");
    expect((await inspectChecks(root, [{ path, jsonPath: "$", equals: null }]))[0]?.matched).toBe(false);
  } finally { await rm(root, { recursive: true, force: true }); }
  for (const check of [{ path, jsonPath: "$.done" }, { path, equals: null }, { path, jsonPath: "$..done", equals: true }]) {
    expect(fileCheck.safeParse(check).success).toBe(false);
  }
});

test.skipIf(process.platform !== "darwin")("runs literal argv in the review folder with a clean environment and matches stdout", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "ein-command-check-"));
  const arg = "$(echo expanded); * > ignored";
  const script = "const fs=require('node:fs');fs.writeFileSync('argv',process.argv[1]);" +
    "console.log(process.env.SLACK_SENDER_SECRET ?? 'clean'); console.error('stderr_only');";
  const env = process.env.SLACK_SENDER_SECRET;
  process.env.SLACK_SENDER_SECRET = "receiver-secret";
  const command = [process.execPath, "-e", script, arg];
  try {
    const signal = new AbortController().signal;
    const result = await runCommandCheck(cwd, { command, stdoutMatches: "^cl[ea]+n$" }, signal);
    expect([result.command, result.exitCode, result.matched]).toEqual([command, 0, true]);
    expect(await readFile(join(cwd, "argv"), "utf8")).toBe(arg);
    const mismatch = await runCommandCheck(cwd, { command, stdoutMatches: "stderr_only" }, signal);
    expect(mismatch.stderr).toContain("stderr_only");
    expect(mismatch.matched).toBe(false);
    const failed = await runCommandCheck(cwd, { command: [process.execPath, "-e", "process.exit(7)"] }, signal);
    expect([failed.exitCode, failed.matched]).toEqual([7, false]);
  } finally {
    if (env === undefined) delete process.env.SLACK_SENDER_SECRET;
    else process.env.SLACK_SENDER_SECRET = env;
    await rm(cwd, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "darwin")("limits combined process output and redacts credentials before retaining a summary", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "ein-output-check-"));
  try {
    const script = "process.stdout.write('xox'+'b-fake-token '+ 'a'.repeat(150000));" +
      "process.stderr.write('b'.repeat(150000));";
    const command = [process.execPath, "-e", script];
    const result = await runCommandCheck(cwd, { command }, new AbortController().signal);
    expect(result.matched).toBe(false);
    expect(result.failure).toContain("256 KiB");
    expect(result.stdout).toStartWith("[REDACTED]");
    expect(result.stdout.length).toBeLessThanOrEqual(2000);
    expect(commandCheck.safeParse({ command: ["echo", "xoxb-fake-token"] }).success).toBe(false);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test.skipIf(process.platform !== "darwin")("cancelling a running check also stops descendants before releasing the review directory", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "ein-abort-check-"));
  const controller = new AbortController();
  const lifecycle: string[] = [];
  let group: number | undefined;
  const child = "setTimeout(()=>require('node:fs').writeFileSync('escaped','ran'),400)";
  const script = "require('node:child_process').spawn(process.execPath,['-e',process.argv[1]],{stdio:'ignore'});" +
    "console.log('ready');setInterval(()=>{},500)";
  try {
    const done = runCommandCheck(cwd, { command: [process.execPath, "-e", script, child] }, controller.signal,
      {
        process(control) {
          if (control) group = control.groupId;
          lifecycle.push(control ? "running" : "exited");
        },
        cleanupPending(pid) { if (pid === group) lifecycle.push("stopping"); },
        progress: () => controller.abort(), usage() {},
      });
    await expect(done).rejects.toThrow();
    expect(lifecycle).toEqual(["running", "stopping", "exited"]);
    await outlastEscapeTimer();
    expect(await Bun.file(join(cwd, "escaped")).exists()).toBe(false);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test.skipIf(process.platform !== "darwin")("macOS allows local test artifacts and loopback, and protects originals and Git metadata", async () => {
  const root = await mkdtemp(join(tmpdir(), "ein-sandbox-test-"));
  const cwd = join(root, "review");
  const originalConfig = process.env.EIN_CONFIG, originalPath = process.env.PATH;
  try {
    const bin = join(root, "bin");
    await mkdir(bin);
    await writeFile(join(bin, "resource"), "installed tool");
    await writeFile(join(bin, "private-config"), "receiver configuration");
    process.env.PATH = bin + ":" + (originalPath ?? "/usr/bin:/bin");
    process.env.EIN_CONFIG = join(bin, "private-config");
    await mkdir(cwd);
    await writeFile(join(root, "original"), "original");
    await writeFile(join(cwd, ".git"), "gitdir: ../metadata");
    const script = [
      'const fs = require("node:fs"), assert = require("node:assert/strict");',
      'fs.writeFileSync("cache", "test output");',
      'const denied = e => ["EPERM", "EACCES"].includes(e.code);',
      'assert.throws(() => fs.writeFileSync("../original", "changed"), denied);',
      'assert.throws(() => fs.renameSync("cache", "../original"), denied);',
      'assert.throws(() => fs.writeFileSync(".git", "changed"), denied);',
      'assert.throws(() => fs.readFileSync("../original"), denied);',
      'assert.equal(fs.readFileSync("../bin/resource","utf8"),"installed tool");',
      'assert.throws(() => fs.readFileSync("../bin/private-config"), denied);',
      'const server = Bun.serve({ hostname: "localhost", port: 0, fetch: () => new Response("local test") });',
      'console.log(await (await fetch(server.url)).text()); server.stop();',
    ].join("\n");
    const result = await runCommandCheck(cwd, { command: [process.execPath, "-e", script] }, new AbortController().signal);
    expect(result).toMatchObject({ matched: true, exitCode: 0, stdout: "local test\n" });
    expect(await readFile(join(cwd, "cache"), "utf8")).toBe("test output");
    expect(await readFile(join(root, "original"), "utf8")).toBe("original");
    expect(await readFile(join(cwd, ".git"), "utf8")).toBe("gitdir: ../metadata");
  } finally {
    if (originalConfig === undefined) delete process.env.EIN_CONFIG;
    else process.env.EIN_CONFIG = originalConfig;
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    await rm(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "darwin")("fails closed when macOS command isolation is unavailable", async () => {
  await expect(runCommandCheck(tmpdir(), { command: [process.execPath, "--version"] }, new AbortController().signal))
    .rejects.toThrow("macOS");
});
