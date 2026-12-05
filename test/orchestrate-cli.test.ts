import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { ReceiverState } from "../src/state";
import { waitFor } from "./fixtures/sdk-peer";
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function installRunner(bin: string) {
  mkdirSync(bin);
  const fixture = readFileSync(join(import.meta.dir, "fixtures", "orchestrate-herdr.ts"), "utf8");
  writeFileSync(join(bin, "herdr"), `#!${process.execPath}\n${fixture}`, { mode: 0o700 });
  for (const runner of ["codex", "claude"]) {
    writeFileSync(join(bin, runner), "#!/bin/sh\nexit 99\n", { mode: 0o700 });
  }
}

test("orchestrate recovers an ACKed mention and an accepted POST, then sends only new thread context to the same session", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ein-orchestrate-cli-"));
  const bin = join(dir, "bin");
  const project = join(dir, "project");
  const configFile = join(dir, "config.json");
  const config = {
    team: "TTEST", herdrWorkspace: "Ein-AEIN", appId: "AEIN", botUser: "UBOT", ownerUser: "UOWNER", watchChannels: ["CPROJECT"],
    stateFile: "state.sqlite", projects: { ein: { path: "project", channels: ["CPROJECT"] } },
  };
  const rows = (filename: string) => {
    const file = join(dir, filename);
    return existsSync(file) ? readFileSync(file, "utf8").trimEnd().split("\n").map(line => JSON.parse(line)) : [];
  };
  const run = async (phase: string, runner: string) => {
    const models = { codex: phase === "followup" ? "changed-model" : "configured-model" };
    writeFileSync(configFile, JSON.stringify({ ...config, runner, models }));
    const child = Bun.spawn([
      process.execPath, "--no-env-file", "--preload", "./test/fixtures/orchestrate-slack.ts", "src/cli.ts", "orchestrate",
    ], {
      env: { HOME: dir, PATH: bin, EIN_CONFIG: configFile, FIXTURE_ROOT: dir, FIXTURE_PHASE: phase,
        EIN_APP_TOKEN: "xapp-test", EIN_BOT_TOKEN: "xoxb-test" },
      stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 7000, killSignal: "SIGKILL",
    });
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    return { out, err, code };
  };
  try {
    installRunner(bin);
    mkdirSync(project);
    expect(await run("crash", "codex")).toEqual({ code: 42, out: "", err: "" });
    expect(rows("posts.jsonl")).toHaveLength(0);
    expect(await run("recover", "codex")).toEqual({ code: 43, out: "", err: "" });
    expect(rows("posts.jsonl")).toHaveLength(1);
    expect(await run("followup", "claude")).toEqual({ code: 0, out: "", err: "" });
    expect(rows("acks.jsonl")).toEqual([["crash", "mention"], ["followup", "mention"], ["followup", "overlap"], ["followup", "reply"]]);
    expect(rows("reconciled.jsonl")).toEqual([["CPROJECT", "1000000000.000001"]]);
    expect(rows("thread-reads.jsonl")).toEqual([
      ["recover", "CPROJECT", "1000000000.000001", "1000000000.000001", "1000000001.000001"],
      ["followup", "CPROJECT", "1000000000.000001", "1000000001.000001", "1000000002.000001"],
    ]);

    const calls = rows("herdr.jsonl");
    expect(calls.filter(call => call.command === "tab create").map(call => call.cwd)).toEqual([project]);
    expect(calls.filter(call => call.command === "agent start").map(call => [call.kind, call.model]))
      .toEqual([["codex", "configured-model"]]);
    const turns = calls.filter(call => call.command === "agent prompt");
    expect(turns).toHaveLength(2);
    expect(new Set(turns.map(turn => turn.jobId)).size).toBe(2);
    expect(new Set(turns.map(turn => turn.pane)).size).toBe(1);
    expect(turns.some(turn => turn.role === "main")).toBe(false);
    const prompts: string[] = turns.map(turn => turn.prompt);
    const messages = prompts.map(prompt => {
      const frame = prompt.split("\n").find(line => line.startsWith("EIN_THREAD "))!;
      return JSON.parse(frame.slice("EIN_THREAD ".length));
    });
    expect(messages).toEqual([
      { kind: "initial", messages: [
        { ts: "1000000000.000001", user: "UDESIGN", text: "The rollout starts on Tuesday." },
        { ts: "1000000000.000002", user: "UOPS", text: "Start with the blue cluster." },
      ] },
      { kind: "delta", messages: [{ ts: "1000000001.000002", user: "UOPS", text: "Green is ready now." }] },
    ]);
    expect(prompts[0]!.match(/summarize the rollout/g)).toHaveLength(1);
    expect(prompts[0]).not.toMatch(/Green is ready|What changed|A later decision/);
    expect(prompts[1]!.match(/What changed since then/g)).toHaveLength(1);
    expect(prompts[1]).not.toMatch(/The rollout starts|the blue cluster|summarize the rollout|A later decision/);
    expect(rows("posts.jsonl").map(post => [post.channel, post.thread_ts, post.text])).toEqual(
      turns.map(turn => ["CPROJECT", "1000000000.000001", `verified job ${turn.jobId}`]),
    );
    const reactions = rows("reactions.jsonl") as { name: string; timestamp: string }[];
    expect(reactions.every(reaction => reaction.name === "eyes")).toBe(true);
    expect(reactions.map(reaction => reaction.timestamp)).toEqual(["1000000001.000001", "1000000002.000001"]);
    const statusPosts = rows("status-posts.jsonl") as { metadata?: { event_payload?: { status_id?: string } } }[];
    const statusIds = statusPosts.map(post => post.metadata?.event_payload?.status_id).filter(Boolean);
    expect(statusIds.length).toBeGreaterThanOrEqual(1);
    expect(new Set(statusIds).size).toBe(statusIds.length);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 24_000);

test("a live orchestrator resumes a held DM question once after an external jobs recheck confirms its post", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ein-choice-cli-"));
  const bin = join(dir, "bin");
  const configFile = join(dir, "config.json");
  const dbPath = join(dir, "state.sqlite");
  const config = { team: "TTEST", appId: "AEIN", botUser: "UBOT", ownerUser: "UOWNER", watchChannels: [],
    runner: "codex", herdrWorkspace: "Ein-AEIN", stateFile: dbPath };
  const questionTs = "1700000000.000002";
  const runCli = (args: string[]) => Bun.spawn([
    process.execPath, "--no-env-file", "--preload", "./test/fixtures/orchestrate-slack.ts", "src/cli.ts", ...args,
  ], {
    env: { HOME: dir, PATH: bin, EIN_CONFIG: configFile, FIXTURE_ROOT: dir, FIXTURE_PHASE: "choice-recheck",
      EIN_APP_TOKEN: "xapp-test", EIN_BOT_TOKEN: "xoxb-test" },
    stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 7000, killSignal: "SIGKILL",
  });
  try {
    installRunner(bin);
    writeFileSync(configFile, JSON.stringify(config));
    const state = new ReceiverState(dbPath, config.team, config.botUser, "orchestrate");
    try {
      const job = { key: "original", conversation: "top-level", channel: "DROOM", threadTs: null, ts: "1700000000.000001",
        source: "dm", user: config.ownerUser, text: "resume here" };
      state.jobs.enqueue(job);
      state.jobs.ask(1, 0, "Proceed?", { mode: "yesno" });
      const delivery = state.jobs.claimDelivery(Date.now())!;
      state.jobs.settleDelivery(delivery.id, { kind: "held", reason: "delivery_unconfirmed" });
      state.jobs.enqueue({ ...job, key: "reply", threadTs: questionTs, conversation: "thread",
        source: "dm-thread", ts: "1700000000.000003", text: "actual text" });
      expect(state.jobs.ready()).toEqual([]);
      writeFileSync(join(dir, "question-receipt.json"), JSON.stringify({
        user: config.botUser, ts: questionTs, metadata: { event_type: "ein_delivery",
          event_payload: { delivery_id: createHash("sha256").update("ein-delivery-v1\0" + delivery.id).digest("hex") } },
      }));
    } finally { state.close(); }

    const runtime = runCli(["orchestrate"]);
    try {
      await waitFor(() => existsSync(join(dir, "connected.jsonl")), "authenticated receiver");
      const recheck = runCli(["jobs", "recheck", "1"]);
      expect(await recheck.exited).toBe(0);
      expect(await runtime.exited).toBe(0);
    } finally {
      runtime.kill();
      await runtime.exited;
    }
    using db = new Database(dbPath, { readonly: true });
    expect(db.query("SELECT key, status, attempt FROM jobs ORDER BY id").all()).toEqual([
      { key: "original", status: "done", attempt: 2 }, { key: "reply", status: "done", attempt: 0 },
    ]);
    expect(db.query("SELECT status, needsCatchup FROM slack_choice_prompts").get()).toEqual({status: "cancelled", needsCatchup: 0});
    const prompts = readFileSync(join(dir, "herdr.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line))
      .filter(row => row.command === "agent prompt");
    expect(prompts.map(row => row.jobId)).toEqual([1]);
    expect(prompts[0].prompt).toContain("actual text");
    expect(JSON.parse(readFileSync(join(dir, "posts.jsonl"), "utf8"))).toMatchObject({channel: "DROOM", text: "verified job 1"});
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 12_000);
