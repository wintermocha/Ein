import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import ky from "ky";
import { SetupError } from "../src/config";
import { taskSpec } from "../src/orchestrator/task-spec";
import { ReceiverState } from "../src/state";
import { AttachedInbox } from "../src/slack/attached-inbox";
import { DeliveryStore } from "../src/slack/delivery-store";
import { ProgressStore } from "../src/slack/progress-store";
import { stepChoice } from "../src/slack/choice-worker";
import type { ChoiceSpec } from "../src/slack/choice-spec";

const user = "UOWNER";
const dm = { channel: "DDM", threadTs: null, user };
const spec = taskSpec.parse({ goal: "Check the report", criteria: ["Supported by the report"] });
const yesno = { mode: "yesno" } as const;
const policy = { botUser: "UBOT", ownerUser: user, watchChannels: [], blockedUsers: ["UBLOCKED"], otherUserReplyRate: {} };

function askReview(inbox: AttachedInbox, choices: ChoiceSpec = yesno) {
  const original = inbox.enqueue({ ...dm, key: "original", text: "inspect", ts: "8.0" });
  expect(inbox.claim(true)?.receipt).toBe(original);
  const task = inbox.tasks.delegate(original, spec, "/", "codex");
  inbox.tasks.escalate(task, 1, "choose a target");
  const review = inbox.claim(true)!;
  inbox.ask(review.receipt, "Proceed?", choices, "UWRONG");
  return { original, review, task };
}

test("a choice answer from the requester reaches the attached agent once with masked question and option", () => {
  const state = new ReceiverState(":memory:", "TTEAM", policy.botUser, { session: "lead" });
  try {
    const inbox = state.inbox!;
    state.consume({ type: "message", channel: dm.channel, user, ts: "8.0", text: "Inspect" }, policy);
    const receipt = inbox.claim(true)!.receipt;
    expect(() => inbox.ask(receipt, "Q".repeat(39999), yesno, user)).toThrow(SetupError);
    const choices = { mode: "single", options: ["discard", "save Bearer hidden"] } as const;
    const ask = () => inbox.ask(receipt, "keep xoxb-private?", { ...choices, options: [...choices.options] }, "UWRONG");
    ask();
    ask();
    const item = state.jobs.claimDelivery(Date.now())!;
    expect(item.text).toBe("keep [REDACTED]?\n\n:one: discard\n:two: save Bearer [REDACTED]");
    const db = state.choices!.db;
    expect(db.query("SELECT question, optionsJson FROM slack_choice_prompts").get()).toEqual({
      question: "keep [REDACTED]?", optionsJson: '["discard","save Bearer [REDACTED]"]',
    });
    const react = (who: string, name: string, ts: string) => state.consume({
      type: "reaction_added", user: who, item_user: policy.botUser, reaction: name,
      item: { type: "message", channel: dm.channel, ts: "10.0" }, event_ts: ts,
    }, policy);
    for (const who of ["UOTHER", "USLACKBOT", "UBLOCKED", "UBOT"]) react(who, "one", "11.0");
    react(user, "two", "12.0");
    expect(inbox.claim(true)).toBeUndefined();
    state.jobs.settleDelivery(item.id, { kind: "sent", ts: "10.0" });
    state.choices!.catchUpOwnedPrompts();
    react(user, "two", "12.0");
    react(user, "one", "13.0");
    const answer = inbox.claim(true)!;
    expect(answer.text).toBe('[이모지 선택] 질문: "keep [REDACTED]?" / 선택: 2. save Bearer [REDACTED]');
    expect(db.query("SELECT key FROM slack_progress").all()).toEqual([{ key: "attached:" + receipt }]);
    inbox.reply(answer.receipt, "saved");
    expect(inbox.claim(true)).toBeUndefined();
    expect(state.jobs.claimDelivery(Date.now())?.text).toBe("saved");
  } finally { state.close(); }
});

test.each(["queued", "throttled", "uncertain"])("a superseded %s question never starts a new POST", outcome => {
  using db = new Database(":memory:", { strict: true });
  const deliveries = new DeliveryStore(db);
  const inbox = new AttachedInbox(db, deliveries, "lead");
  const ask = (key: string) => {
    const receipt = inbox.enqueue({ ...dm, key, text: key });
    expect(inbox.claim(true)?.receipt).toBe(receipt);
    inbox.ask(receipt, key, yesno, user);
    return "attached-ask:" + receipt;
  };
  const first = ask("First?");
  if (outcome !== "queued") expect(deliveries.claimDelivery(0)?.id).toBe(first);
  const next = ask("Next?");
  if (outcome !== "queued") expect(deliveries.claimDelivery(0)).toBeNull();
  if (outcome === "throttled") {
    deliveries.settleDelivery(first, { kind: "retry", at: 50 });
    expect(deliveries.claimDelivery(49)).toBeNull();
  } else if (outcome === "uncertain") {
    deliveries.settleDelivery(first, { kind: "uncertain", at: 50 });
    expect(deliveries.claimDelivery(49)).toBeNull();
    expect(deliveries.claimDelivery(50)).toMatchObject({ id: first, mode: "reconcile" });
    deliveries.settleDelivery(first, { kind: "sent", ts: "10.0" });
  }
  expect(deliveries.claimDelivery(50)).toMatchObject({ id: next, mode: "send" });
  expect(db.query("SELECT status, terminal FROM slack_deliveries WHERE id = ?").get(first))
    .toEqual(outcome === "uncertain" ? { status: "sent", terminal: 0 } : { status: "held", terminal: 1 });
  expect(db.query("SELECT status FROM slack_choice_prompts WHERE deliveryId = ?").get(first)).toEqual({ status: "cancelled" });
});

test.each(["POST rejection", "message_not_found"])("a failed review question (%s) returns its context and final delivery to the owner", async failure => {
  using db = new Database(":memory:", { strict: true });
  const deliveries = new DeliveryStore(db);
  const progress = new ProgressStore(db, "installation");
  const inbox = new AttachedInbox(db, deliveries, "lead", progress);
  const { original, review, task } = askReview(inbox);
  const question = deliveries.claimDelivery(Date.now())!;
  if (failure === "POST rejection") deliveries.settleDelivery(question.id, { kind: "held", reason: "missing_scope", rejected: true });
  else {
    deliveries.settleDelivery(question.id, { kind: "sent", ts: "10.0" });
    await stepChoice({ store: inbox.createChoiceStore(), botToken: "fixture", signal: AbortSignal.timeout(2000),
      http: ky.create({ fetch: () => Promise.resolve(Response.json({ ok: false, error: "message_not_found" })) }) });
  }
  expect(db.query("SELECT status, needsCatchup, needsReconcile FROM slack_choice_prompts WHERE deliveryId = ?").get(question.id))
    .toEqual({ status: "cancelled", needsCatchup: 0, needsReconcile: 0 });
  expect(new AttachedInbox(db, deliveries, "other", progress).claim(true)).toBeUndefined();
  expect(inbox.tasks.isEscalationReceipt(review.receipt)).toBe(true);
  const restored = new AttachedInbox(db, deliveries, "lead", progress);
  const next = restored.claim(true)!;
  expect(next.receipt).not.toBe(review.receipt);
  expect(next.text).toContain(review.text);
  expect(next.text).toContain("Proceed?");
  expect(restored.claim(true)?.receipt).toBe(next.receipt);
  expect(restored.tasks.status(task).delivery).toBeNull();
  expect(db.query("SELECT phase FROM slack_progress WHERE key = ?").get("attached:" + original)).toEqual({ phase: "held" });
  restored.reply(next.receipt, "Reviewed");
  restored.reply(next.receipt, "Reviewed");
  const final = deliveries.claimDelivery(Date.now())!;
  expect(final).toMatchObject({ id: "attached:" + original, text: "Reviewed" });
  deliveries.settleDelivery(final.id, { kind: "sent", ts: "20.0" });
  expect(restored.tasks.status(task).delivery).toBe("sent");
  expect(restored.claim(true)).toBeUndefined();
  expect(deliveries.claimDelivery(Date.now())).toBeNull();
});

test("an attached review inherits the selected multi options in one receipt and posts the verified reply once", async () => {
  using db = new Database(":memory:", { strict: true });
  const deliveries = new DeliveryStore(db);
  const inbox = new AttachedInbox(db, deliveries, "lead");
  const { original, task } = askReview(inbox, { mode: "multi", options: ["A", "B", "C"] });
  const question = deliveries.claimDelivery(0)!;
  const ts = "10.0";
  deliveries.settleDelivery(question.id, { kind: "sent", ts });
  const store = inbox.createChoiceStore();
  store.catchUpOwnedPrompts();
  const click = (reaction: string) => store.consumeReaction({
    user, channel: dm.channel, itemTs: ts, eventTs: "11.0", reaction, eventKey: "r:" + reaction,
  });
  click("one");
  expect(inbox.claim(true)).toBeUndefined();
  click("white_check_mark");
  await stepChoice({ store, botToken: "fixture", signal: AbortSignal.timeout(2000),
    http: ky.create({ fetch: () => Promise.resolve(Response.json({ ok: true, type: "message", channel: dm.channel,
      message: { ts, reactions: ["three", "white_check_mark", "one"].map(name => ({ name, users: [user], count: 1 })) } })) }) });
  click("white_check_mark");
  const next = inbox.claim(true)!;
  expect(next.text).toBe('[이모지 선택] 질문: "Proceed?"\n- 1. A\n- 3. C');
  expect(inbox.tasks.isEscalationReceipt(next.receipt)).toBe(true);
  inbox.reply(next.receipt, "Checked A and C");
  const answer = deliveries.claimDelivery(0)!;
  expect(answer).toMatchObject({ id: "attached:" + original, text: "Checked A and C" });
  deliveries.settleDelivery(answer.id, { kind: "sent", ts: "20.0" });
  expect(inbox.tasks.status(task).delivery).toBe("sent");
  expect(inbox.claim(true)).toBeUndefined();
  expect(deliveries.claimDelivery(0)).toBeNull();
});

test.each([true, false])("only accepted owner text cancels an attached question (reply before receipt = %s)", early => {
  const state = new ReceiverState(":memory:", "TTEAM", policy.botUser, { session: "lead" });
  try {
    const inbox = state.inbox!;
    const message = (who: string, ts: string, text: string) => state.consume({
      type: "message", channel: dm.channel, thread_ts: "10.0", user: who, ts, text,
    }, policy);
    state.consume({ type: "message", channel: dm.channel, user, ts: "8.0", text: "inspect" }, policy);
    const receipt = inbox.claim(true)!.receipt;
    inbox.ask(receipt, "Proceed?", yesno, user);
    const item = state.jobs.claimDelivery(Date.now())!;
    const publish = () => {
      state.jobs.settleDelivery(item.id, { kind: "sent", ts: "10.0" });
      state.choices!.catchUpOwnedPrompts();
    };
    if (!early) publish();
    message(user, "11.0", "북마크 1 취소");
    message("UOTHER", "12.0", "unrelated");
    expect(inbox.claim(true)).toBeUndefined();
    message(user, "13.0", "정정 #1 설정을 바꿔 줘");
    if (early) publish();
    const answer = inbox.claim(true)!;
    expect(answer.text).toBe("정정 #1 설정을 바꿔 줘");
    expect(state.choices!.db.query("SELECT status FROM slack_choice_prompts").get()).toEqual({ status: "cancelled" });
    inbox.reply(answer.receipt, "changed");
    expect(state.jobs.claimDelivery(Date.now())?.text).toBe("changed");
    expect(inbox.claim(true)).toBeUndefined();
  } finally { state.close(); }
});

test("a second attached session settles a review question while only its owner can bind and claim the earlier text", () => {
  using db = new Database(":memory:", { strict: true });
  const deliveries = new DeliveryStore(db);
  const progress = new ProgressStore(db, "installation");
  const lead = new AttachedInbox(db, deliveries, "lead", progress);
  const { original, review, task } = askReview(lead);
  const text = lead.enqueue({ ...dm, threadTs: "10.0", key: "answer", text: "proceed", ts: "12.0" });
  expect(lead.claim(true)).toBeUndefined();
  const other = new AttachedInbox(db, deliveries, "other");
  const question = deliveries.claimDelivery(Date.now())!;
  expect(question.id).toBe("attached-ask:" + review.receipt);
  deliveries.settleDelivery(question.id, { kind: "sent", ts: "10.0" });
  expect(other.createChoiceStore().catchUpOwnedPrompts()).toBe(false);
  expect(other.claim(true)).toBeUndefined();
  expect(lead.claim(true)).toBeUndefined();
  expect(lead.tasks.status(task).delivery).toBeNull();
  expect(db.query("SELECT phase FROM slack_progress WHERE key = ?").get("attached:" + original)).toEqual({ phase: "held" });
  const restored = new AttachedInbox(db, deliveries, "lead", progress);
  expect(restored.createChoiceStore().catchUpOwnedPrompts()).toBe(true);
  expect(restored.claim(true)?.receipt).toBe(text);
  expect(() => restored.tasks.delegate(text, spec, "/", "codex")).toThrow();
  restored.reply(text, "resolved");
  restored.reply(text, "resolved");
  const answer = deliveries.claimDelivery(Date.now())!;
  expect(answer).toMatchObject({ id: "attached:" + original, channel: dm.channel, threadTs: null, text: "resolved" });
  deliveries.settleDelivery(answer.id, { kind: "sent", ts: "15.0" });
  expect(restored.tasks.status(task).delivery).toBe("sent");
  expect(deliveries.claimDelivery(Date.now())).toBeNull();
  expect(restored.claim(true)).toBeUndefined();
});

test.each([true, false])("replacing a question in the same slot preserves an active review (review = %s)", review => {
  using db = new Database(":memory:", { strict: true });
  const deliveries = new DeliveryStore(db);
  const inbox = new AttachedInbox(db, deliveries, "lead");
  if (review) askReview(inbox);
  else {
    const first = inbox.enqueue({ ...dm, key: "first", text: "ask", ts: "8.0" });
    expect(inbox.claim(true)?.receipt).toBe(first);
    inbox.ask(first, "First?", yesno, user);
  }
  const first = deliveries.claimDelivery(Date.now())!;
  deliveries.settleDelivery(first.id, { kind: "sent", ts: "10.0" });
  inbox.createChoiceStore().catchUpOwnedPrompts();
  const next = inbox.enqueue({ ...dm, key: "earlier", text: "ask again", ts: "9.0" });
  expect(inbox.claim(true)?.receipt).toBe(next);
  if (review) {
    expect(() => inbox.ask(next, "Next?", yesno, user)).toThrow(SetupError);
    expect(inbox.claim(true)?.receipt).toBe(next);
    expect(deliveries.claimDelivery(Date.now())).toBeNull();
  } else {
    inbox.ask(next, "Next?", yesno, user);
    expect(deliveries.claimDelivery(Date.now())?.id).toBe("attached-ask:" + next);
  }
  expect(db.query("SELECT status FROM slack_choice_prompts WHERE deliveryId = ?").get(first.id))
    .toEqual({ status: review ? "pending" : "cancelled" });
});
