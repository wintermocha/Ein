import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ky from "ky";
import { ReceiverState } from "../src/state";
import { stepProgress } from "../src/slack/progress";
import { statusMarker } from "../src/slack/progress-store";
import { deliverNext } from "../src/slack/sender";
import type { Policy } from "../src/slack/routing";
import type { BookmarkPolicy } from "../src/slack/bookmark-store";

const policy: Policy & BookmarkPolicy = {
  botUser: "UBOT",
  ownerUser: "UOWNER",
  watchChannels: ["C1"],
  blockedUsers: [],
  otherUserReplyRate: { C1: 1 },
  projects: { ein: { path: "/tmp/ein", channels: ["C1"] } },
};

type SlackCall = {
  readonly method: string;
  readonly body?: Record<string, unknown>;
  readonly query?: Record<string, string>;
};

function makeHttp(handler: (call: SlackCall) => Response | Promise<Response>) {
  const calls: SlackCall[] = [];
  const http = ky.create({
    fetch: async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      const method = url.pathname.replace(/^\/api\//u, "");
      let call: SlackCall;
      if (request.method === "POST") {
        call = { method, body: await request.json() as Record<string, unknown> };
      } else {
        call = { method, query: Object.fromEntries(url.searchParams.entries()) };
      }
      calls.push(call);
      return handler(call);
    },
  });
  return { http, calls };
}

test("registers owner requests for :eyes: and single status post while ignoring non-owners and reactions", async () => {
  const state = new ReceiverState(":memory:", "TTEST", "UBOT", { session: "lead" });
  try {
    state.consume({ type: "app_mention", channel: "C1", user: "UOTHER", ts: "100.000001", text: "<@UBOT> hi" }, policy);
    state.consume({ type: "app_mention", channel: "C1", user: "UOWNER", ts: "100.000002", text: "<@UBOT> build" }, policy);
    state.consume({ type: "message", channel: "D1", user: "UOWNER", ts: "100.000003", text: "dm task" }, policy);
    state.consume({
      type: "reaction_added", user: "UOWNER", reaction: "bookmark", event_ts: "100.000004",
      item: { type: "message", channel: "D1", ts: "100.000003" }, item_user: "UBOT",
    }, policy);

    const scope = state.inbox!.sessionId;
    const { http, calls } = makeHttp(call => {
      if (call.method === "reactions.add") return Response.json({ ok: true });
      if (call.method === "chat.postMessage") {
        const ts = call.body?.channel === "C1" ? "100.000010" : "100.000020";
        return Response.json({ ok: true, channel: call.body?.channel, ts });
      }
      throw new Error("unexpected method: " + call.method);
    });

    const controller = new AbortController();
    while (await stepProgress({
      store: state.progress!, scope, botToken: "xoxb-test", botUser: "UBOT", signal: controller.signal, http,
    })) {
      // drain
    }

    expect(calls.filter(c => c.method === "reactions.add").map(c => [c.body?.channel, c.body?.name, c.body?.timestamp])).toEqual([
      ["C1", "eyes", "100.000002"],
      ["D1", "eyes", "100.000003"],
    ]);
    expect(calls.filter(c => c.method === "chat.postMessage").map(c => ({
      channel: c.body?.channel,
      thread_ts: c.body?.thread_ts,
      text: c.body?.text,
    }))).toEqual([
      { channel: "C1", thread_ts: "100.000002", text: "요청 접수 · 대기 중" },
      { channel: "D1", thread_ts: undefined, text: "요청 접수 · 대기 중" },
    ]);
  } finally {
    state.close();
  }
});

test("updates a single status message in place across all phases and elapsed-time ticks", async () => {
  const state = new ReceiverState(":memory:", "TTEST", "UBOT", { session: "lead" });
  let clock = 1_000_000;
  try {
    const progress = state.progress!;
    const scope = state.inbox!.sessionId;
    progress.register({
      key: "attached:r1", scope, channel: "C1", threadTs: "100.000001", messageTs: "100.000001", nowMs: clock,
    });

    const { http, calls } = makeHttp(call => {
      if (call.method === "reactions.add") return Response.json({ ok: true });
      if (call.method === "chat.postMessage") return Response.json({ ok: true, channel: "C1", ts: "100.000050" });
      if (call.method === "chat.update") return Response.json({ ok: true, channel: "C1", ts: call.body?.ts });
      throw new Error("unexpected method: " + call.method);
    });

    const drain = async () => {
      const controller = new AbortController();
      while (await stepProgress({
        store: progress, scope, botToken: "xoxb-test", botUser: "UBOT", signal: controller.signal, http, now: () => clock,
      })) {
        // drain
      }
    };

    await drain();
    progress.transition("attached:r1", { phase: "running", nowMs: clock });
    await drain();

    clock += 60_000;
    await drain();

    clock += 60_000;
    progress.transition("attached:r1", { phase: "verifying", nowMs: clock });
    await drain();

    progress.transition("attached:r1", { phase: "rework", attempt: 1, nowMs: clock });
    await drain();

    progress.transition("attached:r1", { phase: "verifying", attempt: 2, nowMs: clock });
    await drain();

    progress.transition("attached:r1", { phase: "held", nowMs: clock });
    await drain();

    progress.transition("attached:r1", { phase: "completed", nowMs: clock });
    await drain();

    expect(calls.filter(c => c.method === "chat.postMessage")).toHaveLength(1);
    const updates = calls.filter(c => c.method === "chat.update");
    expect(updates.every(u => u.body?.ts === "100.000050")).toBe(true);
    expect(updates.map(u => u.body?.text)).toEqual([
      "실행 중",
      "실행 중 · 1분 경과",
      "검수 중 · 2분 경과",
      "보완 재작업 1차 · 2분 경과",
      "검수 중 · 2분 경과",
      "보류/이관",
      "완료",
    ]);
  } finally {
    state.close();
  }
});

test("rate limits and permanent reaction errors on progress never block DeliveryStore or later updates", async () => {
  const state = new ReceiverState(":memory:", "TTEST", "UBOT", { session: "lead" });
  let clock = 500_000;
  try {
    const progress = state.progress!;
    const scope = state.inbox!.sessionId;
    state.consume({ type: "app_mention", channel: "C1", user: "UOWNER", ts: "200.000001", text: "<@UBOT> work" }, policy);
    const claimed = state.inbox!.claim(true)!;

    let statusPostAttempts = 0;
    let statusUpdateAttempts = 0;
    const progressCalls: string[] = [];
    const progressHttp = ky.create({
      fetch: async (input, init) => {
        const req = new Request(input, init);
        const method = new URL(req.url).pathname.replace(/^\/api\//u, "");
        progressCalls.push(method);
        if (method === "reactions.add") {
          return Response.json({ ok: false, error: "missing_scope" });
        }
        if (method === "chat.postMessage") {
          statusPostAttempts++;
          if (statusPostAttempts === 1) return new Response(null, { status: 429, headers: { "retry-after": "15" } });
          return Response.json({ ok: true, channel: "C1", ts: "200.000010" });
        }
        if (method === "chat.update") {
          statusUpdateAttempts++;
          if (statusUpdateAttempts === 1) throw new TypeError("temporary network failure");
          return Response.json({ ok: true, channel: "C1", ts: "200.000010" });
        }
        throw new Error("unexpected method: " + method);
      },
    });

    const controller = new AbortController();
    const runStep = () => stepProgress({
      store: progress, scope, botToken: "xoxb-test", botUser: "UBOT", signal: controller.signal, http: progressHttp, now: () => clock,
    });

    // 1. Reaction fails permanently with missing_scope, does not stop status posting.
    expect(await runStep()).toBe(true);
    // 2. Status post hits 429 Retry-After: 15s -> deferred.
    expect(await runStep()).toBe(true);
    expect(await runStep()).toBe(false);

    // Final reply via DeliveryStore proceeds immediately without waiting on status cooldown!
    state.inbox!.reply(claimed.receipt, "Final answer");
    const deliveredTexts: string[] = [];
    const senderHttp = ky.create({
      fetch: async (input, init) => {
        const req = new Request(input, init);
        const body = await req.json() as { text: string };
        deliveredTexts.push(body.text);
        return Response.json({ ok: true, channel: "C1", ts: "200.000099" });
      },
    });
    expect(await deliverNext({
      queue: state.jobs, botToken: "xoxb-test", botUser: "UBOT", signal: controller.signal, http: senderHttp,
    })).toBe(true);
    expect(deliveredTexts).toEqual(["Final answer"]);

    // After Retry-After elapses, status post goes out already coalesced to "완료".
    clock += 15_000;
    expect(await runStep()).toBe(true);
    expect(progress.get("attached:" + claimed.receipt)?.statusTs).toBe("200.000010");
    expect(progress.get("attached:" + claimed.receipt)?.lastRenderedText).toBe("완료");

    // Verify transient error during update recovers when backoff elapses.
    progress.transition("attached:" + claimed.receipt, { phase: "held", nowMs: clock });
    expect(await runStep()).toBe(true); // fails with TypeError -> retry backoff 1s
    expect(await runStep()).toBe(false);
    clock += 1_000;
    expect(await runStep()).toBe(true);
    expect(progress.get("attached:" + claimed.receipt)?.lastRenderedText).toBe("보류/이관");
    expect(progressCalls).toEqual([
      "reactions.add", "chat.postMessage", "chat.postMessage", "chat.update", "chat.update",
    ]);
  } finally {
    state.close();
  }
});

test("reuses saved statusTs after restart and reconciles mid-POST crashes without duplicate status messages", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ein-progress-restart-"));
  const file = join(dir, "state.sqlite");
  let state = new ReceiverState(file, "TTEST", "UBOT", { session: "lead" });
  try {
    state.consume({ type: "app_mention", channel: "C1", user: "UOWNER", ts: "300.000001", text: "<@UBOT> task 1" }, policy);
    state.consume({ type: "app_mention", channel: "C1", user: "UOWNER", ts: "300.000002", text: "<@UBOT> task 2" }, policy);
    const scope = state.inbox!.sessionId;
    const msg1 = state.inbox!.claim(true)!;
    const key1 = "attached:" + msg1.receipt;

    const controller = new AbortController();
    const firstRun = makeHttp(call => {
      if (call.method === "reactions.add") return Response.json({ ok: true });
      if (call.method === "chat.postMessage") return Response.json({ ok: true, channel: "C1", ts: "300.000010" });
      throw new Error("unexpected method: " + call.method);
    });

    // React and post for task 1, then react for task 2 and crash mid-POST for task 2.
    await stepProgress({ store: state.progress!, scope, botToken: "xoxb-test", botUser: "UBOT", signal: controller.signal, http: firstRun.http });
    await stepProgress({ store: state.progress!, scope, botToken: "xoxb-test", botUser: "UBOT", signal: controller.signal, http: firstRun.http });
    await stepProgress({ store: state.progress!, scope, botToken: "xoxb-test", botUser: "UBOT", signal: controller.signal, http: firstRun.http });
    const crashingHttp = ky.create({
      fetch: async () => { throw new Error("process lost socket mid-POST"); },
    });
    await stepProgress({ store: state.progress!, scope, botToken: "xoxb-test", botUser: "UBOT", signal: controller.signal, http: crashingHttp });
    const allKeys = new Database(file, { readonly: true }).query<{ key: string; statusState: string }, []>(
      "SELECT key, statusState FROM slack_progress ORDER BY id",
    ).all();
    expect(allKeys).toEqual([
      { key: key1, statusState: "posted" },
      { key: allKeys[1]!.key, statusState: "uncertain" },
    ]);
    const key2 = allKeys[1]!.key;
    state.close();

    // Reopen SQLite after restart; complete task 1 and simulate task 2's status post actually succeeded on Slack.
    state = new ReceiverState(file, "TTEST", "UBOT", { session: "lead" });
    state.inbox!.reply(msg1.receipt, "done 1");
    const marker2 = statusMarker(state.jobs.installationId, key2);
    const secondRun = makeHttp(call => {
      if (call.method === "conversations.replies") {
        return Response.json({
          ok: true,
          messages: [{
            ts: "300.000020",
            user: "UBOT",
            thread_ts: "300.000002",
            text: "요청 접수 · 대기 중",
            metadata: { event_type: "ein_status", event_payload: { status_id: marker2 } },
          }],
        });
      }
      if (call.method === "chat.update") return Response.json({ ok: true, channel: "C1", ts: call.body?.ts });
      throw new Error("unexpected method after restart: " + call.method);
    });

    // Advance clock past the 1s uncertain delay.
    const future = Date.now() + 5_000;
    while (await stepProgress({
      store: state.progress!, scope, botToken: "xoxb-test", botUser: "UBOT", signal: controller.signal,
      http: secondRun.http, now: () => future,
    })) {
      // drain
    }

    expect(secondRun.calls.some(c => c.method === "chat.postMessage")).toBe(false);
    expect(secondRun.calls.some(c => c.method === "reactions.add")).toBe(false);
    expect(secondRun.calls.filter(c => c.method === "conversations.replies")).toHaveLength(1);
    expect(secondRun.calls.filter(c => c.method === "chat.update").map(c => [c.body?.ts, c.body?.text])).toEqual([
      ["300.000010", "완료"],
    ]);
    expect(state.progress!.get(key2)?.statusTs).toBe("300.000020");
  } finally {
    state.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

type StatusRow = { statusState: string; statusTs: string | null };

// The status POST reaches Slack but its response is lost; `visible` decides whether history shows it.
function lostStatusPost(file: string) {
  const state = new ReceiverState(file, "TTEST", "UBOT", { session: "lead" });
  state.consume({ type: "app_mention", channel: "C1", user: "UOWNER", ts: "400.000001", text: "<@UBOT> task" }, policy);
  const slack = { visible: false, marker: "" };
  const { http, calls } = makeHttp(call => {
    if (call.method === "reactions.add") return Response.json({ ok: true });
    if (call.method === "chat.update") return Response.json({ ok: true, channel: "C1", ts: call.body?.ts });
    if (call.method === "chat.postMessage") {
      const metadata = call.body?.metadata as { event_type: string; event_payload: { status_id?: string } };
      if (metadata.event_type !== "ein_status") return Response.json({ ok: true, channel: "C1", ts: "400.000020" });
      slack.marker = metadata.event_payload.status_id ?? "";
      throw new Error("connection dropped after Slack accepted the post");
    }
    if (call.method === "conversations.replies") {
      return Response.json({ ok: true, messages: slack.visible ? [{
        ts: "400.000010", user: "UBOT", thread_ts: "400.000001", text: "요청 접수 · 대기 중",
        metadata: { event_type: "ein_status", event_payload: { status_id: slack.marker } },
      }] : [] });
    }
    throw new Error("unexpected method: " + call.method);
  });
  const controller = new AbortController();
  let clock = Date.now();
  return {
    state, slack, http, calls, controller,
    statusPosts: () => calls.filter(c => c.method === "chat.postMessage"
      && (c.body?.metadata as { event_type: string }).event_type === "ein_status"),
    reads: () => calls.filter(c => c.method === "conversations.replies"),
    status: () => {
      using db = new Database(file, { readonly: true });
      return db.query<StatusRow, []>("SELECT statusState, statusTs FROM slack_progress").get();
    },
    async advance(ms: number) {
      clock += ms;
      while (await stepProgress({
        store: state.progress!, scope: state.inbox!.sessionId, botToken: "xoxb-test", botUser: "UBOT",
        signal: controller.signal, http, now: () => clock,
      })) {
        // drain
      }
    },
  };
}

test("a status post whose response was lost is confirmed by a later read instead of a second post", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ein-progress-unconfirmed-"));
  const run = lostStatusPost(join(dir, "state.sqlite"));
  try {
    await run.advance(0);
    expect(run.status()).toEqual({ statusState: "uncertain", statusTs: null });
    // The first read does not show the accepted post yet.
    await run.advance(5_000);
    expect(run.reads()).toHaveLength(1);
    run.slack.visible = true;
    await run.advance(5_000);
    expect(run.statusPosts()).toHaveLength(1);
    expect(run.reads()).toHaveLength(2);
    expect(run.status()).toEqual({ statusState: "posted", statusTs: "400.000010" });
  } finally {
    run.state.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a phase change while a status post is unconfirmed keeps its read budget and backoff", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ein-progress-phase-"));
  const run = lostStatusPost(join(dir, "state.sqlite"));
  try {
    await run.advance(0);
    await run.advance(5_000);
    expect(run.reads()).toHaveLength(1);
    // The request starts running between two reads of the same unconfirmed post.
    run.state.inbox!.claim(true);
    await run.advance(0);
    expect(run.reads()).toHaveLength(1);
    expect(run.status()?.statusState).toBe("uncertain");
    await run.advance(120_000);
    expect(run.reads()).toHaveLength(2);
    expect(run.statusPosts()).toHaveLength(1);
  } finally {
    run.state.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a status post that history never confirms is held after bounded reads and the final reply is still delivered", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ein-progress-held-"));
  const run = lostStatusPost(join(dir, "state.sqlite"));
  try {
    await run.advance(0);
    for (let i = 0; i < 8; i++) await run.advance(120_000);
    expect(run.statusPosts()).toHaveLength(1);
    expect(run.reads().length).toBeGreaterThan(1);
    expect(run.status()?.statusState).toBe("failed");
    const message = run.state.inbox!.claim(true)!;
    run.state.inbox!.reply(message.receipt, "done");
    expect(await deliverNext({ queue: run.state.jobs, botUser: "UBOT", botToken: "xoxb-test", signal: run.controller.signal, http: run.http })).toBe(true);
    expect(run.calls.filter(c => c.method === "chat.postMessage").map(c => c.body?.text)).toContain("done");
    expect(run.statusPosts()).toHaveLength(1);
  } finally {
    run.state.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("orchestrate clarification reply resumes the original status without spawning a second status message", async () => {
  const state = new ReceiverState(":memory:", "TTEST", "UBOT", "orchestrate");
  try {
    state.consume({ type: "app_mention", channel: "C1", user: "UOWNER", ts: "400.000001", text: "<@UBOT> deploy" }, policy);
    const job = state.jobs.ready()[0]!;
    state.jobs.advance(job.id, job.attempt, { stage: "running/conversation", project: "ein", sessionId: "s1" });
    state.jobs.ask(job.id, 1, "Which environment?");

    const { http, calls } = makeHttp(call => {
      if (call.method === "reactions.add") return Response.json({ ok: true });
      if (call.method === "chat.postMessage") return Response.json({ ok: true, channel: "C1", ts: "400.000010" });
      if (call.method === "chat.update") return Response.json({ ok: true, channel: "C1", ts: call.body?.ts });
      throw new Error("unexpected method: " + call.method);
    });
    const controller = new AbortController();
    const drainProgress = async () => {
      while (await stepProgress({
        store: state.progress!, scope: "orchestrate", botToken: "xoxb-test", botUser: "UBOT", signal: controller.signal, http,
      })) {
        // drain
      }
    };

    await drainProgress();
    expect(calls.filter(c => c.method === "chat.postMessage").map(c => c.body?.text)).toEqual([
      "보류/이관 · 추가 확인 대기",
    ]);

    // Deliver the ask message via DeliveryStore so the owner's thread reply resolves the clarification.
    const senderHttp = ky.create({
      fetch: async () => Response.json({ ok: true, channel: "C1", ts: "400.000020" }),
    });
    await deliverNext({
      queue: state.jobs, botToken: "xoxb-test", botUser: "UBOT", signal: controller.signal, http: senderHttp,
    });

    state.consume({
      type: "message", channel: "C1", user: "UOWNER", thread_ts: "400.000001", ts: "400.000030", text: "staging",
    }, policy);
    await drainProgress();

    const resumed = state.jobs.get(job.id)!;
    state.jobs.answer(resumed.id, resumed.attempt, "Deployed to staging.");
    await drainProgress();

    expect(calls.filter(c => c.method === "chat.postMessage")).toHaveLength(1);
    expect(calls.filter(c => c.method === "reactions.add")).toHaveLength(1);
    expect(calls.filter(c => c.method === "chat.update").map(c => [c.body?.ts, c.body?.text])).toEqual([
      ["400.000010", "실행 중"],
      ["400.000010", "완료"],
    ]);
  } finally {
    state.close();
  }
});
