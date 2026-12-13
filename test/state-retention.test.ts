import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReceiverState } from "../src/state";
import type { Policy } from "../src/slack/routing";

const cutoff = 1_800_000_000_000;
const root = "1700000000.000001";
const recent = "1800000001.000001";
const policy: Policy = {
  botUser: "UBOT", ownerUser: "UOWNER", watchChannels: [], blockedUsers: [], otherUserReplyRate: {},
};

for (const mode of ["listen", "orchestrate"] as const) {
  test(`a new ${mode} receiver prunes expired history without an attached session`, () => {
    const state = new ReceiverState(":memory:", "TTEAM", policy.botUser, mode);
    try {
      state.consume({ type: "message", bot_id: "BONE", user: "UBOT", channel: "CROOM", ts: root, text: "reply" }, policy);
      expect(state.threads()).toEqual([{ channel: "CROOM", threadTs: root }]);
      state.pruneHistory(cutoff);
      expect(state.threads()).toEqual([]);
    } finally {
      state.close();
    }
  });
}

test("retention deletes only expired terminal history and keeps recovery anchors for unfinished work", () => {
  const dir = mkdtempSync(join(tmpdir(), "ein-retention-"));
  const path = join(dir, "state.sqlite");
  const state = new ReceiverState(path, "TTEAM", policy.botUser, { session: "test-session" });
  try {
    using db = new Database(path, { strict: true });
    const channels = ["CDONE", "CFRESH", "CRUNNING", "CHELD", "CWAITING", "CQUEUED", "CSENDING",
      "CUNCERTAIN", "CCHECKING", "CUNSENT", "CATTACHED", "CACTIVITY", "CBOUNDARY", "DQUESTION", "CBOOKMARK",
      "CVOICE", "CGRANT"];
    for (const channel of channels) {
      state.consume({ type: "message", bot_id: "BONE", user: "UBOT", channel, ts: root, text: "reply" }, policy);
    }
    state.consume({ type: "message", user: "UBOT", channel: "CACTIVITY", thread_ts: root, ts: recent, text: "follow-up" }, policy);
    db.query("UPDATE threads SET updatedAt = ? WHERE channel = 'CBOUNDARY'").run(cutoff);

    const addJob = (channel: string, status: string, threadTs: string | null = root, ts = root) => {
      state.jobs.enqueue({ key: channel, conversation: channel, channel, threadTs, ts,
        source: "mention", user: "UOWNER", text: "request" });
      db.query("UPDATE jobs SET status = ? WHERE key = ?").run(status, channel);
      const row = db.query<{ id: number }, [string]>("SELECT id FROM jobs WHERE key = ?").get(channel);
      if (!row) throw new Error("Job fixture was not inserted");
      return row.id;
    };
    addJob("CRUNNING", "active");
    addJob("CHELD", "held");
    const waiting = addJob("CWAITING", "waiting");
    addJob("CQUEUED", "queued");
    const unsent = addJob("CUNSENT", "queued");
    // A DM question opens its own thread: the question post at root, after the user's top-level request.
    const dmQuestion = addJob("DQUESTION", "waiting", null, "1699999999.000001");
    const fresh = addJob("CFRESH", "done");
    // A freshly completed job can have an ancient request. Move its completion past the test cutoff deterministically.
    db.query("UPDATE jobs SET finishedAt = finishedAt + ? WHERE id = ?").run(cutoff, fresh);
    const done = addJob("CDONE", "done");
    db.query("UPDATE jobs SET finishedAt = ? WHERE id = ?").run(cutoff - 1, done);
    state.jobs.answer(unsent, 0, "not delivered yet");
    db.query("UPDATE jobs SET finishedAt = ? WHERE id = ?").run(cutoff - 1, unsent);

    db.query("UPDATE jobs SET questionDelivery = 'waiting-question' WHERE id = ?").run(waiting);
    db.query("UPDATE jobs SET questionDelivery = 'dm-question' WHERE id = ?").run(dmQuestion);
    const delivery = (id: string, channel: string, status: string, slackTs: string | null = null,
      threadTs: string | null = root) => {
      db.query(`INSERT INTO slack_deliveries(id, conversation, channel, threadTs, createdAt, status, slackTs)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, channel, channel, threadTs, cutoff - 1000, status, slackTs);
    };
    delivery("dm-question", "DQUESTION", "sent", root, null);
    delivery("bookmarked-post", "CBOOKMARK", "sent", root);
    const bookmark = (key: string, channel: string, phase: string) => {
      db.query(`INSERT INTO bookmarks(eventKey, owner, channel, itemTs, threadTs, phase)
        VALUES (?, 'UOWNER', ?, ?, ?, ?)`).run(key, channel, root, root, phase);
    };
    bookmark("open", "CBOOKMARK", "lookup");
    bookmark("closed", "CDONE", "closed");
    delivery("old-sent", "CDONE", "sent", root);
    delivery("fresh-sent", "CFRESH", "sent", recent);
    delivery("waiting-question", "CWAITING", "sent", root);
    delivery("held", "CHELD", "held");
    delivery("queued", "CCHECKING", "queued");
    delivery("sending", "CSENDING", "sending");
    delivery("uncertain", "CUNCERTAIN", "uncertain");
    delivery("checking", "CCHECKING", "checking");
    state.inbox?.enqueue({ key: "attached", channel: "CATTACHED", threadTs: root, ts: root, text: "pending" });
    // A follow-up held behind a pending voice input has no line yet but must still reach its thread.
    db.query("INSERT INTO outbox (key, line, voiceBlocker, deferredInbound) VALUES (?, NULL, 1, '{}')")
      .run(`m:CVOICE:${recent}`);
    // A standing "always" grant must stay revocable from its approval post; a revoked one may expire.
    const request = (id: string, channel: string, granted: boolean) => {
      db.query(`INSERT INTO command_requests(id, task, attempt, revision, argv, reason, owner, project, cwd, decision)
        VALUES (?, 'task', 1, 'rev', ?, 'reason', 'UOWNER', 'shop', '/project', 'always')`).run(id, JSON.stringify([id]));
      if (granted) db.query(`INSERT INTO command_grants(owner, project, cwd, argv, source)
        VALUES ('UOWNER', 'shop', '/project', ?, ?)`).run(JSON.stringify([id]), id);
      delivery(`check-approval:${id}`, channel, "sent", root);
    };
    request("granted", "CGRANT", true);
    request("revoked", "CDONE", false);

    state.pruneHistory(cutoff);

    expect(db.query("SELECT key FROM jobs ORDER BY key").values().flat()).toEqual([
      "CFRESH", "CHELD", "CQUEUED", "CRUNNING", "CUNSENT", "CWAITING", "DQUESTION",
    ]);
    expect(db.query("SELECT id FROM slack_deliveries WHERE id NOT LIKE '[%' ORDER BY id").values().flat()).toEqual([
      "bookmarked-post", "check-approval:granted", "checking", "dm-question", "fresh-sent", "held", "queued", "sending", "uncertain", "waiting-question",
    ]);
    expect(db.query("SELECT status FROM slack_deliveries WHERE conversation = 'CUNSENT'").values().flat()).toEqual(["queued"]);
    const retained = channels.filter(channel => channel !== "CDONE" && channel !== "CFRESH").sort();
    expect(state.threads().map(thread => thread.channel)).toEqual(retained);
    expect(db.query("SELECT DISTINCT channel FROM bot_posts ORDER BY channel").values().flat()).toEqual(retained);
    expect(addJob("CNEXT", "queued")).toBe(done + 1);
  } finally {
    state.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
