import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReceiverState } from "../src/state";

const policy = { botUser: "UBOT", ownerUser: "UOWNER", blockedUsers: [], watchChannels: ["CCHAN"], otherUserReplyRate: {} };
const mention = { type: "app_mention", channel: "CCHAN", user: "UOWNER", ts: "1700000000.000001", text: "<@UBOT> check" };
const followup = { ...mention, type: "message", ts: "1700000002.000001", thread_ts: mention.ts, text: "also check the tests" };
let dir: string;
let state: ReceiverState;
function switchToListen() {
  state.close();
  state = new ReceiverState(join(dir, "state.db"), "TTEAM", policy.botUser);
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ein-intake-"));
  state = new ReceiverState(join(dir, "state.db"), "TTEAM", policy.botUser, "orchestrate");
  state.consume(mention, policy);
});
afterEach(() => {
  state.close();
  rmSync(dir, { recursive: true, force: true });
});

test("a pending orchestration job alone does not enroll the thread in listen mode", () => {
  switchToListen();
  state.consume(followup, policy);
  const lines: string[] = [];
  state.drain(line => lines.push(line));
  expect(lines).toEqual([]);
});

test("listen mode leaves numbered correction text for the raw event consumer", () => {
  switchToListen();
  const message = { ...mention, type: "message", channel: "DDM", text: "정정 #1 새 대상" };
  state.consume(message, policy);
  const lines: string[] = [];
  state.drain(line => lines.push(line));
  expect(lines).toEqual([`INBOUND dm DDM ${message.ts} ${message.ts} UOWNER "정정 #1 새 대상"`]);
});

test("only the owner's correction in the job's thread is claimed once and ordinary follow-ups keep FIFO order", () => {
  const [job] = state.jobs.ready();
  if (!job) throw new Error("Expected queued mention");
  const session = state.jobs.reserveSession({ id: "main", cwd: dir, runner: "omo" });
  const active = state.jobs.advance(job.id, job.attempt, { stage: "running/main", sessionId: session.id });
  if (!active) throw new Error("Expected active mention");
  const target = { jobId: active.id, attempt: active.attempt, sessionId: session.id };
  const correction = { ...followup, text: `<@UBOT|Ein> 정정 #${job.id} use B\nBearer example-secret` };
  state.consume({ ...correction, ts: "1700000001.000001", user: "UOTHER" }, policy);
  state.consume({ ...correction, ts: "1700000001.000002", thread_ts: "1699999999.222222" }, policy);
  state.consume({ ...correction, ts: "1700000001.000003", text: "정정 #1" }, policy);
  expect(state.jobs.corrections.claim(target)).toBeUndefined();
  state.consume(correction, policy);
  state.consume({ ...correction, type: "app_mention" }, policy);
  state.consume({ ...followup, ts: "1700000003.000001", text: "정정 내용을 따로 검토해 줘" }, policy);
  state.consume({ ...followup, ts: "1700000004.000001", text: "then report" }, policy);
  const claimed = state.jobs.corrections.claim(target);
  expect(claimed?.text).toBe("use B\nBearer [REDACTED]");
  if (!claimed) throw new Error("Expected owner correction");
  state.jobs.corrections.settle(claimed.id, "confirmed");
  expect(state.jobs.corrections.claim(target)).toBeUndefined();
  state.jobs.answer(job.id, active.attempt, "done");
  const [first] = state.jobs.ready();
  expect(first?.text).toBe("정정 내용을 따로 검토해 줘");
  if (!first) throw new Error("Expected first follow-up");
  state.jobs.answer(first.id, first.attempt, "reviewed");
  expect(state.jobs.ready().map(next => next.text)).toEqual(["then report"]);
});

test("a transcribed correction reaches the running job once without queuing a follow-up", () => {
  const [job] = state.jobs.ready();
  if (!job) throw new Error("Expected queued mention");
  const session = state.jobs.reserveSession({ id: "main", cwd: dir, runner: "omo" });
  const active = state.jobs.advance(job.id, job.attempt, { stage: "running/main", sessionId: session.id });
  if (!active) throw new Error("Expected active mention");

  const voicePolicy = { ...policy, slackVoice: { enabled: true } };
  state.consume({ ...followup, text: "", files: [{ name: "clip.wav", mimetype: "audio/wav" }] }, voicePolicy);
  const pending = state.nextVoice(policy.ownerUser);
  if (!pending) throw new Error("Expected pending voice input");
  const transcript = `정정 #${job.id} use B`;
  expect(state.completeVoice(pending.id, transcript, voicePolicy)).toBe(true);
  expect(state.completeVoice(pending.id, transcript, voicePolicy)).toBe(false);

  const target = { jobId: job.id, attempt: active.attempt, sessionId: session.id };
  expect(state.jobs.corrections.claim(target)?.text).toBe("use B");
  state.jobs.answer(job.id, active.attempt, "done");
  expect(state.jobs.ready()).toEqual([]);
});

test("a confirmed post enrolls the thread and records the bot reaction target without a socket echo", () => {
  const [job] = state.jobs.ready();
  if (!job) throw new Error("Expected queued mention");
  state.jobs.answer(job.id, job.attempt, "done");
  const delivery = state.jobs.claimDelivery(Date.now());
  if (!delivery) throw new Error("Expected outgoing reply");
  const botTs = "1700000001.000001";
  state.jobs.settleDelivery(delivery.id, { kind: "sent", ts: botTs });
  switchToListen();

  state.consume(followup, policy);
  state.consume({ type: "reaction_added", user: "UOWNER", reaction: "eyes", event_ts: "1700000003.000001",
    item: { type: "message", channel: mention.channel, ts: botTs } }, policy);
  const lines: string[] = [];
  state.drain(line => lines.push(line));
  expect(lines).toEqual([
    `INBOUND own-thread CCHAN ${mention.ts} ${followup.ts} UOWNER "also check the tests"`,
    `INBOUND reaction CCHAN ${mention.ts} 1700000003.000001 UOWNER ":eyes:"`,
  ]);
});
