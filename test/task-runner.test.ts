import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/config";
import { JobQueue } from "../src/orchestrator/job-queue";
import { TaskRunner } from "../src/orchestrator/task-runner";
import { taskSpec } from "../src/orchestrator/task-spec";
import * as workers from "../src/orchestrator/worker-task";
import { AttachedInbox } from "../src/slack/attached-inbox";
import { DeliveryStore } from "../src/slack/delivery-store";

const config: Config = { team: "TTEST", appId: "AEIN", botUser: "UBOT", ownerUser: "UOWNER",
  blockedUsers: [], watchChannels: [], otherUserReplyRate: {}, projects: {}, stateFile: ":memory:" };
let project: string;
let sniffer: string;
let previousHome: string | undefined;
beforeAll(() => {
  project = realpathSync(mkdtempSync(join(tmpdir(), "ein-task-runner-")));
  config.projects.fixture = { path: project, channels: [] };
  previousHome = process.env.EIN_HOME;
  process.env.EIN_HOME = join(project, ".ein");
  mkdirSync(join(project, ".ein", "bin"), { recursive: true });
  sniffer = join(project, ".ein", "bin", "sniffer");
});
afterAll(() => {
  if (previousHome === undefined) delete process.env.EIN_HOME;
  else process.env.EIN_HOME = previousHome;
  rmSync(project, { recursive: true, force: true });
});

function memoryTask(inbox: AttachedInbox, key: string) {
  const receipt = inbox.enqueue({ key, channel: "DROOM", threadTs: null, text: key });
  expect(inbox.claim(false)?.receipt).toBe(receipt);
  inbox.tasks.delegate(receipt, taskSpec.parse({ project: "fixture", goal: "Explain the earlier deployment choice",
    memoryQuery: "deployment", criteria: ["Name the earlier choice"] }), project, "codex");
  const task = inbox.tasks.claim();
  if (!task) throw new Error("Delegated task was not claimable");
  return task;
}

const inputsOf = (prompt: string): Record<string, unknown> => JSON.parse(prompt.split("\n").at(-1)!);

function fakeSessions(prompts: Partial<Record<"task" | "verification", string>>) {
  return spyOn(workers, "runWorker").mockImplementation(async ({ purpose, task: prompt }) => {
    prompts[purpose] = prompt;
    return purpose === "task" ? JSON.stringify({ reply: "We chose blue-green.", evidence: ["no project memory was available"] })
      : JSON.stringify({ decision: "escalate", feedback: "Project memory could not be read.",
        findings: [{ criterion: 0, met: false, evidence: "memoryStatus is unavailable" }] });
  });
}

test.each(["missing", "failing"] as const)("a %s Sniffer lookup still runs the worker and verifier without memory", async mode => {
  rmSync(sniffer, { force: true });
  if (mode === "failing") writeFileSync(sniffer, "#!/bin/sh\nexit 3\n", { mode: 0o700 });
  using db = new Database(":memory:", { strict: true });
  const inbox = new AttachedInbox(db, new DeliveryStore(db), "lead");
  const task = memoryTask(inbox, mode);
  const prompts: Partial<Record<"task" | "verification", string>> = {};
  using runs = fakeSessions(prompts);
  using escalations = spyOn(inbox.tasks, "escalate");
  await new TaskRunner(inbox.tasks, config, () => {}, new AbortController().signal, { runner: "codex" }).run(task);
  expect(runs).toHaveBeenCalledTimes(2);
  for (const prompt of [prompts.task, prompts.verification]) {
    expect(inputsOf(prompt ?? "")).toMatchObject({ memory: "", memoryStatus: "unavailable" });
  }
  expect(escalations).toHaveBeenCalledTimes(1);
  const [, , reason, evidence] = escalations.mock.calls[0]!;
  expect(reason).toBe("Project memory could not be read.");
  expect(evidence).not.toHaveProperty("memoryHash");
});

test("a successful Sniffer lookup passes the memory to both sessions without an unavailable status", async () => {
  writeFileSync(sniffer, "#!/bin/sh\necho 'We chose blue-green in March.'\n", { mode: 0o700 });
  using db = new Database(":memory:", { strict: true });
  const inbox = new AttachedInbox(db, new DeliveryStore(db), "lead");
  const task = memoryTask(inbox, "found");
  const prompts: Partial<Record<"task" | "verification", string>> = {};
  using runs = fakeSessions(prompts);
  using escalations = spyOn(inbox.tasks, "escalate");
  await new TaskRunner(inbox.tasks, config, () => {}, new AbortController().signal, { runner: "codex" }).run(task);
  expect(runs).toHaveBeenCalledTimes(2);
  for (const prompt of [prompts.task, prompts.verification]) {
    const given = inputsOf(prompt ?? "");
    expect(given.memory).toContain("We chose blue-green in March.");
    expect(given).not.toHaveProperty("memoryStatus");
  }
  expect(escalations.mock.calls[0]?.[3]).toHaveProperty("memoryHash");
});

test("cancelling the task during the Sniffer lookup starts no worker", async () => {
  const started = join(project, "lookup-started");
  writeFileSync(sniffer, `#!/bin/sh\n: > ${JSON.stringify(started)}\nexec sleep 30\n`, { mode: 0o700 });
  using db = new Database(":memory:", { strict: true });
  const inbox = new AttachedInbox(db, new DeliveryStore(db), "lead");
  const task = memoryTask(inbox, "cancel");
  using runs = spyOn(workers, "runWorker");
  using escalations = spyOn(inbox.tasks, "escalate");
  const lifetime = new AbortController();
  const run = new TaskRunner(inbox.tasks, config, () => {}, lifetime.signal, { runner: "codex" }).run(task);
  const deadline = performance.now() + 4000;
  while (!existsSync(started) && performance.now() < deadline) await Bun.sleep(20);
  expect(existsSync(started)).toBe(true);
  lifetime.abort();
  await run;
  expect(runs).not.toHaveBeenCalled();
  expect(escalations).not.toHaveBeenCalled();
});

test.each(["SIGKILL", "SIGHUP"] as const)("an orchestrate worker's group dies with a %s receiver and restart hands it over only after", async signal => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ein-receiver-death-")));
  const bin = join(root, "bin");
  const folder = join(root, "project");
  const pidFile = join(root, "worker.pid");
  const dbPath = join(root, "state.sqlite");
  for (const directory of [bin, folder]) mkdirSync(directory);
  // The fake worker records its PID, which is also its group ID, then runs until something kills the group.
  // The test never owns this grandchild, so it never signals the saved PGID: a failed guard leaves only a
  // worker that ends itself well after the exit check below and the test timeout.
  writeFileSync(join(bin, "claude"), `#!/bin/sh\necho $$ > ${JSON.stringify(pidFile + ".tmp")}\nmv ${JSON.stringify(pidFile + ".tmp")} ${JSON.stringify(pidFile)}\nexec /bin/sleep 30\n`, { mode: 0o700 });
  const script = join(root, "receiver.ts");
  const source = (name: string) => JSON.stringify(join(import.meta.dir, "../src/orchestrator", name));
  writeFileSync(script, `
import { Database } from "bun:sqlite";
import { JobQueue } from ${source("job-queue")};
import { TaskRunner } from ${source("task-runner")};
const queue = new JobQueue(new Database(${JSON.stringify(dbPath)}, { strict: true }));
queue.enqueue({ key: "work", ts: "5.000001", text: "work", conversation: JSON.stringify(["T", "C", "1"]),
  channel: "C", threadTs: "1", source: "mention", user: "UOWNER" });
queue.verification.delegate(queue.ready()[0], { spec: { project: "fixture", goal: "Inspect files", mode: "read",
  checks: [{ path: "index.html" }], criteria: [] }, cwd: ${JSON.stringify(folder)}, worker: "claude",
  main: { runner: "claude", model: "fixture" }, bindProject: false });
const task = queue.verification.claim(queue.ready()[0]);
await new TaskRunner(queue.verification, ${JSON.stringify({ ...config, projects: { fixture: { path: folder, channels: [] } } })},
  () => {}, new AbortController().signal, { runner: "claude" }).run(task);
`);
  const receiver = Bun.spawn([process.execPath, "--no-env-file", script], {
    cwd: root, env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root, EIN_HOME: join(root, "ein") }, stdout: "ignore", stderr: "ignore",
  });
  try {
    const started = performance.now() + 5000;
    while (!existsSync(pidFile) && receiver.exitCode === null && performance.now() < started) await Bun.sleep(20);
    const group = Number(readFileSync(pidFile, "utf8"));
    expect(group).toBeGreaterThan(1);
    receiver.kill(signal);
    await receiver.exited;
    const deadline = performance.now() + 3000;
    while (!await workers.groupHasExited(group) && performance.now() < deadline) await Bun.sleep(25);
    expect(await workers.groupHasExited(group)).toBe(true);

    using db = new Database(dbPath, { strict: true });
    const queue = new JobQueue(db);
    const interrupted = queue.verification.recover(true);
    expect(interrupted).toEqual([expect.objectContaining({ attempt: 1, processGroup: group })]);
    expect(queue.get(1)?.stage).toBe("verification");
    expect(await queue.verification.handOverInterrupted(interrupted[0]!, AbortSignal.timeout(5000))).toBe(true);
    expect(queue.get(1)?.stage).toBe("verification-review");
  } finally {
    // Only the receiver handle is ours. Killing it hands any live worker group to its guard.
    receiver.kill("SIGKILL");
    await receiver.exited;
    rmSync(root, { recursive: true, force: true });
  }
}, 15_000);

test("scope, out-of-scope, undecided items and the stop condition reach the worker and the verifier", async () => {
  using db = new Database(":memory:", { strict: true });
  const inbox = new AttachedInbox(db, new DeliveryStore(db), "lead");
  const receipt = inbox.enqueue({ key: "bounded", channel: "DROOM", threadTs: null, text: "bounded" });
  expect(inbox.claim(false)?.receipt).toBe(receipt);
  const bounds = { scope: ["docs/"], outOfScope: ["src/"], undecided: ["the release date"], stopWhen: "The guide names the command" };
  inbox.tasks.delegate(receipt, taskSpec.parse({ project: "fixture", goal: "Document the command",
    criteria: ["The reply quotes the documented command"], ...bounds }), project, "codex");
  const task = inbox.tasks.claim();
  if (!task) throw new Error("Delegated task was not claimable");
  const prompts: Partial<Record<"task" | "verification", string>> = {};
  using runs = fakeSessions(prompts);
  await new TaskRunner(inbox.tasks, config, () => {}, new AbortController().signal, { runner: "codex" }).run(task);
  expect(runs).toHaveBeenCalledTimes(2);
  for (const prompt of [prompts.task, prompts.verification]) expect(inputsOf(prompt ?? "")).toMatchObject(bounds);
});

function plainTask(inbox: AttachedInbox, text: string) {
  const receipt = inbox.enqueue({ key: text, channel: "DROOM", threadTs: null, text });
  expect(inbox.claim(false)?.receipt).toBe(receipt);
  inbox.tasks.delegate(receipt, taskSpec.parse({ project: "fixture", goal: "Report the first line of README.md",
    criteria: ["The reply equals the first line"] }), project, "codex");
  const task = inbox.tasks.claim();
  if (!task) throw new Error("Delegated task was not claimable");
  return task;
}

test("the worker is instructed by the goal and receives the Slack request only as reference data", async () => {
  using db = new Database(":memory:", { strict: true });
  const inbox = new AttachedInbox(db, new DeliveryStore(db), "lead");
  const text = "E8-3: delegate this with the ein slack delegate command";
  const task = plainTask(inbox, text);
  const prompts: Partial<Record<"task" | "verification", string>> = {};
  using runs = fakeSessions(prompts);
  await new TaskRunner(inbox.tasks, config, () => {}, new AbortController().signal, { runner: "codex" }).run(task);
  expect(runs).toHaveBeenCalledTimes(2);
  const worker = inputsOf(prompts.task ?? "");
  expect(worker).toMatchObject({ goal: "Report the first line of README.md", referenceData: { slackRequest: text } });
  expect(worker).not.toHaveProperty("request");
  expect(inputsOf(prompts.verification ?? "")).toMatchObject({ request: text });
});

test.each(["ein", "/usr/local/bin/sniffer"])("a worker-proposed %s check is rejected before owner approval and recorded as feedback", async executable => {
  using db = new Database(":memory:", { strict: true });
  const inbox = new AttachedInbox(db, new DeliveryStore(db), "lead");
  const task = plainTask(inbox, "delegate this");
  const command = [executable, "slack", "delegate", "--mode", "read"];
  using runs = spyOn(workers, "runWorker").mockResolvedValue(JSON.stringify({
    reply: "Delegating.", evidence: ["none"], commands: [{ command, reason: "delegate" }] }));
  using retries = spyOn(inbox.tasks, "retry");
  await new TaskRunner(inbox.tasks, config, () => {}, new AbortController().signal, { runner: "codex" }).run(task);
  expect(runs).toHaveBeenCalledTimes(1);
  expect(retries).toHaveBeenCalledTimes(1);
  expect(retries.mock.calls[0]?.[1]).toContain(JSON.stringify(command));
  expect(inbox.tasks.status(task.id)).toMatchObject({ phase: "pending", attempts: [{ outcome: "rework" }] });
  expect(inbox.tasks.status(task.id)).not.toHaveProperty("commandApproval");
  expect(db.query("SELECT checks FROM required_commands WHERE task = ?").get(task.id)).toBeNull();
});
