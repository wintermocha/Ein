import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/config";
import * as host from "../src/orchestrator/host-boot-id";
import { TaskScheduler } from "../src/orchestrator/task-scheduler";
import { taskSpec } from "../src/orchestrator/task-spec";
import * as processes from "../src/orchestrator/worker-process";
import * as workers from "../src/orchestrator/worker-task";
import { AttachedInbox } from "../src/slack/attached-inbox";
import { DeliveryStore } from "../src/slack/delivery-store";
import { serveAttached } from "../src/slack/session";
import { ReceiverState } from "../src/state";
import { exitObservedAtStop, supervisionOf } from "./fixtures/interrupted-handover";

const config: Config = { team: "TTEST", appId: "AEIN", botUser: "UBOT", ownerUser: "UOWNER",
  blockedUsers: [], watchChannels: [], otherUserReplyRate: {}, projects: {}, stateFile: ":memory:" };
let project: string;
let previousHome: string | undefined;
beforeAll(() => {
  project = realpathSync(mkdtempSync(join(tmpdir(), "ein-scheduler-project-")));
  config.projects.fixture = { path: project, channels: [] };
  previousHome = process.env.EIN_HOME;
  process.env.EIN_HOME = join(project, ".ein");
});
afterAll(() => {
  if (previousHome === undefined) delete process.env.EIN_HOME;
  else process.env.EIN_HOME = previousHome;
  rmSync(project, { recursive: true, force: true });
});

const answer = JSON.stringify({ kind: "ask", question: "Continue?" });

function delegate(inbox: AttachedInbox, goal: string) {
  const receipt = inbox.enqueue({ key: goal, channel: "DROOM", threadTs: null, text: goal });
  expect(inbox.claim(false)?.receipt).toBe(receipt);
  return inbox.tasks.delegate(receipt, taskSpec.parse({ project: "fixture", goal, criteria: ["done"] }), project, "codex");
}

function group() {
  const child = spawn("/bin/sleep", ["30"], { detached: true, stdio: "ignore" });
  if (!child.pid) throw new Error("Failed to start test process group");
  const exited = once(child, "exit");
  const control = processes.workerControl(child, child.pid, () => { throw new Error("Unexpected process transition"); });
  return { exited, control, async stop() { child.kill("SIGKILL"); await exited; } };
}

function receiver(inbox: AttachedInbox, lifetime: AbortController) {
  const failures: unknown[] = [];
  const failed = (error: unknown) => { failures.push(error); };
  const scheduler: TaskScheduler = new TaskScheduler(inbox.tasks, config, { runner: "codex" }, lifetime.signal,
    () => { if (!lifetime.signal.aborted) void scheduler.dispatch().catch(failed); }, failed);
  return { scheduler, failures };
}

async function until(check: () => boolean) {
  const deadline = performance.now() + 4000;
  while (!check() && performance.now() < deadline) await Bun.sleep(20);
  expect(check()).toBe(true);
}

test("an unverified worker exit blocks new and resumed work until its process group exits", async () => {
  using db = new Database(":memory:", { strict: true });
  const inbox = new AttachedInbox(db, new DeliveryStore(db), "lead");
  const paused = delegate(inbox, "pause this worker");
  const cancelled = delegate(inbox, "cancel this worker");
  const queued = delegate(inbox, "queued worker");
  const first = group();
  const orphan = group();
  const lifetime = new AbortController();
  const { scheduler, failures } = receiver(inbox, lifetime);
  using probes = spyOn(processes, "groupHasExited");
  using runs = spyOn(workers, "runWorker").mockResolvedValue(answer)
    .mockImplementationOnce(async ({ observer }) => {
      observer!.process(first.control);
      await first.exited;
      observer!.process(undefined);
      return answer;
    }).mockImplementationOnce(async ({ observer, signal }) => {
      observer!.process(orphan.control);
      await once(signal, "abort");
      throw new workers.WorkerCleanupError();
    });
  try {
    await scheduler.dispatch();
    await until(() => inbox.tasks.processGroup(paused) === first.control.groupId);
    await scheduler.control(paused, "pause");
    await until(() => inbox.tasks.processGroup(cancelled) === orphan.control.groupId);
    await scheduler.control(cancelled, "cancel");
    await scheduler.dispatch();
    expect(inbox.tasks.controlPhase(cancelled)).toBe("cancel_unverified");
    expect(inbox.tasks.controlPhase(queued)).toBe("pending");
    await scheduler.control(paused, "resume");
    await until(() => probes.mock.calls.some(([pid]) => pid === orphan.control.groupId));
    await scheduler.dispatch();
    expect(inbox.tasks.controlPhase(queued)).toBe("pending");
    expect(inbox.tasks.controlPhase(paused)).toBe("resume_pending");
    expect(runs).toHaveBeenCalledTimes(2);

    await orphan.stop();
    await until(() => inbox.tasks.controlPhase(paused) === "running");
    expect(inbox.tasks.controlPhase(queued)).toBe("pending");
    await first.stop();
    await until(() => inbox.tasks.controlPhase(queued) === "escalated");
    expect(runs).toHaveBeenCalledTimes(3);
    expect(failures).toEqual([]);
  } finally {
    lifetime.abort();
    await Promise.all([first.stop(), orphan.stop()]);
    await scheduler.stopped();
  }
}, 10000);

const firstBoot = "0dd78021-da80-4249-b134-86146557d2be";
const secondBoot = "6184da86-f669-4dd4-8dd0-3939e57c8594";

test.each([
  { scenario: "a reboot reused the PGID", saved: firstBoot, current: secondBoot, waitForExit: false },
  { scenario: "the host is on the same boot", saved: firstBoot, current: firstBoot, waitForExit: true },
  { scenario: "the saved boot is unknown", saved: null, current: secondBoot, waitForExit: true },
  { scenario: "the current boot is unknown", saved: firstBoot, current: null, waitForExit: true },
])("a restarted receiver schedules queued work when $scenario", async ({ saved, current, waitForExit }) => {
  const dir = mkdtempSync(join(tmpdir(), "ein-restart-group-"));
  const file = join(dir, "state.sqlite");
  const occupant = group();
  using boot = spyOn(host, "hostBootId").mockReturnValue(saved);
  using probes = spyOn(processes, "groupHasExited");
  using runs = spyOn(workers, "runWorker").mockResolvedValue(answer);
  try {
    let queued: string;
    {
      using db = new Database(file, { strict: true });
      const inbox = new AttachedInbox(db, new DeliveryStore(db), "lead");
      const interrupted = delegate(inbox, "interrupted cancellation");
      queued = delegate(inbox, "next worker");
      expect(inbox.tasks.claim()?.id).toBe(interrupted);
      inbox.tasks.setProcessGroup(interrupted, occupant.control.groupId);
      expect(inbox.tasks.beginCancel(interrupted)).toBe(true);
    }
    boot.mockReturnValue(current);
    using db = new Database(file, { strict: true });
    const inbox = new AttachedInbox(db, new DeliveryStore(db), "lead");
    inbox.tasks.recover(true);
    const lifetime = new AbortController();
    const { scheduler, failures } = receiver(inbox, lifetime);
    try {
      await scheduler.dispatch();
      if (waitForExit) {
        await until(() => probes.mock.calls.some(([id]) => id === occupant.control.groupId));
        await scheduler.dispatch();
        expect(inbox.tasks.controlPhase(queued)).toBe("pending");
        expect(runs).not.toHaveBeenCalled();
        await occupant.stop();
      }
      await until(() => inbox.tasks.controlPhase(queued) === "escalated");
      if (!waitForExit) expect(await processes.groupHasExited(occupant.control.groupId)).toBe(false);
      expect(runs).toHaveBeenCalledTimes(1);
      expect(failures).toEqual([]);
    } finally {
      lifetime.abort();
      await scheduler.stopped();
    }
  } finally {
    await occupant.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 10000);

function handover() {
  const events = { changed: 0, held: [] as string[], failed: [] as unknown[] };
  return { events, listener: {
    changed: () => { events.changed++; },
    held: (notice: string) => { events.held.push(notice); },
    failed: (error: unknown) => { events.failed.push(error); },
  } };
}

test("a restarted attached receiver hands a running task over only after its worker group exits", async () => {
  using db = new Database(":memory:", { strict: true });
  const deliveries = new DeliveryStore(db);
  const inbox = new AttachedInbox(db, deliveries, "lead");
  const live = delegate(inbox, "live worker");
  const rebooted = delegate(inbox, "worker from an earlier boot");
  const worker = group();
  using boot = spyOn(host, "hostBootId").mockReturnValue(secondBoot);
  try {
    expect(inbox.tasks.claim()?.id).toBe(live);
    expect(inbox.tasks.claim()?.id).toBe(rebooted);
    // The earlier-boot record names a live PGID too: only the boot rule may release it, never a probe.
    inbox.tasks.setProcessGroup(rebooted, worker.control.groupId);
    boot.mockReturnValue(firstBoot);
    inbox.tasks.setProcessGroup(live, worker.control.groupId);

    const restored = new AttachedInbox(db, deliveries, "lead");
    const interrupted = restored.tasks.recover(true);
    expect(interrupted).toEqual([{ id: live, attempt: 1, processGroup: worker.control.groupId }]);
    expect(restored.tasks.controlPhase(rebooted)).toBe("escalated");
    expect(restored.tasks.controlPhase(live)).toBe("running");
    const { events, listener } = handover();
    const supervised = restored.tasks.superviseInterrupted(interrupted, AbortSignal.timeout(5000), listener);
    expect(restored.tasks.controlPhase(live)).toBe("running");
    await worker.stop();
    await supervised;
    expect(events).toEqual({ changed: 1, held: [], failed: [] });
    expect(restored.tasks.controlPhase(live)).toBe("escalated");
    expect(restored.tasks.processGroup(live)).toBeNull();
  } finally {
    await worker.stop();
  }
});

test("an attached task whose worker group outlives the confirmation stays held and the operator is told", async () => {
  using db = new Database(":memory:", { strict: true });
  const deliveries = new DeliveryStore(db);
  const inbox = new AttachedInbox(db, deliveries, "lead");
  const live = delegate(inbox, "worker that will not exit");
  const worker = group();
  try {
    expect(inbox.tasks.claim()?.id).toBe(live);
    inbox.tasks.setProcessGroup(live, worker.control.groupId);
    const restored = new AttachedInbox(db, deliveries, "lead");
    const { events, listener } = handover();
    await restored.tasks.superviseInterrupted(restored.tasks.recover(true), AbortSignal.timeout(8000), listener);
    expect(events.changed).toBe(0);
    expect(events.failed).toEqual([]);
    expect(events.held).toEqual([expect.stringContaining(`작업 ${live}의 이전 워커 프로세스 그룹 종료를 확인하지 못해`)]);
    expect(restored.tasks.controlPhase(live)).toBe("running");
    expect(restored.claim(false)).toBeUndefined();
  } finally {
    await worker.stop();
  }
}, 10000);

test("an attached handover stopped while its exit probe is in flight leaves the task running for the next start", async () => {
  using db = new Database(":memory:", { strict: true });
  const deliveries = new DeliveryStore(db);
  const inbox = new AttachedInbox(db, deliveries, "lead");
  const live = delegate(inbox, "worker stopped mid-check");
  const worker = group();
  try {
    expect(inbox.tasks.claim()?.id).toBe(live);
    inbox.tasks.setProcessGroup(live, worker.control.groupId);
    const restored = new AttachedInbox(db, deliveries, "lead");
    const [task] = restored.tasks.recover(true);
    const stopping = new AbortController();
    // The probe in flight observes the exit, but the receiver stopped first.
    using _wait = spyOn(processes, "waitForGroupExit").mockImplementation(async () => {
      stopping.abort();
      return true;
    });
    await expect(restored.tasks.handOverInterrupted(task!, stopping.signal)).rejects.toBe(stopping.signal.reason);
    expect(restored.tasks.controlPhase(live)).toBe("running");
    expect(restored.tasks.processGroup(live)).toBe(worker.control.groupId);
    expect(restored.claim(false)).toBeUndefined();
  } finally {
    await worker.stop();
  }
});

test("stopping the attached receiver during a restart handover waits for it and leaves the task for the next start", async () => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "ein-attached-stop-")));
  const stateFile = join(folder, "state.sqlite");
  const session = JSON.stringify([config.ownerUser, folder, "session:lead"]);
  const worker = group();
  let state = new ReceiverState(stateFile, config.team, config.botUser, { session });
  try {
    const live = delegate(state.inbox!, "interrupted worker");
    expect(state.inbox!.tasks.claim()?.id).toBe(live);
    state.inbox!.tasks.setProcessGroup(live, worker.control.groupId);
    state.close();
    state = new ReceiverState(stateFile, config.team, config.botUser, { session });
    using probe = exitObservedAtStop();
    using supervision = supervisionOf(state.inbox!.tasks);
    // Progress for the running task must never reach Slack from a test.
    using _offline = spyOn(globalThis, "fetch").mockImplementation(Object.assign(
      () => Promise.reject(new Error("offline test")), { preconnect: globalThis.fetch.preconnect }));
    const fatal: unknown[] = [];
    const attached = await serveAttached({ id: "session:lead" }, state, { ...config, stateFile }, "xoxb-test",
      new AbortController().signal, error => { fatal.push(error); });
    await probe.probing;
    await attached.stop();
    expect(supervision.settled).toBe(true);
    expect(fatal).toEqual([]);
    expect(state.inbox!.tasks.controlPhase(live)).toBe("running");
    expect(state.inbox!.tasks.processGroup(live)).toBe(worker.control.groupId);
  } finally {
    state.close();
    await worker.stop();
    rmSync(folder, { recursive: true, force: true });
  }
});

test("an attached worker outliving a SIGKILLed receiver is handed over only after its group's exit is confirmed", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ein-attached-restart-")));
  const bin = join(root, "bin");
  const folder = join(root, "project");
  const pidFile = join(root, "worker.pid");
  const dbPath = join(root, "state.sqlite");
  for (const directory of [bin, folder]) mkdirSync(directory);
  // The test never owns this grandchild and never signals its PGID; a failed guard leaves a worker that ends itself.
  writeFileSync(join(bin, "claude"), `#!/bin/sh\necho $$ > ${JSON.stringify(pidFile + ".tmp")}\nmv ${JSON.stringify(pidFile + ".tmp")} ${JSON.stringify(pidFile)}\nexec /bin/sleep 30\n`, { mode: 0o700 });
  const source = (path: string) => JSON.stringify(join(import.meta.dir, "../src", path));
  const script = join(root, "receiver.ts");
  writeFileSync(script, `
import { Database } from "bun:sqlite";
import { AttachedInbox } from ${source("slack/attached-inbox")};
import { DeliveryStore } from ${source("slack/delivery-store")};
import { TaskScheduler } from ${source("orchestrator/task-scheduler")};
import { taskSpec } from ${source("orchestrator/task-spec")};
const db = new Database(${JSON.stringify(dbPath)}, { strict: true });
const inbox = new AttachedInbox(db, new DeliveryStore(db), "lead");
const receipt = inbox.enqueue({ key: "work", channel: "DROOM", threadTs: null, text: "work" });
inbox.claim(false);
inbox.tasks.delegate(receipt, taskSpec.parse({ project: "fixture", goal: "work", criteria: ["done"] }), ${JSON.stringify(folder)}, "claude");
const scheduler = new TaskScheduler(inbox.tasks, ${JSON.stringify({ ...config, projects: { fixture: { path: folder, channels: [] } } })},
  { runner: "claude" }, new AbortController().signal, () => {}, error => { throw error; });
await scheduler.dispatch();
`);
  const receiver = Bun.spawn([process.execPath, "--no-env-file", script], {
    cwd: root, env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root, EIN_HOME: join(root, "ein") }, stdout: "ignore", stderr: "ignore",
  });
  try {
    const started = performance.now() + 5000;
    while (!existsSync(pidFile) && receiver.exitCode === null && performance.now() < started) await Bun.sleep(20);
    const group = Number(readFileSync(pidFile, "utf8"));
    expect(group).toBeGreaterThan(1);
    receiver.kill("SIGKILL");
    await receiver.exited;

    // Restart at once: the old group may still be dying, so recovery must not hand the task over yet.
    using db = new Database(dbPath, { strict: true });
    const inbox = new AttachedInbox(db, new DeliveryStore(db), "lead");
    const interrupted = inbox.tasks.recover(true);
    expect(interrupted).toEqual([expect.objectContaining({ attempt: 1, processGroup: group })]);
    const [task] = interrupted;
    expect(inbox.tasks.controlPhase(task!.id)).toBe("running");
    const { events, listener } = handover();
    await inbox.tasks.superviseInterrupted(interrupted, AbortSignal.timeout(5000), listener);
    expect(events).toEqual({ changed: 1, held: [], failed: [] });
    expect(await processes.groupHasExited(group)).toBe(true);
    expect(inbox.tasks.controlPhase(task!.id)).toBe("escalated");
  } finally {
    receiver.kill("SIGKILL");
    await receiver.exited;
    rmSync(root, { recursive: true, force: true });
  }
}, 15000);

test("an unverified resume rollback blocks dispatch while the worker is still cleaning up", async () => {
  using db = new Database(":memory:", { strict: true });
  const inbox = new AttachedInbox(db, new DeliveryStore(db), "lead");
  const paused = delegate(inbox, "pause then resume");
  const worker = group();
  const cleanup = Promise.withResolvers<void>();
  const lifetime = new AbortController();
  const { scheduler, failures } = receiver(inbox, lifetime);
  using runs = spyOn(workers, "runWorker").mockResolvedValue(answer)
    .mockImplementationOnce(async ({ observer }) => {
      observer!.process({ ...worker.control, async resume() {
        expect(await worker.control.resume()).toBe(true);
        observer!.cleanupPending?.(worker.control.groupId);
        return false;
      } });
      await cleanup.promise;
      throw new workers.WorkerCleanupError();
    });
  try {
    await scheduler.dispatch();
    await until(() => inbox.tasks.processGroup(paused) === worker.control.groupId);
    await scheduler.control(paused, "pause");
    await scheduler.dispatch();
    const queued = delegate(inbox, "work behind an uncertain resume");
    await scheduler.control(paused, "resume");
    await scheduler.dispatch();
    expect(inbox.tasks.controlPhase(queued)).toBe("pending");
    expect(runs).toHaveBeenCalledTimes(1);

    cleanup.resolve();
    await until(() => inbox.tasks.controlPhase(paused) === "cancel_unverified");
    await scheduler.dispatch();
    expect(inbox.tasks.controlPhase(queued)).toBe("pending");
    await worker.stop();
    await until(() => inbox.tasks.controlPhase(queued) === "escalated");
    expect(runs).toHaveBeenCalledTimes(2);
    expect(failures).toEqual([]);
  } finally {
    lifetime.abort();
    cleanup.resolve();
    await worker.stop();
    await scheduler.stopped();
  }
}, 10000);

test("an escalated task whose review the main session answered is finished and never cancellable", () => {
  using db = new Database(":memory:", { strict: true });
  const inbox = new AttachedInbox(db, new DeliveryStore(db), "lead");
  const id = delegate(inbox, "answered review");
  inbox.tasks.escalate(id, inbox.tasks.claim()!.attempt, "needs a decision");
  const review = inbox.claim(false)!;
  expect(inbox.tasks.matchingTasks("DROOM", null, "cancel")).toEqual([id]);
  inbox.reply(review.receipt, "explained the outcome");
  // A DM root conversation matches every task in it, so a finished one must not stay a candidate.
  expect(inbox.tasks.matchingTasks("DROOM", null, "cancel")).toEqual([]);
  expect(inbox.tasks.cancelTask(id)).toBe(false);
  expect(inbox.tasks.controlPhase(id)).toBe("escalated");
});

test("cancelling an escalated task with a pending choice question clears the review text", () => {
  using db = new Database(":memory:", { strict: true });
  const inbox = new AttachedInbox(db, new DeliveryStore(db), "lead");
  const id = delegate(inbox, "question pending");
  inbox.tasks.escalate(id, inbox.tasks.claim()!.attempt, "needs a decision");
  const review = inbox.claim(false)!;
  inbox.ask(review.receipt, "Proceed?", { mode: "yesno" }, "UOWNER");
  expect(inbox.tasks.matchingTasks("DROOM", null, "cancel")).toEqual([id]);
  expect(inbox.tasks.cancelTask(id)).toBe(true);
  expect(db.query<{ text: string | null }, [string]>("SELECT text FROM attached_inbox WHERE receipt = ?").get(review.receipt))
    .toEqual({ text: null });
});

test("an escalated task can be cancelled without asking the main session again", async () => {
  using db = new Database(":memory:", { strict: true });
  const deliveries = new DeliveryStore(db);
  const inbox = new AttachedInbox(db, deliveries, "lead");
  const id = delegate(inbox, "denied check");
  const task = inbox.tasks.claim()!;
  inbox.tasks.escalate(id, task.attempt, "owner denied the required check");
  expect(inbox.tasks.controlPhase(id)).toBe("escalated");
  const lifetime = new AbortController();
  const { scheduler, failures } = receiver(inbox, lifetime);
  expect(await scheduler.control(id, "cancel")).toBe("작업이 취소됐습니다.");
  expect(inbox.tasks.controlPhase(id)).toBe("cancelled");
  expect(await scheduler.control(id, "cancel")).toBe("이미 취소된 작업입니다.");
  expect(inbox.claim(false)).toBeUndefined();
  const notice = deliveries.claimDelivery(Date.now());
  expect(notice?.text).toContain(id);
  deliveries.settleDelivery(notice!.id, { kind: "sent", ts: "40.0" });
  expect(deliveries.claimDelivery(Date.now())).toBeNull();
  lifetime.abort();
  await scheduler.stopped();
  expect(failures).toEqual([]);
});
