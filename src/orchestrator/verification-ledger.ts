import type { Database } from "bun:sqlite";
import { join } from "node:path";
import { recordLesson, snifferEnvironment } from "../memory/sniffer";
import { createHash, randomUUID } from "node:crypto";
import { mainSession, type MainSession, type Runner } from "../config";
import { redactCredentials } from "../redaction";
import type { ProgressTransition } from "../slack/progress-store";
import type { CheckEvidence } from "./task-checks";
import { hostBootId } from "./host-boot-id";
import { storedTaskSpec, type TaskSpec } from "./task-spec";
import { waitForGroupExit } from "./worker-process";

type Row = {
  id: string; receipt: string; spec: string; cwd: string; runner: Runner; attempt: number; feedback: string;
};
export type VerificationTask = Omit<Row, "spec"> & { spec: TaskSpec; request: string; main: MainSession | null };
export type VerificationEvidence = {
  revision: string | null;
  memoryHash?: string;
  checks: CheckEvidence[];
  skipped?: { command: string[]; reason: string }[];
  verifier?: { runner: Runner; model: string | null; decision: string; findings: { criterion: number; met: boolean; evidence: string }[] };
};

export const restartNotice = "수신기가 재시작됐습니다. 중단된 작업의 산출물을 확인하세요.";

/** A running task whose worker group may still be alive after the previous receiver stopped. */
export type InterruptedWorker = { readonly id: string; readonly attempt: number; readonly processGroup: number };

export type InterruptedEvents = {
  /** A task was handed over. */
  changed(): void;
  /** A task stays held; the notice is for the operator. */
  held(notice: string): void;
  failed(error: unknown): void;
};

/** Commits each verification decision together with its owner's delivery or review transition. */
export abstract class VerificationLedger {
  constructor(protected readonly db: Database, protected readonly session: string,
    protected readonly report: (receipt: string, change: ProgressTransition) => void) {
    db.exec(`CREATE TABLE IF NOT EXISTS verified_tasks (
      id TEXT PRIMARY KEY, session TEXT NOT NULL, receipt TEXT UNIQUE NOT NULL, spec TEXT NOT NULL,
      cwd TEXT NOT NULL, runner TEXT NOT NULL, phase TEXT NOT NULL DEFAULT 'pending',
      attempt INTEGER NOT NULL DEFAULT 1, feedback TEXT NOT NULL DEFAULT '', revision TEXT, answerHash TEXT,
      escalation TEXT UNIQUE, mainSession TEXT
    ); CREATE INDEX IF NOT EXISTS verified_pending ON verified_tasks(session, phase);
    CREATE TABLE IF NOT EXISTS verification_attempts (
      task TEXT NOT NULL, attempt INTEGER NOT NULL, outcome TEXT NOT NULL, evidence TEXT, feedback TEXT,
      PRIMARY KEY (task, attempt)
    );`);
    const columns = new Set(db.query<{ name: string }, []>("PRAGMA table_info(verified_tasks)").all().map(column => column.name));
    for (const [name, type] of Object.entries({
      mainSession: "TEXT", processGroup: "INTEGER", processGroupBootId: "TEXT", groupCleanup: "TEXT",
    })) {
      if (!columns.has(name)) db.exec(`ALTER TABLE verified_tasks ADD COLUMN ${name} ${type}`);
    }
  }

  /** Records the live worker group so a restart can confirm it is gone before handing the task over. */
  setProcessGroup(id: string, pgid: number | null): void {
    this.db.query("UPDATE verified_tasks SET processGroup = ?, processGroupBootId = ?, groupCleanup = ? WHERE session = ? AND id = ?")
      .run(pgid, pgid === null ? null : hostBootId(), pgid === null ? "exited" : null, this.session, id);
  }

  /** Marks every recorded group unverified. A reboot ended the old ones, so only same or unknown boots need a probe. */
  protected recoverProcessGroups(): void {
    const bootId = hostBootId();
    this.db.transaction(() => {
      const groups = this.db.query<{id: string; processGroup: number; processGroupBootId: string | null}, [string]>(`UPDATE verified_tasks
        SET groupCleanup = 'unverified' WHERE session = ? AND processGroup IS NOT NULL
        RETURNING id, processGroup, processGroupBootId`).all(this.session);
      for (const group of groups) {
        // A PGID can identify an unrelated group after a reboot. Unknown boots still require an exit probe.
        if (bootId && group.processGroupBootId && group.processGroupBootId !== bootId) {
          this.confirmGroupExit(group.id, group.processGroup);
        }
      }
    })();
  }

  /** Clears an unverified group whose exit was confirmed; returns the task's phase when this call cleared it. */
  confirmGroupExit(id: string, pgid: number): { phase: string; receipt: string } | undefined {
    return this.db.query<{phase: string; receipt: string}, [string, string, number]>(`UPDATE verified_tasks
      SET processGroup = NULL, processGroupBootId = NULL, groupCleanup = 'exited'
      WHERE session = ? AND id = ? AND processGroup = ? AND groupCleanup = 'unverified' RETURNING phase, receipt`)
      .get(this.session, id, pgid) ?? undefined;
  }

  protected insert(task: Pick<Row, "id" | "receipt" | "spec" | "cwd" | "runner">, main?: MainSession) {
    this.db.query("INSERT INTO verified_tasks(id, session, receipt, spec, cwd, runner, mainSession) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(task.id, this.session, task.receipt, task.spec, task.cwd, task.runner, main ? JSON.stringify(main) : null);
  }

  protected claimReceipt(receipt: string, request: string): VerificationTask | undefined {
    const row = this.db.query<Row & {mainSession: string | null}, [string, string]>(`UPDATE verified_tasks SET phase = 'running'
      WHERE session = ? AND receipt = ? AND phase = 'pending'
      RETURNING id, receipt, spec, cwd, runner, mainSession, attempt, feedback`).get(this.session, receipt);
    if (!row) return;
    this.report(row.receipt, row.attempt > 1 ? { phase: "rework", attempt: row.attempt - 1 } : { phase: "running" });
    const { mainSession: main, ...task } = row;
    return { ...task, request, spec: storedTaskSpec.parse(JSON.parse(row.spec)), main: main ? mainSession.parse(JSON.parse(main)) : null };
  }

  private record(id: string, attempt: number, outcome: string, feedback: string, evidence?: VerificationEvidence) {
    this.db.query("INSERT INTO verification_attempts(task, attempt, outcome, feedback, evidence) VALUES (?, ?, ?, ?, ?)")
      .run(id, attempt, outcome, redactCredentials(feedback), evidence ? JSON.stringify(evidence, (_key, value: unknown) =>
        typeof value === "string" ? redactCredentials(value) : value) : null);
  }

  markVerifying(task: VerificationTask): void {
    const active = this.db.query<{ id: string }, [string, string, number]>(
      "SELECT id FROM verified_tasks WHERE session = ? AND id = ? AND phase = 'running' AND attempt = ?",
    ).get(this.session, task.id, task.attempt);
    if (active) this.report(task.receipt, { phase: "verifying", attempt: task.attempt });
  }

  async retry(task: VerificationTask, feedback: string, evidence?: VerificationEvidence) {
    const recorded = this.db.transaction(() => {
      const updated = this.db.query(`UPDATE verified_tasks SET phase = 'pending', attempt = attempt + 1, feedback = ?
        WHERE session = ? AND id = ? AND phase = 'running' AND attempt = ?`)
        .run(redactCredentials(feedback), this.session, task.id, task.attempt);
      if (updated.changes) {
        this.record(task.id, task.attempt, "rework", feedback, evidence);
        this.report(task.receipt, { phase: "rework", attempt: task.attempt });
      }
      return updated.changes > 0;
    })();
    if (!recorded || !task.spec.project) return;
    const checks = evidence?.checks.filter(check => !check.matched).map(check =>
      "path" in check ? { path: check.path } : { command: check.command }) ?? [];
    const criteria = evidence?.verifier?.findings.flatMap(finding => {
      const criterion = task.spec.criteria[finding.criterion];
      return !finding.met && criterion ? [{ criterion }] : [];
    }) ?? [];
    const reasons = [...checks, ...criteria];
    await recordLesson(task.spec.project, {
      kind: "rework", source: { session: this.session, message: String(task.attempt), task: task.id },
      reasons: reasons.length ? reasons : [{ feedback }],
    });
  }

  protected abstract deliver(task: VerificationTask, answer: string, digest: string): void;

  approve(task: VerificationTask, answer: string, revision: string | null, evidence?: VerificationEvidence) {
    this.db.transaction(() => {
      const digest = createHash("sha256").update(answer).digest("hex");
      const updated = this.db.query(`UPDATE verified_tasks SET phase = 'approved', revision = ?, answerHash = ?, feedback = ''
        WHERE session = ? AND id = ? AND phase = 'running' AND attempt = ?`).run(revision, digest, this.session, task.id, task.attempt);
      if (!updated.changes) return;
      this.record(task.id, task.attempt, "approved", "", evidence);
      this.deliver(task, answer, digest);
    })();
  }

  protected abstract requestReview(original: string, escalation: string, id: string, context: string): void;

  escalate(id: string, attempt: number, reason: string, evidence?: VerificationEvidence) {
    this.handoff(id, attempt, reason, false, evidence);
  }

  escalatePausedExit(id: string, attempt: number, reason: string, evidence?: VerificationEvidence) {
    return this.handoff(id, attempt, reason, false, evidence, true);
  }

  protected handoff(id: string, attempt: number, reason: string, confirmed: boolean, evidence?: VerificationEvidence, pausedExit = false): boolean {
    // Only this narrow path may hand off from a paused live worker; queued
    // pauses and unverified process groups cannot end through this transition.
    const condition = pausedExit
      ? "phase IN ('paused','resume_pending') AND pausedFrom = 'running' AND processGroup IS NULL"
      : confirmed ? "phase = 'awaiting_approval'" : "phase IN ('running','pending')";
    const clearPause = pausedExit ? ", pausedFrom = NULL, holdReason = NULL" : "";
    return this.db.transaction(() => {
      const receipt = randomUUID();
      const row = this.db.query<{receipt: string; spec: string}, [string, string, string, number]>(
        `UPDATE verified_tasks SET phase = 'escalated', escalation = ?${clearPause} WHERE session = ? AND id = ? AND attempt = ?
          AND ${condition} RETURNING receipt, spec`)
        .get(receipt, this.session, id, attempt);
      if (!row) return false;
      this.record(id, attempt, "escalated", reason, evidence);
      const spec = storedTaskSpec.parse(JSON.parse(row.spec));
      const artifact = this.session === "orchestrate"
        ? (spec.mode === "write" ? "\n작업 브랜치: codex/ein-task-" + id : "")
        : "\n전용 작업 폴더: " + join(snifferEnvironment().EIN_HOME, "task-worktrees", id);
      const context = "Task Verification " + id + " · " + attempt + "차 · " + spec.goal + artifact + "\n" + reason;
      this.requestReview(row.receipt, receipt, id, redactCredentials(context));
      return true;
    })();
  }

  /**
   * Escalates interrupted tasks, except running ones whose recorded group may still run: those are returned for
   * `superviseInterrupted`. Call after `recoverProcessGroups`, which already released groups of an earlier boot.
   */
  recover(enabled: boolean): InterruptedWorker[] {
    return this.db.transaction(() => {
      const interrupted = this.db.query<InterruptedWorker, [string]>(`SELECT id, attempt, processGroup FROM verified_tasks
        WHERE session = ? AND phase = 'running' AND processGroup IS NOT NULL`).all(this.session);
      const deferred = new Set(interrupted.map(task => task.id));
      const tasks = this.db.query<{id: string; attempt: number}, [string, number]>(
        `SELECT id, attempt FROM verified_tasks WHERE session = ? AND (phase = 'running' OR (phase = 'pending' AND ? = 0))`)
        .all(this.session, Number(enabled));
      for (const task of tasks) {
        if (!deferred.has(task.id)) this.escalate(task.id, task.attempt, enabled ? restartNotice : "설정에서 Task Verification이 꺼졌습니다.");
      }
      return interrupted;
    })();
  }

  /**
   * Hands an interrupted task to the main session once its saved group is gone. The guard kills the group when
   * the receiver dies, but asynchronously, so a fast restart can arrive first. The saved PGID is only probed,
   * never signalled. False keeps the task held. A stop rejects with the abort reason and leaves the task untouched
   * for the next start, even when the in-flight probe observed the exit after the stop.
   */
  async handOverInterrupted(task: InterruptedWorker, signal: AbortSignal): Promise<boolean> {
    if (!await waitForGroupExit(task.processGroup, 5000, signal)) return false;
    signal.throwIfAborted();
    this.db.transaction(() => {
      this.confirmGroupExit(task.id, task.processGroup);
      this.escalate(task.id, task.attempt, restartNotice);
    })();
    return true;
  }

  /**
   * Confirms every interrupted task in the background; settles once each is handed over, reported held, or stopped.
   * Never rejects. Receivers must await it before closing the database.
   */
  superviseInterrupted(tasks: readonly InterruptedWorker[], signal: AbortSignal, events: InterruptedEvents): Promise<void> {
    return Promise.all(tasks.map(task => this.handOverInterrupted(task, signal).then(confirmed => {
      if (confirmed) events.changed();
      else events.held(`작업 ${task.id}의 이전 워커 프로세스 그룹 종료를 확인하지 못해 메인 세션 이관을 보류합니다. 그룹이 종료된 뒤 수신기를 다시 시작하세요.`);
    }, (error: unknown) => {
      if (!signal.aborted) events.failed(error);
    }))).then(() => {});
  }
}
