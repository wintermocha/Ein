import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { z } from "zod";
import { createRunTurn } from "../src/orchestrator/agent-turn";
import type { TurnResult } from "../src/orchestrator/turn-contract";
import { turnFiles } from "../src/orchestrator/turn-files";
import type { SessionRef } from "../src/herdr/runners";
import { createHarness } from "./fixtures/dispatch";

test("the agent prompt follows the assigned memory scope across projects, review and neutral turns", async () => {
  const directory = mkdtempSync(join(tmpdir(), "ein-scope-"));
  const savedHome = process.env.EIN_HOME;
  const savedConfig = process.env.EIN_CONFIG;
  const env = { EIN_HOME: join(directory, "home with spaces"), EIN_CONFIG: join(directory, "slack.json") };
  process.env.EIN_HOME = relative(process.cwd(), env.EIN_HOME);
  process.env.EIN_CONFIG = relative(process.cwd(), env.EIN_CONFIG);
  const frames: unknown[] = [];
  const neutralCommands: unknown[] = [];
  const paneScopes: (string | undefined)[] = [];
  const h = createHarness(createRunTurn({
    async ensure(ref, _signal, _update, env) {
      paneScopes.push(env?.EIN_SNIFFER_EXPECT_PROJECT);
      return ref;
    },
    async prompt(_ref, prompt) {
      const header = /^EIN_TURN (.+)$/mu.exec(prompt)?.[1];
      if (!header) throw new Error("Missing turn header");
      const frame = z.object({ jobId: z.number(), attempt: z.number(), resultFile: z.string(),
        role: z.string(), memoryScope: z.looseObject({ kind: z.string() }).nullable(),
        snifferArgv: z.array(z.string()).nullable() }).parse(JSON.parse(header));
      if (frame.memoryScope?.kind !== "project") neutralCommands.push(frame.snifferArgv);
      frames.push(frame.memoryScope);
      const result = frame.role === "project" && frames.length === 2
        ? { kind: "escalate", reason: "review this handoff" } : { kind: "reply", text: "done" };
      writeFileSync(frame.resultFile, JSON.stringify({ jobId: frame.jobId, attempt: frame.attempt, result }));
    },
  }, directory, { readThread: async () => [] }));
  try {
    const scope = (projectId: string) => ({ kind: "project", projectId,
      projectRoot: "/repo/" + projectId, workingDirectory: "/repo/" + projectId,
      command: { executable: join(env.EIN_HOME, "bin", "sniffer"), env: { ...env, EIN_SNIFFER_EXPECT_PROJECT: projectId, EIN_SNIFFER_DELEGATION: "assigned" } } });
    const web = scope("web");
    const api = scope("api");
    const root = h.send("work here", { channel: "CWEB" });
    await h.dispatcher.idle();
    h.settle();
    h.send("project:api check this too", { channel: "CWEB", root });
    await h.dispatcher.idle();
    expect(frames).toEqual([web, api, null, api, web]);
    h.settle();
    h.send("continue here", { channel: "CWEB", root, user: "UOTHER" });
    await h.dispatcher.idle();
    expect(frames).toHaveLength(5);
    h.settle();
    const neutral = h.send("general question");
    await h.dispatcher.idle();
    h.settle();
    h.send("continue", { root: neutral });
    await h.dispatcher.idle();
    expect(frames.slice(5)).toEqual([null, { kind: "workspace" }]);
    expect(neutralCommands).toEqual([null, null, null]);
    expect(paneScopes).toEqual(["web", "api", undefined, "api", "web", undefined, undefined]);
  } finally {
    if (savedHome === undefined) delete process.env.EIN_HOME;
    else process.env.EIN_HOME = savedHome;
    if (savedConfig === undefined) delete process.env.EIN_CONFIG;
    else process.env.EIN_CONFIG = savedConfig;
    await h.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("explicit projects and dedicated channels route directly; each DM thread and the top-level DM have separate owners", async () => {
  const h = createHarness(async req => ({ kind: "reply", text: String(req.jobId) }));
  try {
    const root = h.send("project:web implement search", { channel: "DCHAT" });
    h.send("project:api check status", { channel: "DCHAT", root });
    h.send("investigate logs", { channel: "CAPI" });
    await h.dispatcher.idle();

    const deliveries = h.settle();
    expect(deliveries).toHaveLength(3);
    expect(deliveries.filter(row => row.channel === "DCHAT").map(row => row.threadTs))
      .toEqual(expect.arrayContaining([null, root]));
    expect(h.calls.map(req => req.role)).toEqual(["conversation", "conversation", "conversation"]);
    expect(h.calls.map(req => req.session.cwd).sort()).toEqual(["/repo/api", "/repo/api", "/repo/web"]);
    expect(new Set(h.calls.map(req => req.session.id)).size).toBe(3);

    h.send("continue", { channel: "DCHAT" });
    await h.dispatcher.idle();
    expect(h.calls[3]?.session.id).toBe(h.calls.find(req => req.session.cwd === "/repo/web")?.session.id);
  } finally {
    await h.close();
  }
});

test("a Slack history outage leaves the next turn eligible to recover the missing interval", async () => {
  const h = createHarness(async (request, _signal, _update, unavailable) => {
    if (request.jobId === 2) unavailable?.();
    return { kind: "reply", text: "done" };
  });
  try {
    const root = h.send("project:web first");
    await h.dispatcher.idle();
    h.settle();
    h.send("history unavailable", { root });
    await h.dispatcher.idle();
    const recoveredAt = h.send("history available again", { root });
    await h.dispatcher.idle();
    h.send("last request", { root });
    await h.dispatcher.idle();
    expect(h.calls.map(request => request.threadWindow?.after)).toEqual([null, root, root, recoveredAt]);
    expect(new Set(h.calls.map(request => request.session.id)).size).toBe(1);
  } finally {
    await h.close();
  }
});

test("a busy thread keeps FIFO and one logical session while three distinct workers run concurrently", async () => {
  const release = Promise.withResolvers<void>();
  const busy = Promise.withResolvers<void>();
  let peak = 0;
  let active = 0;
  const h = createHarness(async req => {
    active++;
    peak = Math.max(peak, active);
    if (active === 3) busy.resolve();
    await release.promise;
    active--;
    return { kind: "reply", text: String(req.jobId) };
  });
  try {
    const root = h.send("project:web first");
    h.send("second", { root });
    h.send("third", { root });
    for (let i = 0; i < 4; i++) h.send(`project:api independent ${i}`);
    await busy.promise;
    expect(h.calls).toHaveLength(3);
    expect(h.calls.some(req => req.input.includes("second") || req.input.includes("third"))).toBe(false);
    release.resolve();
    await h.dispatcher.idle();
    expect(peak).toBe(3);
    const thread = h.calls.filter(req => req.session.cwd === "/repo/web");
    expect(thread.map(req => req.jobId)).toEqual([1, 2, 3]);
    expect(new Set(thread.map(req => req.session.id)).size).toBe(1);
  } finally {
    release.resolve();
    await h.close();
  }
});

test("an additional project works in its own session and its result stays in the original Slack thread", async () => {
  const h = createHarness(async req => {
    if (req.role === "conversation" && req.input.includes("also inspect backend") && !req.input.includes("BACKEND_RESULT")) {
      return { kind: "assign", project: "api" };
    }
    if (req.role === "project") return { kind: "reply", text: "BACKEND_RESULT" };
    return { kind: "reply", text: req.input.includes("BACKEND_RESULT") ? "BACKEND_RESULT reviewed" : "web ready" };
  });
  try {
    const root = h.send("project:web inspect front end");
    await h.dispatcher.idle();
    h.settle();
    h.send("also inspect backend", { root });
    await h.dispatcher.idle();
    const replies = h.settle();
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({ channel: "CSHARED", threadTs: root });
    expect(replies[0]?.text).toContain("BACKEND_RESULT");
    expect(h.calls.filter(req => req.role === "project").map(req => req.session.cwd)).toEqual(["/repo/api"]);
    h.send("continue here", { root });
    await h.dispatcher.idle();
    expect(h.calls.at(-1)?.session).toEqual(h.calls[0]?.session);
    expect(h.calls.filter(req => req.role === "main")).toHaveLength(0);
  } finally {
    await h.close();
  }
});

test("restart reuses an interrupted turn's reservation and its saved native runner identity after config changes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ein-dispatch-"));
  const file = join(dir, "state.sqlite");
  const entered = Promise.withResolvers<void>();
  const first = createHarness(async (req, signal, update) => {
    update({ ...req.session, nativeId: "session-before-restart", paneId: "pane-before-restart" });
    entered.resolve();
    return new Promise<TurnResult>(resolve => signal.addEventListener("abort", () => {
      resolve({ kind: "reply", text: "obsolete late result" });
    }, { once: true }));
  }, { file, runner: "omo" });
  try {
    first.send("project:web keep this context");
    await entered.promise;
    await first.close();
    const reopened = createHarness(async () => ({ kind: "reply", text: "recovered" }), { file, runner: "codex" });
    try {
      reopened.dispatcher.wake();
      await reopened.dispatcher.idle();
      expect(reopened.calls).toHaveLength(1);
      const original = first.calls[0];
      expect(reopened.calls[0]).toMatchObject({
        jobId: original?.jobId, attempt: original?.attempt,
        session: { id: original?.session.id, runner: "omo", nativeId: "session-before-restart" },
      });
      expect(reopened.settle().map(row => row.text)).toEqual(["recovered"]);
      reopened.send("project:api new deployment");
      await reopened.dispatcher.idle();
      expect(reopened.calls.at(-1)?.session.runner).toBe("codex");
    } finally {
      await reopened.close();
    }
  } finally {
    await first.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each(["running", "clarification"])("disabling verification sends a %s plan to main for a fresh decision", async phase => {
  const dir = mkdtempSync(join(tmpdir(), "ein-plan-resume-"));
  const file = join(dir, "state.sqlite");
  const entered = Promise.withResolvers<void>();
  const first = createHarness(async (_req, signal) => {
    entered.resolve();
    if (phase === "clarification") return { kind: "ask", question: "Which release?" };
    return new Promise<TurnResult>(resolve => signal.addEventListener("abort", () =>
      resolve({ kind: "assign", project: "web", task: { goal: "review", mode: "read", criteria: ["report status"], checks: [] } }), { once: true }));
  }, { file, verification: true });
  try {
    first.send("project:web review the release", { channel: "DCHAT" });
    await entered.promise;
    if (phase === "clarification") {
      await first.dispatcher.idle();
      expect(first.settle().map(row => row.text)).toEqual(["Which release?"]);
    }
    await first.close();
    const reopened = createHarness(async () => ({ kind: "reply", text: "The review was interrupted." }), { file });
    try {
      if (phase === "clarification") reopened.send("December", { channel: "DCHAT" });
      await reopened.dispatcher.idle();
      expect(reopened.calls).toHaveLength(1);
      expect(reopened.calls[0]).toMatchObject({ role: "main", verification: "review", canAssign: false });
      expect(reopened.calls[0]?.attempt).toBeGreaterThan(first.calls[0]?.attempt ?? 0);
      expect(reopened.settle().map(row => row.text)).toEqual(["The review was interrupted."]);
    } finally { await reopened.close(); }
  } finally {
    await first.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("operator holds identify missing runner and timeout without persisting untrusted error text", async () => {
  const { RunnerError } = await import("../src/herdr/runners");
  const { SessionLostError, TurnError, TurnLimitError } = await import("../src/orchestrator/turn-files");
  const { taskSpecTooLarge } = await import("../src/orchestrator/task-spec");
  const issues = [
    new RunnerError("Missing executable on PATH: omo."),
    new TurnError("Turn result timed out; prompt delivery may already have occurred."),
    new Error("caller pasted SECRET-BEARER-DATA"),
    new RunnerError("private history SECRET-BEARER-DATA"),
    new TurnLimitError(taskSpecTooLarge),
    new SessionLostError(),
  ];
  const h = createHarness(async req => { throw issues[req.jobId - 1]; });
  try {
    for (const _ of issues) h.send("project:web request");
    await h.dispatcher.idle();
    const reasons = issues.map((_, index) => h.state.jobs.get(index + 1)?.reason);
    expect(reasons[0]).toContain("omo");
    expect(reasons[0]).toContain("PATH");
    expect(reasons[1]).toContain("timed out");
    expect(reasons[4]).toBe(taskSpecTooLarge);
    expect(reasons.at(-1)).toContain("disappeared");
    expect(reasons.every(reason => reason && !reason.includes("SECRET"))).toBe(true);
    expect(h.settle()).toHaveLength(0);
  } finally {
    await h.close();
  }
});

test("herdr holds keep the failed subcommand and code, drop untrusted text, and stay rerunnable", async () => {
  const { RunnerError } = await import("../src/herdr/runners");
  const { heldBeforeInput } = await import("../src/orchestrator/dispatch");
  const issues = [
    new RunnerError("herdr agent start failed (agent_start_failed). Check the ein server and pane."),
    new RunnerError("herdr pane run failed (2). Check the ein server and pane."),
    new RunnerError("herdr agent prompt failed (SECRET-BEARER-DATA here). Check the ein server and pane."),
  ];
  const h = createHarness(async req => { throw issues[req.jobId - 1]; });
  try {
    for (const _ of issues) h.send("project:web request");
    await h.dispatcher.idle();
    const jobs = issues.map((_, index) => h.state.jobs.get(index + 1));
    expect(jobs[0]?.reason).toStartWith("herdr agent start failed (agent_start_failed). ");
    expect(jobs[1]?.reason).toStartWith("herdr pane run failed (2). ");
    expect(jobs[2]?.reason).toBeTruthy();
    expect(jobs.some(job => job?.reason?.includes("SECRET"))).toBe(false);
    expect(jobs.every(job => job && heldBeforeInput(job))).toBe(true);
    expect(heldBeforeInput({ stage: "running/main",
      reason: "Check that the Ein herdr server is running and its pane is available." })).toBe(true);
  } finally {
    await h.close();
  }
});

test("unverified Claude sessions hold as identity failures before any input", async () => {
  const { RunnerError, claudeSessionUnreported } = await import("../src/herdr/runners");
  const { heldBeforeInput } = await import("../src/orchestrator/dispatch");
  const issues = [new RunnerError(claudeSessionUnreported), new RunnerError("Native session identity could not be verified.")];
  const h = createHarness(async req => { throw issues[req.jobId - 1]; }, { runner: "claude" });
  try {
    for (const _ of issues) h.send("project:web request");
    await h.dispatcher.idle();
    const jobs = issues.map((_, index) => h.state.jobs.get(index + 1));
    expect(jobs[0]?.reason).toContain("herdr integration install claude");
    expect(jobs[1]?.reason).toStartWith("Verify the saved claude session identity");
    expect(jobs.every(job => job && heldBeforeInput(job) && !job.reason?.includes("readiness"))).toBe(true);
  } finally {
    await h.close();
  }
});

test("after restart the shared main finishes its interrupted turn before an older newly clarified request", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ein-main-resume-"));
  const file = join(dir, "state.sqlite");
  const busy = Promise.withResolvers<void>();
  const first = createHarness(async (req, signal) => {
    if (req.jobId === 1) return { kind: "ask", question: "어느 프로젝트인가요?" };
    busy.resolve();
    return new Promise<TurnResult>(resolve => signal.addEventListener("abort", () => {
      resolve({ kind: "reply", text: "after stop" });
    }, { once: true }));
  }, { file });
  try {
    const root = first.send("로그인 실패 확인");
    await first.dispatcher.idle();
    expect(first.settle().map(d => d.threadTs)).toEqual([root]);
    first.send("이전 배포 확인");
    await busy.promise;
    first.send("웹 프로젝트", { root });
    await first.close();
    const resumed = createHarness(async () => ({ kind: "reply", text: "처리 완료" }), { file });
    try {
      await resumed.dispatcher.idle();
      expect(resumed.calls.map(req => req.jobId)).toEqual([2, 1]);
      expect(resumed.calls[0]?.attempt).toBe(first.calls[1]?.attempt);
      expect(resumed.calls[1]?.input).toContain("웹 프로젝트");
      expect(resumed.settle()).toHaveLength(2);
    } finally {
      await resumed.close();
    }
  } finally {
    await first.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

type TurnFrame = { readonly jobId: number; readonly attempt: number; readonly resultFile: string };

function turnFileList(root: string): string[] {
  return readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter(entry => statSync(join(root, entry)).isFile()).sort();
}

function fileRuntime(onPrompt: (frame: TurnFrame, prompt: string) => void) {
  return {
    async ensure(ref: SessionRef) { return ref; },
    async prompt(_ref: SessionRef, prompt: string) {
      const header = /^EIN_TURN (.+)$/mu.exec(prompt)?.[1];
      if (!header) throw new Error("Missing turn header");
      onPrompt(JSON.parse(header) as TurnFrame, prompt);
    },
  };
}

function publishResult(frame: TurnFrame, result: unknown) {
  writeFileSync(frame.resultFile, JSON.stringify({ jobId: frame.jobId, attempt: frame.attempt, result }));
}

test("committed turns keep only a claim tombstone, remove late results and drop the tombstone once retention prunes the job", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ein-turn-cleanup-"));
  const turnDir = join(dir, "turns");
  const frames = new Map<number, TurnFrame>();
  const h = createHarness(createRunTurn(fileRuntime((frame, prompt) => {
    frames.set(frame.jobId, frame);
    if (prompt.includes("TOKEN-HOLD")) return;
    publishResult(frame, prompt.includes("TOKEN-ASK") ? { kind: "ask", question: "어느 쪽인가요?" } : { kind: "reply", text: "done" });
  }), turnDir, { timeoutMs: 200, pollMs: 5, readThread: async () => [] }), { turnDir });
  try {
    // An input over 16 KiB is handed to the session through a private .input file.
    h.send("TOKEN-LONG " + "x".repeat(20 * 1024), { channel: "CWEB" });
    h.send("TOKEN-ASK", { channel: "CAPI" });
    h.send("TOKEN-HOLD", { channel: "DCHAT" });
    await h.dispatcher.idle();
    const job = (token: string) => h.calls.find(call => call.input.includes(token))!;
    const claimOf = (request: { jobId: number; attempt: number }) =>
      new RegExp(`^claims/[0-9a-f]{64}-${request.jobId}-${request.attempt}\\.json$`, "u");
    const held = job("TOKEN-HOLD");
    const done = job("TOKEN-LONG");
    const waiting = job("TOKEN-ASK");
    expect(h.state.jobs.get(held.jobId)?.status).toBe("held");
    expect(h.state.jobs.get(waiting.jobId)?.status).toBe("waiting");
    expect(h.state.jobs.get(done.jobId)?.status).toBe("done");
    const files = turnFileList(turnDir);
    const heldFiles = files.filter(file => file.startsWith("claims/") && file.includes(`-${held.jobId}-${held.attempt}.json`));
    expect(heldFiles).toHaveLength(2);
    const tombstones = files.filter(file => !heldFiles.includes(file));
    expect(tombstones).toHaveLength(2);
    expect(tombstones.some(file => claimOf(done).test(file)) && tombstones.some(file => claimOf(waiting).test(file))).toBe(true);

    // A worker that publishes after its attempt finished is cleaned by the next sweep.
    const late = frames.get(done.jobId)!;
    publishResult(late, { kind: "reply", text: "late" });
    writeFileSync(late.resultFile + ".input", "{}", { mode: 0o600 });
    h.dispatcher.cleanTurns();
    expect(turnFileList(turnDir)).toEqual(files);

    // Retention drops the tombstone of a pruned job but keeps a claim above the pruning watermark.
    h.settle();
    h.state.pruneHistory(Date.now() + 1);
    expect(h.state.jobs.get(done.jobId)).toBeUndefined();
    turnFiles(turnDir, { ...done, jobId: 999 }).reserve(60_000);
    h.dispatcher.cleanTurns();
    const remaining = turnFileList(turnDir);
    expect(remaining.filter(file => claimOf(done).test(file))).toEqual([]);
    expect(remaining.filter(file => claimOf({ jobId: 999, attempt: 1 }).test(file))).toHaveLength(1);
    expect(remaining).toHaveLength(4);
  } finally {
    await h.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a restart mid-turn keeps the reservation and result through startup cleanup and completes without a second prompt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ein-turn-restart-"));
  const turnDir = join(dir, "turns");
  const file = join(dir, "state.sqlite");
  const prompted = Promise.withResolvers<TurnFrame>();
  const options = { timeoutMs: 60_000, pollMs: 5, readThread: async () => [] };
  const first = createHarness(createRunTurn(fileRuntime(frame => prompted.resolve(frame)), turnDir, options), { file, turnDir });
  let frame: TurnFrame;
  try {
    first.send("작업해 주세요", { channel: "CWEB" });
    frame = await prompted.promise;
  } finally {
    await first.close();
  }
  publishResult(frame, { kind: "reply", text: "done" });
  const reserved = turnFileList(turnDir);
  expect(reserved).toHaveLength(3);

  const second = createHarness(createRunTurn(fileRuntime(() => {
    throw new Error("The resumed attempt must not be prompted again.");
  }), turnDir, options), { file, turnDir });
  try {
    second.dispatcher.cleanTurns();
    expect(turnFileList(turnDir)).toEqual(reserved);
    await second.dispatcher.idle();
    expect(second.state.jobs.get(frame.jobId)?.status).toBe("done");
    expect(second.settle().map(delivery => delivery.text)).toEqual(["done"]);
    expect(turnFileList(turnDir)).toEqual(reserved.filter(file => /^claims\/[0-9a-f]{64}-\d+-\d+\.json$/u.test(file)));
  } finally {
    await second.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
