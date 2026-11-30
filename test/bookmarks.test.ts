import { expect, test } from "bun:test";
import ky from "ky";
import { processBookmarks } from "../src/bookmark-worker";
import type { Config } from "../src/config";
import { ReceiverState } from "../src/state";

const channel = "DWATCH", ts = "1800000001.000001", root = "1800000000.000001";
const config: Config = { team: "TTEST", appId: "AEIN", botUser: "UBOT", ownerUser: "UOWNER",
  blockedUsers: [], watchChannels: [], otherUserReplyRate: {}, stateFile: ":memory:",
  projects: { api: { path: "/missing/project", channels: [] }, web: { path: "/missing/web", channels: [] } } };
const reaction = { type: "reaction_added", reaction: "bookmark", event_ts: "1800000002.000001",
  user: config.ownerUser, item_user: config.botUser, item: { type: "message", channel, ts } };

test.each(["orchestrate", { session: "attached" }] as const)("only the owner can confirm a reviewed project in its thread (%j)", async mode => {
  const state = new ReceiverState(":memory:", config.team, config.botUser, mode, config.projects);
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
