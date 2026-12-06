import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ReceiverState } from "../src/state";
import { taskSpec } from "../src/orchestrator/task-spec";

const policy = { ownerUser: "UOWNER", botUser: "UBOT", watchChannels: ["CROOM"], blockedUsers: [], otherUserReplyRate: {} };
const task = taskSpec.parse({ goal: "Check report", criteria: ["Cites sources"] });
const original = { channel: "CROOM", threadTs: "1800000000.000001" };

test("only the owner in the source conversation can control a task, with explicit selection for ambiguous commands", async () => {
  const dir = mkdtempSync("/tmp/ein-task-commands-");
  const open = () => new ReceiverState(join(dir, "state.sqlite"), "TTEAM", "UBOT", { session: "lead" });
  let state = open();
  try {
    const inbox = state.inbox!;
    const create = (key: string) => {
      const receipt = inbox.enqueue({ ...original, key, user: "UOWNER", text: "inspect" });
      expect(inbox.claim(true)?.receipt).toBe(receipt);
      return inbox.tasks.delegate(receipt, task, dir, "codex");
    };
    const first = create("first"), second = create("second");
    const message = { type: "message", channel: "CROOM", user: policy.ownerUser, thread_ts: original.threadTs };
    const control = { ...message, ts: "1800000006.000001", text: "작업 취소 " + second };
    state.consume({ ...message, user: "UOTHER", ts: "1800000002.000001", text: "작업 취소 " + first }, policy);
    state.consume({ ...message, type: "app_mention", thread_ts: "1800000001.000001", ts: "1800000003.000001",
      text: "<@UBOT> 작업 취소 " + first }, policy);
    state.consume({ ...message, ts: "1800000004.000001", text: "작업 취소" }, policy);
    state.consume(control, policy);
    state.close();
    state = open();
    state.consume(control, policy);
    const controller = new AbortController();
    const tasks = state.inbox!.tasks;
    const executed: string[] = [];
    await state.taskCommands!.run(async (id, command) => {
      executed.push(command + " " + id);
      expect(tasks.cancelTask(id)).toBe(true);
      return "cancelled";
    }, async () => { controller.abort(); }, controller.signal);
    expect(executed).toEqual(["cancel " + second]);
    expect(tasks.controlPhase(first)).toBe("pending");
    expect(tasks.controlPhase(second)).toBe("cancelled");
    expect(state.inbox!.claim(true)).toBeUndefined();
    const replies = [];
    for (let row = state.jobs.claimDelivery(Date.now()); row; row = state.jobs.claimDelivery(Date.now())) {
      replies.push(row);
      state.jobs.settleDelivery(row.id, { kind: "sent", ts: `180000001${replies.length}.000001` });
    }
    expect(replies).toHaveLength(3);
    expect(replies.find(row => row.threadTs !== original.threadTs)?.text).not.toContain(first);
    expect(replies.find(row => row.text.includes(first))?.text).toContain(second);
    state.consume({ ...message, ts: "1800000020.000001", text: "작업 취소 방법 알려줘" }, policy);
    expect(state.inbox!.claim(false)?.text).toBe("작업 취소 방법 알려줘");
  } finally { state.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a DM handoff waits through hold, outsiders and old approvals, then issues one lead receipt", async () => {
  const state = new ReceiverState(":memory:", "TTEAM", "UBOT", { session: "lead" });
  try {
    const inbox = state.inbox!;
    const channel = "DOWNER";
    const second = Math.floor(Date.now() / 1000);
    const ts = (offset: number) => (second + offset).toFixed(6);
    const request = inbox.enqueue({ key: "check", channel, threadTs: null, ts: ts(-10), user: "UOWNER", text: "inspect" });
    expect(inbox.claim(false)?.receipt).toBe(request);
    const id = inbox.tasks.delegate(request, task, "/", "codex");
    expect(inbox.tasks.claim()?.id).toBe(id);
    expect(inbox.tasks.holdForApproval(id, "token budget")).toBe(true);
    const question = state.jobs.claimDelivery(Date.now())!;
    state.jobs.settleDelivery(question.id, { kind: "sent", ts: ts(1) });
    const approval = { type: "message", channel, user: "UOWNER", thread_ts: ts(1), ts: ts(5), text: "작업 이관 승인" };
    async function drain() {
      const controller = new AbortController();
      await state.taskCommands!.run(async (taskId, action) => {
        expect(action).toBe("confirm");
        expect(inbox.tasks.confirmEscalation(taskId)).toBe(true);
        return "confirmed";
      }, async () => { controller.abort(); }, controller.signal);
    }
    state.consume({ ...approval, user: "UOTHER", ts: ts(2) }, policy);
    state.consume({ ...approval, thread_ts: undefined, ts: ts(-1) }, policy);
    state.consume({ ...approval, ts: ts(3), text: "작업 이관 보류 " + id }, policy);
    await drain();
    expect(inbox.tasks.controlPhase(id)).toBe("awaiting_approval");
    expect(inbox.claim(false)).toBeUndefined();
    state.consume(approval, policy);
    state.consume(approval, policy);
    await drain();
    const lead = inbox.claim(false)!;
    expect(lead.text).toContain(id);
    expect(lead.receipt).not.toBe(request);
    inbox.reply(lead.receipt, "reviewed");
    expect(inbox.claim(false)).toBeUndefined();
    expect(inbox.tasks.controlPhase(id)).toBe("escalated");
  } finally { state.close(); }
});

test("first unverified cancellation and a later retry each explain the outcome once", async () => {
  const state = new ReceiverState(":memory:", "TTEAM", "UBOT", { session: "lead" });
  try {
    const inbox = state.inbox!;
    const source = inbox.enqueue({ ...original, key: "check", user: "UOWNER", text: "inspect" });
    expect(inbox.claim(false)?.receipt).toBe(source);
    const id = inbox.tasks.delegate(source, task, "/", "codex");
    expect(inbox.tasks.claim()?.id).toBe(id);
    const retryMessage = "원래 워커의 상태를 확인해 주세요.";
    for (const [index, expectedText] of ["취소 미검증", retryMessage].entries()) {
      state.consume({ type: "message", channel: original.channel, thread_ts: original.threadTs,
        user: "UOWNER", ts: `180000000${index + 1}.000001`, text: "작업 취소" }, policy);
      const controller = new AbortController();
      await state.taskCommands!.run(async taskId => {
        if (inbox.tasks.controlPhase(taskId) === "cancel_unverified") return retryMessage;
        expect(inbox.tasks.beginCancel(taskId)).toBe(true);
        expect(inbox.tasks.cancellationUnverified(taskId)).toBe(true);
        return "워커 종료 미확인";
      }, async () => { controller.abort(); }, controller.signal);
      const reply = state.jobs.claimDelivery(Date.now())!;
      expect(reply.text).toContain(expectedText);
      state.jobs.settleDelivery(reply.id, { kind: "sent", ts: `180000001${index + 1}.000001` });
      expect(state.jobs.claimDelivery(Date.now())).toBeNull();
    }
  } finally { state.close(); }
});
