import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { SetupError } from "../src/config";
import { AttachedInbox } from "../src/slack/attached-inbox";
import { DeliveryStore } from "../src/slack/delivery-store";
import { storedTaskSpec, taskSpec, taskSpecTooLarge } from "../src/orchestrator/task-spec";

const spec = taskSpec.parse({ goal: "Check the report", criteria: ["Supported by the report"] });

test("upgrading the inbox keeps answered receipts closed and preserves an offered turn", () => {
  using db = new Database(":memory:", { strict: true });
  db.exec(`CREATE TABLE attached_inbox(id INTEGER PRIMARY KEY, session TEXT, key TEXT UNIQUE,
    channel TEXT, threadTs TEXT, text TEXT, receipt TEXT UNIQUE, offered INTEGER DEFAULT 0, answerHash TEXT);
    INSERT INTO attached_inbox VALUES(1,'lead','sent','DROOM',NULL,NULL,'old',1,'digest'),
      (2,'lead','pending','DROOM',NULL,'question','open',1,NULL)`);
  const inbox = new AttachedInbox(db, new DeliveryStore(db), "lead");
  expect(() => inbox.read("old")).toThrow();
  expect(inbox.claim(false)).toBeUndefined();
  expect(inbox.claim(true)?.receipt).toBe("open");
  inbox.tasks.delegate("open", spec, "/project", "codex");
  expect(inbox.claim(true)).toBeUndefined();
});

function request(inbox: AttachedInbox, key: string) {
  inbox.enqueue({ key, channel: "DROOM", threadTs: null, text: key });
  return inbox.claim(true)!.receipt;
}

test("upgrade and restart preserve both pre-existing tasks and the main model of new tasks", () => {
  using db = new Database(":memory:", { strict: true });
  const deliveries = new DeliveryStore(db);
  let inbox = new AttachedInbox(db, deliveries, "lead");
  const legacyReceipt = request(inbox, "legacy");
  const legacyId = inbox.tasks.delegate(legacyReceipt, spec, "/", "codex");
  db.exec("ALTER TABLE verified_tasks DROP COLUMN mainSession");
  inbox = new AttachedInbox(db, deliveries, "lead");
  expect(inbox.tasks.delegate(legacyReceipt, { ...spec, mode: "write" }, "/", "codex")).toBe(legacyId);
  const legacy = inbox.tasks.claim();
  expect(legacy?.main).toBeNull();
  expect(legacy?.spec.mode).toBeUndefined();
  const receipt = request(inbox, "new");
  const main = { runner: "claude", model: "opus[1m]" } as const;
  const id = inbox.tasks.delegate(receipt, spec, "/", "codex", main);
  expect(inbox.tasks.delegate(receipt, spec, "/", "codex", { runner: "codex" })).toBe(id);
  const reopened = new AttachedInbox(db, deliveries, "lead");
  const first = reopened.tasks.claim()!;
  expect(first.main).toEqual(main);
  reopened.tasks.retry(first, "try again");
  expect(reopened.tasks.claim()?.main).toEqual(main);
});

test("re-delegating a receipt cannot replace its read mode with write access", () => {
  using db = new Database(":memory:", { strict: true });
  const inbox = new AttachedInbox(db, new DeliveryStore(db), "lead");
  const receipt = request(inbox, "inspect");
  const read = { ...spec, mode: "read" } as const;
  const id = inbox.tasks.delegate(receipt, read, "/", "codex");
  expect(inbox.tasks.delegate(receipt, read, "/", "codex")).toBe(id);
  expect(() => inbox.tasks.delegate(receipt, spec, "/", "codex")).toThrow(SetupError);
  expect(() => inbox.tasks.delegate(receipt, { ...spec, mode: "write" }, "/", "codex")).toThrow(SetupError);
  expect(inbox.tasks.claim()).toMatchObject({ id, spec: { mode: "read" } });
});

test("replaying a legacy read receipt without a mode does not rewrite its task", () => {
  using db = new Database(":memory:", { strict: true });
  const deliveries = new DeliveryStore(db);
  const inbox = new AttachedInbox(db, deliveries, "lead");
  const receipt = request(inbox, "legacy read");
  const id = inbox.tasks.delegate(receipt, spec, "/", "codex");
  db.query("UPDATE verified_tasks SET spec = json_set(spec, '$.mode', 'read') WHERE id = ?").run(id);
  const reopened = new AttachedInbox(db, deliveries, "lead");
  expect(reopened.tasks.delegate(receipt, spec, "/", "codex")).toBe(id);
  expect(() => reopened.tasks.delegate(receipt, { ...spec, goal: "A different task" }, "/", "codex")).toThrow(SetupError);
  expect(() => reopened.tasks.delegate(receipt, { ...spec, mode: "write" }, "/", "codex")).toThrow(SetupError);
  expect(reopened.tasks.claim()).toMatchObject({ id, spec: { mode: "read" } });
});

test("a task stored before the specification byte budget is still claimed, re-delegated and escalated without blocking the queue", () => {
  using db = new Database(":memory:", { strict: true });
  const inbox = new AttachedInbox(db, new DeliveryStore(db), "lead");
  const longest = "가".repeat(4000);
  const legacy = { goal: longest, criteria: Array(6).fill(longest) };
  expect(taskSpec.safeParse(legacy).error?.issues.map(issue => issue.message)).toEqual([taskSpecTooLarge]);
  const stored = storedTaskSpec.parse(legacy);
  const receipt = request(inbox, "legacy");
  const id = inbox.tasks.delegate(receipt, stored, "/", "codex");
  const next = request(inbox, "next");
  inbox.tasks.delegate(next, spec, "/", "codex");
  const claimed = inbox.tasks.claim()!;
  expect(claimed).toMatchObject({ id, receipt, spec: { goal: longest, criteria: legacy.criteria } });
  expect(inbox.tasks.delegate(receipt, stored, "/", "codex")).toBe(id);
  expect(inbox.tasks.claim()?.receipt).toBe(next);
  inbox.tasks.escalate(id, claimed.attempt, "needs a decision");
  expect(inbox.claim(true)?.text).toContain(id);
});

test("interruption hands a new receipt to the lead after its current turn, preserving the original outbox identity", () => {
  using db = new Database(":memory:", { strict: true });
  const deliveries = new DeliveryStore(db);
  const inbox = new AttachedInbox(db, deliveries, "lead");
  const original = request(inbox, "request A");
  const id = inbox.tasks.delegate(original, spec, "/project", "codex");
  const first = inbox.tasks.claim()!;
  const second = request(inbox, "request B");
  const restored = new AttachedInbox(db, deliveries, "lead");
  restored.tasks.recover(true);
  restored.tasks.recover(true);
  restored.tasks.approve(first, "obsolete", "r1");
  restored.tasks.retry(first, "obsolete");
  expect(restored.tasks.claim()).toBeUndefined();
  expect(restored.claim(true)?.receipt).toBe(second);
  expect(() => restored.reply(original, "obsolete")).toThrow();
  restored.reply(second, "reply B");
  const escalation = restored.claim(true)!;
  expect(escalation.text).toContain("request A");
  expect(escalation.text).toContain(id);
  expect(escalation.receipt).not.toBe(original);
  expect(() => restored.tasks.delegate(escalation.receipt, spec, "/project", "codex")).toThrow();
  restored.reply(escalation.receipt, "resolved");
  restored.reply(escalation.receipt, "resolved");
  expect(restored.claim(true)).toBeUndefined();
  expect(db.query("SELECT id, text FROM slack_deliveries ORDER BY seq").all()).toEqual([
    { id: "attached:" + second, text: "reply B" }, { id: "attached:" + original, text: "resolved" }]);
});

test("only the latest attempt can queue its result, including after a duplicate approval", () => {
  using db = new Database(":memory:", { strict: true });
  const deliveries = new DeliveryStore(db);
  const inbox = new AttachedInbox(db, deliveries, "lead");
  const receipt = request(inbox, "inspect");
  inbox.tasks.delegate(receipt, spec, "/project", "codex");
  const first = inbox.tasks.claim()!;
  inbox.tasks.retry(first, "missing source");
  inbox.tasks.retry(first, "duplicate");
  const latest = inbox.tasks.claim()!;
  expect(latest.attempt).toBe(2);
  inbox.tasks.approve(first, "obsolete", "r1");
  inbox.tasks.approve(latest, "latest", "r2");
  inbox.tasks.approve(latest, "duplicate", "r3");
  expect(deliveries.claimDelivery(Date.now())?.text).toBe("latest");
  expect(deliveries.claimDelivery(Date.now())).toBeNull();
});

test("disabling verification returns pending tasks to the original session only", () => {
  using db = new Database(":memory:", { strict: true });
  const deliveries = new DeliveryStore(db);
  const inbox = new AttachedInbox(db, deliveries, "lead");
  const original = request(inbox, "pending work");
  inbox.tasks.delegate(original, spec, "/project", "codex");
  const other = new AttachedInbox(db, deliveries, "other");
  other.tasks.recover(false);
  expect(other.claim(true)).toBeUndefined();
  inbox.tasks.recover(false);
  expect(inbox.tasks.claim()).toBeUndefined();
  expect(inbox.claim(true)?.text).toContain("꺼졌습니다");
});
