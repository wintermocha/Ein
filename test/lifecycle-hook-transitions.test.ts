import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { JobQueue } from "../src/orchestrator/job-queue";
import type { HookEvent } from "../src/orchestrator/lifecycle-hooks";
import { taskSpec } from "../src/orchestrator/task-spec";
import { AttachedInbox } from "../src/slack/attached-inbox";
import { DeliveryStore } from "../src/slack/delivery-store";

const spec = taskSpec.parse({ goal: "Check the report", criteria: ["Supported by the report"] });
const yesno = { mode: "yesno" } as const;

function recorder() {
  const events: HookEvent[] = [];
  return { events, hooks: { record: (event: HookEvent) => { events.push(event); } } };
}

function attached(db: Database) {
  const { events, hooks } = recorder();
  const deliveries = new DeliveryStore(db);
  const inbox = new AttachedInbox(db, deliveries, "lead", undefined, hooks);
  const names = new Map<string, string>();
  const take = () => events.splice(0).map(({ taskId, attempt, status, text, transition }) =>
    [names.get(taskId) ?? taskId, attempt, status, text, transition]);
  const offer = (key: string) => {
    names.set(inbox.enqueue({ key, channel: "D" + key, threadTs: null, user: "UOWNER", text: key }), key);
    return inbox.claim(false)!.receipt;
  };
  return { inbox, deliveries, take, offer };
}

test("attached turns and delegated verification report each transition under the original receipt", () => {
  using db = new Database(":memory:", { strict: true });
  const { inbox, deliveries, take, offer } = attached(db);

  inbox.reply(offer("direct"), "direct answer");
  inbox.ask(offer("question"), "Which one?", yesno, "UOWNER");
  expect(take()).toEqual([
    ["direct", 1, "running", "", undefined], ["direct", 1, "done", "direct answer", undefined],
    ["question", 1, "running", "", undefined], ["question", 1, "held", "Which one?", undefined],
  ]);

  inbox.tasks.delegate(offer("approved"), spec, "/", "codex");
  const first = inbox.tasks.claim()!;
  inbox.tasks.markVerifying(first);
  inbox.tasks.retry(first, "try again");
  const second = inbox.tasks.claim()!;
  inbox.tasks.markVerifying(second);
  inbox.tasks.approve(second, "verified answer", null);
  const sent: string[] = [];
  for (let item = deliveries.claimDelivery(Date.now()); item; item = deliveries.claimDelivery(Date.now())) {
    sent.push(item.text);
    deliveries.settleDelivery(item.id, { kind: "sent", ts: "1.000001" });
  }
  expect(sent).toContain("verified answer");
  expect(take()).toEqual([
    ["approved", 1, "running", "", undefined], ["approved", 1, "running", "", undefined],
    ["approved", 1, "running", "", undefined], ["approved", 1, "verifying", "", undefined],
    ["approved", 2, "running", "", undefined], ["approved", 2, "running", "", undefined],
    ["approved", 2, "verifying", "", undefined], ["approved", 2, "done", "verified answer", undefined],
  ]);
});

test("an escalated task's review question is held under the delegated request's receipt", () => {
  using db = new Database(":memory:", { strict: true });
  const { inbox, take, offer } = attached(db);
  const id = inbox.tasks.delegate(offer("review"), spec, "/", "codex");
  inbox.tasks.escalate(id, inbox.tasks.claim()!.attempt, "needs a decision");
  const escalation = inbox.claim(false)!.receipt;
  take();
  inbox.ask(escalation, "Proceed?", yesno, "UOWNER");
  expect(take()).toEqual([["review", 1, "held", "Proceed?", "review-question"]]);
});

test("an orchestrated question and its Slack rejection are held for the owner only", () => {
  using db = new Database(":memory:", { strict: true });
  const { events, hooks } = recorder();
  const queue = new JobQueue(db, undefined, { hooks, ownerUser: "UOWNER" });
  for (const [user, root] of [["UOWNER", "1"], ["UOTHER", "2"]] as const) {
    queue.enqueue({ key: user, ts: root + ".000001", text: "check", conversation: JSON.stringify(["T", "C", root]),
      channel: "C", threadTs: root, source: "mention", user });
    const job = queue.ready().find(ready => ready.user === user)!;
    const running = queue.advance(job.id, job.attempt, { stage: "main" })!;
    queue.ask(running.id, running.attempt, "Which one?");
    const question = queue.claimDelivery(Date.now())!;
    queue.settleDelivery(question.id, { kind: "held", reason: "invalid_blocks", rejected: true });
    expect(queue.get(job.id)?.status).toBe("held");
  }
  expect(events.map(({ taskId, status, text, transition }) => [taskId, status, text, transition])).toEqual([
    ["1", "running", "", undefined],
    ["1", "held", "Which one?", "waiting"],
    ["1", "held", "Slack 질문 게시 실패 (invalid_blocks)", undefined],
  ]);
});

test("orchestrated verification reports each verifying attempt and stays silent for other users", () => {
  using db = new Database(":memory:", { strict: true });
  const { events, hooks } = recorder();
  const queue = new JobQueue(db, undefined, { hooks, ownerUser: "UOWNER" });
  const verify = (user: string, root: string) => {
    queue.enqueue({ key: user, ts: root + ".000001", text: "check", conversation: JSON.stringify(["T", "C", root]),
      channel: "C", threadTs: root, source: "mention", user });
    const job = queue.ready().find(ready => ready.user === user)!;
    queue.verification.delegate(job, { spec: { ...spec, project: "web" }, cwd: "/repo/web", worker: "codex",
      main: { runner: "codex" }, bindProject: false });
    const first = queue.verification.claim(queue.get(job.id)!)!;
    queue.verification.markVerifying(first);
    queue.verification.retry(first, "try again");
    const second = queue.verification.claim(queue.get(job.id)!)!;
    queue.verification.markVerifying(second);
    queue.verification.approve(second, "verified answer", null);
    expect(queue.get(job.id)?.status).toBe("done");
  };

  verify("UOWNER", "1");
  expect(events.splice(0).map(({ attempt, project, status, text, transition }) => [attempt, project, status, text, transition]))
    .toEqual([
      [1, "web", "running", "", undefined],
      [1, "web", "verifying", "", "verification:1"],
      [1, "web", "verifying", "", "verification:2"],
      [1, "web", "done", "verified answer", undefined],
    ]);
  verify("UOTHER", "2");
  expect(events).toEqual([]);
});
