import { expect, test } from "bun:test";
import ky from "ky";
import type { ChoiceSpec } from "../src/slack/choice-spec";
import { deliverNext } from "../src/slack/sender";
import { createHarness, timestamp } from "./fixtures/dispatch";

const policy = { ownerUser: "UOWNER", botUser: "UBOT", blockedUsers: ["UBLOCKED"],
  watchChannels: ["CWEB"], otherUserReplyRate: { CWEB: 0 } };

test.each([
  { answer: "project:api", allowed: "api" },
  { answer: "two", allowed: "api" },
  { answer: "x", allowed: "web" },
  { answer: "api", allowed: "web" },
])("a scoped project turn only changes projects on an explicit owner selection ($answer)", async ({ answer, allowed }) => {
  const h = createHarness(async request => {
    if (request.attempt === 1) return {
      kind: "ask", question: "Use project:api?",
      choices: answer === "x" ? { mode: "yesno" } : { mode: "single", options: ["project:web", "project:api"] },
    };
    if (request.attempt === 3) return { kind: "ask", question: "Which branch?" };
    return { kind: "reply", text: "Done" };
  }, { verification: true });
  try {
    const channel = "CWEB";
    const root = h.send("Check the repository", { channel });
    await h.dispatcher.idle();
    const posted = timestamp();
    h.settle(posted);
    if (answer === "two" || answer === "x") {
      h.state.consume({ type: "reaction_added", user: policy.ownerUser, event_ts: timestamp(), reaction: answer,
        item: { type: "message", channel, ts: posted }, item_user: policy.botUser }, policy);
    } else {
      h.send(answer, { channel, root });
    }
    await h.dispatcher.idle();
    h.settle();
    h.send("develop", { channel, root });
    await h.dispatcher.idle();
    expect(h.calls.map(turn => turn.projects)).toEqual([["web"], [allowed], [allowed]]);
    expect(h.settle().map(delivery => delivery.text)).toEqual(["Done"]);
  } finally { await h.close(); }
});

for (const [spec, emoji, selection, early] of [
  [{ mode: "single", options: ["green", "Bearer confidential"] }, "two", "2. Bearer [REDACTED]", true],
  [{ mode: "yesno" }, "x", "X (아니오)", false],
] as const satisfies readonly [ChoiceSpec, string, string, boolean][]) {
  test(`a ${spec.mode} question resumes the original session once for its requester's ${early ? "early" : "live"} click`, async () => {
    const h = createHarness(async request => request.attempt === 1
      ? { kind: "ask", question: "choose xoxb-question", choices: spec } : { kind: "reply", text: "received" });
    try {
      h.send("pick", { channel: "CWEB" });
      await h.dispatcher.idle();
      const posted = timestamp();
      const reaction = (name: string, user: string, ts: string) => h.state.consume({
        type: "reaction_added", user, event_ts: ts, reaction: name, item_user: policy.botUser,
        item: { type: "message", channel: "CWEB", ts: posted },
      }, policy);
      for (const user of ["UBOT", "USLACKBOT", "UOTHER", "UBLOCKED"]) reaction(emoji, user, timestamp());
      const click = timestamp();
      if (early) reaction(emoji, policy.ownerUser, click);
      expect(h.state.jobs.get(1)?.status).toBe("waiting");
      let body: { text: string } | undefined;
      const http = ky.create({ fetch: async input => {
        body = await new Request(input).json();
        return Response.json({ ok: true, channel: "CWEB", ts: posted });
      } });
      await deliverNext({ queue: h.state.jobs, http, botToken: "token", botUser: policy.botUser, signal: new AbortController().signal });
      expect(body?.text).toContain("choose [REDACTED]");
      expect(body?.text).not.toMatch(/xoxb-question|confidential/);
      reaction(emoji, policy.ownerUser, click);
      reaction(emoji, policy.ownerUser, timestamp());
      await h.dispatcher.idle();
      expect(h.calls.map(call => [call.jobId, call.attempt, call.session.id])).toEqual([
        [1, 1, h.calls[0]!.session.id], [1, 3, h.calls[0]!.session.id],
      ]);
      const clarification = [{ question: "choose [REDACTED]", answer: `[이모지 선택] 질문: "choose [REDACTED]" / 선택: ${selection}`, ts: click }];
      expect(JSON.parse(h.state.jobs.get(1)!.clarification!)).toEqual(clarification);
      expect(h.settle().map(item => item.text)).toEqual(["received"]);
    } finally { await h.close(); }
  });
}

test("an oversized rendered question holds only its turn and queues no partial question", async () => {
  const h = createHarness(async request => request.jobId === 1
    ? { kind: "ask", question: "q".repeat(39_999), choices: { mode: "yesno" } } : { kind: "reply", text: "other answer" });
  try {
    h.send("large", { channel: "CWEB" });
    h.send("another conversation", { channel: "CAPI" });
    await h.dispatcher.idle();
    expect(h.state.jobs.get(1)?.status).toBe("held");
    expect(h.state.jobs.get(2)?.status).toBe("done");
    expect(h.settle().map(item => item.text)).toEqual(["other answer"]);
  } finally { await h.close(); }
});

for (const [channel, destination, early] of [
  ["CWEB", "thread", false], ["DROOM", "body", false], ["DROOM", "thread", false], ["DROOM", "thread", true],
] as const) {
  test(`text in ${channel} ${destination} ${early ? "before" : "after"} settlement resumes its original choice turn`, async () => {
    const h = createHarness(async request => request.attempt === 1 && request.jobId === 1
      ? { kind: "ask", question: "what next?", choices: { mode: "multi", options: ["a", "b"] } }
      : { kind: "reply", text: "done " + request.jobId });
    try {
      const root = h.send("start", { channel });
      await h.dispatcher.idle();
      const posted = timestamp();
      if (!early) h.settle(posted);
      const threadTs = destination === "body" ? undefined : channel === "CWEB" ? root : posted;
      if (early) h.send("older unrelated thread", { channel, root: "123.000001" });
      for (const [user, text] of [["UOWNER", "북마크 1 취소"], ["UOWNER", "정정 #1 다른 목표"], ["UOTHER", "ignored comment"]]) {
        if (user === "UOTHER" && channel !== "CWEB") continue;
        h.state.consume({ type: "message", channel, thread_ts: threadTs, ts: timestamp(), user, text }, policy);
      }
      expect(h.state.jobs.get(1)?.status).toBe("waiting");
      h.send("actual reply", { channel, ...(threadTs && { root: threadTs }) });
      if (early) {
        await h.dispatcher.idle();
        expect(h.calls.map(call => call.jobId)).toEqual([1]);
        h.settle(posted);
      }
      await h.dispatcher.idle();
      const job = h.state.jobs.get(1)!;
      expect(JSON.parse(job.clarification!)).toEqual([{ question: "what next?", answer: "actual reply", ts: expect.any(String) }]);
      expect(job.status).toBe("done");
      expect(h.calls.filter(call => call.jobId === 1).map(call => call.attempt)).toEqual([1, 3]);
      expect(h.calls.filter(call => call.jobId !== 1).map(call => call.jobId)).toEqual(early ? [2] : []);
      expect(h.state.choices!.db.query("SELECT status FROM slack_choice_prompts").get()).toEqual({status: "cancelled"});
    } finally { await h.close(); }
  });
}

test("an explicit POST rejection holds the original job and releases its Slack destination", async () => {
  const h = createHarness(async () => ({ kind: "ask", question: "pick", choices: { mode: "yesno" } }));
  try {
    const root = h.send("start", { channel: "CWEB" });
    await h.dispatcher.idle();
    h.state.jobs.queueDelivery("later", "same", "CWEB", root, "follow-up");
    const http = ky.create({ fetch: () => Promise.resolve(Response.json({ ok: false, error: "is_archived" }, { status: 403 })) });
    await deliverNext({queue: h.state.jobs, http, botToken: "token", botUser: "UBOT", signal: new AbortController().signal});
    expect(h.state.jobs.get(1)).toMatchObject({status: "held", reason: "Slack 질문 게시 실패 (is_archived)"});
    expect(h.settle().map(item => item.id)).toEqual(["later"]);
    expect(h.state.choices!.db.query("SELECT status, needsCatchup FROM slack_choice_prompts").get()).toEqual({status: "cancelled", needsCatchup: 0});
  } finally { await h.close(); }
});
