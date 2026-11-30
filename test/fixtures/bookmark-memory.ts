// Package smoke test against the installed memory engine and terminal CLI.
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ky from "ky";
import { processBookmarks } from "../../src/bookmark-worker";
import { loadConfig } from "../../src/config";
import { ReceiverState } from "../../src/state";

const cli = process.argv[2];
assert.ok(cli, "Pass the installed ein executable");
const dir = realpathSync(mkdtempSync(join(tmpdir(), "ein-bookmark-")));
const channel = "CMOBILE", root = "1800000000.000001", ts = "1800000001.000001";
const decision = "Use QuartzLedger for offline receipts.";
const project = join(dir, "mobile"), other = join(dir, "server");
const file = join(dir, "state.sqlite"), recovery = join(dir, "recovery.sqlite");
process.env.EIN_CONFIG = join(dir, "config.json");
const reaction = { type: "reaction_added", reaction: "bookmark", event_ts: "1800000002.000001", user: "UOWNER",
  item_user: "UBOT", item: { type: "message", channel, ts } };
const confirm = { type: "message", user: "UOWNER", channel, thread_ts: root,
  ts: "1800000004.000001", text: "북마크 1 확인 mobile" };
const http = ky.create({ fetch: async () => Response.json({ ok: true, type: "message", channel,
  message: { user: "UBOT", ts, thread_ts: root, text: "Reviewed both options.\nDecision: " + decision } }) });

try {
  mkdirSync(project);
  mkdirSync(other);
  writeFileSync(process.env.EIN_CONFIG, JSON.stringify({ team: "TTEST", appId: "ATEST", botUser: "UBOT",
    ownerUser: "UOWNER", watchChannels: [channel], stateFile: file, projects: {
      mobile: { path: project, channels: [channel] }, server: { path: other },
    } }));
  const config = loadConfig(process.env.EIN_CONFIG);
  const open = (path: string) => new ReceiverState(path, config.team, config.botUser, "orchestrate", config.projects);
  const drain = async (state: ReceiverState) => {
    assert.ok(state.bookmarks);
    await processBookmarks(state.bookmarks, config, { http, signal: AbortSignal.timeout(30_000), botToken: "fixture" });
  };
  const search = (cwd: string) => {
    const result = Bun.spawnSync([cli, "memory", "search", "--query", "QuartzLedger"], { cwd, env: { ...process.env } });
    assert.equal(result.exitCode, 0, result.stderr.toString());
    return JSON.parse(result.stdout.toString()).hits;
  };
  const state = open(file);
  try {
    state.consume(reaction, config);
    await drain(state);
    const preview = state.jobs.claimDelivery(Date.now());
    assert.ok(preview && preview.text.includes(decision) && preview.text.includes(confirm.text));
    assert.equal(preview.threadTs, root);
    state.jobs.settleDelivery(preview.id, { kind: "sent", ts: "1800000003.000001" });
    assert.deepEqual(search(project), []);
    state.consume(confirm, config);
  } finally { state.close(); }

  // Replay the exact confirmed SQLite state after the first Sniffer commit has already landed.
  copyFileSync(file, recovery);
  for (const snapshot of [file, recovery]) {
    const restarted = open(snapshot);
    try {
      restarted.consume(reaction, config);
      restarted.consume(confirm, config);
      await drain(restarted);
      const result = restarted.jobs.claimDelivery(Date.now());
      assert.ok(result && result.text.includes("저장했습니다"), result?.text ?? "Missing save receipt");
      restarted.jobs.settleDelivery(result.id, { kind: "sent", ts: "1800000005.000001" });
      assert.equal(restarted.jobs.claimDelivery(Date.now()), null);
      const hits = search(project);
      assert.equal(hits.length, 1);
      assert.equal(hits[0].memory.body, decision);
      assert.equal(hits[0].memory.scope_id, "project:mobile");
      assert.deepEqual(search(other), []);
    } finally { restarted.close(); }
  }
} finally { rmSync(dir, { recursive: true, force: true }); }
