import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReceiverState } from "../src/state";
import { startPeerTLS } from "./fixtures/sdk-peer";

const config = { team: "TTEST", appId: "AEIN", botUser: "UBOT", ownerUser: "UOWNER", watchChannels: [],
  blockedUsers: [], otherUserReplyRate: {}, stateFile: "state.sqlite" };
const posted = "1700000001.000001";
let dir: string;
let state: ReceiverState;
let peer: ReturnType<typeof startPeerTLS>;
const open = () => new ReceiverState(join(dir, config.stateFile), config.team, config.botUser, "orchestrate");
let history: () => Promise<unknown[]>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ein-held-"));
  writeFileSync(join(dir, "config.json"), JSON.stringify(config));
  state = open();
  history = async () => [];
  peer = startPeerTLS({ onHistory: async () => ({ ok: true, messages: await history() }) });
});
afterEach(async () => {
  state.close();
  await peer.stop();
  rmSync(dir, { recursive: true, force: true });
});

async function jobs(...args: string[]) {
  const child = Bun.spawn([process.execPath, "--no-env-file", "--preload", "./test/fixtures/sdk-slack-redirect.ts",
    "src/cli.ts", "jobs", ...args], {
    env: { HOME: dir, PATH: dir, EIN_CONFIG: join(dir, "config.json"), EIN_BOT_TOKEN: "xoxb-fixture",
      EIN_TEST_SLACK_API: peer.apiUrl, NODE_EXTRA_CA_CERTS: peer.caFile },
    stdout: "pipe", stderr: "pipe", timeout: 5000,
  });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, output: out + err };
}

function unconfirmed() {
  const queue = state.jobs;
  const item = queue.claimDelivery(Date.now());
  if (!item) throw new Error("Expected an outgoing message");
  queue.settleDelivery(item.id, { kind: "uncertain", at: 0 });
  expect(queue.claimDelivery(Date.now())).toMatchObject({ id: item.id, mode: "reconcile" });
  queue.settleDelivery(item.id, { kind: "held", reason: "delivery_unconfirmed" });
  return { user: config.botUser, ts: posted, metadata: { event_type: "ein_delivery",
    event_payload: { delivery_id: createHash("sha256").update("ein-delivery-v1\0" + item.id).digest("hex") } } };
}

function ask() {
  state.consume({ type: "message", channel: "DROOM", user: "UOWNER", ts: "1700000000.000001", text: "first" }, config);
  state.jobs.advance(1, 0, { stage: "running/conversation", sessionId: "s" });
  state.jobs.ask(1, 1, "private question", { mode: "yesno" });
}

test("an operator can close an unconfirmed question and release both queued DMs without approving anything", async () => {
  ask();
  unconfirmed();
  state.consume({ type: "message", channel: "DROOM", user: "UOWNER", ts: "1700000003.000001", text: "next" }, config);
  state.consume({ type: "message", channel: "DROOM", user: "UOWNER", ts: "1700000004.000001",
    thread_ts: "1699999999.000001", text: "independent" }, config);
  expect((await jobs("recheck", "1")).output).toContain("drop-question 1 1 --checked");
  expect((await jobs("drop-question", "1", "1")).code).toBe(1);
  expect((await jobs("drop-question", "1", "2", "--checked")).code).toBe(1);
  expect(state.jobs.ready()).toEqual([]);
  expect((await jobs("drop-question", "1", "1", "--checked")).code).toBe(0);
  expect((await jobs("drop-question", "1", "1", "--checked")).code).toBe(1);
  expect(state.jobs.get(1)).toMatchObject({ status: "done", question: null, clarification: null });
  expect(state.jobs.ready().map(job => job.id)).toEqual([2, 3]);
  using db = new Database(join(dir, config.stateFile), { readonly: true });
  expect(db.query("SELECT status, terminal, text FROM slack_deliveries").all())
    .toEqual([{ status: "held", terminal: 1, text: null }]);
  expect(db.query("SELECT status FROM slack_choice_prompts").get()).toEqual({ status: "cancelled" });
  expect(peer.calls.map(call => call.verb)).toEqual(["GET"]);
});

test("a receipt that wins before a drop keeps the question answerable", async () => {
  ask();
  const receipt = unconfirmed();
  history = async () => [receipt];
  expect((await jobs("recheck", "1")).code).toBe(0);
  expect((await jobs("drop-question", "1", "1", "--checked")).code).toBe(1);
  state.jobs.catchUpOwnedChoices();
  state.consume({ type: "message", channel: "DROOM", user: "UOWNER", ts: "1700000003.000001", text: "yes" }, config);
  expect(state.jobs.ready().map(job => [job.id, job.attempt])).toEqual([[1, 2]]);
});

test("dropping a refused question retires its contents instead of reporting an ongoing hold", async () => {
  ask();
  const item = state.jobs.claimDelivery(0);
  if (!item) throw new Error("Question not queued");
  state.jobs.settleDelivery(item.id, { kind: "held", reason: "missing_scope", rejected: true });
  expect((await jobs("drop", "1", "1", "--checked")).code).toBe(0);
  const shown = await jobs("show", "1");
  expect(shown.output).toContain("폐기");
  expect(shown.output).not.toContain("전송 보류");
  expect(state.jobs.get(1)).toMatchObject({ status: "done", question: null });
  using db = new Database(join(dir, config.stateFile), { readonly: true });
  expect(db.query("SELECT terminal, text FROM slack_deliveries").get()).toEqual({ terminal: 1, text: null });
});

test("a held attached reply is discoverable after restart and only a matching receipt unlocks delivery", async () => {
  const id = "attached:" + crypto.randomUUID();
  state.jobs.queueDelivery(id, "lead", "DROOM", null, "private payload");
  const receipt = unconfirmed();
  state.jobs.queueDelivery("next", "lead", "DROOM", null, "next");
  state.close();
  state = open();
  expect((await jobs("deliveries")).output).toContain("--unconfirmed");
  const list = await jobs("deliveries", "--unconfirmed");
  expect(list.code).toBe(0);
  expect(list.output).toContain(id);
  expect(list.output).not.toContain("private payload");
  history = async () => [{ ...receipt, user: "UOTHER" }];
  expect((await jobs("recheck", "--delivery", id)).output).toContain("delivery_unconfirmed");
  expect(state.jobs.claimDelivery(Date.now())).toBeNull();
  history = async () => [receipt];
  expect((await jobs("recheck", "--delivery", id)).code).toBe(0);
  expect(state.jobs.claimDelivery(Date.now())?.id).toBe("next");
  expect((await jobs("dismiss", "--delivery", id, "--checked")).code).toBe(1);
  expect(peer.calls.map(call => [call.verb, call.method, call.params.get("channel")]))
    .toEqual([["GET", "conversations.history", "DROOM"], ["GET", "conversations.history", "DROOM"]]);
});

test("a late receipt cannot reopen a dismissed notification or bypass a pending approval", async () => {
  const id = "voice-error:m:CROOM:1700000000.000001";
  state.jobs.queueDelivery(id, "voice:1", "CROOM", posted, "notice");
  const receipt = unconfirmed();
  state.jobs.queueDelivery("task-confirm:other", "lead", "DOTHER", null, "approval");
  unconfirmed();
  state.jobs.queueDelivery("next", "voice:2", "CROOM", posted, "next");
  const reading = Promise.withResolvers<void>();
  const response = Promise.withResolvers<unknown[]>();
  history = () => { reading.resolve(); return response.promise; };
  const scan = jobs("recheck", "--delivery", id);
  try {
    await Promise.race([reading.promise, scan.then(result => { throw new Error(result.output); })]);
    expect((await jobs("dismiss", "--delivery", id)).code).toBe(1);
    expect((await jobs("dismiss", "--delivery", "task-confirm:other", "--checked")).code).toBe(1);
    expect((await jobs("dismiss", "--delivery", id, "--checked")).code).toBe(0);
    expect(state.jobs.claimDelivery(Date.now())?.id).toBe("next");
  } finally {
    response.resolve([receipt]);
    await scan;
  }
  using db = new Database(join(dir, config.stateFile), { readonly: true });
  expect(db.query("SELECT terminal, slackTs, text FROM slack_deliveries WHERE id = ?").get(id))
    .toEqual({ terminal: 1, slackTs: null, text: null });
  expect(db.query("SELECT terminal FROM slack_deliveries WHERE id = 'task-confirm:other'").get()).toEqual({ terminal: 0 });
  expect(peer.calls.map(call => call.verb)).toEqual(["GET"]);
});
