import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobQueue, threadCutoff, type JobInput } from "../src/orchestrator/job-queue";
import { prepareOrchestration } from "../src/orchestrator/orchestrator";
import { exitObservedAtStop, supervisionOf } from "./fixtures/interrupted-handover";
import type { VerificationEvidence } from "../src/orchestrator/verification-ledger";
import { installLessonRecorder, isolateLessonEnvironment } from "./fixtures/lesson-recorder";

let directory: string;
let database: Database;
let queue: JobQueue;
let restoreLessonEnvironment: () => void;

function open(): void {
  database = new Database(join(directory, "test.db"), { strict: true });
  queue = new JobQueue(database);
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "ein-jobs-"));
  restoreLessonEnvironment = isolateLessonEnvironment(directory);
  open();
});
afterEach(() => {
  database.close();
  restoreLessonEnvironment();
  rmSync(directory, { recursive: true, force: true });
});

function input(key: string, root = "1", user = "owner", ts = "5.000001"): JobInput {
  return { key, ts, text: key, conversation: JSON.stringify(["T", "C", root]),
    channel: "C", threadTs: root, source: "mention", user };
}

test("FIFO heads and their original attempts survive reopening, held work blocks only its own thread", () => {
  queue.enqueue(input("A"));
  queue.enqueue(input("A"));
  queue.enqueue(input("B"));
  queue.enqueue(input("C", "2"));
  const [a, c] = queue.ready();
  expect([a?.key, c?.key]).toEqual(["A", "C"]);
  const running = queue.advance(a!.id, a!.attempt, { stage: "main", sessionId: "m", context: "s" })!;
  expect(queue.advance(running.id, a!.attempt, { stage: "late" })).toBeUndefined();
  database.close();
  open();
  expect(queue.ready()[0]).toEqual(running);

  queue.answer(running.id, a!.attempt, "late answer");
  expect(queue.claimDelivery(Date.now())).toBeNull();
  queue.hold(c!.id, c!.attempt, "missing runner");
  queue.enqueue(input("D", "2"));
  expect(queue.get(c!.id)?.reason).toBe("missing runner");
  queue.answer(running.id, running.attempt, "reply");
  queue.answer(running.id, running.attempt, "replay");
  expect(queue.ready().map(job => job.key)).toEqual(["B"]);
  const delivery = queue.claimDelivery(Date.now())!;
  expect(delivery.text).toBe("reply");
  queue.settleDelivery(delivery.id, { kind: "sent", ts: "9.0" });
  expect(queue.claimDelivery(Date.now())).toBeNull();
});

test("clarification bypasses queued work from a different user and preserves the decision through restart", () => {
  queue.enqueue(input("what?"));
  const first = queue.ready()[0]!;
  const deciding = queue.advance(first.id, first.attempt, {
    stage: "running/main", project: "web", sessionId: "M", context: "partial result",
  })!;
  queue.enqueue(input("outsider", "1", "other", "10.000020"));
  queue.enqueue(input("earlier independent request", "1", "owner", "9.999999"));
  queue.ask(deciding.id, deciding.attempt, "which project?");
  expect(queue.ready()).toEqual([]);
  expect(queue.get(first.id)?.status).toBe("waiting");
  database.close();
  open();
  queue.enqueue(input("web", "1", "owner", "10.000011"));
  expect(queue.ready()).toEqual([]);
  const sent = queue.claimDelivery(Date.now())!;
  queue.settleDelivery(sent.id, { kind: "sent", ts: "10.000010" });
  const resumed = queue.ready()[0]!;
  expect(resumed).toMatchObject({ stage: "main", sessionId: "M", project: "web", attempt: deciding.attempt + 1,
    context: "partial result", clarification: JSON.stringify([{ question: "which project?", answer: "web", ts: "10.000011" }]) });
  queue.ask(resumed.id, resumed.attempt, "confirm?");
  const confirmation = queue.claimDelivery(Date.now())!;
  queue.settleDelivery(confirmation.id, { kind: "sent", ts: "11.4" });
  queue.enqueue(input("again", "1", "owner", "11.400001"));
  const latest = queue.ready()[0]!;
  expect(latest.attempt).toBe(resumed.attempt + 1);
  expect(JSON.parse(latest.clarification!)).toEqual([
    { question: "which project?", answer: "web", ts: "10.000011" },
    { question: "confirm?", answer: "again", ts: "11.400001" },
  ]);
  expect(threadCutoff(latest)).toBe("11.400001");
  expect(threadCutoff({ ...latest, clarification: '[{"question":"old?","answer":"yes"}]' })).toBe(first.ts);
  queue.answer(latest.id, latest.attempt, "finished");
  const head = queue.ready()[0]!;
  expect(head.text).toBe("outsider");
  queue.answer(head.id, head.attempt, "guest response");
  expect(queue.ready()[0]?.text).toBe("earlier independent request");
  expect(queue.history(first.conversation, 100, "owner")).toEqual([{ user: "owner", text: "what?", answer: "finished" }]);
});

test("a failed delivery insertion rolls back finishing and clarification", () => {
  queue.enqueue(input("request"));
  const job = queue.ready()[0]!;
  database.exec("CREATE TRIGGER fail BEFORE INSERT ON slack_deliveries BEGIN SELECT RAISE(ABORT,'disk full'); END");
  expect(() => queue.ask(job.id, job.attempt, "why?")).toThrow("disk full");
  expect(() => queue.answer(job.id, job.attempt, "done")).toThrow("disk full");
  expect(queue.get(job.id)).toEqual(job);
  expect(queue.claimDelivery(Date.now())).toBeNull();
});

test("thread context cursors advance only forward per session and conversation across restarts", () => {
  // Reopening a database created before thread context support adds the cursor table.
  database.exec("DROP TABLE thread_cursors");
  database.close();
  open();
  expect(queue.threadCursor("thread", "assigned")).toBeNull();
  for (const ts of ["9.999999", "10.2", "10.100001", "10.200000"]) {
    queue.withThreadCursor("thread", "assigned", ts, () => {});
  }
  queue.withThreadCursor("other", "assigned", "4.1", () => {});
  queue.withThreadCursor("thread", "main", "5.1", () => {});
  database.close();
  open();
  expect(queue.threadCursor("thread", "assigned")).toBe("10.2");
  expect(queue.threadCursor("thread", "main")).toBe("5.1");
  expect(queue.threadCursor("other", "assigned")).toBe("4.1");
  expect(queue.threadCursor("other", "main")).toBeNull();
});

test("a failed thread cursor write rolls back the job outcome and its Slack delivery", () => {
  queue.enqueue(input("request"));
  const job = queue.ready()[0]!;
  database.exec("CREATE TRIGGER fail BEFORE INSERT ON thread_cursors BEGIN SELECT RAISE(ABORT,'disk full'); END");
  expect(() => queue.withThreadCursor(job.conversation, "worker", job.ts,
    () => queue.answer(job.id, job.attempt, "done"))).toThrow("disk full");
  expect(queue.threadCursor(job.conversation, "worker")).toBeNull();
  expect(queue.get(job.id)).toEqual(job);
  expect(queue.claimDelivery(Date.now())).toBeNull();
});

test("session runner and directory remain pinned, and each conversation preserves its first project", () => {
  const installation = queue.installationId;
  const session = queue.reserveSession({ id: "agent-1", runner: "codex", cwd: "/web" });
  queue.updateSession({ ...session, paneId: "pane-123", nativeId: "native-44" });
  queue.bindProject("thread", "web");
  database.close();
  open();
  expect(queue.installationId).toBe(installation);
  const fresh = new Database(":memory:");
  try {
    expect(new JobQueue(fresh).installationId).not.toBe(installation);
  } finally {
    fresh.close();
  }
  queue.bindProject("thread", "api");
  expect(queue.projectFor("thread")).toBe("web");
  expect(queue.reserveSession({ id: session.id, runner: "claude", cwd: "/api" }))
    .toEqual({ ...session, paneId: "pane-123", nativeId: "native-44" });
  queue.updateSession({ ...session, paneId: "replacement" });
  expect(queue.session(session.id)).toEqual({ ...session, paneId: "replacement", nativeId: "native-44" });
  expect(() => queue.updateSession({ ...session, nativeId: "different" })).toThrow();
  expect(() => queue.updateSession({ ...session, runner: "claude", cwd: "/api" })).toThrow();
  expect(queue.session("absent")).toBeUndefined();
});

test("agent reply and clarification text are redacted before persisting or forwarding them", () => {
  queue.enqueue(input("request"));
  const first = queue.ready()[0]!;
  queue.ask(first.id, first.attempt, "token xoxb-test");
  const ask = queue.claimDelivery(Date.now())!;
  expect(ask.text).toBe("token [REDACTED]");
  expect(queue.get(first.id)?.question).toBe(ask.text);
  queue.settleDelivery(ask.id, { kind: "sent", ts: "5.000002" });
  queue.enqueue(input("yes", "1", "owner", "6.000001"));
  const resumed = queue.ready()[0]!;
  queue.answer(resumed.id, resumed.attempt, "Bearer example password=hunterfake\npassword: string\nconst token = readToken();\nconst secret: string = \"hunter2\";\nconst password: string;");
  // An explicit assignment wins over a code-looking value; only code shown by its context stays.
  const stored = "Bearer [REDACTED] password=[REDACTED]\npassword: [REDACTED]\nconst token = readToken();\nconst secret: string = \"[REDACTED]\";\nconst password: string;";
  expect(queue.claimDelivery(Date.now())!.text).toBe(stored);
  expect(queue.history(first.conversation, 100)[0]?.answer).toBe(stored);
});

const verificationSpec = { project: "web", goal: "Publish index", mode: "write" as const,
  checks: [{ path: "index.html" }], criteria: [] };
const mainSession = { runner: "claude", model: "sonnet" } as const;

test("verified rework resumes with its artifact and only the approved attempt can release its thread", async () => {
  queue.enqueue(input("publish"));
  queue.enqueue(input("same thread"));
  const job = queue.ready()[0]!;
  queue.verification.delegate(job, { spec: verificationSpec, cwd: directory, worker: "codex", main: mainSession, bindProject: true });
  expect(queue.projectFor(job.conversation)).toBe("web");
  const running = queue.ready()[0]!;
  const first = queue.verification.claim(running)!;
  await queue.verification.retry(first, "missing heading");
  database.close();
  open();
  queue.verification.recover(true);
  expect(queue.ready().map(head => head.id)).toEqual([job.id]);
  const second = queue.verification.claim(queue.ready()[0]!)!;
  expect(second).toMatchObject({ id: first.id, attempt: 2, feedback: "missing heading", runner: "codex", main: mainSession });
  queue.verification.approve(first, "obsolete", "r1");
  expect(queue.claimDelivery(Date.now())).toBeNull();

  database.exec("CREATE TRIGGER fail BEFORE INSERT ON slack_deliveries BEGIN SELECT RAISE(ABORT,'disk full'); END");
  expect(() => queue.verification.approve(second, "published", "r2")).toThrow("disk full");
  database.exec("DROP TRIGGER fail");
  queue.verification.approve(second, "published", "r2");
  queue.verification.approve(second, "duplicate", "r2");
  expect(queue.ready().map(head => head.key)).toEqual(["same thread"]);
  const sent = queue.claimDelivery(Date.now())!;
  expect(sent).toMatchObject({ channel: job.channel, threadTs: job.threadTs, text: "published" });
  queue.settleDelivery(sent.id, { kind: "sent", ts: "10.0" });
  expect(queue.claimDelivery(Date.now())).toBeNull();
});

test.each(["structured evidence", "feedback fallback"] as const)("verification retry records rework reasons from %s", async (source) => {
  const output = installLessonRecorder(directory);
  const spec = { ...verificationSpec, criteria: ["Heading explains the purpose", "Footer identifies the author"] };
  queue.enqueue(input("publish"));
  const [job] = queue.ready();
  if (!job) throw new Error("Missing fixture job");
  queue.verification.delegate(job, { spec, cwd: directory, worker: "codex", main: mainSession, bindProject: false });
  const [running] = queue.ready();
  const task = running && queue.verification.claim(running);
  if (!task) throw new Error("Missing fixture verification claim");
  const command = ["check", "heading"];
  const evidence: VerificationEvidence | undefined = source === "structured evidence" ? {
    revision: null,
    checks: [
      { path: "index.html", matched: false, hash: "" },
      { command, matched: false, exitCode: 1, stdout: "", stderr: "" },
      { path: "footer.html", matched: true, hash: "" },
    ],
    verifier: { runner: "codex", model: null, decision: "rework", findings: [
      { criterion: 0, met: false, evidence: "Heading is empty" },
      { criterion: 1, met: true, evidence: "Footer has an author" },
    ] },
  } : undefined;
  const feedback = "Add a heading";

  await queue.verification.retry(task, feedback, evidence);

  const [project, payload] = (await Bun.file(output).text()).split("\n");
  expect(project).toBe("web");
  expect(JSON.parse(payload ?? "")).toEqual({
    kind: "rework", source: { session: "orchestrate", message: "1", task: task.id },
    reasons: evidence ? [{ path: "index.html" }, { command }, { criterion: "Heading explains the purpose" }] : [{ feedback }],
  });
});

test("restart hands an interrupted task over only after its recorded worker group is gone", async () => {
  queue.enqueue(input("interrupted"));
  const [job] = queue.ready();
  queue.verification.delegate(job!, { spec: verificationSpec, cwd: directory, worker: "codex", main: mainSession, bindProject: false });
  const task = queue.verification.claim(queue.get(job!.id)!)!;
  const worker = spawn("/bin/sleep", ["600"], { detached: true, stdio: "ignore" });
  await once(worker, "spawn");
  const group = worker.pid!;
  try {
    queue.verification.setProcessGroup(task.id, group);
    database.close();
    open();
    const interrupted = queue.verification.recover(true);
    expect(interrupted).toEqual([{ id: task.id, attempt: 1, processGroup: group }]);
    expect(queue.get(job!.id)?.stage).toBe("verification");
    const handover = queue.verification.handOverInterrupted(interrupted[0]!, AbortSignal.timeout(5000));
    // The sleep is the group's only member, and this handle cannot signal it once it has been reaped.
    worker.kill("SIGKILL");
    expect(await handover).toBe(true);
    const review = queue.get(job!.id)!;
    expect(review.stage).toBe("verification-review");
    expect(review.context).toContain("수신기가 재시작됐습니다.");
  } finally {
    worker.kill("SIGKILL");
  }
});

test("stopping orchestrate during a restart handover waits for it and leaves the task for the next start", async () => {
  queue.enqueue(input("interrupted"));
  const [job] = queue.ready();
  queue.verification.delegate(job!, { spec: verificationSpec, cwd: directory, worker: "codex", main: mainSession, bindProject: false });
  const task = queue.verification.claim(queue.get(job!.id)!)!;
  const worker = spawn("/bin/sleep", ["600"], { detached: true, stdio: "ignore" });
  await once(worker, "spawn");
  try {
    queue.verification.setProcessGroup(task.id, worker.pid!);
    database.close();
    open();
    using probe = exitObservedAtStop();
    using supervision = supervisionOf(queue.verification);
    let fatal = 0;
    const orchestration = prepareOrchestration({
      config: { team: "T", appId: "A", botUser: "UBOT", ownerUser: "owner", blockedUsers: [], watchChannels: [],
        otherUserReplyRate: {}, projects: {}, stateFile: join(directory, "test.db"), taskVerification: { enabled: true } },
      runner: "codex", queue, botToken: "xoxb-test", signal: new AbortController().signal, onFatal: () => { fatal++; },
    });
    orchestration.start();
    await probe.probing;
    await orchestration.stop();
    expect(supervision.settled).toBe(true);
    expect(fatal).toBe(0);
    expect(queue.get(job!.id)?.stage).toBe("verification");
    expect(database.query("SELECT phase, processGroup FROM verified_tasks WHERE id = ?").get(task.id))
      .toEqual({ phase: "running", processGroup: worker.pid! });
  } finally {
    worker.kill("SIGKILL");
  }
});

test("restart escalates interrupted verification and disabling it returns pending jobs for main review", () => {
  queue.enqueue(input("interrupted", "1"));
  queue.enqueue(input("pending", "2"));
  const [first, second] = queue.ready();
  for (const job of [first!, second!]) {
    queue.verification.delegate(job, { spec: verificationSpec, cwd: directory, worker: "codex", main: mainSession, bindProject: false });
  }
  const interrupted = queue.verification.claim(queue.get(first!.id)!)!;
  database.close();
  open();
  queue.verification.recover(true);
  const review = queue.get(first!.id)!;
  expect(review.stage).toBe("verification-review");
  expect(review.context).toContain("codex/ein-task-" + interrupted.id);
  expect(queue.get(second!.id)?.stage).toBe("verification");
  queue.verification.approve(interrupted, "late answer", "r1");
  expect(queue.claimDelivery(Date.now())).toBeNull();
  queue.verification.recover(false);
  queue.verification.recover(false);
  expect(queue.get(first!.id)).toEqual(review);
  expect(queue.get(second!.id)?.stage).toBe("verification-review");
  expect(queue.verification.claim(queue.get(second!.id)!)).toBeUndefined();
});
