import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { turnResultSchema } from "../src/orchestrator/turn-contract";
import { AttachedInbox } from "../src/slack/attached-inbox";
import { choiceSpecSchema, formatChoiceSelection, sanitizeChoicePrompt, type ChoiceSpec } from "../src/slack/choice-spec";
import { DeliveryStore } from "../src/slack/delivery-store";
import { askInputSchema } from "../src/slack/session-ipc";

test("numeric choices accept two through nine trimmed labels, and yes/no accepts defaults or two labels", () => {
  for (const mode of ["single", "multi"]) {
    expect(choiceSpecSchema.parse({ mode, options: [" A ", "B"] }).options).toEqual(["A", "B"]);
    expect(choiceSpecSchema.safeParse({ mode, options: Array(9).fill("A") }).success).toBe(true);
    for (const options of [[], ["A"], ["A", " "], Array(10).fill("A"), ["A", "x".repeat(501)]]) {
      expect(choiceSpecSchema.safeParse({ mode, options }).success).toBe(false);
    }
  }
  for (const options of [[], ["A"], ["A", "B", "C"], [" ", "B"]]) {
    expect(choiceSpecSchema.safeParse({ mode: "yesno", options }).success).toBe(false);
  }
  expect(sanitizeChoicePrompt("기록할까요?", choiceSpecSchema.parse({ mode: "yesno" })).renderedText)
    .toBe("기록할까요?\n\n:o: 예\n:x: 아니오");
  const multi = sanitizeChoicePrompt("항목\n선택", { mode: "multi", options: ["A", "B", "C"] });
  expect(multi.renderedText).toContain(":white_check_mark:");
  expect(formatChoiceSelection(multi, [0, 2])).toBe('[이모지 선택] 질문: "항목 선택"\n- 1. A\n- 3. C');
  const long = sanitizeChoicePrompt("한".repeat(121), { mode: "yesno", options: ["등록", "건너뛰기"] });
  expect(formatChoiceSelection(long, [1])).toBe(`[이모지 선택] 질문: "${"한".repeat(120)}" / 선택: X (건너뛰기)`);
});

test.each([
  { mode: "yesno", option: ["예", "아니오"] },
  { mode: "single", options: ["A", "B"], extra: true },
  { mode: "multi", options: ["A", "B"], extra: true },
])("turn results and ask inputs reject unknown fields in $mode choices", choices => {
  const question = "진행?";
  expect(turnResultSchema.safeParse({ kind: "ask", question, choices }).success).toBe(false);
  expect(askInputSchema.safeParse({ question, ...choices }).success).toBe(false);
});

function ask(db: Database, choices: ChoiceSpec) {
  const deliveries = new DeliveryStore(db);
  const inbox = new AttachedInbox(db, deliveries, "A");
  inbox.enqueue({ key: "input", channel: "D1", threadTs: null, user: "U1", ts: "1.0", text: "원래 요청" });
  const message = inbox.claim(false)!;
  inbox.ask(message.receipt, "token xoxb-secret?", choices, "U1");
  const delivery = deliveries.claimDelivery(0)!;
  return { inbox, deliveries, delivery, store: inbox.createChoiceStore() };
}

const click = { channel: "D1", itemTs: "2.0", eventTs: "2.1", user: "U1", reaction: "two", eventKey: "click" };

test("only the owner replays early clicks, in Slack timestamp order, and writes one redacted receipt", () => {
  using db = new Database(":memory:", { strict: true });
  const { inbox, deliveries, delivery, store } = ask(db, { mode: "single", options: ["keep", "xapp-private"] });
  expect(delivery.text).toBe("token [REDACTED]?\n\n:one: keep\n:two: [REDACTED]");
  expect(db.query("SELECT question, optionsJson FROM slack_choice_prompts").get())
    .toEqual({ question: "token [REDACTED]?", optionsJson: '["keep","[REDACTED]"]' });
  expect(store.consumeReaction({ ...click, user: "U2" })).toBe(false);
  store.consumeReaction({ ...click, reaction: "one", eventTs: "10.0", eventKey: "later" });
  store.consumeReaction(click);
  store.consumeReaction(click);

  const other = new AttachedInbox(db, deliveries, "B");
  deliveries.settleDelivery(delivery.id, { kind: "sent", ts: click.itemTs });
  expect(other.createChoiceStore().catchUpOwnedPrompts()).toBe(false);
  expect(other.claim(true)).toBeUndefined();
  expect(inbox.claim(true)).toBeUndefined();

  expect(store.catchUpOwnedPrompts()).toBe(true);
  const answer = inbox.claim(false)!;
  expect(answer.text).toBe('[이모지 선택] 질문: "token [REDACTED]?" / 선택: 2. [REDACTED]');
  inbox.reply(answer.receipt, "완료");
  expect(store.consumeReaction(click)).toBe(false);
  expect(inbox.claim(true)).toBeUndefined();
  expect(db.query("SELECT emoji FROM slack_choice_seed_reactions WHERE status = 'pending'").all()).toEqual([]);
});

test("receipt and resolution roll back together when SQLite rejects the resolution", () => {
  using db = new Database(":memory:", { strict: true });
  const { inbox, deliveries, delivery, store } = ask(db, { mode: "yesno" });
  deliveries.settleDelivery(delivery.id, { kind: "sent", ts: click.itemTs });
  store.catchUpOwnedPrompts();
  db.exec(`CREATE TRIGGER interrupt BEFORE UPDATE OF status ON slack_choice_prompts
    WHEN NEW.status = 'resolved' BEGIN SELECT RAISE(ABORT,'disk full'); END`);
  const accept = { ...click, reaction: "o" };
  expect(() => store.consumeReaction(accept)).toThrow("disk full");
  expect(inbox.claim(true)).toBeUndefined();
  expect(db.query("SELECT status FROM slack_choice_prompts").get()).toEqual({ status: "pending" });
  db.exec("DROP TRIGGER interrupt");
  expect(store.consumeReaction(accept)).toBe(true);
  expect(inbox.claim(false)?.text).toContain("O (예)");
});

test("buffered text wins over an early reaction and a queued reconnect snapshot", () => {
  using db = new Database(":memory:", { strict: true });
  const { inbox, deliveries, delivery, store } = ask(db, { mode: "yesno" });
  store.markReconnect();
  store.consumeReaction({ ...click, reaction: "x" });
  inbox.enqueue({ key: "text", channel: "D1", threadTs: click.itemTs, user: "U1", ts: "2.5", text: "직접 답합니다" });
  deliveries.settleDelivery(delivery.id, { kind: "sent", ts: click.itemTs });
  store.catchUpOwnedPrompts();
  const answer = inbox.claim(false)!;
  expect(answer.text).toBe("직접 답합니다");
  inbox.reply(answer.receipt, "답변 접수");
  expect(inbox.claim(true)).toBeUndefined();
  expect(db.query("SELECT status, needsReconcile FROM slack_choice_prompts").get()).toEqual({ status: "cancelled", needsReconcile: 0 });
  expect(db.query("SELECT kind FROM slack_choice_confirmations").all()).toEqual([]);
});

test("each new connection gap gets a fresh snapshot after the prior check finishes", () => {
  using db = new Database(":memory:", { strict: true });
  const { deliveries, delivery, store } = ask(db, { mode: "multi", options: ["A", "B"] });
  store.markReconnect();
  store.catchUpOwnedPrompts();
  deliveries.settleDelivery(delivery.id, { kind: "sent", ts: click.itemTs });
  store.catchUpOwnedPrompts();
  store.markReconnect();
  store.catchUpOwnedPrompts();
  const keys = () => db.query<{ eventKey: string }, []>(
    "SELECT eventKey FROM slack_choice_confirmations WHERE kind = 'reconcile' ORDER BY id",
  ).all().map(row => row.eventKey);
  const first = keys();
  expect(first).toHaveLength(1);
  db.exec("UPDATE slack_choice_confirmations SET status = 'ignored'");
  store.markReconnect();
  store.catchUpOwnedPrompts();
  const second = keys();
  expect(second).toHaveLength(2);
  expect(second[0]).toBe(first[0]);
  expect(second[1]).not.toBe(first[0]);
});

test("overlapping unsettled questions do not transfer an early click across attached sessions", () => {
  using db = new Database(":memory:", { strict: true });
  const { deliveries, delivery, store } = ask(db, { mode: "yesno" });
  const other = new AttachedInbox(db, deliveries, "B");
  other.enqueue({ key: "B input", channel: "D1", threadTs: null, user: "U1", ts: "1.1", text: "another task" });
  const otherReceipt = other.claim(true)!.receipt;
  other.ask(otherReceipt, "동의합니까?", { mode: "yesno" }, "U1");
  const otherStore = other.createChoiceStore();
  const event = { ...click, reaction: "o", itemTs: "3.0", eventTs: "3.1" };
  store.consumeReaction(event);
  deliveries.settleDelivery(delivery.id, { kind: "sent", ts: "2.0" });
  store.catchUpOwnedPrompts();
  const second = deliveries.claimDelivery(0)!;
  expect(second.id).toBe("attached-ask:" + otherReceipt);
  deliveries.settleDelivery(second.id, { kind: "sent", ts: event.itemTs });
  otherStore.markReconnect();
  otherStore.catchUpOwnedPrompts();
  expect(other.claim(false)).toBeUndefined();
  expect(db.query("SELECT kind, status FROM slack_choice_confirmations").all()).toEqual([{ kind: "reconcile", status: "pending" }]);
  expect(otherStore.consumeReaction({ ...event, eventKey: "B click", eventTs: "4.1", reaction: "x" })).toBe(true);
  expect(other.claim(false)?.text).toContain("X (아니오)");
});
