import { afterEach, beforeEach, expect, test } from "bun:test";
import ky from "ky";
import { ReceiverState } from "../src/state";
import { jobClarifications } from "../src/orchestrator/job-queue";
import { taskSpec } from "../src/orchestrator/task-spec";
import type { ChoiceSpec } from "../src/slack/choice-spec";
import { stepChoice } from "../src/slack/choice-worker";
import { processBookmarks } from "../src/slack/bookmark-worker";
import type { Config } from "../src/config";

const channel = "DTEST", ts = "11.000001", owner = "UOWNER";
const config: Config = { team: "TTEST", appId: "A1", botUser: "UBOT", ownerUser: owner, blockedUsers: ["UBLOCK"],
  watchChannels: [], otherUserReplyRate: {}, stateFile: ":memory:", projects: {} };
const multi: ChoiceSpec = { mode: "multi", options: ["수집", "검토", "발송"] };
let state: ReceiverState;
let steps: number;
let now: number;
beforeEach(() => {
  state = new ReceiverState(":memory:", config.team, config.botUser, "orchestrate");
  steps = 0;
  now = Date.now();
});
afterEach(() => state.close());

function ask(spec: ChoiceSpec, reconnectBeforeSent = false) {
  state.consume({ type: "message", channel, ts: "10.000001", user: owner, text: "work" }, config);
  const job = state.jobs.ready()[0]!;
  state.jobs.ask(job.id, job.attempt, "대상?", spec);
  const delivery = state.jobs.claimDelivery(now)!;
  if (reconnectBeforeSent) state.choices!.markReconnect();
  state.jobs.settleDelivery(delivery.id, { kind: "sent", ts });
  state.choices!.catchUpOwnedPrompts();
  return job;
}
function click(reaction: string, user = owner) {
  state.consume({ type: "reaction_added", channel, user, reaction, event_ts: `${20 + steps++}.000001`,
    item_user: config.botUser, item: { type: "message", channel, ts } }, config);
}
function step(handler: (request: Request) => Response | Promise<Response>, issues?: string[]) {
  return stepChoice({ store: state.choices!, botToken: "fixture", signal: AbortSignal.timeout(3_000), now: () => now,
    http: ky.create({ fetch: (input, init) => Promise.resolve(handler(new Request(input, init))) }),
    onIssue: reason => issues?.push(reason) });
}
const member = (name: string, users = [owner], count = users.length) => ({ name, users, count });
function snapshot(...reactions: ReturnType<typeof member>[]) {
  return Response.json({ ok: true, type: "message", channel, message: { ts, reactions } });
}
function confirmations() {
  return state.choices!.db.query<{ kind: string; status: string; attempts: number }, []>(
    "SELECT kind, status, attempts FROM slack_choice_confirmations ORDER BY id").all();
}
function notices() {
  return state.choices!.db.query<{ id: string }, []>("SELECT id FROM slack_deliveries WHERE id LIKE 'choice-notice:%' ORDER BY seq")
    .all().map(row => row.id.split(":").at(-1));
}

test("multi sends ordered current selections once after independent empty and truncated notices", async () => {
  const job = ask(multi);
  click("three");
  click("one", "UOTHER");
  expect(confirmations()).toEqual([]);
  for (let i = 0; i < 2; i++) {
    click("white_check_mark");
    await step(() => snapshot(member("white_check_mark")));
    click("white_check_mark");
    await step(() => snapshot(member("white_check_mark"), member("one"), member("three", ["UBOT"], 2)));
  }
  expect(notices()).toEqual(["empty", "truncated"]);
  expect(state.jobs.get(job.id)).toMatchObject({ status: "waiting", attempt: job.attempt });
  click("white_check_mark");
  let query: string | undefined;
  await step(request => {
    query = request.url;
    return snapshot(member("white_check_mark"), member("three"), member("two", ["UBOT"]), member("one"));
  });
  click("white_check_mark");
  expect(query).toBe(`https://slack.com/api/reactions.get?channel=${channel}&timestamp=${ts}&full=true`);
  const resumed = state.jobs.ready()[0]!;
  expect(resumed).toMatchObject({ id: job.id, attempt: job.attempt + 1, status: "active" });
  expect(jobClarifications(resumed).map(entry => entry.answer)).toEqual(['[이모지 선택] 질문: "대상?"\n- 1. 수집\n- 3. 발송']);
  expect(confirmations().map(row => row.status)).toEqual(["ignored", "failed", "ignored", "failed", "done"]);
  expect(await step(() => { throw new Error("unexpected seed"); })).toBe(false);
});

test("unchecked confirmation after 429 overrides truncated options and keeps attempts intact", async () => {
  const job = ask(multi);
  click("white_check_mark");
  const getCalls: string[] = [];
  const handle = (request: Request) => {
    if (request.method === "POST") return Response.json({ ok: true });
    getCalls.push(request.method);
    return getCalls.length === 1 ? new Response(null, { status: 429, headers: { "Retry-After": "45" } })
      : snapshot(member("one", ["UBOT"], 2), member("white_check_mark", ["UBOT"]));
  };
  await step(handle);
  for (let i = 0; i < 4; i++) await step(handle);
  now += 44_999;
  expect(await step(handle)).toBe(false);
  expect(confirmations()).toEqual([{ kind: "confirm", status: "pending", attempts: 0 }]);
  now++;
  await step(handle);
  expect(getCalls).toHaveLength(2);
  expect(confirmations()).toEqual([{ kind: "confirm", status: "ignored", attempts: 0 }]);
  expect(state.jobs.get(job.id)?.status).toBe("waiting");
  expect(notices()).toEqual([]);
});

test.each(["success", "429", "server", "missing_scope", "message_not_found"])(
  "a text answer wins against an in-flight reaction lookup (%s)", async result => {
    const job = ask(multi);
    click("white_check_mark");
    const issues: string[] = [];
    await step(() => {
      state.consume({ type: "message", channel, user: owner, thread_ts: ts, ts: "50.000001", text: "직접 선택" }, config);
      if (result === "success") return snapshot(member("white_check_mark"), member("one"));
      if (result === "429" || result === "server") return new Response(null, { status: result === "429" ? 429 : 503 });
      return Response.json({ ok: false, error: result });
    }, issues);
    expect(confirmations()).toEqual([{ kind: "confirm", status: "ignored", attempts: 0 }]);
    expect(notices()).toEqual([]);
    expect(issues).toEqual([]);
    expect(state.jobs.ready()).toHaveLength(1);
    const resumed = state.jobs.get(job.id)!;
    expect(resumed.attempt).toBe(job.attempt + 1);
    expect(jobClarifications(resumed).map(answer => answer.answer)).toEqual(["직접 선택"]);
  });

test.each(["single", "yesno"] as const)("reconciles a queued %s at each connection gap until one definite choice remains", async mode => {
  const job = ask(mode === "yesno" ? { mode } : { mode, options: ["예", "아니오"] }, true);
  const [first, second] = mode === "yesno" ? ["o", "x"] : ["one", "two"];
  await step(() => snapshot());
  expect(notices()).toEqual([]);
  for (const reactions of [
    [member(first), member(second, ["UBOT"], 2)], [member(first), member(second)], [member(second)],
  ]) {
    state.choices!.markReconnect();
    await step(() => snapshot(...reactions));
  }
  expect(confirmations().map(row => row.status)).toEqual(["ignored", "failed", "ignored", "done"]);
  expect(notices()).toEqual(["truncated", "ambiguous"]);
  expect(state.jobs.get(job.id)?.attempt).toBe(job.attempt + 1);
  expect(jobClarifications(state.jobs.ready()[0]!)[0]?.answer).toContain(mode === "yesno" ? "X (아니오)" : "2. 아니오");
});

test("multi gap requires a definite check and never sends an empty-choice notice for reconciliation", async () => {
  const job = ask(multi, true);
  await step(() => snapshot(member("white_check_mark", ["UBOT"], 2), member("one")));
  state.choices!.markReconnect();
  await step(() => snapshot(member("white_check_mark")));
  state.choices!.markReconnect();
  await step(() => snapshot(member("two"), member("white_check_mark")));
  expect(confirmations().map(row => row.status)).toEqual(["failed", "ignored", "done"]);
  expect(notices()).toEqual(["truncated"]);
  expect(jobClarifications(state.jobs.get(job.id)!)[0]?.answer).toContain("- 2. 검토");
});

test("seeds in order across transient errors and shares reactions.add cooldown in both directions with progress", async () => {
  ask(multi);
  const progress = state.progress!, key = `job:m:${channel}:10.000001`;
  progress.settleReaction(key, { kind: "rate_limited", retryAfterMs: 4_000 }, now);
  const calls: string[] = [];
  const send = async (request: Request) => {
    const { name } = await request.json() as { name: string };
    calls.push(name);
    if (calls.length === 1) return new Response(null, { status: 503 });
    if (calls.length === 2) return Response.json({ ok: false, error: "ratelimited" }, { headers: { "retry-after": "7" } });
    return Response.json({ ok: false, error: "already_reacted" });
  };
  expect(await step(send)).toBe(false);
  now += 4_000;
  await step(send);
  expect(await step(send)).toBe(false);
  now += 1_000;
  await step(send);
  expect(progress.claimNext("orchestrate", now)?.kind).toBe("post");
  now += 6_999;
  expect(await step(send)).toBe(false);
  now++;
  expect(progress.claimNext("orchestrate", now)?.kind).toBe("react");
  while (await step(send)) { /* drain due seeds */ }
  expect(calls).toEqual(["one", "one", "one", "two", "three", "white_check_mark"]);
});

function answerWithText() {
  state.consume({ type: "message", channel, user: owner, thread_ts: ts, ts: "50.000001", text: "직접 선택" }, config);
}

async function exhaustFirstSeed(beforeLastResponse?: () => void) {
  const calls: string[] = [];
  const unavailable = async (request: Request) => {
    const { name } = await request.json();
    calls.push(name);
    if (calls.length === 5) beforeLastResponse?.();
    return new Response(null, { status: 503 });
  };
  for (let attempt = 0; attempt < 5; attempt++) {
    expect(notices()).toEqual([]);
    expect(await step(unavailable)).toBe(true);
    now += 1_000 * 2 ** attempt;
  }
  expect(await step(unavailable)).toBe(false);
  expect(calls).toEqual(["one", "one", "one", "one", "one"]);
}

test.each(["after", "during"] as const)("orchestration resumes once on text received %s the final seed attempt", async timing => {
  const job = ask({ mode: "multi", options: ["수집", "검토"] });
  await exhaustFirstSeed(timing === "during" ? answerWithText : undefined);
  if (timing === "after") {
    expect(state.choices!.db.query("SELECT emoji, status, attempts FROM slack_choice_seed_reactions ORDER BY seq").all()).toEqual([
      { emoji: "one", status: "failed", attempts: 5 },
      { emoji: "two", status: "failed", attempts: 0 },
      { emoji: "white_check_mark", status: "failed", attempts: 0 },
    ]);
    expect(notices()).toEqual(["seed_failed"]);
    expect(state.jobs.get(job.id)?.status).toBe("waiting");
    answerWithText();
  } else {
    expect(notices()).toEqual([]);
  }
  answerWithText(); // Slack redelivers the same answer.
  const ready = state.jobs.ready();
  expect(ready).toMatchObject([{ id: job.id, attempt: job.attempt + 1 }]);
  expect(ready.flatMap(jobClarifications).map(entry => entry.answer)).toEqual(["직접 선택"]);
});

test("an attached review resumes its original task once on text after exhausting seed retries", async () => {
  state.close();
  state = new ReceiverState(":memory:", config.team, config.botUser, { session: "lead" });
  const inbox = state.inbox!;
  state.consume({ type: "message", channel, ts: "10.000001", user: owner, text: "work" }, config);
  const original = inbox.claim(true)!.receipt;
  const spec = taskSpec.parse({ goal: "검토", criteria: ["검토 대상 확인"] });
  const task = inbox.tasks.delegate(original, spec, "/", "codex");
  inbox.tasks.escalate(task, 1, "검토할 대상이 필요합니다.");
  inbox.ask(inbox.claim(true)!.receipt, "대상?", multi, owner);
  const delivery = state.jobs.claimDelivery(now)!;
  state.jobs.settleDelivery(delivery.id, { kind: "sent", ts });

  await exhaustFirstSeed();
  expect(notices()).toEqual(["seed_failed"]);
  expect(inbox.claim(true)).toBeUndefined();
  answerWithText();
  answerWithText();
  const answer = inbox.claim(true)!;
  expect(answer).toMatchObject({ channel, threadTs: ts, text: "직접 선택" });
  expect(inbox.tasks.deliveryReceipt(answer.receipt)).toBe(original);
  inbox.reply(answer.receipt, "처리 완료");
  expect(inbox.claim(true)).toBeUndefined();
});

test.each(["missing_scope", "message_not_found"])("a permanent seed failure preserves earlier reactions (%s)", async reason => {
  ask({ mode: "multi", options: ["수집", "검토"] });
  await step(() => Response.json({ ok: true }));
  await step(() => Response.json({ ok: false, error: reason }));
  const db = state.choices!.db;
  const missing = reason === "message_not_found";
  expect(db.query("SELECT status FROM slack_choice_prompts").get()).toEqual({ status: missing ? "cancelled" : "pending" });
  expect(db.query("SELECT emoji, status FROM slack_choice_seed_reactions ORDER BY seq").values()).toEqual([
    ["one", "done"], ["two", "failed"], ...(missing ? [] : [["white_check_mark", "failed"]]),
  ]);
  expect(notices()).toEqual(missing ? [] : ["seed_failed"]);
});

test("bookmarks and choices both honor the other's reactions.get Retry-After", async () => {
  const job = ask(multi);
  click("bookmark");
  click("white_check_mark");
  const bookmarks = state.bookmarks!;
  const runBookmark = async (handler: () => Response, controller: AbortController) =>
    processBookmarks(bookmarks, config, { botToken: "fixture", signal: controller.signal, http: ky.create({ fetch: async () => handler() }) });
  const controller = new AbortController();
  const requested = Promise.withResolvers<void>();
  let calls = 0;
  const lookup = runBookmark(() => {
    calls++;
    requested.resolve();
    return new Response(null, { status: 429, headers: { "retry-after": "10" } });
  }, controller);
  try {
    await Promise.race([requested.promise, lookup]);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(bookmarks.lookupLimit()).toBeGreaterThan(now);
  } finally { controller.abort(); await lookup; }
  const limitedUntil = bookmarks.lookupLimit();
  const methods: string[] = [];
  await step(request => {
    methods.push(request.method);
    return Response.json({ ok: true });
  });
  expect(methods).toEqual(["POST"]);
  expect(confirmations()[0]?.status).toBe("pending");
  now = limitedUntil;
  await step(() => new Response(null, { status: 429, headers: { "retry-after": "90" } }));
  expect(bookmarks.lookupLimit()).toBe(now + 90_000);
  const second = new AbortController();
  const blocked = runBookmark(() => { calls++; return Response.error(); }, second);
  second.abort();
  await blocked;
  expect(calls).toBe(1);
  expect(state.jobs.get(job.id)?.status).toBe("waiting");
});

test.each(["server", "invalid_response", "invalid_count", "message_not_found", "missing_scope"])(
  "settles confirmation lookup failures without resuming the job (%s)", async reason => {
    const job = ask(multi);
    click("white_check_mark");
    const issues: string[] = [];
    const count = reason === "server" ? 5 : 1;
    for (let i = 0; i < count; i++) {
      await step(() => {
        if (reason === "server") return new Response(null, { status: 503 });
        if (reason === "invalid_response") return Response.json({ ok: true, type: "file" });
        if (reason === "invalid_count") return snapshot(member("white_check_mark"), member("one", [owner], 0));
        return Response.json({ ok: false, error: reason });
      }, issues);
      now += 1_000 * 2 ** i;
    }
    expect(confirmations()).toEqual([{ kind: "confirm", status: "failed", attempts: count }]);
    expect(issues).toHaveLength(1);
    expect(notices()).toEqual(reason === "message_not_found" ? [] : ["lookup_failed"]);
    expect(state.choices!.db.query("SELECT status FROM slack_choice_prompts").get())
      .toEqual({ status: reason === "message_not_found" ? "cancelled" : "pending" });
    expect(state.jobs.get(job.id)?.status).toBe("waiting");
  });

test("a bookmark retry rechecks a choice worker's rate limit after a transient HTTP failure", async () => {
  ask(multi);
  click("bookmark");
  click("white_check_mark");
  const retry = Promise.withResolvers<void>();
  const controller = new AbortController();
  let requests = 0;
  const http = ky.create({
    retry: { delay: () => 0 },
    hooks: { beforeRetry: [() => { retry.resolve(); }] },
    fetch: async () => {
      requests++;
      if (requests === 1) {
        await step(() => new Response(null, { status: 429, headers: { "retry-after": "30" } }));
        return new Response(null, { status: 503 });
      }
      return Response.json({ ok: false, error: "message_not_found" });
    },
  });
  const bookmarks = state.bookmarks!;
  const drain = processBookmarks(bookmarks, config, { botToken: "fixture", http, signal: controller.signal });
  try {
    await retry.promise;
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(requests).toBe(1);
    expect(bookmarks.next(owner)?.phase).toBe("lookup");
  } finally { controller.abort(); await drain; }
});

test.each(["old selection", "message_not_found", "429"])(
  "a new connection gap supersedes an in-flight reconcile (%s) and preserves its retry budget", async stale => {
    const job = ask({ mode: "yesno" }, true);
    await step(() => new Response(null, { status: 503 }));
    const store = state.choices!;
    const check = () => store.db.query<{ id: number; attempts: number; dueAt: number }, []>(
      "SELECT id, attempts, dueAt FROM slack_choice_confirmations WHERE kind = 'reconcile' AND status = 'pending'",
    ).all();
    const retrying = check();
    expect(retrying).toMatchObject([{ attempts: 1, dueAt: now + 1_000 }]);
    store.markReconnect();
    store.catchUpOwnedPrompts();
    expect(check()).toEqual(retrying);
    now += 1_000;

    const started = Promise.withResolvers<void>();
    const previous = Promise.withResolvers<Response>();
    const issues: string[] = [];
    const inFlight = step(() => { started.resolve(); return previous.promise; }, issues);
    await started.promise;
    store.markReconnect();
    store.catchUpOwnedPrompts();
    previous.resolve(stale === "old selection" ? snapshot(member("o")) : stale === "429"
      ? new Response(null, { status: 429, headers: { "retry-after": "30" } })
      : Response.json({ ok: false, error: "message_not_found" }));
    await inFlight;

    expect(issues).toEqual([]);
    expect(state.jobs.get(job.id)).toMatchObject({ status: "waiting", attempt: job.attempt });
    expect(check()).toEqual([{ ...retrying[0]!, dueAt: stale === "429" ? now + 30_000 : now }]);
    if (stale === "429") {
      expect(state.bookmarks!.lookupLimit()).toBe(now + 30_000);
      now += 30_000;
    }
    await step(() => snapshot(member("x")));
    expect(confirmations()).toEqual([{ kind: "reconcile", status: "done", attempts: 1 }]);
    const resumed = state.jobs.ready()[0]!;
    expect(resumed.attempt).toBe(job.attempt + 1);
    expect(jobClarifications(resumed).map(answer => answer.answer)).toEqual(['[이모지 선택] 질문: "대상?" / 선택: X (아니오)']);
  });
