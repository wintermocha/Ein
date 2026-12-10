import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandCheckpoint } from "../src/orchestrator/command-approvals";
import { taskSpec } from "../src/orchestrator/task-spec";
import { AttachedInbox } from "../src/slack/attached-inbox";
import { DeliveryStore } from "../src/slack/delivery-store";
import { cli, sessionFixture, wire } from "./fixtures/attached-session";
import { isolateLessonEnvironment } from "./fixtures/lesson-recorder";
import { ReceiverState } from "../src/state";

const spec = taskSpec.parse({ goal: "Check report", project: "shop", criteria: ["Use source data"] });
const check = { command: ["bun", "run", "verify"], reason: "Check the export" };
const saved: CommandCheckpoint = { revision: "abcdef", reply: "Report ready", workerEvidence: ["report.json"],
  commands: [check], checks: [{ path: "report.json", matched: true, hash: "abcd" }], memory: "" };
const policy = { ownerUser: "UOWNER", botUser: "UBOT", watchChannels: ["CROOM"], blockedUsers: [], otherUserReplyRate: {} };
const destination = { channel: "CROOM", threadTs: "1800000000.000001" };

function start(inbox: AttachedInbox, key: string, cwd = "/project", user = "UOWNER", project = "shop") {
  const receipt = inbox.enqueue({ ...destination, key, text: "inspect", user });
  expect(inbox.claim(false)?.receipt).toBe(receipt);
  const id = inbox.tasks.delegate(receipt, { ...spec, project }, cwd, "codex");
  const task = inbox.tasks.claim();
  if (task?.id !== id) throw new Error("Task was not claimed");
  return task;
}

test("a saved checkpoint keeps the unavailable-memory marker for the resumed review", () => {
  using db = new Database(":memory:", { strict: true });
  const inbox = new AttachedInbox(db, new DeliveryStore(db), "lead");
  const task = start(inbox, "memory-unavailable");
  const unavailable: CommandCheckpoint = { ...saved, memoryUnavailable: true };
  expect(inbox.tasks.commandApprovals.authorize(task, [check], unavailable)).toBe("waiting");
  expect(inbox.tasks.commandApprovals.resume(task)).toEqual(unavailable);
});

test("only a later owner message in the approval conversation resumes the saved attempt, including after restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "ein-check-resume-"));
  const open = () => new ReceiverState(join(dir, "state.sqlite"), "TTEAM", "UBOT", { session: "lead" });
  let state = open();
  try {
    let inbox = state.inbox!;
    const task = start(inbox, "inspect");
    expect(inbox.tasks.commandApprovals.authorize(task, [check], saved)).toBe("waiting");
    const question = state.jobs.claimDelivery(Date.now())!;
    const approval = inbox.tasks.status(task.id).commandApproval!;
    expect(question.text).toContain(JSON.stringify(check.command));
    expect(question.text).toContain(check.reason);
    expect(approval.checks).toEqual(saved.checks);
    state.jobs.settleDelivery(question.id, { kind: "sent", ts: "1800000002.000001" });
    state.close();
    state = open();
    inbox = state.inbox!;
    inbox.tasks.recover(true);
    const event = { type: "app_mention", user: "UOWNER", channel: destination.channel,
      thread_ts: destination.threadTs, text: `<@UBOT> 작업 검수 이번만 허용 ${approval.id}` };
    state.consume({ ...event, ts: "1800000001.000001" }, policy);
    state.consume({ ...event, ts: "1800000003.000001", user: "UOTHER" }, policy);
    state.consume({ ...event, ts: "1800000004.000001", thread_ts: "1800000000.000002" }, policy);
    expect(inbox.tasks.claim()).toBeUndefined();
    const valid = { ...event, ts: "1800000005.000001" };
    state.consume(valid, policy);
    state.consume(valid, policy);
    const resumed = inbox.tasks.claim()!;
    expect([resumed.id, resumed.attempt]).toEqual([task.id, 1]);
    expect(inbox.tasks.commandApprovals.resume(resumed)).toEqual(saved);
    expect(inbox.tasks.commandApprovals.authorize(resumed, [check], saved)).toBe("allowed");
    expect(inbox.tasks.commandApprovals.authorize(resumed, [check], saved)).toBe("waiting");
    expect(inbox.tasks.status(task.id).commandApproval?.id).not.toBe(approval.id);
    expect(inbox.tasks.cancelTask(task.id)).toBe(true);
    expect(inbox.tasks.controlPhase(task.id)).toBe("cancelled");
    expect(inbox.tasks.commandApprovals.resume(task)).toBeUndefined();
    state.consume({ ...event, ts: "1800000006.000001" }, policy);
    expect(inbox.tasks.claim()).toBeUndefined();
  } finally { state.close(); rmSync(dir, { recursive: true, force: true }); }
});

test.each(["once", "deny"] as const)("setup and audit approvals survive the wait for the final %s decision", decision => {
  using db = new Database(":memory:", { strict: true });
  const deliveries = new DeliveryStore(db);
  const inbox = new AttachedInbox(db, deliveries, "lead");
  const approvals = inbox.tasks.commandApprovals;
  const setup = { command: ["bun", "install", "--offline"] };
  const audit = { command: ["bun", "pm", "licenses", "--json"] };
  const commands = [setup, audit, check];
  let task = start(inbox, "prerequisite");
  for (const command of commands) {
    expect(approvals.authorize(task, commands, saved)).toBe("waiting");
    const question = inbox.tasks.status(task.id).commandApproval!;
    expect(question.command).toEqual(command.command);
    deliveries.settleDelivery(deliveries.claimDelivery(Date.now())!.id, { kind: "sent", ts: "11.0" });
    expect(approvals.respond(question.id, command === check ? decision : "once", { ...destination, user: "UOWNER", ts: "12.0" })).toBe(true);
    task = inbox.tasks.claim()!;
  }
  expect(approvals.authorize(task, commands, saved)).toBe(decision === "once" ? "allowed" : "denied");
  if (decision === "deny") {
    // A denied batch leaves its one-time grants available, even if the audit itself is the requested check.
    expect(approvals.authorize(task, [setup, audit, audit], saved)).toBe("allowed");
  }
  expect(approvals.authorize(task, commands, saved)).toBe("waiting");
  expect(inbox.tasks.status(task.id).commandApproval?.command).toEqual(setup.command);
});

test("always grants exact argv to the same owner and project across sessions until revoked", () => {
  using db = new Database(":memory:", { strict: true });
  const deliveries = new DeliveryStore(db);
  const inbox = new AttachedInbox(db, deliveries, "lead");
  const first = start(inbox, "one");
  expect(inbox.tasks.commandApprovals.authorize(first, [check], saved)).toBe("waiting");
  const id = inbox.tasks.status(first.id).commandApproval!.id;
  const message = { ...destination, ts: "12.0", user: "UOWNER" };
  const question = deliveries.claimDelivery(Date.now())!;
  expect(inbox.tasks.commandApprovals.respond(id, "always", message)).toBe(false);
  deliveries.settleDelivery(question.id, { kind: "sent", ts: "11.0" });
  expect(inbox.tasks.commandApprovals.respond(id, "always", message)).toBe(true);
  const other = new AttachedInbox(db, deliveries, "next session");
  for (const [name, cwd, owner, project, expected] of [
    ["same", "/project", "UOWNER", "shop", true], ["moved", "/other", "UOWNER", "shop", false],
    ["other owner", "/project", "UTWO", "shop", false], ["alias", "/project", "UOWNER", "second", false],
  ] as const) {
    const task = start(other, name, cwd, owner, project);
    expect(other.tasks.commandApprovals.isAllowed(task, check)).toBe(expected);
    expect(other.tasks.commandApprovals.isAllowed(task, { command: ["bun", "run", "verify", "--update"] })).toBe(false);
  }
  const active = inbox.tasks.claim()!;
  expect(inbox.tasks.commandApprovals.authorize(active, [check], saved)).toBe("allowed");
  expect(other.tasks.commandApprovals.respond(id, "revoke", message)).toBe(true);
  expect(inbox.tasks.commandApprovals.authorize(active, [check], saved)).toBe("waiting");
});

test("a refusal is bound to the pending check and revision and cannot be overwritten by a stale approval", () => {
  using db = new Database(":memory:", { strict: true });
  const deliveries = new DeliveryStore(db);
  const inbox = new AttachedInbox(db, deliveries, "lead");
  const task = start(inbox, "reject");
  inbox.tasks.commandApprovals.authorize(task, [check], saved);
  const id = inbox.tasks.status(task.id).commandApproval!.id;
  const question = deliveries.claimDelivery(Date.now())!;
  deliveries.settleDelivery(question.id, { kind: "sent", ts: "11.0" });
  expect(inbox.tasks.commandApprovals.respond(id, "deny", { ...destination, user: "UOWNER", ts: "12.0" })).toBe(true);
  const resumed = inbox.tasks.claim()!;
  expect(inbox.tasks.commandApprovals.resume(resumed)?.checks).toEqual(saved.checks);
  expect(inbox.tasks.commandApprovals.authorize(resumed, [check], saved)).toBe("denied");
  expect(inbox.tasks.commandApprovals.isAllowed(resumed, check)).toBe(false);
  expect(inbox.tasks.commandApprovals.respond(id, "once", { ...destination, user: "UOWNER", ts: "13.0" })).toBe(false);
});

test("disabling verification during approval returns completed evidence to the task history and withdraws its question", () => {
  using db = new Database(":memory:", { strict: true });
  const deliveries = new DeliveryStore(db);
  const inbox = new AttachedInbox(db, deliveries, "lead");
  const task = start(inbox, "disabled while waiting");
  inbox.tasks.commandApprovals.authorize(task, [check], saved);
  inbox.tasks.recover(false);
  expect(inbox.tasks.status(task.id)).toMatchObject({ phase: "escalated", attempts: [
    { outcome: "escalated", evidence: { revision: saved.revision, checks: saved.checks } },
  ] });
  expect(deliveries.claimDelivery(Date.now())).toBeNull();
});

test("redelivering an old task with a legacy read or write mode keeps its original receipt", () => {
  using db = new Database(":memory:", { strict: true });
  const inbox = new AttachedInbox(db, new DeliveryStore(db), "lead");
  for (const mode of ["read", "write"] as const) {
    const task = start(inbox, mode);
    db.query("UPDATE verified_tasks SET spec = json_set(spec, '$.mode', ?) WHERE id = ?").run(mode, task.id);
    expect(inbox.tasks.delegate(task.receipt, task.spec, task.cwd, task.runner)).toBe(task.id);
  }
});

test("repair attempts retain each discovered required command and stdout predicate without changing the original spec", async () => {
  const home = mkdtempSync(join(tmpdir(), "ein-command-approvals-"));
  const restore = isolateLessonEnvironment(home);
  using _environment = { [Symbol.dispose]: () => { restore(); rmSync(home, { recursive: true, force: true }); } };
  using db = new Database(":memory:", { strict: true });
  const deliveries = new DeliveryStore(db);
  const inbox = new AttachedInbox(db, deliveries, "lead");
  const task = start(inbox, "repair");
  const stricter = { ...check, stdoutMatches: "ready" };
  expect(inbox.tasks.commandApprovals.requiredCommands(task, [check, stricter, check])).toEqual([check, stricter]);
  await inbox.tasks.retry(task, "Expected ready output");
  const restored = new AttachedInbox(db, deliveries, "lead");
  const retry = restored.tasks.claim()!;
  expect(retry.spec.checks).toEqual([]);
  expect(restored.tasks.commandApprovals.requiredCommands(retry, [])).toEqual([check, stricter]);
  const excess = Array.from({ length: 20 }, (_, index) => ({ command: ["verify", String(index)] }));
  expect(restored.tasks.commandApprovals.requiredCommands(retry, excess)).toHaveLength(22);
  expect(restored.tasks.commandApprovals.requiredCommands(retry, [])).toEqual([check, stricter]);
  expect(restored.tasks.delegate(task.receipt, task.spec, task.cwd, task.runner)).toBe(task.id);
});

test.each(["reject", "cancel"] as const)("a %s releases an undeliverable approval and keeps the command unexecuted", outcome => {
  using db = new Database(":memory:", { strict: true });
  const deliveries = new DeliveryStore(db);
  const inbox = new AttachedInbox(db, deliveries, "lead");
  const task = start(inbox, "unconfirmed");
  inbox.tasks.commandApprovals.authorize(task, [check], saved);
  const id = inbox.tasks.status(task.id).commandApproval!.id;
  const delivery = deliveries.claimDelivery(Date.now())!;
  deliveries.settleDelivery(delivery.id, { kind: "held", reason: "missing_scope", ...(outcome === "reject" && { rejected: true }) });
  if (outcome === "cancel") {
    expect(inbox.tasks.status(task.id).commandApproval?.delivery).toBe("held");
    expect(inbox.tasks.cancelTask(task.id)).toBe(true);
  } else {
    const review = inbox.claim(true)!;
    expect(review.text).toContain("미실행");
    expect(inbox.tasks.status(task.id).attempts[0]?.evidence.checks).toEqual(saved.checks);
    inbox.reply(review.receipt, "Review incomplete");
  }
  expect(inbox.tasks.commandApprovals.respond(id, "always", { ...destination, user: "UOWNER", ts: "12.0" })).toBe(false);
  expect(deliveries.claimDelivery(Date.now())?.id).toBe("attached:" + task.receipt);
});

test("offline slack recheck confirms a held command approval before the receiver accepts the owner's answer", () => {
  const { folder, configFile } = sessionFixture();
  const session = JSON.stringify(["UOWNER", folder, "session:lead"]);
  const open = () => new ReceiverState(join(folder, "state.sqlite"), "TTEST", "UBOT", { session });
  let state = open();
  try {
    const inbox = state.inbox!;
    const source = { key: "command", text: "inspect", channel: "DCHOICE", threadTs: null, user: "UOWNER" };
    const receipt = inbox.enqueue(source);
    expect(inbox.claim(true)?.receipt).toBe(receipt);
    inbox.tasks.delegate(receipt, spec, folder, "codex");
    const task = inbox.tasks.claim()!;
    inbox.tasks.commandApprovals.authorize(task, [check], saved);
    const id = inbox.tasks.status(task.id).commandApproval!.id;
    const outgoing = state.jobs.claimDelivery(Date.now())!;
    state.jobs.settleDelivery(outgoing.id, { kind: "held", reason: "delivery_unconfirmed" });
    expect(inbox.tasks.commandApprovals.respond(id, "once", { ...source, ts: "1810000002.0" })).toBe(false);
    state.close();
    writeFileSync(join(folder, "choice-history.json"), JSON.stringify({ ts: "1810000001.000000", user: "UBOT",
      metadata: { event_type: "ein_delivery", event_payload: { delivery_id:
        createHash("sha256").update("ein-delivery-v1\0" + outgoing.id).digest("hex") } } }));
    const recheck = Bun.spawnSync([process.execPath, "--no-env-file", "--preload", wire, cli, "slack", "recheck"], {
      cwd: folder, env: { HOME: folder, EIN_CONFIG: configFile, EIN_AGENT_SESSION: "lead", EIN_BOT_TOKEN: "xoxb-test",
        EIN_SNIFFER_DELEGATION: "none", FIXTURE: folder }, timeout: 4000,
    });
    expect(recheck.exitCode, recheck.stderr.toString()).toBe(0);
    expect(recheck.stdout.toString()).toContain("게시 확인 1건");
    state = open();
    const restored = state.inbox!.tasks;
    expect(restored.status(task.id).phase).toBe("awaiting_command");
    expect(restored.commandApprovals.respond(id, "once", { ...source, ts: "1810000002.0" })).toBe(true);
    expect(restored.claim()?.id).toBe(task.id);
  } finally { state.close(); rmSync(folder, { recursive: true, force: true }); }
});
