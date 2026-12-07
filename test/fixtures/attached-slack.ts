import { installLocalSlack } from "./cli-slack-wire";
import { join } from "node:path";

const url = "wss://attached.invalid/";
const channel = "CPROJECT";
const rootTs = "1810000000.000001";
let sendEvent: ((id: string, event: object) => void) | undefined;
let posts = 0;
let statusSeq = 0;
const statusPosts: { ts: string; thread_ts?: string | undefined; metadata: unknown; text: string }[] = [];

installLocalSlack({
  url,
  connected(receive) {
    receive({ type: "hello", connection_info: { app_id: "AEIN" } });
    sendEvent = (id, event) => receive({
      type: "events_api", envelope_id: id,
      payload: { type: "event_callback", api_app_id: "AEIN", team_id: "TTEST", event: { channel, ...event } },
    });
    sendEvent("outsider", { type: "app_mention", user: "UOTHER", ts: "1810000000.000000", text: "<@UBOT> other user's task" });
    sendEvent("root", { type: "app_mention", user: "UOWNER", ts: rootTs, text: process.env.FIXTURE_ROOT_TEXT ?? "<@UBOT> Stand by for the inventory." });
    if (process.env.FIXTURE_MANUAL_EVENTS) {
      let remaining = Number(process.env.FIXTURE_MANUAL_EVENTS);
      const receive = (input: { id: string; event: object }) => {
        sendEvent?.(input.id, input.event);
        if (--remaining === 0) process.off("message", receive);
      };
      process.on("message", receive);
    }
    if (process.env.FIXTURE_PARALLEL) {
      sendEvent("next-root", { type: "app_mention", user: "UOWNER", ts: "1810000010.000001", text: "<@UBOT> Independent request" });
    }
  },
  acknowledged(id) { process.send?.(id); },
  async fetch(input, init) {
    const request = new Request(input, init);
    const { origin, pathname } = new URL(request.url);
    if (origin !== "https://slack.com") throw new Error("Unexpected fixture HTTP origin");
    switch (pathname) {
      case "/api/auth.test": return Response.json({ ok: true, team_id: "TTEST", user_id: "UBOT" });
      case "/api/apps.connections.open": return Response.json({ ok: true, url });
      case "/api/conversations.history":
      case "/api/conversations.replies": {
        const includeMeta = new URL(request.url).searchParams.get("include_all_metadata") === "true";
        if (!includeMeta) return Response.json({ ok: true, messages: [] });
        if (new URL(request.url).searchParams.get("channel") === "DCHOICE" && process.env.FIXTURE) {
          const history = Bun.file(join(process.env.FIXTURE, "choice-history.json"));
          if (await history.exists()) return Response.json({ ok: true, messages: [await history.json()] });
        }
        const thread = new URL(request.url).searchParams.get("ts");
        return Response.json({
          ok: true,
          messages: statusPosts
            .filter(item => !thread || item.thread_ts === thread)
            .map(item => ({ ts: item.ts, user: "UBOT", thread_ts: item.thread_ts, text: item.text, metadata: item.metadata })),
        });
      }
      case "/api/reactions.add": {
        const body = await request.json() as { channel: string; name: string; timestamp: string };
        process.send?.({ kind: "reaction", channel: body.channel, name: body.name, timestamp: body.timestamp });
        return Response.json({ ok: true });
      }
      case "/api/chat.update": {
        const body = await request.json() as { channel: string; ts: string; text: string };
        process.send?.({ kind: "status_update", channel: body.channel, ts: body.ts, text: body.text });
        return Response.json({ ok: true, channel: body.channel, ts: body.ts });
      }
      case "/api/chat.postMessage": {
        const body = await request.json() as {
          channel: string; thread_ts?: string; text: string; metadata?: { event_type?: string };
        };
        if (body.metadata?.event_type === "ein_status") {
          statusSeq++;
          const ts = (1810000100 + statusSeq).toFixed(6);
          statusPosts.push({ ts, thread_ts: body.thread_ts, metadata: body.metadata, text: body.text });
          process.send?.({ kind: "status_post", channel: body.channel, thread: body.thread_ts, text: body.text, ts });
          return Response.json({ ok: true, channel: body.channel, ts });
        }
        process.send?.({ channel: body.channel, thread: body.thread_ts, text: body.text });
        posts++;
        const ts = (1810000000 + posts).toFixed(6);
        if (!process.env.FIXTURE_MANUAL_EVENTS && body.channel === channel && posts <= 2) {
          const text = posts === 1 ? "Count ready items" : "Confirm the handoff";
          sendEvent?.("followup-" + posts, { type: "message", user: "UOWNER", ts, thread_ts: rootTs, text });
        }
        return Response.json({ ok: true, channel: body.channel, ts: (1810000020 + posts).toFixed(6) });
      }
      default: throw new Error("Unexpected fixture Slack method");
    }
  },
});
