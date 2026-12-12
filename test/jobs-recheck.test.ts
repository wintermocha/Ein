import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import { HerdrRunner } from "../src/herdr/runners";
import { createRunTurn } from "../src/orchestrator/agent-turn";
import { Dispatcher } from "../src/orchestrator/dispatch";
import { SessionRouting } from "../src/orchestrator/session-routing";
import { ReceiverState } from "../src/state";
import { startPeerTLS } from "./fixtures/sdk-peer";

const config = { team: "TTEST", appId: "AEIN", botUser: "UBOT", ownerUser: "UOWNER", watchChannels: ["CROOM"],
  stateFile: "state.sqlite" };
const thread = "1700000000.000001";
const posted = "1700000001.000001";
let dir: string;
let state: ReceiverState;
let peer: ReturnType<typeof startPeerTLS> | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ein-jobs-recheck-"));
  writeFileSync(join(dir, "config.json"), JSON.stringify(config));
  state = new ReceiverState(join(dir, config.stateFile), config.team, config.botUser, "orchestrate");
});
afterEach(async () => {
  await peer?.stop();
  peer = undefined;
  state.close();
  rmSync(dir, { recursive: true, force: true });
});

function jobs(verb: string, id: number, ...confirmation: string[]) {
  return jobsCli(verb, String(id), ...confirmation);
}

async function jobsCli(...args: string[]) {
  const preload = peer ? "sdk-slack-redirect" : "orchestrate-slack";
  const child = Bun.spawn([process.execPath, "--no-env-file", "--preload", `./test/fixtures/${preload}.ts`,
    "src/cli.ts", "jobs", ...args], {
    env: { HOME: dir, PATH: dir, EIN_CONFIG: join(dir, "config.json"), EIN_BOT_TOKEN: "xoxb-fixture",
      ...(peer ? { EIN_TEST_SLACK_API: peer.apiUrl, NODE_EXTRA_CA_CERTS: peer.caFile } :
        { FIXTURE_PHASE: "choice-recheck", FIXTURE_ROOT: dir }) },
    stdout: "pipe", stderr: "pipe", timeout: 5000,
  });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, output: out + err };
}

function enqueue(id: number, threadTs: string | null = thread) {
  const channel = threadTs ? "CROOM" : "DROOM";
  state.jobs.enqueue({ key: "inbound-" + id, conversation: JSON.stringify([config.team, channel, threadTs]),
    channel, threadTs, ts: "1700000000." + String(id).padStart(6, "0"), source: threadTs ? "mention" : "dm",
    user: config.ownerUser, text: "private request" });
}

function holdOutgoing() {
  const item = state.jobs.claimDelivery(Date.now());
  if (!item) throw new Error("Expected a queued delivery");
  // A previous scan may have passed the page containing the receipt before the read permission was restored.
  state.jobs.settleDelivery(item.id, { kind: "uncertain", at: 0, cursor: "old-page" });
  const checking = state.jobs.claimDelivery(Date.now());
  if (checking?.id !== item.id) throw new Error("Expected an interrupted delivery awaiting reconciliation");
  state.jobs.settleDelivery(item.id, { kind: "held", reason: "missing_scope" });
  return {
    id: item.id,
    message: { ts: posted, user: config.botUser, thread_ts: item.threadTs ?? posted,
      metadata: { event_type: "ein_delivery", event_payload: {
        delivery_id: createHash("sha256").update("ein-delivery-v1\0" + item.id).digest("hex"),
      } } },
  };
}

test.each(["drop", "resend"])("jobs %s resolves only the specified ambiguous attempt once", async verb => {
  enqueue(1);
  const ref = state.jobs.reserveSession({ id: "session", cwd: dir, runner: verb === "resend" ? "omo" : "codex", paneId: "p1" });
  state.jobs.advance(1, 0, { stage: "running/main", sessionId: ref.id });
  state.jobs.hold(1, 1, "DELIVERY-AMBIGUOUS");
  expect((await jobs(verb, 1, "2", "--pane-cleared")).code).toBe(1);
  expect((await jobs(verb, 1, "1")).code).toBe(1);
  if (verb === "resend") {
    expect((await jobs(verb, 1, "1", "--pane-cleared")).code).toBe(1);
    state.jobs.updateSession({ ...ref, nativeId: crypto.randomUUID() });
  }
  expect(state.jobs.get(1)?.status).toBe("held");
  expect((await jobs(verb, 1, "1", "--pane-cleared")).code).toBe(0);
  expect(state.jobs.get(1)).toMatchObject(verb === "drop" ? { status: "done", attempt: 1 } :
    { status: "active", stage: "running/main", attempt: 2, sessionId: ref.id });
  expect((await jobs(verb, 1, "1", "--pane-cleared")).code).toBe(1);
});

test.each(["codex", "claude"] as const)("jobs resend leaves the original %s attempt held even with a recorded ID", async runner => {
  enqueue(1);
  const ref = state.jobs.reserveSession({ id: "session", cwd: dir, runner, paneId: "p1", nativeId: crypto.randomUUID() });
  state.jobs.advance(1, 0, { stage: "running/main", sessionId: ref.id });
  state.jobs.hold(1, 1, "DELIVERY-AMBIGUOUS");
  expect((await jobs("resend", 1, "1", "--pane-cleared")).code).toBe(1);
  expect(state.jobs.get(1)).toMatchObject({ status: "held", reason: "DELIVERY-AMBIGUOUS", attempt: 1 });
});

const missingCodex = "Missing executable on PATH: codex. Install it before resuming this session.";
const readyIds = () => state.jobs.ready().map(job => job.id);

test.each(["drop", "rerun"])("jobs %s releases a non-ambiguous hold once and lets later requests run in order", async verb => {
  enqueue(1);
  enqueue(2);
  const ref = state.jobs.reserveSession({ id: "session", cwd: dir, runner: "codex", paneId: "p1" });
  state.jobs.advance(1, 0, { stage: "running/main", sessionId: ref.id });
  state.jobs.hold(1, 1, missingCodex);
  expect(readyIds()).toEqual([]);
  // The DELIVERY-AMBIGUOUS confirmation cannot release other holds.
  expect((await jobs("drop", 1, "1", "--pane-cleared")).code).toBe(1);
  expect((await jobs(verb, 1, "2", "--checked")).code).toBe(1);
  expect((await jobs(verb, 1, "1")).code).toBe(1);
  expect(state.jobs.get(1)).toMatchObject({ status: "held", reason: missingCodex, attempt: 1 });
  expect((await jobs(verb, 1, "1", "--checked")).code).toBe(0);
  if (verb === "drop") {
    expect(state.jobs.get(1)).toMatchObject({ status: "done", attempt: 1, reason: null });
  } else {
    expect(state.jobs.get(1)).toMatchObject({ status: "active", stage: "running/main", attempt: 2, reason: null, sessionId: ref.id });
    expect(readyIds()).toEqual([1]);
    state.jobs.answer(1, 2, "private reply");
  }
  expect(readyIds()).toEqual([2]);
  expect((await jobs(verb, 1, "1", "--checked")).code).toBe(1);
});

test("jobs rerun returns a hold raised before the first claim to the queue as a new attempt", async () => {
  enqueue(1);
  state.jobs.hold(1, 0, "The selected project is not registered.");
  const shown = await jobs("show", 1);
  expect(shown.output).toContain("입력하기 전에 보류");
  expect(shown.output).toContain("jobs rerun 1 0 --checked");
  expect((await jobs("rerun", 1, "0", "--checked")).code).toBe(0);
  expect(state.jobs.get(1)).toMatchObject({ status: "queued", stage: "new", attempt: 1, reason: null });
  expect(readyIds()).toEqual([1]);
});

test("jobs --checked never releases a DELIVERY-AMBIGUOUS hold", async () => {
  enqueue(1);
  const ref = state.jobs.reserveSession({ id: "session", cwd: dir, runner: "omo", paneId: "p1", nativeId: crypto.randomUUID() });
  state.jobs.advance(1, 0, { stage: "running/main", sessionId: ref.id });
  state.jobs.hold(1, 1, "DELIVERY-AMBIGUOUS");
  for (const verb of ["drop", "rerun"]) expect((await jobs(verb, 1, "1", "--checked")).code).toBe(1);
  expect((await jobs("rerun", 1, "1", "--pane-cleared")).code).toBe(1);
  expect(state.jobs.get(1)).toMatchObject({ status: "held", reason: "DELIVERY-AMBIGUOUS", attempt: 1 });
});

test.each([
  [missingCodex, "입력하기 전에 보류"],
  ["Agent returned an invalid decision.", "입력됐을 수 있습니다"],
])("jobs show tells which release is safe for %s", async (reason, guidance) => {
  enqueue(1);
  const ref = state.jobs.reserveSession({ id: "session", cwd: dir, runner: "codex", paneId: "p1" });
  state.jobs.advance(1, 0, { stage: "running/main", sessionId: ref.id });
  state.jobs.hold(1, 1, reason);
  const { code, output } = await jobs("show", 1);
  expect(code).toBe(0);
  expect(output).toContain(guidance);
  expect(output).toContain("jobs drop 1 1 --checked");
  expect(output).toContain("jobs rerun 1 1 --checked");
  expect(output).not.toContain("--pane-cleared");
});

test("jobs resend stays held and logs why when the dispatcher cannot find the original OMO pane", async () => {
  const loaded = loadConfig(join(dir, "config.json"));
  const unexpectedWrite = join(dir, "unexpected-herdr-write");
  writeFileSync(join(dir, "omo"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  writeFileSync(join(dir, "herdr"), `#!${process.execPath}
import { writeFileSync } from "node:fs";
if (process.argv.slice(4).join(" ") !== "api snapshot") {
  writeFileSync(${JSON.stringify(unexpectedWrite)}, "");
  process.exit(1);
}
console.log(JSON.stringify({ result: { snapshot: { workspaces: [], tabs: [], panes: [], agents: [] } } }));
`, { mode: 0o700 });
  enqueue(1, null);
  const job = state.jobs.get(1);
  if (!job) throw new Error("Missing queued job");
  const routing = new SessionRouting(state.jobs, loaded, "omo", dir);
  const session = routing.reserve(job, { stage: "main", project: null });
  state.jobs.updateSession({ ...session, paneId: "p1", nativeId: crypto.randomUUID() });
  state.jobs.advance(1, 0, { stage: "running/main", sessionId: session.id });
  state.jobs.hold(1, 1, "DELIVERY-AMBIGUOUS");
  const issues: string[] = [];
  const runner = new HerdrRunner({ stateDir: join(dir, "sessions"), env: { HOME: dir, PATH: dir } });
  const dispatcher = new Dispatcher({ queue: state.jobs, config: loaded, runner: "omo", neutralDirectory: dir,
    runTurn: createRunTurn(runner, join(dir, "turns")), onIssue: reason => issues.push(reason) });
  try {
    expect((await jobs("resend", 1, "1", "--pane-cleared")).code).toBe(0);
    await dispatcher.idle();
    expect(state.jobs.get(1)).toMatchObject({ status: "held", attempt: 2, reason: "DELIVERY-AMBIGUOUS" });
    expect(issues).toEqual(["Job 1 is held. DELIVERY-AMBIGUOUS: 원래 pane과 실행 중인 세션을 확인할 수 없습니다."]);
    expect(existsSync(unexpectedWrite)).toBe(false);
  } finally {
    await dispatcher.stop();
  }
});

test("concurrent and repeated rechecks confirm the original reply once and unblock later replies in order", async () => {
  enqueue(1);
  state.jobs.advance(1, 0, { stage: "running/project", project: "ein", sessionId: "agent-original" });
  state.jobs.answer(1, 1, "private original reply");
  const held = holdOutgoing();
  for (const id of [2, 3]) {
    enqueue(id);
    state.jobs.answer(id, 0, "later reply " + id);
  }
  state.jobs.queueDelivery("in-flight", "another conversation", "DOTHER", null, "unrelated reply");
  expect(state.jobs.claimDelivery(Date.now())?.id).toBe("in-flight");
  const originalJob = state.jobs.get(1);
  const reading = Promise.withResolvers<void>();
  const concurrentRead = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const confirmed = Promise.withResolvers<void>();
  peer = startPeerTLS({ onHistory: async (method, params) => {
    if (peer?.calls.length === 2) {
      concurrentRead.resolve();
      await confirmed.promise;
      return { ok: false, error: "ratelimited" };
    }
    reading.resolve();
    await release.promise;
    const original = method === "conversations.replies" && params.get("channel") === "CROOM" &&
      params.get("ts") === thread && params.get("include_all_metadata") === "true" && !params.has("cursor");
    return { ok: true, messages: original ? [held.message] : [] };
  } });
  const first = jobs("recheck", 1);
  try {
    await Promise.race([reading.promise, first.then(({ output }) => { throw new Error(output); })]);
    expect(state.jobs.claimDelivery(Date.now())).toBeNull();
    const second = jobs("recheck", 1);
    await Promise.race([concurrentRead.promise, second.then(({ output }) => { throw new Error(output); })]);
    release.resolve();
    expect((await first).code).toBe(0);
    confirmed.resolve();
    const stale = await second;
    expect(stale.code).toBe(0);
    expect(stale.output).toContain("답장 전송 완료");
    expect(stale.output).not.toContain("초 후");
  } finally {
    confirmed.resolve();
    release.resolve();
    await first;
  }
  expect((await jobs("recheck", 1)).code).toBe(0);
  expect((await jobs("show", 1)).output).toContain("답장 전송 완료");
  expect(state.jobs.get(1)).toEqual(originalJob);
  using db = new Database(join(dir, config.stateFile), { readonly: true });
  expect(db.query("SELECT slackTs FROM slack_deliveries WHERE id = ?").get(held.id)).toEqual({ slackTs: posted });
  expect(peer.calls.map(call => `${call.verb} ${call.method}`))
    .toEqual(["GET conversations.replies", "GET conversations.replies"]);
  for (const id of [2, 3]) {
    const next = state.jobs.claimDelivery(Date.now());
    expect(next?.text).toBe("later reply " + id);
    if (next) state.jobs.settleDelivery(next.id, { kind: "sent", ts: `170000000${id}.000001` });
  }
  expect(state.jobs.claimDelivery(Date.now())).toBeNull();
});

test("a DM recheck keeps the hold and its reason when the receipt is in another thread or cannot be verified", async () => {
  enqueue(1, null);
  state.jobs.answer(1, 0, "private original reply");
  const held = holdOutgoing();
  enqueue(2, null);
  state.jobs.answer(2, 0, "later reply");
  peer = startPeerTLS({ onHistory: () => ({ ok: true, messages: [
    { ...held.message, thread_ts: thread },
    { ...held.message, user: "UOTHER" },
    { ...held.message, metadata: undefined, text: "private original reply" },
  ] }) });

  const result = await jobs("recheck", 1);
  expect(result.output).toContain("delivery_unconfirmed");
  expect(result.output).not.toContain("private original reply");
  expect((await jobs("show", 1)).output).toContain("Slack 답장 전송 보류");
  expect(peer.calls.map(({ verb, method, params }) => [verb, method, params.get("channel"), params.get("ts")]))
    .toEqual([["GET", "conversations.history", "DROOM", null]]);
  expect(state.jobs.claimDelivery(Date.now())).toBeNull();
});

test("agent holds, explicitly rejected questions and another receiver's held reply are never reconciled", async () => {
  enqueue(1);
  state.jobs.hold(1, 0, "Session disappeared");
  enqueue(2);
  state.jobs.ask(2, 0, "private question", { mode: "yesno" });
  const question = state.jobs.claimDelivery(Date.now())!;
  state.jobs.settleDelivery(question.id, { kind: "held", reason: "channel_not_found", rejected: true });
  enqueue(3, null);
  state.jobs.answer(3, 0, "private original reply");
  holdOutgoing();
  peer = startPeerTLS();
  const before = [state.jobs.get(1), state.jobs.get(2), state.jobs.get(3)];

  await jobs("recheck", 1);
  await jobs("recheck", 2);
  expect((await jobs("show", 1)).output).toContain("에이전트 실행 보류");
  expect((await jobs("show", 2)).output).toContain("Slack 질문 전송 보류");
  writeFileSync(join(dir, "config.json"), JSON.stringify({ ...config, botUser: "UOTHER" }));
  const other = await jobs("recheck", 3);
  expect(other.code).toBe(1);
  expect(other.output).toContain("다른 Slack 워크스페이스 또는 봇");
  expect(peer.calls).toEqual([]);
  expect([state.jobs.get(1), state.jobs.get(2), state.jobs.get(3)]).toEqual(before);
});

test("a rejected DM reply shows its reason, stops blocking, and is resent under its ID after the cause is fixed", async () => {
  enqueue(1, null);
  state.jobs.answer(1, 0, "private original reply");
  const rejected = state.jobs.claimDelivery(Date.now());
  if (!rejected) throw new Error("Expected a queued reply");
  state.jobs.settleDelivery(rejected.id, { kind: "held", reason: "not_in_channel", rejected: true });
  enqueue(2, null);
  state.jobs.answer(2, 0, "later reply");

  const shown = (await jobs("show", 1)).output;
  expect(shown).toContain("Slack 답장 게시 거부");
  expect(shown).toContain("not_in_channel");
  expect(shown).toContain("jobs resend-reply 1");
  expect(shown).not.toContain("jobs recheck 1");
  expect(shown).not.toContain("private original reply");
  // The rejected reply never reached Slack, so the conversation moves on without it.
  const later = state.jobs.claimDelivery(Date.now());
  expect(later?.text).toBe("later reply");
  if (later) state.jobs.settleDelivery(later.id, { kind: "sent", ts: "1700000002.000001" });

  // After the bot is invited back, the operator resends the same delivery exactly once.
  expect((await jobs("recheck", 1)).output).toContain("재확인할 전송 보류 기록이 없습니다.");
  expect((await jobs("resend-reply", 1)).code).toBe(0);
  expect((await jobs("resend-reply", 1)).code).toBe(1);
  expect(state.jobs.claimDelivery(Date.now())).toMatchObject({ id: rejected.id, mode: "send", text: "private original reply" });
  state.jobs.settleDelivery(rejected.id, { kind: "sent", ts: "1700000003.000001" });
  expect((await jobs("show", 1)).output).toContain("답장 전송 완료");
  expect((await jobs("drop-reply", 1)).code).toBe(1);
});

// Three unnumbered deliveries in separate destinations: refused, awaiting a posting check, and held without a refusal.
function queueUnnumbered() {
  const ids = ["bookmark:b1:refused", "bookmark:b2:uncertain", "bookmark:b3:plain-held"];
  ids.forEach((id, index) => state.jobs.queueDelivery(id, "bookmark:" + index, "C" + index, null, "private bookmark text " + index));
  for (const settlement of [{ kind: "held", reason: "not_in_channel", rejected: true },
    { kind: "uncertain", at: Date.now() + 3_600_000 }, { kind: "held", reason: "missing_scope" }] as const) {
    const item = state.jobs.claimDelivery(Date.now());
    if (!item) throw new Error("Expected a queued delivery");
    state.jobs.settleDelivery(item.id, settlement);
  }
  return ids as [string, string, string];
}

test("a rejected delivery without a job number is listed and resent by delivery ID once the cause is fixed", async () => {
  const [refused, uncertain, plain] = queueUnnumbered();
  const listed = await jobsCli("deliveries");
  expect(listed.code).toBe(0);
  expect(listed.output).toContain(refused);
  expect(listed.output).toContain("not_in_channel");
  expect(listed.output).not.toContain(uncertain);
  expect(listed.output).not.toContain(plain);
  expect(listed.output).not.toContain("private bookmark text");
  expect((await jobsCli()).output).toContain("jobs deliveries");

  for (const target of [uncertain, plain, "bookmark:missing"]) {
    for (const verb of ["resend-reply", "drop-reply"]) {
      const result = await jobsCli(verb, "--delivery", target);
      expect(result.code).toBe(1);
      expect(result.output).toContain("게시를 거부한 전송 중 ID가 일치하는 것이 없습니다");
    }
  }
  // The confirmation option belongs to the job-number form only.
  expect((await jobsCli("resend-reply", "--delivery", plain, "--not-posted")).code).toBe(1);
  {
    using db = new Database(join(dir, config.stateFile), { readonly: true });
    expect(db.query("SELECT id, status, terminal FROM slack_deliveries WHERE id IN (?, ?) ORDER BY seq").all(uncertain, plain))
      .toEqual([{ id: uncertain, status: "uncertain", terminal: 0 }, { id: plain, status: "held", terminal: 0 }]);
  }

  expect((await jobsCli("resend-reply", "--delivery", refused)).code).toBe(0);
  expect((await jobsCli("resend-reply", "--delivery", refused)).code).toBe(1);
  expect(state.jobs.claimDelivery(Date.now())).toMatchObject({ id: refused, mode: "send", text: "private bookmark text 0" });
  state.jobs.settleDelivery(refused, { kind: "sent", ts: "1700000003.000001" });
  expect((await jobsCli("deliveries")).output).toContain("게시를 거부한 전송이 없습니다");
});

test("drop-reply --delivery retires only a rejected unnumbered delivery", async () => {
  const [refused, uncertain] = queueUnnumbered();
  expect((await jobsCli("drop-reply", "--delivery", uncertain)).code).toBe(1);
  expect((await jobsCli("drop-reply", "--delivery", refused)).code).toBe(0);
  expect((await jobsCli("drop-reply", "--delivery", refused)).code).toBe(1);
  expect((await jobsCli("resend-reply", "--delivery", refused)).code).toBe(1);
  expect((await jobsCli("deliveries")).output).not.toContain(refused);
  using db = new Database(join(dir, config.stateFile), { readonly: true });
  expect(db.query("SELECT status, text, terminal FROM slack_deliveries WHERE id = ?").get(refused))
    .toEqual({ status: "held", text: null, terminal: 1 });
  expect(db.query("SELECT status, terminal FROM slack_deliveries WHERE id = ?").get(uncertain))
    .toEqual({ status: "uncertain", terminal: 0 });
});

test("jobs drop-reply retires only a rejected reply and keeps its reason visible", async () => {
  enqueue(1);
  state.jobs.answer(1, 0, "private reply");
  holdOutgoing();
  expect((await jobs("drop-reply", 1)).code).toBe(1);
  expect((await jobs("resend-reply", 1)).code).toBe(1);
  expect(state.jobs.claimDelivery(Date.now())).toBeNull();

  enqueue(2, null);
  state.jobs.answer(2, 0, "archived reply");
  const rejected = state.jobs.claimDelivery(Date.now());
  if (!rejected) throw new Error("Expected a queued reply");
  state.jobs.settleDelivery(rejected.id, { kind: "held", reason: "is_archived", rejected: true });
  expect((await jobs("drop-reply", 2)).code).toBe(0);
  const shown = (await jobs("show", 2)).output;
  expect(shown).toContain("is_archived");
  expect(shown).not.toContain("resend-reply");
  expect((await jobs("resend-reply", 2)).code).toBe(1);
  using db = new Database(join(dir, config.stateFile), { readonly: true });
  expect(db.query("SELECT status, text, terminal FROM slack_deliveries WHERE id = ?").get(rejected.id))
    .toEqual({ status: "held", text: null, terminal: 1 });
});

test("a held reply without a refusal record is released only after the operator confirms it was not posted", async () => {
  // A reply held before refusals were recorded, or after an inconclusive history read, keeps rejected = 0.
  enqueue(1);
  state.jobs.answer(1, 0, "private legacy reply");
  const held = holdOutgoing();
  enqueue(2);
  state.jobs.answer(2, 0, "later reply");
  expect(state.jobs.claimDelivery(Date.now())).toBeNull();

  const shown = (await jobs("show", 1)).output;
  expect(shown).toContain("jobs resend-reply 1 --not-posted");
  expect(shown).toContain("jobs drop-reply 1 --not-posted");
  expect((await jobs("resend-reply", 1)).code).toBe(1);
  expect((await jobs("resend-reply", 1, "--posted")).code).toBe(1);
  expect(state.jobs.claimDelivery(Date.now())).toBeNull();

  expect((await jobs("resend-reply", 1, "--not-posted")).code).toBe(0);
  expect((await jobs("resend-reply", 1, "--not-posted")).code).toBe(1);
  expect(state.jobs.claimDelivery(Date.now())).toMatchObject({ id: held.id, mode: "send", text: "private legacy reply" });
});

test("reply commands never settle a held job question, which only its job flow may retire", async () => {
  enqueue(1);
  state.jobs.ask(1, 0, "private question", { mode: "yesno" });
  const held = holdOutgoing();
  const shown = (await jobs("show", 1)).output;
  expect(shown).toContain("Slack 질문 전송 보류");
  expect(shown).not.toContain("--not-posted");
  for (const verb of ["drop-reply", "resend-reply"]) {
    const result = await jobs(verb, 1, "--not-posted");
    expect(result.code).toBe(1);
    expect(result.output).toContain("질문이라 이 명령으로 처리하지 않습니다");
  }
  expect(state.jobs.get(1)?.status).toBe("waiting");
  using db = new Database(join(dir, config.stateFile), { readonly: true });
  expect(db.query("SELECT status, terminal FROM slack_deliveries WHERE id = ?").get(held.id))
    .toEqual({ status: "held", terminal: 0 });
});

test("--not-posted never releases a reply whose posting is still being checked", async () => {
  enqueue(1);
  state.jobs.answer(1, 0, "private reply");
  const item = state.jobs.claimDelivery(Date.now());
  if (!item) throw new Error("Expected a queued reply");
  state.jobs.settleDelivery(item.id, { kind: "uncertain", at: 0, cursor: "old-page" });
  expect((await jobs("drop-reply", 1, "--not-posted")).code).toBe(1);
  expect((await jobs("resend-reply", 1, "--not-posted")).code).toBe(1);
  using db = new Database(join(dir, config.stateFile), { readonly: true });
  expect(db.query("SELECT status, terminal FROM slack_deliveries WHERE id = ?").get(item.id))
    .toEqual({ status: "uncertain", terminal: 0 });
});

test("a throttled recheck waits for the persisted read limit, then resumes on the interrupted page", async () => {
  enqueue(1);
  state.jobs.answer(1, 0, "private reply");
  const held = holdOutgoing();
  let throttled = true;
  peer = startPeerTLS({ onHistory: (_, params) => {
    if (!params.has("cursor")) return { ok: true, messages: [], response_metadata: { next_cursor: "page-two" } };
    if (throttled) return { ok: false, error: "ratelimited" };
    return { ok: true, messages: [held.message] };
  } });

  await jobs("recheck", 1);
  expect((await jobs("show", 1)).output).toContain("Slack 답장 전송 보류");
  throttled = false;
  await jobs("recheck", 1);
  expect(peer.calls.map(call => call.params.get("cursor"))).toEqual([null, "page-two"]);

  // Advance the persisted deadlines across CLI processes without sleeping for Slack's backoff.
  using db = new Database(join(dir, config.stateFile));
  expect(db.query("SELECT method FROM slack_delivery_limits WHERE untilMs > ?").all(Date.now()))
    .toEqual([{ method: "replies" }]);
  db.query("UPDATE slack_delivery_limits SET untilMs = 0 WHERE method = 'replies'").run();
  db.query("UPDATE slack_deliveries SET dueAt = 0 WHERE id = ?").run(held.id);
  expect((await jobs("recheck", 1)).code).toBe(0);
  expect(peer.calls.map(call => [call.verb, call.params.get("cursor")]))
    .toEqual([["GET", null], ["GET", "page-two"], ["GET", "page-two"]]);
  expect((await jobs("show", 1)).output).toContain("답장 전송 완료");
});

for (const format of ["legacy", "choices"] as const) {
  test(`confirming a ${format} question preserves other POST claims and routes already queued replies to the original DM`, async () => {
    enqueue(1, null);
    state.jobs.ask(1, 0, "pick", format === "choices" ? { mode: "yesno" } : undefined);
    const held = holdOutgoing();
    const reply = { key: "thread-reply", conversation: "new DM thread", channel: "DROOM", threadTs: posted,
      source: "dm-thread", ts: "1700000002.000001", text: "confirmed", user: config.ownerUser };
    state.jobs.enqueue(reply);
    state.jobs.enqueue({ ...reply, key: "unrelated", conversation: "old DM thread", threadTs: thread, text: "independent" });
    expect(state.jobs.ready()).toEqual([]);
    state.jobs.queueDelivery("in-flight", "another", "DOTHER", null, "busy");
    expect(state.jobs.claimDelivery(Date.now())?.id).toBe("in-flight");
    using db = new Database(join(dir, config.stateFile));
    if (format === "legacy") {
      db.exec(`DROP TABLE slack_choice_seed_reactions; DROP TABLE slack_choice_confirmations;
        DROP TABLE slack_choice_early_reactions; DROP TABLE slack_choice_prompts;
        ALTER TABLE slack_deliveries DROP COLUMN terminal`);
    }
    writeFileSync(join(dir, "question-receipt.json"), JSON.stringify(held.message));
    expect((await jobs("show", 1)).output).toContain("Slack 질문 전송 보류");
    expect((await jobs("recheck", 1)).code).toBe(0);
    expect(db.query("SELECT status FROM slack_deliveries WHERE id = 'in-flight'").get()).toEqual({ status: "sending" });
    expect(state.jobs.get(1)?.status).toBe("waiting");
    if (format === "choices") {
      expect(db.query("SELECT status, needsCatchup, needsReconcile FROM slack_choice_prompts").get())
        .toEqual({ status: "pending", needsCatchup: 1, needsReconcile: 1 });
      expect(state.jobs.ready()).toEqual([]);
      state.jobs.catchUpOwnedChoices();
    }
    expect(state.jobs.ready().map(job => [job.key, job.attempt])).toEqual([["inbound-1", 1], ["unrelated", 0]]);
    expect(state.jobs.get(2)).toMatchObject({ status: "done", attempt: 0 });
    expect(JSON.parse(state.jobs.get(1)!.clarification!)).toEqual([{ question: "pick", answer: "confirmed", ts: reply.ts }]);
  });
}
