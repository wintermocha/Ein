import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { finalReply } from "../src/orchestrator/worker-output";
import { groupHasExited, runWorker, type WorkerProcess } from "../src/orchestrator/worker-task";
import type { Runner } from "../src/config";

const cases: { runner: Runner; events: unknown[]; usage: (number | null)[] }[] = [
  { runner: "codex", events: [
    { type: "item.completed", item: { type: "agent_message", text: "answer" } },
    { type: "turn.completed", usage: { input_tokens: 120, cached_input_tokens: 80, output_tokens: 20 } },
  ], usage: [140] },
  { runner: "omo", events: [
    { type: "message_end", message: { role: "assistant", stopReason: "toolUse", content: [], usage: { totalTokens: 100 } } },
    { type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "answer" }] } },
  ], usage: [100, null] },
  { runner: "claude", events: [
    { type: "assistant", message: { id: "msg-a", usage: { input_tokens: 20, output_tokens: 5, cache_read_input_tokens: 10 } } },
    { type: "assistant", message: { id: "msg-a", usage: { input_tokens: 20, output_tokens: 8, cache_read_input_tokens: 10 } } },
    { type: "result", subtype: "success", result: "answer", is_error: false, usage: { input_tokens: 50,
      output_tokens: 10, cache_read_input_tokens: 10, cache_creation_input_tokens: 30 } },
  ], usage: [35, 3, 62] },
];

test.each(cases)("$runner accounts for reported usage exactly once and keeps unknown usage explicit", async c => {
  const counted: (number | null)[] = [];
  const input = Readable.from(c.events.map(event => JSON.stringify(event) + "\n"));
  expect(await finalReply(c.runner, input, () => {}, {
    process() {}, progress() {}, usage(value) { counted.push(value); },
  })).toBe("answer");
  expect(counted).toEqual(c.usage);
});

test("worker activity comes from changed task output and excludes repeated snapshots or heartbeats", async () => {
  const running = { type: "command_execution", id: "a", aggregated_output: "starting" };
  const events = [
    { type: "thread.started" }, { type: "turn.started" },
    { type: "item.updated", item: running }, { type: "item.updated", item: running },
    { type: "item.updated", item: { ...running, aggregated_output: "done" } },
    { type: "turn.completed" },
  ];
  let progress = 0;
  await finalReply("codex", Readable.from(events.map(e => JSON.stringify(e) + "\n")), () => {}, {
    process() {}, usage() {}, progress() { progress++; },
  });
  expect(progress).toBe(2);
});

test("a quiet worker's changes inside its write worktree count as progress", async () => {
  const root = mkdtempSync(join(tmpdir(), "ein-file-progress-"));
  const cwd = join(root, "work");
  mkdirSync(cwd);
  mkdirSync(join(cwd, "nested"));
  const ack = join(root, "ack");
  writeFileSync(join(root, "omo"), `#!${process.execPath}
while (!await Bun.file(${JSON.stringify(ack)}).exists()) {
  await Bun.write("nested/output", String(performance.now()));
  await Bun.sleep(20);
}
console.log(JSON.stringify({ type:"message_end", message: {role:"assistant",stopReason:"stop",content:[{type:"text",text:"done"}]}}));`,
    { mode: 0o700 });
  try {
    const result = await runWorker({ runner: "omo", purpose: "task", model: undefined, access: "write", cwd,
      task: "write artifact", env: { PATH: root }, signal: AbortSignal.timeout(4000), observer: {
        process() {}, usage() {}, progress() { writeFileSync(ack, "observed"); },
      } });
    expect(result).toBe("done");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("pause and resume verify the entire worker group, and cancelling a paused group removes descendants", async () => {
  const root = mkdtempSync(join(tmpdir(), "ein-group-"));
  const started = Promise.withResolvers<void>();
  const launched = Promise.withResolvers<WorkerProcess>();
  const abort = new AbortController();
  writeFileSync(join(root, "omo"), `#!${process.execPath}
const child = Bun.spawn(["/bin/sleep", "60"], { stdout: "ignore", stderr: "ignore" });
await Bun.write("pids", JSON.stringify([process.pid, child.pid]));
console.log(JSON.stringify({type:"tool_execution_start", toolName:"read"}));
await child.exited;`, { mode: 0o700 });
  const running = runWorker({ purpose: "task", runner: "omo", model: undefined, task: "wait",
    cwd: root, env: { PATH: root }, signal: abort.signal, observer: {
      process(p) { if (p) launched.resolve(p); }, progress() { started.resolve(); }, usage() {},
    } });
  const settled = running.then(() => "complete", () => "aborted");
  try {
    const [control] = await Promise.all([launched.promise, started.promise]);
    const pids: number[] = JSON.parse(readFileSync(join(root, "pids"), "utf8"));
    const states = () => execFileSync("/bin/ps", ["-o", "stat=", "-p", pids.join(",")], { encoding: "utf8" }).trim().split(/\s+/u);
    expect(await control.pause()).toBe(true);
    expect(await groupHasExited(control.groupId)).toBe(false);
    expect(states().map(state => state.startsWith("T"))).toEqual([true, true]);
    expect(await control.resume()).toBe(true);
    expect(states().map(state => state.startsWith("T"))).toEqual([false, false]);
    expect(await control.pause()).toBe(true);
    abort.abort();
    expect(await settled).toBe("aborted");
    for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
    expect(await control.resume()).toBe(false);
    expect(await groupHasExited(control.groupId)).toBe(true);
  } finally {
    abort.abort();
    await settled;
    rmSync(root, { recursive: true, force: true });
  }
});

test.each([
  { observed: true, stdout: "inherit" }, { observed: false, stdout: "inherit" }, { observed: false, stdout: "ignore" },
])("a worker exiting with a descendant (observer: $observed, descendant stdout: $stdout) completes and reaps the group", async ({ observed, stdout }) => {
  const root = mkdtempSync(join(tmpdir(), "ein-group-exit-"));
  writeFileSync(join(root, "omo"), `#!${process.execPath}
const child = Bun.spawn(["/bin/sleep", "60"], { stdout: "${stdout}", stderr: "ignore" });
await Bun.write("descendant", String(child.pid));
console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{type:"text", text:"done"}] } }));
process.exit(0);`, { mode: 0o700 });
  try {
    const answer = await runWorker({ purpose: "task", runner: "omo", model: undefined, task: "finish",
      cwd: root, env: { PATH: root }, signal: AbortSignal.timeout(3000),
      ...(observed && { observer: { process() {}, usage() {}, progress() {} } }) });
    expect(answer).toBe("done");
    const pid = Number(readFileSync(join(root, "descendant"), "utf8"));
    expect(() => process.kill(pid, 0)).toThrow();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test.each([
  { observed: false, exit: 0 }, { observed: true, exit: 0 }, { observed: false, exit: 7 },
])("a receiver never logs worker stderr (observer: $observed, exit $exit)", async ({ observed, exit }) => {
  const root = mkdtempSync(join(tmpdir(), "ein-worker-stderr-"));
  const module = join(import.meta.dir, "../src/orchestrator/worker-task.ts");
  const marker = "PROMPT-ECHO-MARKER xoxb-fixture-credential";
  writeFileSync(join(root, "omo"), `#!${process.execPath}
await Bun.stdin.text();
for (let i = 0; i < 4096; i++) process.stderr.write(${JSON.stringify(marker + "\n")});
console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] } }));
process.exit(${exit});`, { mode: 0o700 });
  const script = join(root, "receiver.ts");
  writeFileSync(script, `
import { runWorker } from ${JSON.stringify(module)};
try {
  const reply = await runWorker({ runner: "omo", purpose: "verification", model: undefined, cwd: process.cwd(), task: "check",
    signal: AbortSignal.timeout(8000)${observed ? ", observer: { process() {}, usage() {}, progress() {} }" : ""} });
  console.log(JSON.stringify({ reply }));
} catch (error) { console.log(JSON.stringify({ error: error.message })); }`);
  try {
    const receiver = Bun.spawn([process.execPath, script], { cwd: root, env: { PATH: root }, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr] = await Promise.all([new Response(receiver.stdout).text(), new Response(receiver.stderr).text(), receiver.exited]);
    expect(stderr).not.toContain("PROMPT-ECHO-MARKER");
    expect(JSON.parse(stdout)).toEqual(exit ? { error: "omo task failed (7)." } : { reply: "done" });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test.each(["receiver crash", "group signal failure"])("the crash guard cleans up a paused worker group on %s", async mode => {
  const root = mkdtempSync(join(tmpdir(), "ein-group-crash-"));
  const module = join(import.meta.dir, "../src/orchestrator/worker-task.ts");
  writeFileSync(join(root, "omo"), `#!${process.execPath}
const child = Bun.spawn(["/bin/sleep", "60"], { stdout: "ignore", stderr: "ignore" });
await Bun.write("pids", JSON.stringify([process.pid, child.pid]));
console.log(JSON.stringify({type:"tool_execution_start", toolName:"read"}));
await child.exited;`, { mode: 0o700 });
  const script = join(root, "receiver.ts");
  writeFileSync(script, `
import { runWorker, WorkerCleanupError } from ${JSON.stringify(module)};
const cancel = new AbortController();
const failKill = ${mode === "group signal failure"};
if (failKill) {
  const kill = process.kill.bind(process);
  process.kill = (pid, signal) => {
    if (pid < 0 && signal === "SIGKILL") throw new Error("injected group signal failure");
    return kill(pid, signal);
  };
}
let control;
try { await runWorker({ runner: "omo", purpose: "task", cwd: process.cwd(), task: "wait",
  signal: cancel.signal, observer: {
    process(p) { control = p; }, usage() {},
    async progress() {
      if (await control.pause()) {
        if (failKill) cancel.abort();
        else console.log("paused");
      }
    }
  }
}); } catch (error) {
  if (!(error instanceof WorkerCleanupError)) throw error;
  console.log("cleanup unverified");
}`);
  const receiver = Bun.spawn([process.execPath, script], { cwd: root, env: { PATH: root }, stdout: "pipe" });
  const pids: number[] = [];
  try {
    const output = await receiver.stdout.getReader().read();
    expect(new TextDecoder().decode(output.value).trim()).toBe(mode === "receiver crash" ? "paused" : "cleanup unverified");
    pids.push(...JSON.parse(readFileSync(join(root, "pids"), "utf8")));
    if (mode === "receiver crash") receiver.kill("SIGKILL");
    await receiver.exited;
    const active = () => pids.filter(pid => {
      try { process.kill(pid, 0); return true; }
      catch { return false; }
    });
    const deadline = performance.now() + 2000;
    while (active().length && performance.now() < deadline) await Bun.sleep(10);
    expect(active()).toEqual([]);
  } finally {
    receiver.kill();
    await receiver.exited;
    if (pids[0]) {
      try { process.kill(-pids[0], "SIGKILL"); }
      catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error; }
    }
    rmSync(root, { recursive: true, force: true });
  }
});
