import { installLocalSlack } from "./cli-slack-wire";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const sandbox = process.env["FIXTURE_ROOT"]!;
const phase = process.env["FIXTURE_PHASE"]!;
const url = "wss://orchestrate.invalid/";
const channel = "CPROJECT";
const rootTs = "1000000000.000001";
const root = { ts: rootTs, user: "UDESIGN", text: "The rollout starts on Tuesday." };
const prior = { thread_ts: rootTs, ts: "1000000000.000002", user: "UOPS", text: "Start with the blue cluster." };
const channelMention = process.env.FIXTURE_CHANNEL_MENTION;
const mention = { ...(channelMention ? {} : { thread_ts: rootTs }), ts: "1000000001.000001", user: "UOWNER",
  text: channelMention ?? (phase === "verification" ? "<@UBOT> project:ein report the inventory" : "<@UBOT> project:ein summarize the rollout") };
const update = { thread_ts: rootTs, ts: "1000000001.000002", user: "UOPS", text: "Green is ready now." };
const followup = { thread_ts: rootTs, ts: "1000000002.000001", user: "UOWNER", text: "What changed since then?" };
const later = { thread_ts: rootTs, ts: "1000000002.000002", user: "UDESIGN", text: "A later decision." };

function log(name: string, value: unknown) {
  appendFileSync(join(sandbox, name), JSON.stringify(value) + "\n");
}

async function localSlack(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  const { pathname, origin, searchParams } = new URL(request.url);
  if (origin !== "https://slack.com") throw Error("Unexpected fixture HTTP origin");
  switch (pathname) {
    case "/api/auth.test": return Response.json({ ok: true, team_id: "TTEST", user_id: "UBOT" });
    case "/api/apps.connections.open": return Response.json({ ok: true, url });
    case "/api/conversations.history":
      if (phase === "choice-recheck" && searchParams.has("include_all_metadata")) {
        return Response.json({ ok: true, messages: [JSON.parse(readFileSync(join(sandbox, "question-receipt.json"), "utf8"))] });
      }
      return Response.json({ ok: true, messages: [] });
    case "/api/conversations.replies": {
      if (searchParams.get("include_all_metadata") !== "true") {
        const oldest = searchParams.get("oldest")!;
        // Reconnect recovery scans the current wall-clock interval. The test thread predates it.
        if (oldest > later.ts) return Response.json({ ok: true, messages: [] });
        log("thread-reads.jsonl", [phase, searchParams.get("channel"), searchParams.get("ts"), oldest, searchParams.get("latest")]);
        // Return the parent and overlapping rows so the real consumer must enforce both bounds.
        return Response.json({ ok: true, messages: [root, prior, mention, update, followup, later] });
      }
      log("reconciled.jsonl", [searchParams.get("channel"), searchParams.get("ts")]);
      const readRows = (file: string) => {
        const full = join(sandbox, file);
        return existsSync(full)
          ? readFileSync(full, "utf8").trimEnd().split("\n").filter(Boolean).map(line => JSON.parse(line))
          : [];
      };
      const oldest = Number(searchParams.get("oldest"));
      const messages = [...readRows("posts.jsonl"), ...readRows("status-posts.jsonl")]
        .filter(item => Number(item.ts) >= oldest)
        .map(item => ({
          ts: item.ts, user: "UBOT", thread_ts: item.thread_ts, text: item.text, metadata: item.metadata,
        }));
      return Response.json({ ok: true, messages });
    }
    case "/api/reactions.add": {
      const body = await request.json();
      log("reactions.jsonl", body);
      return Response.json({ ok: true });
    }
    case "/api/chat.update": {
      const body = await request.json() as { channel: string; ts: string; text: string };
      log("status-updates.jsonl", body);
      return Response.json({ ok: true, channel: body.channel, ts: body.ts });
    }
    case "/api/chat.postMessage": {
      const body = request.headers.get("content-type")?.includes("application/json")
        ? await request.json() : Object.fromEntries(new URLSearchParams(await request.text()));
      const ts = (Date.now() / 1_000).toFixed(6);
      if (body.metadata?.event_type === "ein_status") {
        log("status-posts.jsonl", { ...body, ts });
        return Response.json({ ok: true, channel, ts });
      }
      log("posts.jsonl", { ...body, ts });
      // Slack accepted the message, but the process never sees the response.
      if (phase === "recover") process.exit(43);
      setImmediate(() => process.kill(process.pid, "SIGTERM"));
      return Response.json({ ok: true, channel: body.channel, ts });
    }
    default: throw Error("Unexpected fixture Slack method");
  }
}

installLocalSlack({
  url,
  fetch: localSlack,
  connected(receive) {
    receive({ type: "hello", connection_info: { app_id: "AEIN" } });
    if (phase === "choice-recheck") {
      log("connected.jsonl", true);
      return;
    }
    if (phase === "recover") return; // The first delivery was acknowledged before the crash.
    const event = (id: string, message: unknown) => receive({
      type: "events_api", envelope_id: id,
      payload: { type: "event_callback", api_app_id: "AEIN", team_id: "TTEST", event: message },
    });
    event("mention", { type: "app_mention", channel, ...mention });
    if (phase === "followup") {
      event("overlap", { type: "message", channel, ...mention });
      event("reply", { type: "message", channel, ...followup });
    }
  },
  acknowledged(id) {
    log("acks.jsonl", [phase, id]);
    if (phase === "crash") process.exit(42);
  },
});
