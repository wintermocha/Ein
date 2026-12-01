import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReceiverState } from "../src/state";
import type { JobQueue } from "../src/orchestrator/job-queue";

let dir: string;
let configFile: string;
const config = { team: "TTEST", appId: "AEIN", botUser: "UBOT", ownerUser: "UOWNER", watchChannels: ["CROOM"] };
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ein-cli-"));
  configFile = join(dir, "config.json");
  writeFileSync(configFile, JSON.stringify({ ...config, stateFile: "state.sqlite" }));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function cli(args: string[], input = "") {
  const child = Bun.spawn([process.execPath, "src/cli.ts", ...args], {
    env: { ...process.env, EIN_CONFIG: configFile }, stdin: new Blob([input]), stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  return { out, err, code };
}

test("replay emits one physical record across alternate subscriptions and ignores other teams", async () => {
  const event = { type: "message", channel: "CROOM", ts: "1000000000.000001", user: "UALICE", text: "<@UBOT> hi\nagain" };
  const input = [
    { team_id: "TOTHER", event: { ...event, ts: "1000000000.000002" } },
    { team_id: "TTEST", event },
    { team_id: "TTEST", event: { ...event, type: "app_mention" } },
  ].map(item => JSON.stringify({ type: "event_callback", ...item })).join("\n");
  const result = await cli(["replay"], input);
  expect(result).toEqual({ code: 0, out: 'INBOUND mention CROOM 1000000000.000001 1000000000.000001 UALICE "<@UBOT> hi\\nagain"\n', err: "" });
  expect(await Bun.file(join(dir, "state.sqlite")).exists()).toBe(false);
});

test("check validates the selected config offline", async () => {
  const result = await cli(["check"]);
  expect(result.code).toBe(0);
  expect(await Bun.file(join(dir, "state.sqlite")).exists()).toBe(false);
});

test("invalid config diagnostics identify the field without echoing values", async () => {
  writeFileSync(configFile, JSON.stringify({ ...config, otherUserReplyRate: { CROOM: "private-payload-marker" } }));
  const result = await cli(["check"]);
  expect(result.code).toBe(1);
  expect(result.err).toContain("otherUserReplyRate");
  expect(result.err).not.toContain("private-payload-marker");
});

test("replay reports malformed input by line without echoing private text", async () => {
  const result = await cli(["replay"], "private-payload-marker");
  expect(result.code).toBe(1);
  expect(result.err).toContain("line 1");
  expect(result.err).not.toContain("private-payload-marker");
});

function enqueueJob(queue: JobQueue, n: number) {
  const channel = "D" + n;
  queue.enqueue({ key: JSON.stringify([channel, n]), conversation: JSON.stringify([config.team, channel, null]),
    channel, threadTs: null, ts: n + ".000001", source: "dm", user: config.ownerUser, text: "private request" });
}

test("jobs lists the latest 20 jobs and distinguishes execution, user and delivery holds on a live receiver", async () => {
  const state = new ReceiverState(join(dir, "state.sqlite"), config.team, config.botUser, "orchestrate");
  try {
    const queue = state.jobs;
    for (let n = 1; n <= 21; n++) enqueueJob(queue, n);
    queue.advance(16, 0, { stage: "running/project", project: "ein", sessionId: "agent-16" });
    queue.hold(17, 0, "Session disappeared");
    queue.ask(18, 0, "Private question");
    queue.answer(19, 0, "Private reply");
    queue.answer(20, 0, "Another reply");
    for (const kind of ["sent", "held", "sent"] as const) {
      const item = queue.claimDelivery(Date.now());
      if (!item) throw new Error("Expected pending delivery");
      queue.settleDelivery(item.id, kind === "sent" ? { kind, ts: "40.000001" } : { kind, reason: "missing_scope" });
    }
    const list = await cli(["jobs"]);
    expect(list.code).toBe(0);
    const rows = list.out.trimEnd().split("\n").slice(1).map(line => line.split("\t"));
    expect(rows.map(row => Number(row[0]))).toEqual(Array.from({ length: 20 }, (_, i) => 21 - i));
    expect(rows.slice(0, 6)).toEqual([
      ["21", "미지정", "대기 중"], ["20", "미지정", "완료"], ["19", "미지정", "Slack 답장 전송 보류"],
      ["18", "미지정", "사용자 응답 대기"], ["17", "미지정", "에이전트 실행 보류"], ["16", "ein", "실행 중"],
    ]);
    const show = (n: number) => cli(["jobs", "show", String(n)]);
    const [active, held, reply, older] = await Promise.all([show(16), show(17), show(19), show(1)]);
    expect(active.out).toContain("running/project (시도 1)");
    expect(active.out).toContain("agent-16");
    expect(held.out).toContain("Session disappeared");
    expect(held.out).toContain("herdr pane");
    expect(reply.out).toContain("답장 작성 완료");
    expect(reply.out).toContain("missing_scope");
    expect(reply.out).toContain("DM D19");
    expect(reply.out).toContain("권한");
    expect(reply.out).not.toMatch(/private/i);
    expect(older.code).toBe(0);
  } finally {
    state.close();
  }
});

test("reading an in-flight question twice preserves its send claim and only a posted question waits for the user", async () => {
  const state = new ReceiverState(join(dir, "state.sqlite"), config.team, config.botUser, "orchestrate");
  try {
    const queue = state.jobs;
    enqueueJob(queue, 1);
    queue.advance(1, 0, { stage: "running/main" });
    queue.ask(1, 1, "Private question");
    const question = queue.claimDelivery(Date.now());
    if (!question) throw new Error("Expected a question");
    const before = queue.get(1);
    for (let i = 0; i < 2; i++) {
      const result = await cli(["jobs", "show", "1"]);
      expect(result.code).toBe(0);
      expect(result.out).toContain("Slack 질문 전송 중");
      expect(result.out).not.toMatch(/사용자 응답 대기|Private question/);
    }
    expect(queue.get(1)).toEqual(before);
    queue.settleDelivery(question.id, { kind: "held", reason: "not_in_channel" });
    expect((await cli(["jobs"])).out).toContain("Slack 질문 전송 보류");
    expect((await cli(["jobs", "show", "1"])).out).toContain("not_in_channel");
    expect(queue.claimDelivery(Date.now())).toBeNull();
  } finally {
    state.close();
  }
});

test("jobs reports an empty installation and invalid or missing job numbers without creating state", async () => {
  expect(await cli(["jobs"])).toEqual({ code: 0, out: "기록된 작업이 없습니다.\n", err: "" });
  expect((await cli(["jobs", "show", "42"])).err).toContain("#42");
  for (const args of [["show", "0"], ["show", "1.5"], ["show", "9007199254740992"], ["show"], ["retry", "1"]]) {
    const result = await cli(["jobs", ...args]);
    expect(result.code).toBe(1);
    expect(result.err).toContain("사용법");
  }
  expect(readdirSync(dir)).toEqual(["config.json"]);
});

test("jobs reads an empty private state file without initializing it", async () => {
  const path = join(dir, "state.sqlite");
  writeFileSync(path, "", { mode: 0o600 });
  expect(await cli(["jobs"])).toEqual({ code: 0, out: "기록된 작업이 없습니다.\n", err: "" });
  expect((await cli(["jobs", "show", "42"])).err).toContain("#42");
  expect(await Bun.file(path).text()).toBe("");
});

test("jobs show identifies the original DM or channel for a threaded message", async () => {
  const state = new ReceiverState(join(dir, "state.sqlite"), config.team, config.botUser, "orchestrate");
  const policy = { ...config, blockedUsers: [], otherUserReplyRate: {} };
  const message = { ts: "1732123456.123456", thread_ts: "1732123000.000001", user: config.ownerUser, text: "<@UBOT> status" };
  try {
    state.consume({ ...message, type: "message", channel_type: "im", channel: "DDM" }, policy);
    state.consume({ ...message, type: "app_mention", channel_type: "channel", channel: "CROOM" }, policy);
    expect((await cli(["jobs", "show", "1"])).out).toContain(`DM DDM / 스레드 ${message.thread_ts}`);
    expect((await cli(["jobs", "show", "2"])).out).toContain(`채널 CROOM / 스레드 ${message.thread_ts}`);
  } finally {
    state.close();
  }
});

test("jobs refuses to display a different Slack identity or a non-private state file", async () => {
  const path = join(dir, "state.sqlite");
  const state = new ReceiverState(path, config.team, "UOTHER");
  try { enqueueJob(state.jobs, 1); } finally { state.close(); }
  const wrongBot = await cli(["jobs"]);
  expect(wrongBot.code).toBe(1);
  expect(wrongBot.out).toBe("");
  expect(wrongBot.err).toContain("another Slack workspace or bot");
  chmodSync(path, 0o644);
  expect((await cli(["jobs"])).err).toContain("chmod 600");
});
