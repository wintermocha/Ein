import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ky from "ky";
import { processBookmarks } from "../src/slack/bookmark-worker";
import type { Config } from "../src/config";
import { ReceiverState } from "../src/state";

const channel = "DWATCH", ts = "1800000001.000001", root = "1800000000.000001";
const config: Config = { team: "TTEST", appId: "AEIN", botUser: "UBOT", ownerUser: "UOWNER",
  blockedUsers: [], watchChannels: [], otherUserReplyRate: {}, stateFile: ":memory:",
  projects: { api: { path: "/missing/project", channels: [] }, web: { path: "/missing/web", channels: [] } } };
const reaction = { type: "reaction_added", reaction: "bookmark", event_ts: "1800000002.000001",
  user: config.ownerUser, item_user: config.botUser, item: { type: "message", channel, ts } };

test.each(["orchestrate", { session: "attached" }] as const)("only the owner can confirm a reviewed project in its thread (%j)", async mode => {
  const state = new ReceiverState(":memory:", config.team, config.botUser, mode);
  let count = 3;
  const reply = (text: string, user = config.ownerUser, thread_ts = root) =>
    state.consume({ type: "message", channel, ts: `18000000${String(count++).padStart(2, "0")}.000001`,
      thread_ts, text, user }, config);
  const post = () => {
    const delivery = state.jobs.claimDelivery(Date.now());
    if (delivery) state.jobs.settleDelivery(delivery.id, { kind: "sent", ts: `18100000${String(count++).padStart(2, "0")}.000001` });
    return delivery;
  };
  const http = ky.create({ fetch: async input => {
    const url = new URL(new Request(input).url);
    if (url.searchParams.get("timestamp") !== ts || url.searchParams.get("channel") !== channel) return Response.error();
    return Response.json({ ok: true, type: "message", channel, message: { user: config.botUser, ts, thread_ts: root,
      text: "검토를 끝냈습니다.\n결정: 토큰 Bearer abc123는 교체하기로 했습니다. 다음 배포는 금요일입니다." } });
  } });
  try {
    const store = state.bookmarks;
    if (!store) throw new Error("Missing bookmark intake");
    const drain = () => processBookmarks(store, config, { http, signal: AbortSignal.timeout(3000), botToken: "fixture" });
    for (const event of [{ ...reaction, user: "UOTHER" }, { ...reaction, item_user: "UOTHER" },
      { ...reaction, reaction: "wave" }]) state.consume(event, config);
    await drain();
    expect(post()).toBeNull();
    state.consume(reaction, config);
    state.consume(reaction, config);
    await drain();
    const preview = post();
    expect(preview?.threadTs).toBe(root);
    expect(preview?.text).toContain("토큰 Bearer [REDACTED]는 교체하기로 했습니다.");
    expect(preview?.text).not.toMatch(/abc123|금요일|검토를/);
    expect(post()).toBeNull();
    reply("북마크 1 확인 api");
    expect(post()?.text).toContain("선택");
    reply("북마크 1 선택 web");
    expect(post()?.text).toContain("북마크 1 확인 web");
    const dm = { type: "message", channel, ts: "1800000080.000001", text: "북마크 1 취소", user: config.ownerUser };
    state.consume(dm, config);
    state.consume(dm, config);
    const hint = post();
    expect(hint?.threadTs).toBeNull();
    expect(hint?.text).toContain("스레드");
    reply("북마크 1 확인 web", "UOTHER");
    reply("북마크 1 확인 web", config.ownerUser, ts);
    await drain();
    expect(post()).toBeNull();
    reply("북마크 1 확인 api");
    expect(post()?.text).toContain("북마크 1 확인 web");
    reply("북마크 1 취소");
    expect(post()?.text).toContain("취소했습니다");
    reply("북마크 1 확인 web");
    state.consume(reaction, config);
    await drain();
    expect(post()).toBeNull();
    expect(state.inbox?.claim(false)).toBeUndefined();
    expect(state.jobs.ready().filter(job => job.user === config.ownerUser)).toHaveLength(0);
  } finally { state.close(); }
});

test("reactions.get retries a rate-limited JSON response and proposes the quoted decision", async () => {
  const state = new ReceiverState(":memory:", config.team, config.botUser, "orchestrate");
  let limited = true;
  const http = ky.create({ fetch: async () => {
    if (limited) {
      limited = false;
      return Response.json({ ok: false, error: "ratelimited" }, { headers: { "Retry-After": "0" } });
    }
    return Response.json({ ok: true, type: "message", channel, message: { user: config.botUser, ts, thread_ts: root,
      text: "검토를 마쳤습니다.\n&gt; > 결정: 최소 버전은 3입니다." } });
  } });
  try {
    if (!state.bookmarks) throw new Error("Missing bookmark intake");
    state.consume(reaction, config);
    await processBookmarks(state.bookmarks, config, { http, signal: AbortSignal.timeout(3000), botToken: "fixture" });
    const preview = state.jobs.claimDelivery(Date.now());
    expect(preview?.text).toContain("결정 후보: 최소 버전은 3입니다.");
    expect(preview?.threadTs).toBe(root);
  } finally { state.close(); }
});

test("a mentioned channel command reports a safe save failure and the owner can cancel after project removal", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ein-bookmark-retry-"));
  const priorHome = process.env.EIN_HOME;
  const log = spyOn(console, "error").mockImplementation(() => {});
  const room = "CTEAM";
  const settings = { ...config, watchChannels: [room], projects: { api: { path: dir, channels: [room] } } };
  const file = join(dir, "receiver.db");
  const open = () => new ReceiverState(file, config.team, config.botUser, "orchestrate");
  const command = { type: "app_mention", user: config.ownerUser, channel: room, thread_ts: root,
    ts: "1800000005.000001", text: "<@UBOT|Ein> 북마크 1 확인 api" };
  const http = ky.create({ fetch: async () => Response.json({ ok: true, type: "message", channel: room,
    message: { user: config.botUser, ts, thread_ts: root, text: "Decision: Use private-fixture-decision." } }) });
  const connection = { http, signal: AbortSignal.timeout(5000), botToken: "fixture" };
  try {
    process.env.EIN_HOME = dir;
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "bin", "sniffer"), "#!/bin/sh\ncat >&2\nexit 23\n", { mode: 0o700 });
    const state = open();
    try {
      if (!state.bookmarks) throw new Error("Missing bookmark intake");
      state.consume({ ...reaction, item: { ...reaction.item, channel: room } }, settings);
      await processBookmarks(state.bookmarks, settings, connection);
      const preview = state.jobs.claimDelivery(Date.now());
      if (!preview) throw new Error("Expected a bookmark preview");
      state.jobs.settleDelivery(preview.id, { kind: "sent", ts: "1800000004.000001" });
      state.consume(command, settings);
      await processBookmarks(state.bookmarks, settings, connection);
      expect(state.jobs.ready()).toHaveLength(0);
      const retry = state.jobs.claimDelivery(Date.now());
      expect(retry?.text).toContain("북마크 1 취소");
      if (!retry) throw new Error("Expected a retry notice");
      state.jobs.settleDelivery(retry.id, { kind: "sent", ts: "1800000006.000001" });
      expect(log.mock.calls.flat().join(" ")).toContain("23");
      expect(log.mock.calls.flat().join(" ")).not.toContain("private-fixture-decision");
    } finally { state.close(); }
    const removed = { ...settings, projects: {} };
    const reopened = open();
    try {
      const cancel = { ...command, ts: "1800000007.000001", text: "<@UBOT> 북마크 1 취소" };
      reopened.consume(cancel, removed);
      reopened.consume(cancel, removed);
      const receipt = reopened.jobs.claimDelivery(Date.now());
      expect(receipt?.text).toMatch(/재시도.*취소.*이미 저장/);
      if (!receipt) throw new Error("Expected a cancellation receipt");
      reopened.jobs.settleDelivery(receipt.id, { kind: "sent", ts: "1800000008.000001" });
      reopened.consume({ ...command, ts: "1800000009.000001" }, settings);
      expect(reopened.bookmarks?.next(config.ownerUser)).toBeNull();
      expect(reopened.jobs.claimDelivery(Date.now())).toBeNull();
    } finally { reopened.close(); }
  } finally {
    log.mockRestore();
    if (priorHome === undefined) delete process.env.EIN_HOME; else process.env.EIN_HOME = priorHome;
    rmSync(dir, { recursive: true, force: true });
  }
});
