import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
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
