import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { ReceiverState } from "../src/state";
import { receiverReady } from "../src/slack/live";
import { waitFor } from "./fixtures/sdk-peer";
import { expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type Config } from "../src/config";
import { SessionRouting } from "../src/orchestrator/session-routing";
import { turnFiles } from "../src/orchestrator/turn-files";
import type { projectTask } from "../src/orchestrator/task-spec";
import type { z } from "zod";
import { installFixtureGit } from "./fixtures/git";

const ready = receiverReady.orchestrate + "\n";

function installRunner(bin: string) {
  mkdirSync(bin);
  const fixture = readFileSync(join(import.meta.dir, "fixtures", "orchestrate-herdr.ts"), "utf8");
  writeFileSync(join(bin, "herdr"), `#!${process.execPath}\n${fixture}`, { mode: 0o700 });
  for (const runner of ["codex", "claude"]) {
    writeFileSync(join(bin, runner), "#!/bin/sh\nexit 99\n", { mode: 0o700 });
  }
}

function orchestrateFixture() {
  const dir = mkdtempSync(join(tmpdir(), "ein-orchestrate-cli-"));
  const bin = join(dir, "bin");
  const project = join(dir, "project");
  const configFile = join(dir, "config.json");
  const config = {
    team: "TTEST", herdrWorkspace: "Ein-AEIN", appId: "AEIN", botUser: "UBOT", ownerUser: "UOWNER", watchChannels: ["CPROJECT"],
    stateFile: "state.sqlite", projects: { ein: { path: "project", channels: ["CPROJECT"] } },
  };
  let exited = false;
  // A line is complete only once its newline is written, so a poll that races the child's append skips the partial tail.
  const rows = (filename: string) => {
    const file = join(dir, filename);
    if (!existsSync(file)) return [];
    const lines = readFileSync(file, "utf8").split("\n");
    const tail = lines.pop();
    if (tail && exited) throw Error(`${filename} ends with an incomplete line after the child exited`);
    return lines.filter(Boolean).map(line => JSON.parse(line));
  };
  const run = async (phase: string, runner: string, taskVerification?: Config["taskVerification"], channelMention?: string) => {
    const models = { codex: phase === "followup" ? "changed-model" : "configured-model" };
    writeFileSync(configFile, JSON.stringify({ ...config, runner, models, taskVerification }));
    exited = false;
    const child = Bun.spawn([
      process.execPath, "--no-env-file", "--preload", "./test/fixtures/orchestrate-slack.ts", "src/cli.ts", "orchestrate",
    ], {
      env: { HOME: dir, PATH: bin, EIN_CONFIG: configFile, FIXTURE_ROOT: dir, FIXTURE_PHASE: phase, FIXTURE_CHANNEL_MENTION: channelMention,
        EIN_APP_TOKEN: "xapp-test", EIN_BOT_TOKEN: "xoxb-test" },
      stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 7000, killSignal: "SIGKILL",
    });
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    exited = true;
    return { out, err, code };
  };
  installRunner(bin);
  mkdirSync(project);
  const assign = (task: z.input<typeof projectTask>, mainModel?: string) => {
    const fixture = readFileSync(join(import.meta.dir, "fixtures", "verification-codex.ts"), "utf8");
    writeFileSync(join(bin, "codex"), `#!${process.execPath}\n${fixture}`, { mode: 0o700 });
    writeFileSync(join(dir, "continue"), "");
    writeFileSync(join(dir, "assignment.json"), JSON.stringify({ kind: "assign", project: "ein", task, mainModel }));
  };
  const jobDetails = () => execFileSync(process.execPath, ["--no-env-file", "src/cli.ts", "jobs", "show", "1"], {
    env: { HOME: dir, PATH: bin, EIN_CONFIG: configFile }, encoding: "utf8",
  });
  return { dir, bin, project, run, rows, assign, jobDetails };
}

test("orchestrate recovers an ACKed mention and an accepted POST, then sends only new thread context to the same session", async () => {
  const { dir, project, run, rows } = orchestrateFixture();
  try {
    expect(await run("crash", "codex")).toEqual({ code: 42, out: "", err: ready });
    expect(rows("posts.jsonl")).toHaveLength(0);
    expect(await run("recover", "codex")).toEqual({ code: 43, out: "", err: ready });
    expect(rows("posts.jsonl")).toHaveLength(1);
    expect(await run("followup", "claude")).toEqual({ code: 0, out: "", err: ready });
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

test("orchestrate resumes an older running/main reservation without sending its prompt again", async () => {
  const { dir, run, rows } = orchestrateFixture();
  const verification = { enabled: true };
  const mention = "<@UBOT> project:ein review ./release";
  const question = "Which release should I review?";
  try {
    expect(await run("crash", "codex", verification, mention)).toEqual({ code: 42, out: "", err: ready });
    const config = loadConfig(join(dir, "config.json"));
    const state = new ReceiverState(config.stateFile, config.team, config.botUser, "orchestrate");
    try {
      const [job] = state.jobs.ready();
      if (!job) throw new Error("Expected the acknowledged mention to be queued");
      const root = join(config.stateFile + ".orchestration", state.jobs.installationId);
      const routing = new SessionRouting(state.jobs, config, "codex", join(root, "workspaces"));
      const oldTarget = { stage: "main", project: "ein" } as const;
      const session = routing.reserve(job, oldTarget);
      const running = state.jobs.advance(job.id, job.attempt, { stage: "running/main", project: "ein", sessionId: session.id });
      if (!running) throw new Error("Could not start the legacy main turn");
      const request = routing.request(running, oldTarget, session);
      expect(request.verification).toBe("delegate");
      const files = turnFiles(join(root, "turns"), request);
      const { claim } = files.reserve(30_000, request.threadWindow?.before);
      writeFileSync(join(files.resultDir, claim.nonce + ".json"), JSON.stringify({
        jobId: job.id, attempt: running.attempt, result: { kind: "ask", question },
      }));
    } finally { state.close(); }

    const result = await run("verification", "codex", verification, mention);
    using db = new Database(config.stateFile, { readonly: true });
    expect(db.query("SELECT status, attempt FROM jobs").all()).toEqual([{ status: "waiting", attempt: 1 }]);
    expect(result).toEqual({ code: 0, out: "", err: ready });
    expect(rows("herdr.jsonl").filter(call => call.command === "agent prompt")).toHaveLength(0);
    expect(rows("posts.jsonl")).toMatchObject([{ channel: "CPROJECT", thread_ts: "1000000001.000001", text: question }]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 12_000);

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

test("orchestrate treats SIGHUP from a closed terminal as a normal shutdown", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ein-hangup-cli-"));
  const bin = join(dir, "bin");
  const configFile = join(dir, "config.json");
  try {
    installRunner(bin);
    writeFileSync(configFile, JSON.stringify({ team: "TTEST", appId: "AEIN", botUser: "UBOT", ownerUser: "UOWNER",
      watchChannels: [], runner: "codex", herdrWorkspace: "Ein-AEIN", stateFile: join(dir, "state.sqlite") }));
    const runtime = Bun.spawn([
      process.execPath, "--no-env-file", "--preload", "./test/fixtures/orchestrate-slack.ts", "src/cli.ts", "orchestrate",
    ], {
      env: { HOME: dir, PATH: bin, EIN_CONFIG: configFile, FIXTURE_ROOT: dir, FIXTURE_PHASE: "choice-recheck",
        EIN_APP_TOKEN: "xapp-test", EIN_BOT_TOKEN: "xoxb-test" },
      stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 7000, killSignal: "SIGKILL",
    });
    try {
      await waitFor(() => existsSync(join(dir, "connected.jsonl")), "authenticated receiver");
      runtime.kill("SIGHUP");
      expect(await runtime.exited).toBe(0);
      expect(runtime.signalCode).toBeNull();
    } finally {
      runtime.kill();
      await runtime.exited;
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 12_000);

test.each(["criteria", "files"])("orchestrate posts one verified reply in the original thread after %s rework", async kind => {
  const { dir, bin, project, assign, run, rows, jobDetails } = orchestrateFixture();
  try {
    const files = kind === "files";
    assign(files
      ? { goal: "Prepare inventory", mode: "write", checks: [{ path: "result.txt", contains: "ready" }] }
      : { goal: "Report inventory", checks: [{ path: "inventory.txt" }], criteria: ["Count ready inventory"] }, "resumed-model");
    const git = files ? installFixtureGit(bin) : undefined;
    if (git) {
      git(project, "init", "--quiet");
      git(project, "commit", "--allow-empty", "-m", "base");
    } else {
      writeFileSync(join(project, "inventory.txt"), "ready");
    }

    expect(await run("verification", "codex", { enabled: true })).toEqual({ code: 0, out: "", err: ready });
    const posts = rows("posts.jsonl");
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ channel: "CPROJECT", thread_ts: "1000000000.000001" });
    const calls = rows("calls");
    expect(calls.filter(call => !call.reviewer).map(call => call.attempt)).toEqual([1, 2]);
    if (git) {
      expect(calls.filter(call => call.reviewer)).toHaveLength(0);
      expect(posts[0].text).toContain("result.txt · ready 확인");
      const revision = posts[0].text.match(/Git: ([0-9a-f]{40}) \(codex\/ein-task-/u)?.[1];
      expect(revision).toBeDefined();
      expect(git(project, "show", revision + ":result.txt")).toBe("ready");
      expect(existsSync(join(project, "result.txt"))).toBe(false);
    } else {
      expect(calls.filter(call => call.reviewer).map(call => [call.attempt, call.model, call.sandbox]))
        .toEqual([[1, "resumed-model", "read-only"], [2, "resumed-model", "read-only"]]);
      expect(calls.find(call => call.reviewer && call.attempt === 1)?.warnings).toContainEqual(expect.stringContaining("테스트"));
      expect(posts[0].text).toBe("Verified project answer");
      const details = jobDetails();
      expect(details).toContain("Task Verification: approved (시도 2)");
      expect(details).toContain("1차 rework");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 12_000);

test("a fresh project-channel mention can get a conversational reply without starting a verified task", async () => {
  const { dir, run, rows } = orchestrateFixture();
  try {
    writeFileSync(join(dir, "assignment.json"), JSON.stringify({ kind: "reply", text: "천만에요." }));
    const result = await run("verification", "codex", { enabled: true }, "<@UBOT> 고마워");
    using db = new Database(join(dir, "state.sqlite"), { readonly: true });
    expect(db.query("SELECT status, project FROM jobs").all()).toEqual([{ status: "done", project: "ein" }]);
    expect(result).toEqual({ code: 0, out: "", err: ready });
    expect(rows("herdr.jsonl").filter(call => call.command === "agent prompt").map(call => call.role)).toEqual(["main"]);
    expect(db.query("SELECT id FROM verified_tasks").all()).toEqual([]);
    expect(rows("posts.jsonl").map(post => [post.channel, post.thread_ts, post.text])).toEqual([
      ["CPROJECT", "1000000001.000001", "천만에요."],
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 12_000);

test("fixture rows skip a line that is still being appended", () => {
  const { dir, rows } = orchestrateFixture();
  try {
    writeFileSync(join(dir, "calls"), '{"runner":"codex"}\n{"runner":"co');
    expect(rows("calls")).toEqual([{ runner: "codex" }]);
    appendFileSync(join(dir, "calls"), 'dex","reviewer":true}\n');
    expect(rows("calls")).toEqual([{ runner: "codex" }, { runner: "codex", reviewer: true }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a fresh project-channel work request waits for verification before posting to its thread", async () => {
  const { dir, run, rows, assign } = orchestrateFixture();
  try {
    assign({ goal: "Report inventory", criteria: ["Count ready inventory"] });
    rmSync(join(dir, "continue"));
    const execution = run("verification", "codex", { enabled: true }, "<@UBOT> report the inventory");
    try {
      await waitFor(() => rows("calls").some(call => !call.reviewer) || rows("posts.jsonl").length > 0, "inventory worker or reply");
      expect(rows("posts.jsonl")).toEqual([]);
    } finally {
      writeFileSync(join(dir, "continue"), "");
      expect(await execution).toEqual({ code: 0, out: "", err: ready });
    }
    using db = new Database(join(dir, "state.sqlite"), { readonly: true });
    expect(db.query("SELECT json_extract(spec, '$.project') AS project, phase FROM verified_tasks").all())
      .toEqual([{ project: "ein", phase: "approved" }]);
    expect(rows("posts.jsonl").map(post => [post.channel, post.thread_ts, post.text])).toEqual([
      ["CPROJECT", "1000000001.000001", "Verified project answer"],
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 12_000);

test("orchestrate returns an invalid verdict to the lead before replying to the thread", async () => {
  const { dir, assign, run, rows } = orchestrateFixture();
  try {
    assign({ goal: "Report inventory", criteria: ["Count ready inventory"] });
    const result = await run("verification", "codex", { enabled: true, verifierModel: "malformed-verifier" });
    expect(result).toEqual({ code: 0, out: "", err: ready });
    const review = rows("herdr.jsonl").find(turn => turn.verification === "review");
    expect(review?.role).toBe("main");
    expect(review?.prompt).toContain("Report inventory");
    expect(review?.prompt).toContain("유효한 판정");
    expect(rows("calls").map(call => call.reviewer)).toEqual([false, true, true]);
    expect(rows("posts.jsonl").map(post => [post.channel, post.thread_ts, post.text])).toEqual([
      ["CPROJECT", "1000000000.000001", "Inventory still needs review."],
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 12_000);

test("a verification planner can ask the owner an emoji choice before delegating", async () => {
  const { dir, run, rows } = orchestrateFixture();
  try {
    const question = "Which inventory?";
    writeFileSync(join(dir, "assignment.json"), JSON.stringify({
      kind: "ask", question, choices: { mode: "single", options: ["Ready", "All"] },
    }));
    expect(await run("verification", "codex", { enabled: true })).toEqual({ code: 0, out: "", err: ready });
    expect(rows("posts.jsonl").map(post => [post.channel, post.thread_ts, post.text])).toEqual([
      ["CPROJECT", "1000000000.000001", question + "\n\n:one: Ready\n:two: All"],
    ]);
    using db = new Database(join(dir, "state.sqlite"), { readonly: true });
    expect(db.query("SELECT status FROM jobs WHERE id = 1").get()).toEqual({ status: "waiting" });
    expect(db.query("SELECT question, mode, expectedUser FROM slack_choice_prompts").get()).toEqual({
      question, mode: "single", expectedUser: "UOWNER",
    });
    expect(db.query("SELECT id FROM verified_tasks").all()).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 12_000);
