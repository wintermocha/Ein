import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ky from "ky";
import { stepChoice } from "../src/slack/choice-worker";
import { ReceiverState } from "../src/state";
import type { Policy } from "../src/slack/routing";

const policy: Policy = {
  botUser: "UBOT", ownerUser: "UOWNER", watchChannels: ["CCHAN"], blockedUsers: ["UBLOCKED"],
  otherUserReplyRate: { CCHAN: 1 }, slackVoice: { enabled: true },
};
const root = { type: "app_mention", channel: "CCHAN", user: "UOWNER", ts: "1.0", text: "<@UBOT> start" };
const answer = { type: "message", channel: "CCHAN", thread_ts: root.ts, user: "UOWNER", ts: "3.0", text: "확인" };
const react = {
  type: "reaction_added", channel: "CCHAN", user: "UOWNER", item_user: "UBOT",
  item: { type: "message", channel: "CCHAN", ts: "2.0" }, event_ts: "4.0", reaction: "o",
};

function askJob(state: ReceiverState, user: string) {
  state.consume({ ...root, user }, policy);
  const job = state.jobs.ready()[0]!;
  state.jobs.ask(job.id, job.attempt, "이 내용을 보낼까요?", { mode: "yesno" });
  const delivery = state.jobs.claimDelivery(0)!;
  state.jobs.settleDelivery(delivery.id, { kind: "sent", ts: react.item.ts });
  return job;
}

test("reply policy governs text, while only the original requester can select a reaction", () => {
  const state = new ReceiverState(":memory:", "TTEAM", policy.botUser, "orchestrate");
  try {
    const job = askJob(state, "UGUEST");
    state.consume({ ...answer, user: "UGUEST" }, { ...policy, otherUserReplyRate: { CCHAN: 0 } });
    for (const user of ["UOWNER", "UBOT", "USLACKBOT", "UBLOCKED"]) state.consume({ ...react, user }, policy);
    state.consume({ ...react, user: "UGUEST", event_ts: "4.1" }, { ...policy, blockedUsers: ["UGUEST"] });
    state.consume({ ...react, user: "UGUEST", reaction: "one" }, policy);
    expect(state.jobs.ready()).toEqual([]);
    state.consume({ ...react, user: "UGUEST" }, policy);
    state.consume({ ...react, user: "UGUEST" }, policy);
    state.consume({ ...react, user: "UGUEST", reaction: "x", event_ts: "5.0" }, policy);
    const resumed = state.jobs.ready();
    expect(resumed).toHaveLength(1);
    expect(resumed[0]).toMatchObject({ id: job.id, attempt: job.attempt + 1 });
    expect(JSON.parse(resumed[0]!.clarification!)).toEqual([{
      question: "이 내용을 보낼까요?", answer: '[이모지 선택] 질문: "이 내용을 보낼까요?" / 선택: O (예)', ts: "4.0",
    }]);
  } finally { state.close(); }
});

test("commands and voice intake leave the question open until an eligible transcript arrives", () => {
  const state = new ReceiverState(":memory:", "TTEAM", policy.botUser, "orchestrate");
  try {
    const job = askJob(state, policy.ownerUser);
    state.consume({ ...react, reaction: "bookmark" }, policy);
    expect(state.bookmarks?.next(policy.ownerUser)).toMatchObject({ phase: "lookup", itemTs: react.item.ts });
    state.consume({ ...answer, text: "북마크 12 취소" }, policy);
    state.consume({ ...answer, ts: "5.1", text: `정정 #${job.id} 원래 작업 지침` }, policy);
    state.consume({ ...answer, ts: "5.2", user: "UGUEST", text: "다른 사용자의 댓글" }, policy);
    state.consume({ ...answer, ts: "6.0", text: "", files: [{ name: "message.mp3", mimetype: "audio/mpeg" }] }, policy);
    const voice = state.nextVoice(policy.ownerUser)!;
    expect(voice.ts).toBe("6.0");
    expect(state.jobs.get(job.id)?.status).toBe("waiting");
    expect(state.completeVoice(voice.id, "음성으로 답합니다", policy)).toBe(true);
    state.consume({ ...react, event_ts: "7.0" }, policy);
    expect(state.jobs.get(job.id)).toMatchObject({ status: "active", attempt: job.attempt + 1,
      clarification: JSON.stringify([{ question: "이 내용을 보낼까요?", answer: "음성으로 답합니다", ts: "6.0" }]) });
  } finally { state.close(); }
});

test("an orchestrator settling an attached delivery leaves the early click for its original session", () => {
  const dir = mkdtempSync(join(tmpdir(), "ein-choice-intake-"));
  const path = join(dir, "state.sqlite");
  const attached = () => new ReceiverState(path, "TTEAM", policy.botUser, { session: "session-A" });
  let state = attached();
  try {
    state.consume(root, policy);
    const turn = state.inbox!.claim(false)!;
    state.inbox!.ask(turn.receipt, "진행합니까?", { mode: "yesno" }, policy.ownerUser);
    const early = { ...react, item_user: undefined };
    state.consume({ ...early, user: "UGUEST", event_ts: "3.1", reaction: "x" }, policy);
    state.consume({ ...early, item: { ...react.item, ts: "1.5" }, reaction: "x" }, policy);
    state.consume(early, policy);
    state.close();
    state = new ReceiverState(path, "TTEAM", policy.botUser, "orchestrate");
    const delivery = state.jobs.claimDelivery(0)!;
    expect(delivery.id).toBe("attached-ask:" + turn.receipt);
    state.jobs.settleDelivery(delivery.id, { kind: "sent", ts: react.item.ts });
    state.choices!.markReconnect();
    expect(state.choices!.catchUpOwnedPrompts()).toBe(false);
    expect(state.jobs.ready()).toEqual([]);
    state.close();
    state = attached();
    state.choices!.catchUpOwnedPrompts();
    const response = state.inbox!.claim(true)!;
    expect(response.text).toBe('[이모지 선택] 질문: "진행합니까?" / 선택: O (예)');
    state.inbox!.reply(response.receipt, "계속합니다");
    expect(state.inbox!.claim(true)).toBeUndefined();
  } finally {
    state.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each(["early", "confirm", "reconcile"])("restart blocks a previous requester's persisted %s reaction", async kind => {
  const dir = mkdtempSync(join(tmpdir(), "ein-choice-policy-"));
  const path = join(dir, "state.sqlite");
  const open = (blocked: string[]) => new ReceiverState(path, "TTEAM", policy.botUser, "orchestrate", blocked);
  let state = open([]);
  const guest = "UGUEST";
  const lookups: string[] = [];
  const connection = { botToken: "fixture", signal: AbortSignal.timeout(5_000),
    http: ky.create({ fetch: async input => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("reactions.get")) {
        lookups.push(url.pathname);
        return Response.json({ ok: true, type: "message", channel: "CCHAN", message: { ts: react.item.ts,
          reactions: ["o", "one", "white_check_mark"].map(name => ({ name, count: 1, users: [guest] })) } });
      }
      return Response.json({ ok: true });
    } }),
  };
  try {
    state.consume({ ...root, user: guest }, policy);
    const job = state.jobs.ready()[0]!;
    state.jobs.ask(job.id, job.attempt, "계속할까요?", kind === "confirm" ? { mode: "multi", options: ["A", "B"] } : { mode: "yesno" });
    if (kind === "early") {
      state.consume({ ...react, user: guest }, policy);
    } else {
      const delivery = state.jobs.claimDelivery(0)!;
      state.jobs.settleDelivery(delivery.id, { kind: "sent", ts: react.item.ts });
      if (kind === "confirm") state.consume({ ...react, user: guest, reaction: "white_check_mark" }, policy);
      else {
        state.choices!.markReconnect();
        state.choices!.catchUpOwnedPrompts();
      }
    }

    state.close();
    state = open([guest]);
    if (kind === "early") {
      const delivery = state.jobs.claimDelivery(0)!;
      state.jobs.settleDelivery(delivery.id, { kind: "sent", ts: react.item.ts });
    }
    state.choices!.markReconnect();
    while (await stepChoice({ ...connection, store: state.choices! })) {}
    expect(lookups).toEqual([]);
    expect(state.jobs.get(job.id)).toMatchObject({ status: "waiting", attempt: job.attempt, clarification: null });

    state.close();
    state = open([]);
    state.choices!.markReconnect();
    expect(await stepChoice({ ...connection, store: state.choices! })).toBe(true);
    expect(lookups).toEqual(["/api/reactions.get"]);
    expect(state.jobs.get(job.id)).toMatchObject({ status: "active", attempt: job.attempt + 1 });
  } finally {
    state.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
