import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { childEnvironment, runCommand } from "../../src/cue/process";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function fixture(source: string): Promise<{ dir: string; argv: string[] }> {
  const dir = await mkdtemp(join(tmpdir(), "ein-voice-process-test-"));
  directories.push(dir);
  const script = join(dir, "fake-cli.ts");
  await writeFile(script, source);
  return { dir, argv: [process.execPath, script] };
}

async function eventually(check: () => Promise<boolean>, timeoutMs = 1_500): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  do {
    if (await check()) return true;
    await Bun.sleep(10);
  } while (Date.now() < deadline);
  return false;
}

async function isRunning(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
    if (process.platform === "linux") {
      // A terminated orphan may briefly remain as a zombie until PID 1 reaps it.
      const stat = await readFile(`/proc/${pid}/stat`, "utf8");
      const state = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/)[0];
      return state !== "Z" && state !== "X";
    }
    return true;
  } catch {
    return false;
  }
}

describe("voice subprocess boundary", () => {
  test("passes stdin and literal argv while preserving auth and removing worker bindings", async () => {
    const command = await fixture(`
const keys = [
  "EIN_SNIFFER_DELEGATION", "EIN_SNIFFER_PROJECT", "HERDR_SESSION_ID",
  "EIN_BOT_TOKEN", "HOGU_APP_TOKEN", "SLACK_BOT_TOKEN",
  "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CODEX_THREAD_ID",
  "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "VOICE_TEST_KEEP",
];
process.stdout.write(JSON.stringify({
  args: process.argv.slice(2),
  input: await Bun.stdin.text(),
  env: Object.fromEntries(keys.map(key => [key, process.env[key] ?? null])),
}));
`);
    const env = childEnvironment({
      ...process.env,
      EIN_SNIFFER_DELEGATION: "active",
      EIN_SNIFFER_PROJECT: "other-project",
      HERDR_SESSION_ID: "other-pane",
      EIN_BOT_TOKEN: "fake-ein-token",
      HOGU_APP_TOKEN: "fake-hogu-token",
      SLACK_BOT_TOKEN: "fake-slack-token",
      CLAUDECODE: "1",
      CLAUDE_CODE_ENTRYPOINT: "other-session",
      CODEX_THREAD_ID: "other-thread",
      ANTHROPIC_API_KEY: "fake-anthropic-key",
      OPENAI_API_KEY: "fake-openai-key",
      GEMINI_API_KEY: "fake-gemini-key",
      VOICE_TEST_KEEP: "keep-this",
    });
    const args = ["", "spaces and quotes '\"", "$(echo should-not-run); | &"];
    const input = "원문\n명령 $(실행하지 않기)\n";
    const result = JSON.parse(await runCommand([...command.argv, ...args], { input, env }));
    expect(result.args).toEqual(args);
    expect(result.input).toBe(input);
    expect(result.env).toEqual({
      EIN_SNIFFER_DELEGATION: "none",
      EIN_SNIFFER_PROJECT: null,
      HERDR_SESSION_ID: null,
      EIN_BOT_TOKEN: null,
      HOGU_APP_TOKEN: null,
      SLACK_BOT_TOKEN: null,
      CLAUDECODE: null,
      CLAUDE_CODE_ENTRYPOINT: null,
      CODEX_THREAD_ID: null,
      ANTHROPIC_API_KEY: "fake-anthropic-key",
      OPENAI_API_KEY: "fake-openai-key",
      GEMINI_API_KEY: "fake-gemini-key",
      VOICE_TEST_KEEP: "keep-this",
    });
  });

  test("failed commands cannot put provider stderr or transcript data into errors", async () => {
    const secret = "PRIVATE_PROVIDER_TOKEN_123";
    const transcript = "private dictated contents";
    const command = await fixture(`
process.stderr.write(${JSON.stringify(secret)});
process.stdout.write(await Bun.stdin.text());
process.exit(7);
`);
    const error = await runCommand(command.argv, { input: transcript }).then(
      () => undefined,
      (failure: unknown) => failure,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("7");
    expect((error as Error).message).not.toContain(secret);
    expect((error as Error).message).not.toContain(transcript);
  });

  test("timeout terminates a CLI even when it ignores SIGTERM", async () => {
    const command = await fixture(`
process.on("SIGTERM", () => {});
setInterval(() => {}, 100);
`);
    const started = Date.now();
    await expect(runCommand(command.argv, { timeoutMs: 150 })).rejects.toThrow("초과");
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  test.skipIf(process.platform === "win32")(
    "timeout and cancellation fail in bounded time while a helper in another process group holds the pipes",
    async () => {
      for (const mode of ["timeout", "cancel"] as const) {
        const command = await fixture("");
        const ready = join(command.dir, "helper-pid");
        const helperSource = `
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(ready)}, String(process.pid));
setInterval(() => {}, 100);
`;
        await writeFile(command.argv[1]!, `
import { spawn } from "node:child_process";
spawn(process.execPath, ["-e", ${JSON.stringify(helperSource)}], { stdio: ["ignore", "inherit", "inherit"], detached: true }).unref();
`);
        const controller = new AbortController();
        const started = Date.now();
        const outcome = runCommand(command.argv, { signal: controller.signal, timeoutMs: mode === "timeout" ? 300 : 30_000 }).then(
          (output) => ({ output, error: undefined }),
          (error: unknown) => ({ output: undefined, error }),
        );
        let helper: number | undefined;
        try {
          expect(await eventually(async () => {
            const value = Number(await readFile(ready, "utf8").catch(() => ""));
            if (Number.isInteger(value) && value > 0) helper = value;
            return helper !== undefined;
          })).toBe(true);
          if (mode === "cancel") controller.abort();
          const result = await outcome;
          expect(result.output).toBeUndefined();
          expect((result.error as Error).message).toContain(mode === "timeout" ? "초과" : "취소");
          expect(Date.now() - started).toBeLessThan(3_000);
        } finally {
          controller.abort();
          await outcome;
          if (helper !== undefined && await isRunning(helper)) {
            try { process.kill(helper, "SIGKILL"); } catch { /* Exited after the check. */ }
          }
        }
      }
    },
    15_000,
  );

  test("bounds total stdout and stderr instead of buffering unbounded provider logs", async () => {
    const command = await fixture(`
process.stdout.write("x".repeat(700 * 1024));
process.stderr.write("y".repeat(500 * 1024));
setInterval(() => {}, 100);
`);
    await expect(runCommand(command.argv, { timeoutMs: 2_000 })).rejects.toThrow("1 MiB");
  });

  test.skipIf(process.platform === "win32")(
    "cancellation kills a descendant even when its parent closes first",
    async () => {
      const command = await fixture("");
      const ready = join(command.dir, "descendant-pid");
      const childSource = `
import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => {});
writeFileSync(${JSON.stringify(ready)}, String(process.pid));
setInterval(() => {}, 100);
`;
      await writeFile(command.argv[1]!, `
import { spawn } from "node:child_process";
spawn(process.execPath, ["-e", ${JSON.stringify(childSource)}], { stdio: "ignore" });
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 100);
`);
      const controller = new AbortController();
      const outcome = runCommand(command.argv, { signal: controller.signal, timeoutMs: 3_000 }).then(
        () => ({ error: undefined }),
        (error: unknown) => ({ error }),
      );
      let descendant: number | undefined;
      try {
        const readyInTime = await eventually(async () => {
          try {
            const value = Number(await readFile(ready, "utf8"));
            if (Number.isInteger(value) && value > 0) descendant = value;
            return descendant !== undefined;
          } catch {
            return false;
          }
        });
        expect(readyInTime).toBe(true);
        expect(descendant).toBeDefined();
        controller.abort();
        expect((await outcome).error).toBeInstanceOf(Error);
        expect(await eventually(async () => !(await isRunning(descendant!)), 1_000)).toBe(true);
      } finally {
        controller.abort();
        await outcome;
        // A regression must not leave the intentionally stubborn fixture alive.
        if (descendant !== undefined && await isRunning(descendant)) {
          try { process.kill(descendant, "SIGKILL"); } catch { /* Already exited. */ }
        }
      }
    },
  );
});
