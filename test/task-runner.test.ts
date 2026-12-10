import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/config";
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
