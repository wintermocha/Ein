import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobQueue, type JobInput } from "../src/orchestrator/job-queue";
import { ProgressStore } from "../src/slack/progress-store";

function receiver(path: string) {
  const db = new Database(path, { strict: true });
  const jobs = new JobQueue(db);
  const progress = new ProgressStore(db, jobs.installationId);
  jobs.setProgress(progress);
  return { db, jobs, corrections: jobs.corrections, progress, [Symbol.dispose]: () => db.close() };
}

const original: JobInput = { key: "original", conversation: "thread", channel: "C1", threadTs: "1.000001",
  ts: "1.000002", source: "own-thread", user: "owner", text: "build" };

function running(jobs: JobQueue, input = original) {
  jobs.enqueue(input);
  const job = jobs.ready().find(row => row.key === input.key)!;
  const pinned = jobs.advance(job.id, job.attempt, { stage: "running/project", sessionId: "pane-session" })!;
  return { jobId: pinned.id, attempt: pinned.attempt, sessionId: "pane-session" };
}

test("a claimed correction survives a receiver restart as a read-only receipt; the next correction waits", () => {
  const dir = mkdtempSync(join(tmpdir(), "ein-corrections-"));
  try {
    const path = join(dir, "state.db");
    const first = { ...original, key: "first", ts: "2.000001", text: "edited target" };
    const second = { ...original, key: "second", ts: "2.000002", text: "edited date" };
    const { turn, claimedId } = (() => {
      using app = receiver(path);
      const turn = running(app.jobs);
      app.corrections.submit(turn.jobId, first);
      app.corrections.submit(turn.jobId, second);
      const claimed = app.corrections.claim(turn)!;
      expect(claimed.text).toBe(first.text);
      return { turn, claimedId: claimed.id };
    })();
    using restarted = receiver(path);
    restarted.corrections.recover();
    restarted.corrections.submit(turn.jobId, first);
    expect(restarted.corrections.claim(turn)).toBeUndefined();
    expect(restarted.corrections.awaiting(turn)).toEqual({ id: claimedId });
    restarted.corrections.settle(claimedId, "pending");
    expect(restarted.corrections.claim(turn)).toBeUndefined();
    restarted.corrections.settle(claimedId, "confirmed");
    restarted.corrections.settle(claimedId, "uncertain");
    expect(restarted.progress.get("correction:first")?.detail).toContain("전달 확인");
    expect(restarted.corrections.prior(turn.jobId, turn.attempt)).toEqual([]);
    expect(restarted.corrections.awaiting(turn)).toBeUndefined();
    const next = restarted.corrections.claim(turn)!;
    expect(next.text).toBe(second.text);
    restarted.corrections.settle(next.id, "unsupported");
    expect(restarted.progress.get("correction:second")?.detail).toContain("새 요청");
    expect(restarted.corrections.claim(turn)).toBeUndefined();
    const appended = { ...second, key: "third", text: "use Bearer fixture-token" };
    restarted.corrections.submit(turn.jobId, appended);
    restarted.corrections.settle(restarted.corrections.claim(turn)!.id, "confirmed");
    const handoff = restarted.jobs.advance(turn.jobId, turn.attempt, { stage: "running/project", sessionId: "next-session" })!;
    expect(restarted.corrections.prior(turn.jobId, handoff.attempt)).toEqual([first.text, "use Bearer [REDACTED]"]);
    restarted.jobs.answer(turn.jobId, handoff.attempt, "done");
    expect(restarted.corrections.prior(turn.jobId, handoff.attempt)).toEqual([]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("moving a job to another turn ends old corrections without applying them to the new session", () => {
  using app = receiver(":memory:");
  const turn = running(app.jobs);
  app.corrections.submit(turn.jobId, { ...original, key: "submitted", ts: "2.1" });
  app.corrections.submit(turn.jobId, { ...original, key: "waiting", ts: "2.2" });
  const claimed = app.corrections.claim(turn)!;
  app.corrections.settle(claimed.id, "pending");
  expect(app.corrections.awaiting(turn)).toEqual({ id: claimed.id });
  const next = app.jobs.advance(turn.jobId, turn.attempt, { stage: "running/summary", sessionId: "review" })!;
  expect(app.progress.get("correction:submitted")?.detail).toContain("전달 미확인");
  expect(app.progress.get("correction:waiting")?.detail).toContain("미전달");
  expect(app.corrections.awaiting(turn)).toBeUndefined();
  expect(app.corrections.claim({ jobId: next.id, attempt: next.attempt, sessionId: "review" })).toBeUndefined();
  app.corrections.settle(claimed.id, "confirmed");
  expect(app.progress.get("correction:submitted")?.phase).toBe("held");
});

test("a top-level DM job accepts a correction in its exact root thread, but never from a sibling thread or another author", () => {
  using app = receiver(":memory:");
  const dm: JobInput = { ...original, channel: "D1", conversation: "dm", source: "dm", threadTs: null };
  const turn = running(app.jobs, dm);
  for (const input of [
    { key: "sibling", threadTs: "2.0", user: dm.user, ts: "3.0" },
    { key: "foreign", threadTs: dm.ts, user: "other", ts: "3.1" },
    { key: "earlier", threadTs: dm.ts, user: dm.user, ts: "1.000001" },
  ]) {
    app.corrections.submit(turn.jobId, { ...dm, ...input });
    expect(app.progress.get("correction:" + input.key)?.phase).toBe("held");
    expect(app.corrections.claim(turn)).toBeUndefined();
  }
  app.corrections.submit(turn.jobId, { ...dm, key: "accepted", threadTs: dm.ts, ts: "3.2", text: "use A" });
  expect(app.corrections.claim(turn)?.text).toBe("use A");
  expect(app.progress.get("correction:accepted")?.threadTs).toBe(dm.ts);
});
