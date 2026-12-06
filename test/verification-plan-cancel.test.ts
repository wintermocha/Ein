import { expect, test } from "bun:test";
import { createHarness, timestamp } from "./fixtures/dispatch";

const dm = { channel: "DROOM" };
const question = "릴리스 검토를 진행할까요?";

test.each(["text", "reaction"])("a verified plan cancelled after the owner's %s refusal releases the DM for the next request", async answer => {
  const refusal = "아니요, 이번 작업은 취소해 주세요.";
  const h = createHarness(async request => {
    if (request.jobId !== 1) return { kind: "reply", text: "다음 요청을 받았습니다." };
    if (request.input.includes(answer === "reaction" ? "X (아니오)" : refusal)) return { kind: "cancel" };
    return { kind: "ask", question, choices: { mode: "yesno" } };
  }, { verification: true });
  try {
    h.send("project:web 릴리스 검토를 준비해 줘", dm);
    await h.dispatcher.idle();
    const posted = timestamp();
    expect(h.settle(posted)).toMatchObject([{ ...dm, text: expect.stringContaining(question) }]);
    if (answer === "reaction") {
      h.state.consume({ type: "reaction_added", user: "UOWNER", event_ts: timestamp(), reaction: "x",
        item: { type: "message", channel: dm.channel, ts: posted }, item_user: "UBOT" },
      { ownerUser: "UOWNER", botUser: "UBOT", blockedUsers: [], watchChannels: [], otherUserReplyRate: {} });
    } else {
      h.send(refusal, dm);
    }
    await h.dispatcher.idle();

    expect(h.state.jobs.get(1)?.status).toBe("done");
    expect(h.settle()).toMatchObject([{ ...dm, threadTs: null, text: expect.stringMatching(/취소|진행하지|시작하지|위임하지/u) }]);
    expect(h.calls.map(call => call.role)).toEqual(["main", "main"]);
    expect(h.state.choices?.db.query("SELECT id FROM verified_tasks").all()).toEqual([]);

    h.send("안녕하세요", dm);
    await h.dispatcher.idle();
    expect(h.settle()).toMatchObject([{ ...dm, threadTs: null, text: "다음 요청을 받았습니다." }]);
  } finally { await h.close(); }
});

test.each([
  "unclarified cancellation", "reply after clarification", "cancellation with a claimed result",
])("a verified plan holds %s without delivering a result", async decision => {
  const h = createHarness(async request => {
    if (decision === "unclarified cancellation") return { kind: "cancel" };
    if (request.attempt === 1) return { kind: "ask", question };
    if (decision === "cancellation with a claimed result") return { kind: "cancel", text: "릴리스 검토를 마쳤습니다." };
    return { kind: "reply", text: "릴리스 검토를 마쳤습니다." };
  }, { verification: true });
  try {
    h.send("project:web 릴리스를 검토해 줘", dm);
    await h.dispatcher.idle();
    if (decision !== "unclarified cancellation") {
      expect(h.settle()).toMatchObject([{ text: question }]);
      h.send("네, 진행해 주세요.", dm);
      await h.dispatcher.idle();
    }
    expect(h.state.jobs.get(1)?.status).toBe("held");
    expect(h.settle()).toHaveLength(0);
    expect(h.state.choices?.db.query("SELECT id FROM verified_tasks").all()).toEqual([]);
  } finally { await h.close(); }
});
