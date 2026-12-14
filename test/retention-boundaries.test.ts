import { afterEach, expect, test } from "bun:test";
import { ReceiverState } from "../src/state";
import { taskSpec } from "../src/orchestrator/task-spec";
import { dropRejectedDelivery } from "../src/slack/delivery-store";
import { cancelChoicePrompt, initializeChoiceStore } from "../src/slack/choice-schema";

const policy = { ownerUser: "UOWNER", botUser: "UBOT", watchChannels: ["CROOM"], blockedUsers: [],
  otherUserReplyRate: {}, slackVoice: { enabled: true } };
const mention = { type: "app_mention", user: policy.ownerUser, channel: "CROOM", ts: "10.0", text: "inspect" };
const dm = { ...mention, type: "message", channel: "DDM" };
const expired = Number.MAX_SAFE_INTEGER;
const spec = taskSpec.parse({ goal: "Inspect", criteria: ["Supported"] });
const states: ReceiverState[] = [];
afterEach(() => {
  for (const state of states.splice(0)) state.close();
});

function receiver(attached = true) {
  const state = new ReceiverState(":memory:", "TTEAM", policy.botUser, attached ? { session: "lead" } : "orchestrate");
  states.push(state);
  if (!state.choices) throw new Error("Missing choice store");
  return { state, db: state.choices.db, jobs: state.jobs };
}

function attachedReceiver() {
  const fixture = receiver();
  const inbox = fixture.state.inbox;
  if (!inbox) throw new Error("Missing inbox");
  return { ...fixture, inbox };
}

function claim(state: ReceiverState) {
  const delivery = state.jobs.claimDelivery(Date.now());
  if (!delivery) throw new Error("Missing delivery");
  return delivery.id;
}

test.each([false, true])("missing verification history does not roll back retention (attached: %s)", attached => {
  const { state, db, jobs } = receiver(attached);
  const id = jobs.schedules.create({ project: "ein", prompt: "inspect", firstAt: 1, cadence: { kind: "once" } }, 0);
  jobs.schedules.cancel(id, 100);
  if (attached) state.consume(mention, policy);
  db.exec("DROP TABLE verified_tasks");
  state.pruneHistory(expired);
  expect(db.query("SELECT prompt FROM schedules WHERE id = ?").get(id)).toEqual({ prompt: "" });
  if (attached) expect(state.threads()).toEqual([{ channel: mention.channel, threadTs: mention.ts }]);
});

test("schedule prompts expire at final claim or cancellation, not creation or due time", () => {
  const { state, db, jobs } = receiver(false);
  const store = jobs.schedules;
  const create = () => store.create({ project: "ein", prompt: "inspect", firstAt: 1, cadence: { kind: "once" } }, 0);
  const target = { team: "TTEAM", ownerUser: policy.ownerUser, ownerDm: dm.channel, projects: { ein: { path: "/", channels: [] } } };
  const done = create();
  store.runNow(done, 99, target);
  store.runNow(create(), 100, { ...target, projects: {} });
  store.cancel(create(), 100);
  const active = create();
  const cancelled = create();
  store.cancel(cancelled, 99);
  const prompts = () => db.query("SELECT prompt FROM schedules ORDER BY id").values().flat();
  state.pruneHistory(100);
  expect(prompts()).toEqual(["", "inspect", "inspect", "inspect", ""]);
  expect(jobs.ready()).toMatchObject([{ key: `schedule:${done}@1`, text: "inspect" }]);
  state.pruneHistory(101);
  expect(prompts()).toEqual(["", "", "", "inspect", ""]);
  expect(store.runNow(cancelled, 102, target)).toBeNull();
  expect(store.fireDue(102, target).map(row => row.schedule)).toEqual([active]);
  expect(create()).toBe(cancelled + 1);
});

test.each(["resolved", "cancelled"])("choice content ages from closure (%s) without losing reaction identity", status => {
  const { state, db, inbox, jobs } = attachedReceiver();
  state.consume(dm, policy);
  const request = inbox.claim(false);
  if (!request) throw new Error("Missing request");
  inbox.ask(request.receipt, "Which?", { mode: "single", options: ["left", "right"] }, dm.user);
  const id = claim(state);
  jobs.settleDelivery(id, { kind: "sent", ts: "11.0" });
  state.choices?.catchUpOwnedPrompts();
  db.exec("UPDATE slack_choice_prompts SET createdAt = 1");
  const before = Date.now();
  if (status === "cancelled") cancelChoicePrompt(db, id);
  else state.consume({ type: "reaction_added", user: dm.user, reaction: "one", event_ts: "12.0",
    item: { type: "message", channel: dm.channel, ts: "11.0" } }, policy);
  const row = () => db.query("SELECT id, deliveryId, messageTs, status, selectedJson, question, optionsJson FROM slack_choice_prompts").get();
  const identity = { id: 1, deliveryId: id, messageTs: "11.0", status, selectedJson: status === "resolved" ? "[0]" : null };
  state.pruneHistory(before);
  expect(row()).toEqual({ ...identity, question: "Which?", optionsJson: '["left","right"]' });
  state.pruneHistory(Date.now() + 1);
  expect(row()).toEqual({ ...identity, question: "", optionsJson: "[]" });
});

test.each([false, true])("legacy questions receive one retention window even after interrupted migration: %s", interrupted => {
  const { state, db } = receiver();
  db.exec(`DROP TABLE slack_choice_prompts;
    CREATE TABLE slack_choice_prompts(id INTEGER PRIMARY KEY, deliveryId TEXT UNIQUE, targetKind TEXT, targetId TEXT,
      jobId INTEGER, sourceReceipt TEXT, channel TEXT, threadTs TEXT, messageTs TEXT, expectedUser TEXT,
      question TEXT, optionsJson TEXT, status TEXT, createdAt INTEGER, resolvedAt INTEGER, needsCatchup INTEGER, needsReconcile INTEGER);
    INSERT INTO slack_choice_prompts(status, question, optionsJson, createdAt, resolvedAt)
      VALUES ('cancelled','legacy','["a"]',1,NULL), ('resolved','old','["b"]',1,2), ('held','open','["c"]',1,NULL),
             ('resolved','missing','["d"]',1,NULL)`);
  if (interrupted) db.exec("ALTER TABLE slack_choice_prompts ADD COLUMN cancelledAt INTEGER");
  const before = Date.now();
  initializeChoiceStore(db);
  const questions = () => db.query("SELECT question FROM slack_choice_prompts ORDER BY id").values().flat();
  state.pruneHistory(before);
  expect(questions()).toEqual(["legacy", "", "open", "missing"]);
  const restored = Date.now();
  db.exec(`INSERT INTO slack_choice_prompts(status, question, optionsJson, createdAt, cancelledAt)
    VALUES ('cancelled','known','["e"]',1,2)`);
  initializeChoiceStore(db);
  expect(db.query("SELECT cancelledAt, resolvedAt FROM slack_choice_prompts WHERE status = 'held'").values()).toEqual([[null, null]]);
  state.pruneHistory(before);
  expect(questions()).toEqual(["legacy", "", "open", "missing", ""]);
  state.pruneHistory(restored + 1);
  expect(questions()).toEqual(["", "", "open", "", ""]);
});

function reviewQuestion() {
  const fixture = attachedReceiver();
  const { state, inbox } = fixture;
  state.consume(mention, policy);
  const original = inbox.claim(false);
  if (!original) throw new Error("Missing original");
  const task = inbox.tasks.delegate(original.receipt, spec, "/", "codex");
  inbox.tasks.escalate(task, 1, "review");
  const review = inbox.claim(false);
  if (!review) throw new Error("Missing review");
  inbox.ask(review.receipt, "Proceed?", { mode: "yesno" }, dm.user);
  return fixture;
}

test.each(["cancelled", "resolved"])("a %s review question alone cannot keep an expired thread live", status => {
  const { state, db, jobs, inbox } = reviewQuestion();
  const id = claim(state);
  jobs.settleDelivery(id, { kind: "sent", ts: "11.0" });
  state.choices?.catchUpOwnedPrompts();
  state.pruneHistory(expired);
  expect(inbox.ownsThread(mention.channel, mention.ts)).toBe(true);
  expect(state.threads()).toEqual([{ channel: mention.channel, threadTs: mention.ts }]);

  // Keep the original escalation receipt in place to isolate ownership by the prompt itself.
  if (status === "cancelled") cancelChoicePrompt(db, id);
  else db.query("UPDATE slack_choice_prompts SET status = 'resolved', resolvedAt = 1 WHERE deliveryId = ?").run(id);
  expect(inbox.ownsThread(mention.channel, mention.ts)).toBe(false);
  state.pruneHistory(expired);
  expect(state.threads()).toEqual([]);
});

test("cancelled review keeps its question until the owning session rebinds it", () => {
  const { state, db, jobs, inbox } = reviewQuestion();
  jobs.settleDelivery(claim(state), { kind: "held", reason: "missing_scope", rejected: true });
  state.pruneHistory(expired);
  expect(inbox.claim(false)?.text).toContain("Proceed?");
  state.pruneHistory(expired);
  expect(db.query("SELECT question, optionsJson FROM slack_choice_prompts").get()).toEqual({ question: "", optionsJson: "[]" });
  expect(db.query("SELECT terminal, reason, text FROM slack_deliveries").get())
    .toEqual({ terminal: 1, reason: "missing_scope", text: null });
});

test.each(["reply", "question"])("dropped %s no longer pins a finished DM or its dedup marker's thread", kind => {
  const { state, db, jobs } = receiver(false);
  state.consume(dm, policy);
  if (kind === "reply") jobs.answer(1, 0, "answer");
  else jobs.ask(1, 0, "question", { mode: "yesno" });
  const id = claim(state);
  jobs.settleDelivery(id, { kind: "held", reason: "refused", rejected: true });
  state.pruneHistory(expired);
  expect(jobs.get(1)?.status).toBe(kind === "reply" ? "done" : "held");
  expect(state.channels()).toEqual(["DDM"]);
  if (kind === "reply") expect(dropRejectedDelivery(db, id)).toBe(true);
  else db.exec("UPDATE jobs SET status = 'done', question = NULL; UPDATE slack_deliveries SET text = NULL");
  state.pruneHistory(expired);
  expect(jobs.get(1)).toBeUndefined();
  state.consume(dm, policy);
  expect(state.channels()).toEqual([]);
  expect(jobs.ready()).toEqual([]);
});

test.each(["voice", "attached"])("expired %s ownership ignores old mentions but a new mention enrolls follow-ups", mode => {
  const { state, jobs, db } = receiver(mode === "attached");
  const event = mode === "voice" ? { ...mention, files: [{ name: "clip.wav" }] } : mention;
  state.consume(event, policy);
  if (mode === "voice") {
    const voice = state.nextVoice();
    if (!voice) throw new Error("Missing voice");
    expect(state.completeVoice(voice.id, "inspect", policy)).toBe(true);
    jobs.answer(1, 0, "done");
  } else {
    const request = state.inbox?.claim(false);
    if (!request) throw new Error("Missing request");
    state.inbox?.reply(request.receipt, "done");
  }
  const id = claim(state);
  jobs.settleDelivery(id, { kind: "uncertain", at: 0 });
  state.pruneHistory(expired);
  expect(state.consume(event, policy)?.threadTs).toBe(mention.ts);
  jobs.settleDelivery(claim(state), { kind: "sent", ts: "11.0" });
  state.pruneHistory(11_000);
  expect(state.consume(event, policy)?.threadTs).toBe(mention.ts);
  state.pruneHistory(expired);
  expect(state.threads()).toEqual([]);
  const reply = { ...mention, type: "message", thread_ts: mention.ts, ts: "12.0" };
  state.consume(reply, policy);
  state.consume(event, policy);
  expect(state.threads()).toEqual([]);
  expect(state.nextVoice()).toBeUndefined();
  // A mention that did not start work must not reactivate an earlier session's receipt.
  state.consume({ ...reply, type: "app_mention", user: "UOTHER", ts: "12.1" },
    { ...policy, otherUserReplyRate: { CROOM: 0 } });
  state.consume({ ...reply, ts: "12.2" }, policy);
  state.consume({ ...reply, type: "app_mention", ts: "13.0" }, policy);
  state.consume({ ...reply, ts: "14.0" }, policy);
  expect(db.query("SELECT key FROM outbox ORDER BY id").values().flat())
    .toEqual(["m:CROOM:10.0", "m:CROOM:12.1", "m:CROOM:13.0", "m:CROOM:14.0"]);
});

test("a live delegated task routes follow-ups without thread history but its cancelled receipt cannot revive an expired thread", () => {
  const { state, inbox, jobs } = attachedReceiver();
  const receipt = inbox.enqueue({ key: "source", channel: mention.channel, threadTs: mention.ts, user: mention.user, text: "inspect" });
  expect(inbox.claim(false)?.receipt).toBe(receipt);
  const task = inbox.tasks.delegate(receipt, spec, "/", "codex");
  const followUp = { ...mention, type: "message", thread_ts: mention.ts, ts: "11.0", text: "details" };
  state.pruneHistory(expired);
  state.consume(followUp, policy);
  const request = inbox.claim(false);
  expect(request?.text).toBe(followUp.text);
  if (!request) throw new Error("Missing follow-up");
  inbox.reply(request.receipt, "noted");
  jobs.settleDelivery(claim(state), { kind: "sent", ts: "12.0" });
  expect(inbox.tasks.cancelTask(task)).toBe(true);
  jobs.settleDelivery(claim(state), { kind: "sent", ts: "13.0" });
  state.pruneHistory(expired);
  state.consume({ ...followUp, ts: "14.0" }, policy);
  expect(state.threads()).toEqual([]);
  expect(inbox.claim(false)).toBeUndefined();
});

test("pending controls keep DM approval threads until the command is settled", () => {
  const { state, db, inbox, jobs } = attachedReceiver();
  state.consume(dm, policy);
  const request = inbox.claim(false);
  if (!request) throw new Error("Missing request");
  const task = inbox.tasks.delegate(request.receipt, spec, "/", "codex");
  inbox.tasks.claim();
  expect(inbox.tasks.holdForApproval(task, "limit")).toBe(true);
  jobs.settleDelivery(claim(state), { kind: "sent", ts: "11.0" });
  state.pruneHistory(expired);
  expect(inbox.tasks.matchingTasks(dm.channel, "11.0", "confirm", "12.0")).toEqual([task]);
  state.consume({ ...dm, thread_ts: "11.0", ts: "12.0", text: `작업 취소 ${task}` }, policy);
  expect(inbox.tasks.cancelTask(task)).toBe(true);
  jobs.settleDelivery(claim(state), { kind: "sent", ts: "13.0" });
  state.pruneHistory(expired);
  expect(state.threads()).toContainEqual({ channel: dm.channel, threadTs: "11.0" });
  db.exec("DELETE FROM slack_task_commands");
  state.pruneHistory(expired);
  expect(state.channels()).toEqual([]);
});
