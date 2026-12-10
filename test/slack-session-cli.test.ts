import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import ky from "ky";
import { installFixtureHerdr } from "./fixtures/attached-herdr";
import { startPeerTLS } from "./fixtures/sdk-peer";
import { ReceiverState } from "../src/state";
import { taskSpec } from "../src/orchestrator/task-spec";
import { deliverNext } from "../src/slack/sender";

import { cli, readTurn, sessionFixture, wire } from "./fixtures/attached-session";
import { installFixtureGit } from "./fixtures/git";

function seedHeldReview(folder: string) {
  const session = JSON.stringify(["UOWNER", folder, "session:lead"]);
  const stateFile = join(folder, "state.sqlite");
  const state = new ReceiverState(stateFile, "TTEST", "UBOT", { session });
  try {
    const inbox = state.inbox!;
    const source = { channel: "DCHOICE", threadTs: null, user: "UOWNER" };
    const original = inbox.enqueue({ ...source, key: "inspect", ts: "1810000000.0", text: "Inspect changes" });
    expect(inbox.claim(true)?.receipt).toBe(original);
    const task = inbox.tasks.delegate(original, taskSpec.parse({ goal: "Inspect", criteria: ["Reviewed"] }), folder, "codex");
    inbox.tasks.escalate(task, 1, "choose area");
    const review = inbox.claim(true)!;
    inbox.ask(review.receipt, "Review all?", { mode: "yesno" }, source.user);
    const item = state.jobs.claimDelivery(Date.now())!;
    state.jobs.settleDelivery(item.id, { kind: "held", reason: "delivery_unconfirmed" });
    const ts = "1810000001.000000";
    const receipt = inbox.enqueue({ ...source, threadTs: ts, key: "decision", ts: "1810000002.0", text: "Review all" });
    expect(inbox.claim(true)).toBeUndefined();
    writeFileSync(join(folder, "choice-history.json"), JSON.stringify({ ts, user: "UBOT", metadata: {
      event_type: "ein_delivery", event_payload: { delivery_id: createHash("sha256").update("ein-delivery-v1\0" + item.id).digest("hex") },
    } }));
    return { session, stateFile, task, receipt, original };
  } finally { state.close(); }
}

test("offline slack recheck confirms only the selected session and defers review inheritance until that session returns", () => {
  const { folder, configFile } = sessionFixture();
  try {
    const { session, stateFile, receipt, original } = seedHeldReview(folder);
    const recheck = (name: string) => Bun.spawnSync([process.execPath, "--no-env-file", "--preload", wire, cli, "slack", "recheck"], {
      cwd: folder, env: { HOME: folder, EIN_CONFIG: configFile, EIN_AGENT_SESSION: name, EIN_BOT_TOKEN: "xoxb-test",
        EIN_SNIFFER_DELEGATION: "none", FIXTURE: folder }, timeout: 4000,
    });
    expect(recheck("other").stdout.toString()).toContain("재확인할 질문이 없습니다");
    const result = recheck("lead");
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(result.stdout.toString()).toContain("게시 확인 1건");
    const state = new ReceiverState(stateFile, "TTEST", "UBOT", { session });
    try {
      expect(state.inbox!.claim(true)).toBeUndefined();
      expect(state.choices!.catchUpOwnedPrompts()).toBe(true);
      expect(state.inbox!.claim(true)?.receipt).toBe(receipt);
      state.inbox!.reply(receipt, "reviewed");
      expect(state.jobs.claimDelivery(Date.now())?.id).toBe("attached:" + original);
    } finally { state.close(); }
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

async function recheckOver(peer: { apiUrl: string; caFile: string }, folder: string, configFile: string, name: string) {
  const child = Bun.spawn([process.execPath, "--no-env-file", "--preload",
    join(import.meta.dir, "fixtures/sdk-slack-redirect.ts"), cli, "slack", "recheck"], {
    cwd: folder, env: { HOME: folder, PATH: folder, EIN_CONFIG: configFile, EIN_AGENT_SESSION: name,
      EIN_BOT_TOKEN: "xoxb-test", EIN_TEST_SLACK_API: peer.apiUrl, NODE_EXTRA_CA_CERTS: peer.caFile },
    stdout: "pipe", stderr: "pipe", timeout: 4000,
  });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(code, err).toBe(0);
  return out;
}

test("slack recheck confirms an uncertain handoff only in its original thread without reposting", async () => {
  const { folder, configFile } = sessionFixture();
  const session = JSON.stringify(["UOWNER", folder, "session:lead"]);
  const state = new ReceiverState(join(folder, "state.sqlite"), "TTEST", "UBOT", { session });
  const source = { channel: "DCHOICE", threadTs: "1810000000.000001", user: "UOWNER" };
  const otherThread = "1810000000.000002";
  const ts = "1810000002.000001";
  const approvalTs = "1810000003.000001";
  const senderCalls: string[] = [];
  let metadata: unknown;
  let originalVisible = false;
  const peer = startPeerTLS({
    onHistory: () => ({ ok: true, messages: [{ ts, user: "UBOT",
      thread_ts: originalVisible ? source.threadTs : otherThread, metadata }] }),
  });
  const recheck = (name: string) => recheckOver(peer, folder, configFile, name);
  try {
    const inbox = state.inbox!;
    const receipt = inbox.enqueue({ ...source, key: "budget", ts: "1810000001.000001", text: "Inspect changes" });
    expect(inbox.claim(true)?.receipt).toBe(receipt);
    const task = inbox.tasks.delegate(receipt, taskSpec.parse({ goal: "Inspect", criteria: ["Reviewed"] }), folder, "codex");
    expect(inbox.tasks.claim()?.id).toBe(task);
    expect(inbox.tasks.holdForApproval(task, "토큰 예산 소진")).toBe(true);
    // Run through the real sender, advancing its claim clock so reconciliation needs no sleep.
    const options = {
      queue: { claimDelivery: (now: number) => state.jobs.claimDelivery(now + 5_000),
        settleDelivery: state.jobs.settleDelivery.bind(state.jobs) },
      botToken: "xoxb-test", botUser: "UBOT", signal: new AbortController().signal,
      http: ky.create({ fetch: async input => {
        const request = new Request(input);
        senderCalls.push(request.method);
        if (request.method === "POST") {
          ({ metadata } = await request.json() as { metadata: unknown });
          return new Response(null, { status: 502 });
        }
        return Response.json({ ok: true, messages: [] });
      } }),
    };
    expect(await deliverNext(options)).toBe(true);
    expect(await deliverNext(options)).toBe(true);
    state.jobs.queueDelivery("later", session, source.channel, source.threadTs, "Later reply");
    state.jobs.queueDelivery("other", session, source.channel, otherThread, "Independent reply");
    expect(state.jobs.claimDelivery(Date.now())?.id).toBe("other");
    state.jobs.settleDelivery("other", { kind: "sent", ts });
    expect(await deliverNext(options)).toBe(false);
    expect(inbox.tasks.confirmEscalation(task)).toBe(false);
    expect(inbox.tasks.matchingTasks(source.channel, source.threadTs, "confirm", approvalTs)).toEqual([]);

    expect(await recheck("other")).toContain("재확인할 질문이 없습니다");
    expect(peer.calls).toEqual([]);
    expect(await recheck("lead")).toContain("게시 확인 0건, 보류 1건");
    expect(inbox.tasks.confirmEscalation(task)).toBe(false);
    expect(await deliverNext(options)).toBe(false);

    originalVisible = true;
    expect(await recheck("lead")).toContain("게시 확인 1건, 보류 0건");
    expect(senderCalls).toEqual(["POST", "GET"]);
    expect(peer.calls.map(({ verb, method, params }) => [verb, method, params.get("channel"), params.get("ts")]))
      .toEqual(Array.from({ length: 2 }, () => ["GET", "conversations.replies", source.channel, source.threadTs]));
    expect(inbox.tasks.matchingTasks(source.channel, otherThread, "confirm", approvalTs)).toEqual([]);
    expect(inbox.tasks.matchingTasks(source.channel, source.threadTs, "confirm", approvalTs)).toEqual([task]);
    expect(inbox.tasks.confirmEscalation(task)).toBe(true);
    expect(state.jobs.claimDelivery(Date.now())).toMatchObject({ id: "later", mode: "send" });
  } finally {
    await peer.stop();
    state.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

test.each([
  ["held", { ok: true, messages: [] }],
  ["uncertain", { ok: false, error: "internal_error" }],
] as const)("slack recheck reading a %s result after the task is cancelled leaves the retired handoff question untouched", async (_kind, history) => {
  const { folder, configFile } = sessionFixture();
  const stateFile = join(folder, "state.sqlite");
  const session = JSON.stringify(["UOWNER", folder, "session:lead"]);
  const state = new ReceiverState(stateFile, "TTEST", "UBOT", { session });
  const db = new Database(stateFile, { readonly: true });
  const source = { channel: "DCHOICE", threadTs: "1810000000.000001", user: "UOWNER" };
  let task = "";
  let retired: unknown;
  const question = () => db.query(`SELECT status, terminal, reason, cursor, dueAt, slackTs
    FROM slack_deliveries WHERE id = ?`).get("task-confirm:" + task);
  // Cancel while the recheck's history read is in flight, then answer that read.
  const peer = startPeerTLS({
    onHistory: () => {
      expect(state.inbox!.tasks.cancelTask(task)).toBe(true);
      retired = question();
      return history;
    },
  });
  try {
    const inbox = state.inbox!;
    const receipt = inbox.enqueue({ ...source, key: "budget", ts: "1810000001.000001", text: "Inspect changes" });
    expect(inbox.claim(true)?.receipt).toBe(receipt);
    task = inbox.tasks.delegate(receipt, taskSpec.parse({ goal: "Inspect", criteria: ["Reviewed"] }), folder, "codex");
    expect(inbox.tasks.claim()?.id).toBe(task);
    expect(inbox.tasks.holdForApproval(task, "토큰 예산 소진")).toBe(true);
    const options = {
      queue: { claimDelivery: (now: number) => state.jobs.claimDelivery(now + 5_000),
        settleDelivery: state.jobs.settleDelivery.bind(state.jobs) },
      botToken: "xoxb-test", botUser: "UBOT", signal: new AbortController().signal,
      http: ky.create({ fetch: async input => new Request(input).method === "POST"
        ? new Response(null, { status: 502 }) : Response.json({ ok: true, messages: [] }) }),
    };
    expect(await deliverNext(options)).toBe(true);
    expect(await deliverNext(options)).toBe(true);

    await recheckOver(peer, folder, configFile, "lead");
    expect(peer.calls.map(({ method }) => method)).toEqual(["conversations.replies"]);
    expect(retired).toMatchObject({ status: "held", terminal: 1, reason: "task_cancelled", slackTs: null });
    expect(question()).toEqual(retired);
  } finally {
    await peer.stop();
    db.close();
    state.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

test("slack delegate names the specification byte limit before contacting the session", async () => {
  const { folder, run } = sessionFixture();
  try {
    const longest = "가".repeat(4000);
    const delegate = (spec: object) => run(["slack", "delegate", crypto.randomUUID(), "--stdin"], JSON.stringify(spec));
    const oversized = await delegate({ goal: longest, criteria: Array(6).fill(longest) });
    expect(oversized.code).toBe(1);
    expect(oversized.err).toContain("64 KiB");
    const incomplete = await delegate({ goal: "Check" });
    expect(incomplete.code).toBe(1);
    expect(incomplete.err).toContain("checks 또는 criteria");
    const unbounded = await delegate({ goal: "Check", criteria: ["Reviewed"], scope: [], stopWhen: "" });
    expect(unbounded.code).toBe(1);
    expect(unbounded.err).toContain("확인할 항목: scope, stopWhen");
    const unreviewed = await delegate({ goal: "Check", checks: [{ path: "README.md" }], scope: ["docs/"] });
    expect(unreviewed.code).toBe(1);
    expect(unreviewed.err).toContain("확인할 항목: criteria");
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test("slack recheck on a running connection resumes a held review and the final reply closes its original delivery", async () => {
  const { folder, connect, success } = sessionFixture();
  let receiver: ReturnType<typeof connect> | undefined;
  try {
    const { task, receipt } = seedHeldReview(folder);
    receiver = connect(undefined, 1);
    await receiver.ready();
    expect(await success(["slack", "recheck"])).toContain("게시 확인 1건");
    const decision = readTurn(await success(["slack", "next", "--session", "lead"]));
    expect(decision.receipt).toBe(receipt);
    expect(decision.message).toBe("Review all");
    await success(["slack", "reply", receipt, "reviewed"]);
    await receiver.complete();
    expect(JSON.parse(await success(["slack", "task", "status", task])).delivery).toBe("sent");
    expect(receiver.posts).toEqual([{ channel: "DCHOICE", text: "reviewed" }]);
  } finally {
    receiver?.child.kill("SIGTERM");
    await receiver?.child.exited;
    rmSync(folder, { recursive: true, force: true });
  }
}, 16000);

test("slack ask posts an O/X question, accepts the owner's click and returns a fresh reply receipt", async () => {
  const { folder, connect, success } = sessionFixture("Choose a target", { FIXTURE_MANUAL_EVENTS: "1" });
  const receiver = connect(undefined, 2);
  try {
    await receiver.ready();
    const next = () => success(["slack", "next", "--session", "lead"]);
    const first = readTurn(await next());
    await success(["slack", "ask", first.receipt, "--stdin"],
      JSON.stringify({ question: "Deploy xoxb-private?", mode: "yesno", options: ["now", "later"] }));
    await receiver.waitFor(() => receiver.reactions.some(row => row.name === "x"));
    const choices = receiver.reactions.filter(row => row.name !== "eyes");
    expect(choices.map(row => row.name)).toEqual(["o", "x"]);
    const ts = choices[0]!.timestamp;
    receiver.child.send({ id: "decision", event: { type: "reaction_added", user: "UOWNER", item_user: "UBOT", reaction: "x",
      event_ts: "1810000030.000000", item: { type: "message", channel: first.channel, ts } } });
    const answer = readTurn(await next());
    expect(answer.message).toBe('[이모지 선택] 질문: "Deploy [REDACTED]?" / 선택: X (later)');
    expect(answer.receipt).not.toBe(first.receipt);
    await success(["slack", "reply", answer.receipt, "Postponed"]);
    await receiver.complete();
    expect(receiver.posts).toEqual(["Deploy [REDACTED]?\n\n:o: now\n:x: later", "Postponed"].map(text =>
      ({ channel: first.channel, thread: first.thread, text })));
  } finally {
    receiver.child.kill("SIGTERM");
    await receiver.child.exited;
    rmSync(folder, { recursive: true, force: true });
  }
}, 16000);

test("an attached lead recovers a Slack turn and delegates a follow-up in the same thread only while enabled", async () => {
  const { folder, bin, run, success, connect } = sessionFixture();
  const next = () => success(["slack", "next", "--session", "lead"]);
  const reply = (receipt: string, text: string) => success(["slack", "reply", receipt, "--stdin"], text);
  let receiver: ReturnType<typeof connect> | undefined;
  try {
    writeFileSync(join(folder, "inventory.txt"), "ready\nwaiting\nready\n");
    writeFileSync(join(bin, "codex"), `#!${process.execPath}
if (process.argv.includes("mcp")) { console.log("[]"); process.exit(0); }
if (!process.argv.includes("exec") || (await Bun.stdin.text()) !== "Count ready items") process.exit(9);
const lines = (await Bun.file("inventory.txt").text()).split("\\n");
const text = "Ready items: " + lines.filter(line => line === "ready").length;
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } }));
console.log(JSON.stringify({ type: "turn.completed" }));
`, { mode: 0o700 });

    receiver = connect();
    await receiver.ready();
    expect((await run(["slack", "next", "--session", "another-lead"])).code).toBe(1);
    const first = readTurn(await next());
    expect(first.message).toBe("<@UBOT> Stand by for the inventory.");
    expect(receiver.acks).toEqual(["outsider", "root"]);
    await receiver.waitFor(() => receiver!.reactions.length === 1 && receiver!.statusPosts.length === 1);
    expect(receiver.reactions).toEqual([{ kind: "reaction", channel: "CPROJECT", name: "eyes", timestamp: "1810000000.000001" } as unknown as (typeof receiver.reactions)[number]]);
    const initialStatus = receiver.statusPosts[0]!;
    expect(initialStatus.thread).toBe("1810000000.000001");
    receiver.child.kill("SIGKILL");
    await receiver.child.exited;

    receiver = connect();
    await receiver.ready();
    const recovered = await next();
    expect(readTurn(recovered)).toEqual(first);
    expect(recovered).not.toMatch(/\btask ["']/u);
    const confirmation = "Standing by.\n목록을 확인하겠습니다.";
    await reply(first.receipt, confirmation);
    await reply(first.receipt, confirmation);

    await success(["orchestration", "enable", "codex"]);
    const second = await next();
    expect(second).toMatch(/\btask ["']/u);
    const work = readTurn(second);
    expect(work.message).toBe("Count ready items");
    const answer = await success(["task", work.message]);
    await reply(work.receipt, answer);

    await success(["orchestration", "disable"]);
    const third = await next();
    expect(third).not.toMatch(/\btask ["']/u);
    const last = readTurn(third);
    expect(last.message).toBe("Confirm the handoff");
    expect((await run(["task", last.message])).code).toBe(1);
    await reply(last.receipt, "Handoff confirmed.");
    await receiver.complete();
    await receiver.waitFor(() =>
      receiver!.statusUpdates.filter(update => update.text.startsWith("완료")).length === 3,
    );
    expect(receiver.posts).toEqual([confirmation, "Ready items: 2", "Handoff confirmed."].map(text =>
      ({ channel: "CPROJECT", thread: "1810000000.000001", text })));
    expect(receiver.acks).toEqual(["outsider", "root", "followup-1", "followup-2"]);
    // After restart, the first request must NOT post a duplicate status message or reaction.
    expect(receiver.statusPosts).toHaveLength(2);
    expect(receiver.reactions.map(item => item.timestamp)).toEqual(["1810000001.000000", "1810000002.000000"]);
    expect(receiver.statusUpdates.some(update => update.ts === initialStatus.ts && update.text.startsWith("완료"))).toBe(true);
    receiver.child.kill("SIGTERM");
    expect(await receiver.child.exited).toBe(0);
  } finally {
    if (receiver && receiver.child.exitCode === null) receiver.child.kill("SIGKILL");
    await receiver?.child.exited;
    rmSync(folder, { recursive: true, force: true });
  }
}, 24000);

test.each(["checks", "default verifier", "configured verifier", "Claude main", "OMO main", "detected Claude"])("delegate frees the lead and delivers after rework: %s", async mode => {
  const detected = mode === "detected Claude";
  const { folder, bin, run, success, connect, configFile } = sessionFixture(undefined, detected ? { CLAUDE_CODE_SESSION_ID: "lead" } : {});
  const checks = mode === "checks";
  const main = mode === "Claude main" ? ["claude", "opus[1m]"] : mode === "OMO main" ? ["omo", "provider/active-model"] : [];
  const expectedRunner = detected ? "claude" : main[0] ?? "codex";
  const expectedModel = detected ? "sonnet" : main[1] ?? (mode === "configured verifier" ? "custom-verifier" : "gpt-6.2-astra");
  const project = join(folder, "project");
  mkdirSync(project);
  const config = JSON.parse(readFileSync(configFile, "utf8"));
  config.projects = { inventory: { path: project } };
  config.models = { claude: "sonnet" };
  config.taskVerification = { enabled: true, ...(mode === "configured verifier" ? { verifierModel: "custom-verifier" } : {}) };
  writeFileSync(configFile, JSON.stringify(config));
  const fixture = readFileSync(join(import.meta.dir, "fixtures/verification-codex.ts"), "utf8");
  writeFileSync(join(bin, "codex"), "#!" + process.execPath + "\n" + fixture, { mode: 0o700 });
  if (expectedRunner !== "codex") writeFileSync(join(bin, expectedRunner), "#!" + process.execPath + "\n" + fixture, { mode: 0o700 });
  const git = checks ? installFixtureGit(bin) : undefined;
  if (git) {
    git(project, "init", "--quiet");
    git(project, "commit", "--allow-empty", "-m", "base");
  }
  const next = () => success(["slack", "next", "--session", "lead"]);
  const receiver = connect(undefined, 2, true);
  try {
    await receiver.ready();
    const first = readTurn(await next());
    const spec = JSON.stringify({ project: "inventory", goal: "Check inventory", ...(checks ?
      { checks: [{ path: "result.txt", contains: "ready" }] } : { criteria: ["Count ready inventory"] }) });
    const delegate = ["slack", "delegate", first.receipt, "--stdin", ...(main.length ? ["--main-session", ...main] : [])];
    const id = (await success(delegate, spec)).trim();
    expect(id).toMatch(/^[\da-f-]{36}$/u);
    expect((await success(delegate, spec)).trim()).toBe(id);
    expect((await run(["slack", "reply", first.receipt, "stale"])).code).toBe(1);
    const second = readTurn(await next());
    expect(second.message).toContain("Independent request");
    await success(["slack", "reply", second.receipt, "B answered"]);
    writeFileSync(join(folder, "continue"), "");
    await receiver.complete();
    await receiver.waitFor(() =>
      receiver.statusUpdates.filter(update => update.text.startsWith("완료")).length === 2,
    );
    const reactionTargets = receiver.reactions.map(item => item.timestamp);
    expect(reactionTargets).toContain("1810000000.000001");
    expect(reactionTargets).toContain("1810000010.000001");
    expect(reactionTargets).not.toContain("1810000000.000000");
    expect(receiver.statusPosts.length).toBeGreaterThanOrEqual(2);
    const firstStatus = receiver.statusPosts.find(post => post.thread === first.thread)!;
    const firstUpdates = receiver.statusUpdates.filter(update => update.ts === firstStatus.ts).map(update => update.text);
    expect(firstUpdates.some(text => text.startsWith("검수 중"))).toBe(true);
    expect(firstUpdates.some(text => text.startsWith("보완 재작업 1차"))).toBe(true);
    expect(firstUpdates.at(-1)?.startsWith("완료")).toBe(true);
    expect(receiver.posts[0]).toEqual({ channel: "CPROJECT", thread: second.thread, text: "B answered" });
    const posted = z.object({ thread: z.string(), text: z.string() }).parse(receiver.posts[1]);
    expect(posted.thread).toBe(first.thread);
    const status = JSON.parse(await success(["slack", "task", "status", id]));
    expect(status.phase).toBe("approved");
    expect(status.attempts.map((a: { outcome: string }) => a.outcome)).toEqual(["rework", "approved"]);
    expect(status.attempts[1].evidence.verifier?.model ?? null).toBe(checks ? null : expectedModel);
    expect(status.attempts[1].evidence.verifier?.runner ?? null).toBe(checks ? null : expectedRunner);
    const calls = readFileSync(join(folder, "calls"), "utf8").trim().split("\n").map(line =>
      z.object({ reviewer: z.boolean(), runner: z.string(), model: z.string(), attempt: z.number() }).parse(JSON.parse(line)));
    expect(calls.filter(c => !c.reviewer).map(c => c.attempt)).toEqual([1, 2]);
    if (git) {
      expect(calls.some(c => c.reviewer)).toBe(false);
      expect(posted.text).toContain("result.txt · ready 확인");
      expect(posted.text).not.toContain("Unverified worker claim");
      expect(git(project, "show", "codex/ein-task-" + id + ":result.txt")).toBe("ready");
      expect(existsSync(join(project, "result.txt"))).toBe(false);
    } else {
      const verifierCalls = calls.filter(c => c.reviewer).map(c => [c.runner, c.model]);
      expect(verifierCalls).toEqual([[expectedRunner, expectedModel], [expectedRunner, expectedModel]]);
      expect(calls.filter(c => !c.reviewer).every(c => c.runner === "codex")).toBe(true);
      expect(posted.text).toBe("Verified project answer");
    }
  } finally {
    receiver.child.kill("SIGTERM");
    await receiver.child.exited;
    rmSync(folder, { recursive: true, force: true });
  }
}, 20000);

const exportQuestion = "1. 무료 미리보기  2. 12크레딧으로 내보내기\n비용 없이 확인할 수 있는 1번을 추천합니다. 어느 쪽으로 진행할까요?";
const approvalRequest = JSON.stringify({ kind: "ask", question: exportQuestion });

test.each([
  { label: "approval question", output: approvalRequest },
  { label: "fenced question", output: ["```json", approvalRequest, "```"].join("\n") },
  { label: "plain text", output: "The file is ready." },
])("a passing file check cannot approve a worker's $label", async ({ output }) => {
  const { folder, bin, success, connect, configFile } = sessionFixture();
  const config = JSON.parse(readFileSync(configFile, "utf8"));
  config.taskVerification = { enabled: true };
  writeFileSync(configFile, JSON.stringify(config));
  writeFileSync(join(folder, "quote.txt"), "12 credits");
  writeFileSync(join(bin, "codex"), `#!${process.execPath}
if (process.argv.includes("mcp")) { console.log("[]"); process.exit(0); }
await Bun.stdin.text();
const text = ${JSON.stringify(output)};
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } }));
console.log(JSON.stringify({ type: "turn.completed" }));
`, { mode: 0o700 });
  const receiver = connect(undefined, 1);
  const next = () => success(["slack", "next", "--session", "lead"]);
  try {
    await receiver.ready();
    const prompt = await next();
    expect(prompt).toContain(await Bun.file(join(import.meta.dir, "../docs/AGENT-PRINCIPLES.md")).text());
    expect(prompt).not.toContain("grants no approval");
    const first = readTurn(prompt);
    const id = (await success(["slack", "delegate", first.receipt, "--stdin"], JSON.stringify({
      goal: "Prepare an export", checks: [{ path: "quote.txt", contains: "12 credits" }],
    }))).trim();
    const reviewPrompt = await next();
    expect(reviewPrompt).toContain("grants no approval");
    const escalation = readTurn(reviewPrompt);
    const status = JSON.parse(await success(["slack", "task", "status", id]));
    expect(status.phase).toBe("escalated");
    expect(status.attempt).toBe(1);
    expect(escalation.receipt).not.toBe(first.receipt);
    if (output === approvalRequest) expect(escalation.message).toContain(exportQuestion);
    expect(receiver.posts).toEqual([]);
    await success(["slack", "reply", escalation.receipt, exportQuestion]);
    await receiver.complete();
    expect(receiver.posts).toEqual([{ channel: first.channel, thread: first.thread, text: exportQuestion }]);
  } finally {
    receiver.child.kill("SIGTERM");
    await receiver.child.exited;
    rmSync(folder, { recursive: true, force: true });
  }
}, 16000);

test("invalid verifier verdict retries verification alone and returns the issue to the lead", async () => {
  const { folder, bin, success, connect, configFile } = sessionFixture();
  const config = JSON.parse(readFileSync(configFile, "utf8"));
  config.taskVerification = { enabled: true, verifierModel: "malformed-verifier" };
  writeFileSync(configFile, JSON.stringify(config));
  writeFileSync(join(bin, "codex"), "#!" + process.execPath + "\n" +
    readFileSync(join(import.meta.dir, "fixtures/verification-codex.ts"), "utf8"), { mode: 0o700 });
  writeFileSync(join(folder, "continue"), "");
  const receiver = connect(undefined, 1);
  try {
    await receiver.ready();
    const next = () => success(["slack", "next", "--session", "lead"]);
    const first = readTurn(await next());
    await success(["slack", "delegate", first.receipt, "--stdin"], JSON.stringify({ goal: "Check", criteria: ["matched"] }));
    const escalation = readTurn(await next());
    expect(escalation.receipt).not.toBe(first.receipt);
    expect(escalation.message).toContain("유효한 판정");
    expect(receiver.posts).toEqual([]);
    await receiver.waitFor(() =>
      receiver.statusPosts.length === 1 &&
      receiver.statusUpdates.some(update => update.text.startsWith("보류/이관")),
    );
    const calls = readFileSync(join(folder, "calls"), "utf8").trim().split("\n").map(line => JSON.parse(line).reviewer);
    expect(calls).toEqual([false, true, true]);
    await success(["slack", "reply", escalation.receipt, "Resolved by lead"]);
    await receiver.complete();
    await receiver.waitFor(() => receiver.statusUpdates.some(update => update.text.startsWith("완료")));
    expect(receiver.statusPosts).toHaveLength(1);
    expect(receiver.statusUpdates.filter(update => update.ts === receiver.statusPosts[0]!.ts).at(-1)?.text.startsWith("완료")).toBe(true);
    expect(receiver.posts).toEqual([{ channel: first.channel, thread: first.thread, text: "Resolved by lead" }]);
  } finally {
    receiver.child.kill("SIGTERM");
    await receiver.child.exited;
    rmSync(folder, { recursive: true, force: true });
  }
}, 16000);

test("an attached pane receives only the local read command and cannot reopen a completed Slack turn", async () => {
  const text = "<@UBOT> triage PANE_PRIVATE_6231\nReview the notes first.";
  const { folder, bin, run, success, connect } = sessionFixture(text);
  const herdr = Bun.serve({ unix: join(folder, "herdr.sock"), fetch: () => new Response() });
  const delivered = Promise.withResolvers<void>();
  const watcher = watch(folder, (_event, file) => {
    if (file === "delivered") delivered.resolve();
  });
  let receiver: ReturnType<typeof connect> | undefined;
  try {
    installFixtureHerdr(bin);
    receiver = connect(["--pane", "w2:p7"], 1);
    await receiver.ready();
    await Promise.race([delivered.promise, receiver.child.exited.then(code => { throw new Error("No pane notice: " + code); })]);
    const { text: notice } = z.object({ text: z.string() }).parse(JSON.parse(readFileSync(join(folder, "delivered"), "utf8")));
    expect(notice).not.toContain("PANE_PRIVATE_6231");
    expect(notice).not.toContain("xoxb-test");
    const command = notice.match(/(\/usr\/bin\/env .+? slack read ([\w-]+))\b/u);
    if (!command?.[1] || !command[2]) throw new Error("Pane did not receive a runnable read command");
    const reader = Bun.spawn(["/bin/sh", "-c", command[1]], {
      cwd: folder, env: { HOME: folder, PATH: bin }, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 4000,
    });
    const [code, out, err] = await Promise.all([reader.exited, new Response(reader.stdout).text(), new Response(reader.stderr).text()]);
    expect(code, err).toBe(0);
    const turn = readTurn(out);
    expect(turn).toEqual({ receipt: command[2], channel: "CPROJECT", thread: "1810000000.000001", message: text });
    await success(["slack", "reply", turn.receipt, "--stdin"], "Reviewed the notes.");
    await receiver.complete();
    expect(receiver.posts).toEqual([{ channel: "CPROJECT", thread: turn.thread, text: "Reviewed the notes." }]);
    const stale = await run(["slack", "read", turn.receipt]);
    expect(stale.code).toBe(1);
    expect(stale.out).toBe("");
  } finally {
    watcher.close();
    if (receiver?.child.exitCode === null) receiver.child.kill("SIGTERM");
    await receiver?.child.exited;
    await herdr.stop(true);
    rmSync(folder, { recursive: true, force: true });
  }
}, 16000);
