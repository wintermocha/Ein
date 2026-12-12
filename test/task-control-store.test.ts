import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { taskSpec } from "../src/orchestrator/task-spec";
import { AttachedInbox } from "../src/slack/attached-inbox";
import { DeliveryStore } from "../src/slack/delivery-store";
import { TaskCommands } from "../src/slack/task-commands";

const spec = taskSpec.parse({ goal: "검토", criteria: ["근거"] });

function delegate(inbox: AttachedInbox, text: string, threadTs: string | null = null, ts = "10.000001") {
  const receipt = inbox.enqueue({ key: text, channel: "DROOM", threadTs, ts, text, user: "UOWNER" });
  expect(inbox.claim(false)?.receipt).toBe(receipt);
  return { id: inbox.tasks.delegate(receipt, spec, "/project", "codex"), receipt };
}

async function runUntilIdle(commands: TaskCommands, execute: (id: string, action: string) => Promise<string>) {
  const idle = Promise.withResolvers<void>();
  const stop = new AbortController();
  const loop = commands.run(execute, () => {
    idle.resolve();
    return new Promise(resolve => stop.signal.addEventListener("abort", resolve));
  }, stop.signal);
  await idle.promise;
  stop.abort();
  await loop;
}

function sentTexts(deliveries: DeliveryStore) {
  const texts: (string | null)[] = [];
  for (let row = deliveries.claimDelivery(Date.now()); row; row = deliveries.claimDelivery(Date.now())) {
    texts.push(row.text);
    deliveries.settleDelivery(row.id, { kind: "sent", ts: "30." + texts.length });
  }
  return texts;
}

test("paused-exit handoff requires confirmed cleanup and settles a pending resume once", () => {
  using db = new Database(":memory:", { strict: true });
  const inbox = new AttachedInbox(db, new DeliveryStore(db), "lead");
  const { id } = delegate(inbox, "paused exit");
  const task = inbox.tasks.claim()!;
  const queued = delegate(inbox, "queued pause", null, "11.000001");
  expect(inbox.tasks.setPaused(queued.id, "pending")).toBe(true);
  expect(inbox.tasks.escalatePausedExit(queued.id, 1, "not a live exit")).toBe(false);
  expect(inbox.tasks.status(queued.id).phase).toBe("paused");
  inbox.tasks.setProcessGroup(id, 123);
  expect(inbox.tasks.setPaused(id, "running")).toBe(true);
  expect(inbox.tasks.setResumePending(id)).toBe(true);
  expect(inbox.tasks.escalatePausedExit(id, task.attempt, "confirmed exit")).toBe(false);
  expect(inbox.tasks.status(id)).toMatchObject({ phase: "resume_pending", attempts: [] });
  inbox.tasks.setProcessGroup(id, null);
  expect(inbox.tasks.escalatePausedExit(id, task.attempt, "confirmed exit")).toBe(true);
  expect(inbox.tasks.escalatePausedExit(id, task.attempt, "duplicate")).toBe(false);
  expect(inbox.tasks.claimResumed(id)).toBe(false);
  expect(inbox.tasks.status(id)).toMatchObject({ phase: "escalated", pausedFrom: null, holdReason: null,
    attempts: [{ outcome: "escalated", feedback: "confirmed exit" }] });
  expect(inbox.claim(false)?.text).toContain("confirmed exit");
});

test("paused-exit handoff cannot replace cancellation already in progress", () => {
  using db = new Database(":memory:", { strict: true });
  const inbox = new AttachedInbox(db, new DeliveryStore(db), "lead");
  const { id } = delegate(inbox, "cancel paused exit");
  inbox.tasks.claim();
  expect(inbox.tasks.setPaused(id, "running")).toBe(true);
  expect(inbox.tasks.beginCancel(id)).toBe(true);
  expect(inbox.tasks.escalatePausedExit(id, 1, "cancel took priority")).toBe(false);
  expect(inbox.tasks.cancelTask(id)).toBe(true);
  expect(inbox.tasks.status(id)).toMatchObject({ phase: "cancelled", attempts: [] });
});


for (const phase of ["pending", "running"] as const) {
  test(`cancelling a ${phase} task delivers one cancellation and ignores a late completion`, () => {
    using db = new Database(":memory:", { strict: true });
    const deliveries = new DeliveryStore(db);
    const inbox = new AttachedInbox(db, deliveries, "lead");
    const { id, receipt } = delegate(inbox, "cancel this");
    const active = phase === "running" ? inbox.tasks.claim() : undefined;
    if (active) {
      expect(inbox.tasks.beginCancel(id)).toBe(true);
      expect(deliveries.claimDelivery(Date.now())).toBeNull();
      inbox.tasks.approve(active, "late answer", null);
      inbox.tasks.retry(active, "stale retry");
      inbox.tasks.escalate(id, active.attempt, "stale error");
    }
    expect(inbox.tasks.cancelTask(id)).toBe(true);
    expect(inbox.tasks.cancelTask(id)).toBe(false);
    inbox.tasks.recover(true);
    expect(inbox.tasks.status(id).phase).toBe("cancelled");
    expect(inbox.tasks.claim()).toBeUndefined();
    expect(inbox.claim(false)).toBeUndefined();
    const notice = deliveries.claimDelivery(Date.now());
    expect(notice?.id).toBe("attached:" + receipt);
    expect(notice?.text).toContain("취소");
    deliveries.settleDelivery("attached:" + receipt, { kind: "sent", ts: "20.000001" });
    expect(deliveries.claimDelivery(Date.now())).toBeNull();
  });
}

test("approval gates handoff, survives restart, and uses the original reply destination once", () => {
  using db = new Database(":memory:", { strict: true });
  const deliveries = new DeliveryStore(db);
  const inbox = new AttachedInbox(db, deliveries, "lead");
  const { id, receipt } = delegate(inbox, "costly task");
  const task = inbox.tasks.claim()!;
  const other = new AttachedInbox(db, deliveries, "other");
  expect(other.tasks.holdForApproval(id, "another session")).toBe(false);
  inbox.tasks.warnStalled(id);
  inbox.tasks.warnStalled(id);
  expect(inbox.tasks.holdForApproval(id, "토큰 예산에 도달했습니다.")).toBe(true);
  expect(inbox.tasks.holdForApproval(id, "duplicate")).toBe(false);
  inbox.tasks.approve(task, "automatic approval after budget", null);
  inbox.tasks.retry(task, "late verifier");
  inbox.tasks.escalate(id, task.attempt, "late error");
  const restored = new AttachedInbox(db, deliveries, "lead");
  restored.tasks.recover(true);
  restored.tasks.recover(false);
  expect(restored.tasks.status(id)).toMatchObject({ phase: "awaiting_approval", holdReason: "토큰 예산에 도달했습니다." });
  expect(restored.claim(false)).toBeUndefined();
  const warn = deliveries.claimDelivery(Date.now())!;
  expect(warn.text).toContain("15분");
  deliveries.settleDelivery(warn.id, { kind: "sent", ts: "18.0" });
  const question = deliveries.claimDelivery(Date.now())!;
  expect(question.text).toContain("작업 이관 승인 " + id);
  expect(restored.tasks.matchingTasks("DROOM", null, "confirm", "9999999999.0")).toEqual([]);
  expect(restored.tasks.confirmEscalation(id)).toBe(false);
  deliveries.settleDelivery(question.id, { kind: "sent", ts: "20.0" });
  expect(deliveries.claimDelivery(Date.now())).toBeNull();
  expect(other.tasks.matchingTasks("DROOM", null, "confirm", "21.0")).toEqual([]);
  expect(restored.tasks.matchingTasks("DOTHER", null, "confirm", "21.0")).toEqual([]);
  expect(restored.tasks.matchingTasks("DROOM", "unrelated", "confirm", "21.0")).toEqual([]);
  expect(restored.tasks.matchingTasks("DROOM", null, "confirm", "19.0")).toEqual([]);
  for (const context of [null, "10.000001", "20.0"]) {
    expect(restored.tasks.matchingTasks("DROOM", context, "confirm", "21.0")).toEqual([id]);
  }
  expect(other.tasks.confirmEscalation(id)).toBe(false);
  expect(restored.tasks.confirmEscalation(id)).toBe(true);
  expect(restored.tasks.confirmEscalation(id)).toBe(false);
  const main = restored.claim(false)!;
  expect(main.text).toContain("costly task");
  expect(main.text).toContain("토큰 예산");
  restored.reply(main.receipt, "resolved");
  restored.reply(main.receipt, "resolved");
  const answer = deliveries.claimDelivery(Date.now())!;
  expect(answer).toMatchObject({ id: "attached:" + receipt, text: "resolved", channel: "DROOM", threadTs: null });
  deliveries.settleDelivery(answer.id, { kind: "sent", ts: "22.0" });
  expect(deliveries.claimDelivery(Date.now())).toBeNull();
});

test("cancelling while the approval question is queued withdraws it and closes handoff", () => {
  using db = new Database(":memory:", { strict: true });
  const deliveries = new DeliveryStore(db);
  const inbox = new AttachedInbox(db, deliveries, "lead");
  const { id, receipt } = delegate(inbox, "time budget", "15.0");
  inbox.tasks.claim();
  inbox.tasks.holdForApproval(id, "시간 상한");
  expect(inbox.tasks.cancelTask(id)).toBe(true);
  expect(inbox.tasks.confirmEscalation(id)).toBe(false);
  expect(inbox.claim(false)).toBeUndefined();
  expect(deliveries.claimDelivery(Date.now())).toMatchObject({ id: "attached:" + receipt, threadTs: "15.0" });
});

test("a queued pause survives restart and only starts after resume while another task can run", () => {
  using db = new Database(":memory:", { strict: true });
  const deliveries = new DeliveryStore(db);
  const inbox = new AttachedInbox(db, deliveries, "lead");
  const { id: a } = delegate(inbox, "first");
  const { id: b } = delegate(inbox, "second");
  expect(inbox.tasks.setPaused(a, "pending")).toBe(true);
  const reopened = new AttachedInbox(db, deliveries, "lead");
  reopened.tasks.recover(true);
  expect(reopened.tasks.claim()?.id).toBe(b);
  expect(reopened.tasks.claim()).toBeUndefined();
  expect(reopened.tasks.setResumePending(a)).toBe(false);
  expect(reopened.tasks.resumeQueued(a)).toBe(true);
  expect(reopened.tasks.claim()?.id).toBe(a);
});

test("a paused live worker is never re-claimed as a fresh run after process state is lost", () => {
  using db = new Database(":memory:", { strict: true });
  const deliveries = new DeliveryStore(db);
  const inbox = new AttachedInbox(db, deliveries, "lead");
  const { id } = delegate(inbox, "paused worker");
  inbox.tasks.claim();
  expect(inbox.tasks.setPaused(id, "running")).toBe(true);
  expect(inbox.tasks.resumeQueued(id)).toBe(false);
  expect(inbox.tasks.setResumePending(id)).toBe(true);
  const reopened = new AttachedInbox(db, deliveries, "lead");
  reopened.tasks.recover(false);
  reopened.tasks.recover(true);
  expect(reopened.tasks.claim()).toBeUndefined();
  expect(reopened.tasks.claimResumed(id)).toBe(false);
  expect(reopened.tasks.status(id)).toMatchObject({ phase: "paused", pausedFrom: "running" });
  const notice = deliveries.claimDelivery(Date.now())!;
  expect(notice.text).toContain("재개 미검증");
  deliveries.settleDelivery(notice.id, { kind: "sent", ts: "20.0" });
  expect(deliveries.claimDelivery(Date.now())).toBeNull();
});

test("partial usage spans retries and verification without treating an unreported call as zero", () => {
  using db = new Database(":memory:", { strict: true });
  const deliveries = new DeliveryStore(db);
  const inbox = new AttachedInbox(db, deliveries, "lead");
  const { id } = delegate(inbox, "usage");
  const first = inbox.tasks.claim()!;
  inbox.tasks.addUsage(id, 500);
  inbox.tasks.addActive(id, 1200);
  inbox.tasks.retry(first, "more evidence");
  const next = inbox.tasks.claim()!;
  inbox.tasks.addUsage(id, null);
  inbox.tasks.markVerifying(next);
  inbox.tasks.addUsage(id, 250);
  inbox.tasks.addActive(id, 2400);
  const other = new AttachedInbox(db, deliveries, "other");
  other.tasks.addUsage(id, 900);
  other.tasks.addActive(id, 999);
  expect(inbox.tasks.totals(id)).toEqual({ activeMs: 3600, tokens: 750, usageUnavailable: true });
  expect(inbox.tasks.status(id)).toMatchObject({ usageStatus: "usage_unavailable", tokens: null, reportedTokens: 750 });
});

test("an interrupted cancellation stays unverified until termination is confirmed", () => {
  using db = new Database(":memory:", { strict: true });
  const deliveries = new DeliveryStore(db);
  const inbox = new AttachedInbox(db, deliveries, "lead");
  const { id } = delegate(inbox, "interrupt the cancel");
  inbox.tasks.claim();
  expect(inbox.tasks.beginCancel(id)).toBe(true);
  expect(inbox.tasks.controlPhase(id)).toBe("cancelling");
  inbox.tasks.recover(true);
  inbox.tasks.recover(false);
  expect(inbox.tasks.controlPhase(id)).toBe("cancel_unverified");
  expect(inbox.tasks.cancelTask(id)).toBe(false);
  expect(inbox.tasks.matchingTasks("DROOM", null, "cancel")).toEqual([id]);
  expect(inbox.claim(false)).toBeUndefined();
  const notice = deliveries.claimDelivery(Date.now())!;
  expect(notice.text).toContain("취소 미검증");
  deliveries.settleDelivery(notice.id, { kind: "sent", ts: "20.0" });
  expect(deliveries.claimDelivery(Date.now())).toBeNull();
  expect(inbox.tasks.processGroup(id)).toBeNull();
  expect(deliveries.claimDelivery(Date.now())).toBeNull();
});

test("a persisted Slack control takes precedence over restart escalation", () => {
  using db = new Database(":memory:", { strict: true });
  const deliveries = new DeliveryStore(db);
  const inbox = new AttachedInbox(db, deliveries, "lead");
  const commands = new TaskCommands(db, deliveries, inbox.tasks, "lead");
  const expected = [
    { cmd: "일시정지", running: true, phase: "pause_unverified" },
    { cmd: "취소", running: true, phase: "cancel_unverified" },
    { cmd: "일시정지", running: false, phase: "paused" },
    { cmd: "취소", running: false, phase: "cancelled" },
  ].map(({cmd, running, phase}, i) => {
    const { id } = delegate(inbox, "control " + i);
    if (running) expect(inbox.tasks.claim()?.id).toBe(id);
    expect(commands.enqueue({ key: "command " + i, channel: "DROOM", threadTs: null, ts: "15.0",
      text: `작업 ${cmd} ${id}` }, "UBOT")).toBe(true);
    return { id, phase };
  });
  const restored = new AttachedInbox(db, deliveries, "lead");
  restored.tasks.recover(false);
  restored.tasks.recover(true);
  for (const { id, phase } of expected) expect(restored.tasks.controlPhase(id)).toBe(phase);
  expect(restored.tasks.claim()).toBeUndefined();
  expect(restored.claim(false)).toBeUndefined();
  const notices = [];
  for (let row = deliveries.claimDelivery(Date.now()); row; row = deliveries.claimDelivery(Date.now())) {
    notices.push(row.text);
    deliveries.settleDelivery(row.id, { kind: "sent", ts: "20." + notices.length });
  }
  expect(notices).toHaveLength(4);
});

test("an explicit resume sent while the pause awaits confirmation runs after the pause", async () => {
  using db = new Database(":memory:", { strict: true });
  const deliveries = new DeliveryStore(db);
  const inbox = new AttachedInbox(db, deliveries, "lead");
  const commands = new TaskCommands(db, deliveries, inbox.tasks, "lead");
  const { id } = delegate(inbox, "pause then resume");
  expect(inbox.tasks.claim()?.id).toBe(id);
  const pauseStarted = Promise.withResolvers<void>();
  const pauseConfirmed = Promise.withResolvers<void>();
  const executed: string[] = [];
  // Like the scheduler, the task stays running until the worker confirms it stopped.
  const execute = async (task: string, action: string) => {
    executed.push(action);
    if (action === "pause") {
      pauseStarted.resolve();
      await pauseConfirmed.promise;
      return inbox.tasks.setPaused(task, "running") ? "작업이 일시정지됐습니다." : "작업 상태가 변경됐습니다.";
    }
    if (inbox.tasks.controlPhase(task) !== "paused") return "일시정지된 작업만 재개할 수 있습니다.";
    return inbox.tasks.setResumePending(task) && inbox.tasks.claimResumed(task) ? "작업이 재개됐습니다." : "작업 상태가 변경됐습니다.";
  };
  const send = (key: string, ts: string, text: string) =>
    commands.enqueue({ key, channel: "DROOM", threadTs: null, ts, text }, "UBOT");
  expect(send("pause", "15.0", `작업 일시정지 ${id}`)).toBe(true);
  const settled = runUntilIdle(commands, execute);
  await pauseStarted.promise;
  expect(inbox.tasks.controlPhase(id)).toBe("running");
  expect(send("resume", "16.0", `작업 재개 ${id}`)).toBe(true);
  pauseConfirmed.resolve();
  await settled;
  expect(executed).toEqual(["pause", "resume"]);
  expect(inbox.tasks.controlPhase(id)).toBe("running");
  expect(sentTexts(deliveries)).toEqual(["작업이 일시정지됐습니다.", "작업이 재개됐습니다."]);
});

test("explicit task commands still need this conversation and answer a transition refused when they run", async () => {
  using db = new Database(":memory:", { strict: true });
  const deliveries = new DeliveryStore(db);
  const inbox = new AttachedInbox(db, deliveries, "lead");
  const commands = new TaskCommands(db, deliveries, inbox.tasks, "lead");
  const others = new TaskCommands(db, deliveries, new AttachedInbox(db, deliveries, "other").tasks, "other");
  const { id } = delegate(inbox, "owned in the room");
  const done = delegate(inbox, "already cancelled", null, "11.000001");
  expect(inbox.tasks.cancelTask(done.id)).toBe(true);
  const queued = () => db.query<{n: number}, []>("SELECT count(*) AS n FROM slack_task_commands").get()!.n;
  const message = (key: string, channel: string, ts: string, text: string) => ({ key, channel, threadTs: null, ts, text });
  expect(commands.enqueue(message("elsewhere", "DOTHER", "15.0", `작업 재개 ${id}`), "UBOT")).toBe(true);
  expect(others.enqueue(message("other session", "DROOM", "15.1", `작업 재개 ${id}`), "UBOT")).toBe(true);
  expect(commands.enqueue(message("before request", "DROOM", "9.0", `작업 재개 ${id}`), "UBOT")).toBe(true);
  expect(queued()).toBe(0);
  expect(commands.enqueue(message("resume", "DROOM", "16.0", `작업 재개 ${id}`), "UBOT")).toBe(true);
  expect(commands.enqueue(message("cancel again", "DROOM", "16.1", `작업 취소 ${done.id}`), "UBOT")).toBe(true);
  expect(queued()).toBe(2);
  await runUntilIdle(commands, async (task, action) => {
    const phase = inbox.tasks.controlPhase(task);
    if (action === "cancel") return phase === "cancelled" ? "이미 취소된 작업입니다." : "unexpected";
    return phase === "paused" ? "unexpected" : "일시정지된 작업만 재개할 수 있습니다.";
  });
  expect(queued()).toBe(0);
  expect(inbox.tasks.controlPhase(id)).toBe("pending");
  const texts = sentTexts(deliveries);
  expect(texts.filter(text => text === "이 대화에서 해당 명령을 적용할 작업이 없습니다.")).toHaveLength(3);
  expect(texts).toContain("일시정지된 작업만 재개할 수 있습니다.");
  expect(texts).toContain("이미 취소된 작업입니다.");
});

test("failure to queue budget approval rolls back the usage sample and hold together", () => {
  using db = new Database(":memory:", { strict: true });
  const deliveries = new DeliveryStore(db);
  const inbox = new AttachedInbox(db, deliveries, "lead");
  const { id } = delegate(inbox, "atomic budget");
  inbox.tasks.claim();
  const sample = { activeMs: 20, tokens: 300, limit: "토큰 예산 소진" };
  db.exec(`CREATE TRIGGER fail_approval BEFORE INSERT ON slack_deliveries
    WHEN NEW.id LIKE 'task-confirm:%' BEGIN SELECT RAISE(ABORT, 'outbox write failure'); END;`);
  expect(() => inbox.tasks.recordMeter(id, sample)).toThrow("outbox write failure");
  expect(inbox.tasks.totals(id)).toMatchObject({ activeMs: 0, tokens: 0 });
  expect(inbox.tasks.controlPhase(id)).toBe("running");
  db.exec("DROP TRIGGER fail_approval");
  inbox.tasks.recordMeter(id, sample);
  expect(inbox.tasks.status(id)).toMatchObject({ phase: "awaiting_approval", activeMs: 20, tokens: 300 });
});

for (const outcome of ["rejected", "unconfirmed", "in flight"] as const) {
  test(`cancelling a task with a ${outcome} handoff question releases its thread without retrying the question`, () => {
    using db = new Database(":memory:", { strict: true });
    const deliveries = new DeliveryStore(db);
    const inbox = new AttachedInbox(db, deliveries, "lead");
    const thread = "9.000001";
    const { id, receipt } = delegate(inbox, "budget exhausted", thread);
    expect(inbox.tasks.claim()?.id).toBe(id);
    expect(inbox.tasks.holdForApproval(id, "토큰 예산 소진")).toBe(true);
    const question = "task-confirm:" + id;
    expect(deliveries.claimDelivery(Date.now())?.id).toBe(question);
    if (outcome === "rejected") {
      deliveries.settleDelivery(question, { kind: "held", reason: "channel_not_found", rejected: true });
    } else if (outcome === "unconfirmed") {
      deliveries.settleDelivery(question, { kind: "uncertain", at: 0 });
      expect(deliveries.claimDelivery(Date.now())).toMatchObject({ id: question, mode: "reconcile" });
      deliveries.settleDelivery(question, { kind: "held", reason: "delivery_unconfirmed" });
    }

    deliveries.queueDelivery("other", "lead", "DROOM", "8.000001", "다른 스레드");
    expect(deliveries.claimDelivery(Date.now())?.id).toBe("other");
    deliveries.settleDelivery("other", { kind: "sent", ts: "20.000001" });
    expect(inbox.tasks.confirmEscalation(id)).toBe(false);
    expect(inbox.tasks.cancelTask(id)).toBe(true);
    expect(inbox.tasks.controlPhase(id)).toBe("cancelled");
    if (outcome === "in flight") deliveries.settleDelivery(question, { kind: "uncertain", at: 0 });
    deliveries.queueDelivery("later", "lead", "DROOM", thread, "후속 답변");
    const notice = deliveries.claimDelivery(Date.now());
    expect(notice).toMatchObject({ id: "attached:" + receipt, threadTs: thread, mode: "send" });
    deliveries.settleDelivery("attached:" + receipt, { kind: "sent", ts: "20.000002" });
    expect(deliveries.claimDelivery(Date.now())).toMatchObject({ id: "later", threadTs: thread, mode: "send" });
    expect(db.query("SELECT terminal, slackTs, reason FROM slack_deliveries WHERE id = ?").get(question)).toEqual({
      terminal: 1, slackTs: null, reason: outcome === "rejected" ? "channel_not_found" : "task_cancelled",
    });
  });
}

test("retrying an old delegation preserves its ID after null budgets are added", () => {
  using db = new Database(":memory:", { strict: true });
  const inbox = new AttachedInbox(db, new DeliveryStore(db), "lead");
  const { id, receipt } = delegate(inbox, "existing task");
  db.query("UPDATE verified_tasks SET spec = json_remove(spec, '$.maxMinutes', '$.maxTokens') WHERE id = ?").run(id);
  expect(inbox.tasks.delegate(receipt, spec, "/project", "codex")).toBe(id);
  expect(() => inbox.tasks.delegate(receipt, { ...spec, maxTokens: 1000 }, "/project", "codex")).toThrow();
});

test("the receiver retains its process group for a later verified cancellation", () => {
  using db = new Database(":memory:", { strict: true });
  const deliveries = new DeliveryStore(db);
  const inbox = new AttachedInbox(db, deliveries, "lead");
  const { id, receipt } = delegate(inbox, "recorded group");
  expect(inbox.tasks.processGroup(id)).toBeNull();
  expect(inbox.tasks.claim()?.id).toBe(id);
  inbox.tasks.setProcessGroup(id, 34567);
  inbox.tasks.beginCancel(id);
  const other = new AttachedInbox(db, deliveries, "other");
  expect(() => other.tasks.processGroup(id)).toThrow();
  other.tasks.setProcessGroup(id, 9000);
  const restored = new AttachedInbox(db, deliveries, "lead");
  restored.tasks.recover(true);
  expect(restored.tasks.controlPhase(id)).toBe("cancel_unverified");
  expect(restored.tasks.processGroup(id)).toBe(34567);
  const notice = deliveries.claimDelivery(Date.now())!;
  deliveries.settleDelivery(notice.id, { kind: "sent", ts: "20.0" });
  expect(restored.tasks.cancelTask(id)).toBe(true);
  expect(restored.tasks.processGroup(id)).toBeNull();
  expect(deliveries.claimDelivery(Date.now())?.id).toBe("attached:" + receipt);
});

test("recovery blocks orphan groups independently of task phase and session", () => {
  using db = new Database(":memory:", { strict: true });
  const deliveries = new DeliveryStore(db);
  const inbox = new AttachedInbox(db, deliveries, "lead");
  const { id: paused } = delegate(inbox, "paused orphan");
  const { id: running } = delegate(inbox, "running orphan");
  expect(inbox.tasks.claim()?.id).toBe(paused);
  inbox.tasks.setProcessGroup(paused, 10101);
  inbox.tasks.setPaused(paused, "running");
  expect(inbox.tasks.claim()?.id).toBe(running);
  inbox.tasks.setProcessGroup(running, 20202);
  expect(inbox.tasks.cleanupBlockers()).toEqual([]);

  const other = new AttachedInbox(db, deliveries, "other");
  other.tasks.recover(true);
  expect(inbox.tasks.cleanupBlockers()).toEqual([]);
  const restored = new AttachedInbox(db, deliveries, "lead");
  // A running task waits for its recorded group's exit before it is handed over.
  expect(restored.tasks.recover(true)).toEqual([{ id: running, attempt: 1, processGroup: 20202 }]);
  expect(restored.tasks.controlPhase(paused)).toBe("paused");
  expect(restored.tasks.controlPhase(running)).toBe("running");
  expect(other.tasks.cleanupBlockers()).toEqual([]);
  const groups = restored.tasks.cleanupBlockers();
  expect(groups).toHaveLength(2);
  expect(groups).toContainEqual({ id: paused, processGroup: 10101 });
  expect(groups).toContainEqual({ id: running, processGroup: 20202 });

  other.tasks.confirmGroupExit(paused, 10101);
  restored.tasks.confirmGroupExit(paused, 20202);
  expect(restored.tasks.processGroup(paused)).toBe(10101);
  restored.tasks.confirmGroupExit(paused, 10101);
  restored.tasks.recover(true);
  expect(restored.tasks.cleanupBlockers()).toEqual([{ id: running, processGroup: 20202 }]);
  expect(restored.tasks.processGroup(paused)).toBeNull();
  expect(restored.tasks.groupExitConfirmed(paused)).toBe(true);
  expect(restored.tasks.controlPhase(paused)).toBe("paused");
});

test("a legacy unverified cancellation retains its request after exit until the owner cancels", () => {
  using db = new Database(":memory:", { strict: true });
  const deliveries = new DeliveryStore(db);
  const inbox = new AttachedInbox(db, deliveries, "lead");
  const { id, receipt } = delegate(inbox, "unverified before upgrade");
  expect(inbox.tasks.claim()?.id).toBe(id);
  inbox.tasks.setProcessGroup(id, 30303);
  inbox.tasks.cancellationUnverified(id);
  db.exec(`DROP INDEX verified_cleanup;
    ALTER TABLE verified_tasks DROP COLUMN groupCleanup;
    ALTER TABLE verified_tasks DROP COLUMN processGroupBootId`);

  const restored = new AttachedInbox(db, deliveries, "lead");
  restored.tasks.recover(true);
  expect(db.query("SELECT processGroupBootId FROM verified_tasks WHERE id = ?").get(id)).toEqual({ processGroupBootId: null });
  expect(restored.tasks.cleanupBlockers()).toEqual([{ id, processGroup: 30303 }]);
  restored.tasks.confirmGroupExit(id, 30303);
  restored.tasks.confirmGroupExit(id, 30303);
  restored.tasks.recover(true);
  expect(restored.tasks.cleanupBlockers()).toEqual([]);
  expect(restored.tasks.groupExitConfirmed(id)).toBe(true);
  expect(restored.tasks.status(id)).toMatchObject({ phase: "cancel_unverified", holdReason: expect.stringContaining("작업 취소 " + id) });
  expect(db.query("SELECT text FROM attached_inbox WHERE receipt = ?").get(receipt)).toEqual({ text: "unverified before upgrade" });
  const warning = deliveries.claimDelivery(Date.now())!;
  expect(warning.text).toContain("취소 미검증");
  deliveries.settleDelivery(warning.id, { kind: "sent", ts: "21.0" });
  expect(deliveries.claimDelivery(Date.now())).toBeNull();
  expect(restored.tasks.cancelTask(id)).toBe(true);
  expect(restored.tasks.cancelTask(id)).toBe(false);
  const cancelled = deliveries.claimDelivery(Date.now())!;
  expect(cancelled.id).toBe("attached:" + receipt);
  deliveries.settleDelivery(cancelled.id, { kind: "sent", ts: "22.0" });
  expect(deliveries.claimDelivery(Date.now())).toBeNull();
});

test("a failed Slack notice leaves the unverified group blocking dispatch", () => {
  using db = new Database(":memory:", { strict: true });
  const deliveries = new DeliveryStore(db);
  const inbox = new AttachedInbox(db, deliveries, "lead");
  const { id } = delegate(inbox, "failed cleanup notice");
  inbox.tasks.claim();
  inbox.tasks.setProcessGroup(id, 40404);
  inbox.tasks.blockProcessGroup(id, 50505);
  expect(inbox.tasks.cleanupBlockers()).toEqual([]);
  db.exec(`CREATE TRIGGER reject_warning BEFORE INSERT ON slack_deliveries
    WHEN NEW.id LIKE 'task-cancel-unverified:%' BEGIN SELECT RAISE(ABORT, 'outbox write failure'); END;`);
  expect(() => inbox.tasks.cancellationUnverified(id)).toThrow("outbox write failure");
  expect(inbox.tasks.cleanupBlockers()).toEqual([{ id, processGroup: 40404 }]);
});
