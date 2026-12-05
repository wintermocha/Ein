import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { mainSession, SetupError, type MainSession, type Runner } from "../config";
import type { DeliveryStore } from "../slack/delivery-store";
import type { ProgressStore } from "../slack/progress-store";
import { redactCredentials } from "../redaction";
import { taskSpec, type TaskSpec } from "./task-spec";

type Row = {
  id: string; receipt: string; spec: string; cwd: string; runner: Runner; attempt: number; feedback: string;
};
export type VerificationTask = Omit<Row, "spec"> & { spec: TaskSpec; request: string; main: MainSession | null };
export type VerificationEvidence = {
  revision: string | null;
  memoryHash?: string;
  checks: { path: string; matched: boolean; hash: string }[];
  verifier?: { runner: Runner; model: string | null; decision: string; findings: { criterion: number; met: boolean; evidence: string }[] };
};

export class VerificationStore {
  constructor(private db: Database, private deliveries: DeliveryStore, private session: string,
    private progress?: ProgressStore) {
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
    if (!db.query<{ name: string }, []>("PRAGMA table_info(verified_tasks)").all().some(column => column.name === "mainSession")) {
      db.exec("ALTER TABLE verified_tasks ADD COLUMN mainSession TEXT");
    }
  }

  delegate(receipt: string, spec: TaskSpec, cwd: string, runner: Runner, main?: MainSession): string {
    const body = JSON.stringify(spec);
    return this.db.transaction(() => {
      const existing = this.db.query<{id: string; spec: string}, [string, string]>(
        "SELECT id, spec FROM verified_tasks WHERE session = ? AND receipt = ?").get(this.session, receipt);
      if (existing) {
        if (existing.spec !== body) throw new SetupError("이미 다른 기준으로 위임한 요청입니다.");
        return existing.id;
      }
      const id = randomUUID();
      const claimed = this.db.query(`UPDATE attached_inbox SET delegatedTask = ? WHERE session = ? AND receipt = ?
        AND offered = 1 AND answerHash IS NULL AND delegatedTask IS NULL AND receipt NOT IN
        (SELECT escalation FROM verified_tasks WHERE escalation IS NOT NULL)`).run(id, this.session, receipt);
      if (!claimed.changes) throw new SetupError("위임할 수 있는 미응답 Slack 요청이 없습니다.");
      this.db.query("INSERT INTO verified_tasks(id, session, receipt, spec, cwd, runner, mainSession) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(id, this.session, receipt, body, cwd, runner, main ? JSON.stringify(main) : null);
      this.progress?.transition("attached:" + receipt, { phase: "running" });
      return id;
    })();
  }

  claim(): VerificationTask | undefined {
    return this.db.transaction(() => {
      const row = this.db.query<Row & {request: string; mainSession: string | null}, [string]>(`SELECT t.id, t.receipt, t.spec, t.cwd, t.runner, t.mainSession,
        t.attempt, t.feedback, i.text AS request FROM verified_tasks t JOIN attached_inbox i ON i.receipt = t.receipt
        WHERE t.session = ? AND phase = 'pending' ORDER BY t.rowid LIMIT 1`).get(this.session);
      if (!row) return;
      this.db.query("UPDATE verified_tasks SET phase = 'running' WHERE id = ?").run(row.id);
      this.progress?.transition("attached:" + row.receipt,
        row.attempt > 1 ? { phase: "rework", attempt: row.attempt - 1 } : { phase: "running" });
      const { mainSession: main, ...task } = row;
      return { ...task, spec: taskSpec.parse(JSON.parse(row.spec)), main: main ? mainSession.parse(JSON.parse(main)) : null };
    })();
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
    if (active) {
      this.progress?.transition("attached:" + task.receipt, { phase: "verifying", attempt: task.attempt });
    }
  }

  retry(task: VerificationTask, feedback: string, evidence?: VerificationEvidence) {
    this.db.transaction(() => {
      const updated = this.db.query(`UPDATE verified_tasks SET phase = 'pending', attempt = attempt + 1, feedback = ?
        WHERE session = ? AND id = ? AND phase = 'running' AND attempt = ?`)
        .run(redactCredentials(feedback), this.session, task.id, task.attempt);
      if (updated.changes) {
        this.record(task.id, task.attempt, "rework", feedback, evidence);
        this.progress?.transition("attached:" + task.receipt, { phase: "rework", attempt: task.attempt });
      }
    })();
  }

  approve(task: VerificationTask, answer: string, revision: string | null, evidence?: VerificationEvidence) {
    this.db.transaction(() => {
      const digest = createHash("sha256").update(answer).digest("hex");
      const updated = this.db.query(`UPDATE verified_tasks SET phase = 'approved', revision = ?, answerHash = ?, feedback = ''
        WHERE session = ? AND id = ? AND phase = 'running' AND attempt = ?`).run(revision, digest, this.session, task.id, task.attempt);
      if (!updated.changes) return;
      this.record(task.id, task.attempt, "approved", "", evidence);
      const message = this.db.query<{channel: string; threadTs: string | null}, [string, string]>(
        "SELECT channel, threadTs FROM attached_inbox WHERE receipt = ? AND delegatedTask = ?").get(task.receipt, task.id);
      if (!message) throw new Error("Task lost its Slack destination");
      this.deliveries.queueDelivery("attached:" + task.receipt, this.session, message.channel, message.threadTs, answer);
      this.db.query("UPDATE attached_inbox SET answerHash = ?, text = NULL WHERE receipt = ?").run(digest, task.receipt);
      this.progress?.transition("attached:" + task.receipt, { phase: "completed" });
    })();
  }

  escalate(id: string, attempt: number, reason: string, evidence?: VerificationEvidence) {
    this.db.transaction(() => {
      const receipt = randomUUID();
      const row = this.db.query<{receipt: string; spec: string}, [string, string, string, number]>(
        `UPDATE verified_tasks SET phase = 'escalated', escalation = ? WHERE session = ? AND id = ? AND attempt = ?
          AND phase IN ('running','pending') RETURNING receipt, spec`).get(receipt, this.session, id, attempt);
      if (!row) return;
      this.record(id, attempt, "escalated", reason, evidence);
      this.progress?.transition("attached:" + row.receipt, { phase: "held" });
      const spec = taskSpec.parse(JSON.parse(row.spec));
      const artifact = spec.mode === "write" ? "\n작업 브랜치: codex/ein-task-" + id : "";
      const context = "\n\nTask Verification " + id + " · " + attempt + "차 · " + spec.goal + artifact + "\n" + redactCredentials(reason);
      this.db.query(`INSERT INTO attached_inbox(session, key, channel, threadTs, user, text, receipt)
        SELECT session, ?, channel, threadTs, user, text || ?, ? FROM attached_inbox WHERE receipt = ?`)
        .run("task-review:" + id, context, receipt, row.receipt);
      this.db.query("UPDATE attached_inbox SET text = NULL WHERE receipt = ?").run(row.receipt);
    })();
  }

  recover(enabled: boolean) {
    const tasks = this.db.query<{id: string; attempt: number}, [string, number]>(
      `SELECT id, attempt FROM verified_tasks WHERE session = ? AND (phase = 'running' OR (phase = 'pending' AND ? = 0))`)
      .all(this.session, Number(enabled));
    for (const task of tasks) this.escalate(task.id, task.attempt,
      enabled ? "수신기가 재시작됐습니다. 중단된 작업의 산출물을 확인하세요." : "설정에서 Task Verification이 꺼졌습니다.");
  }

  deliveryReceipt(receipt: string) {
    return this.db.query<{receipt: string}, [string, string]>(
      "SELECT receipt FROM verified_tasks WHERE session = ? AND escalation = ?").get(this.session, receipt)?.receipt ?? receipt;
  }

  isEscalationReceipt(receipt: string): boolean {
    return this.deliveryReceipt(receipt) !== receipt;
  }

  /** Only the session offering the next turn may take over a failed review question. */
  recoverCancelledQuestions(): void {
    const failed = this.db.query<{ task: string; promptId: number; sourceReceipt: string; question: string }, [string]>(
      `SELECT t.id AS task, p.id AS promptId, p.sourceReceipt, p.question FROM verified_tasks t
        JOIN slack_choice_prompts p ON p.sourceReceipt = t.escalation AND p.targetId = t.session
        WHERE t.session = ? AND t.phase = 'escalated' AND p.targetKind = 'attached' AND p.status = 'cancelled'`).all(this.session);
    for (const row of failed) {
      const receipt = randomUUID();
      const notice = `\n\n검수 작업 ${row.task}의 선택지 질문에 응답할 수 없습니다. 요청을 확인해 답해 주세요.\n${row.question}`;
      this.db.query(`INSERT INTO attached_inbox(session, key, channel, threadTs, user, text, receipt)
        SELECT session, ?, channel, threadTs, user, COALESCE(text, '') || ?, ? FROM attached_inbox
        WHERE session = ? AND receipt = ?`)
        .run("task-review:choice:" + row.promptId, notice, receipt, this.session, row.sourceReceipt);
      this.rebindEscalation(row.sourceReceipt, receipt);
    }
  }

  rebindEscalation(previous: string, receipt: string): void {
    const updated = this.db.query(`UPDATE verified_tasks SET escalation = ?
      WHERE session = ? AND escalation = ? AND phase = 'escalated'`).run(receipt, this.session, previous);
    if (updated.changes !== 1) throw new SetupError("검수 작업에 연결된 Slack 요청을 찾을 수 없습니다.");
    this.db.query("UPDATE attached_inbox SET text = NULL WHERE session = ? AND receipt = ?").run(this.session, previous);
    this.progress?.suppress("attached:" + receipt);
  }

  status(id: string) {
    const task = this.db.query<{id: string; phase: string; attempt: number; revision: string | null; answerHash: string | null;
      delivery: string | null}, [string, string]>(`SELECT t.id, t.phase, t.attempt, t.revision, t.answerHash, d.status AS delivery
      FROM verified_tasks t LEFT JOIN slack_deliveries d ON d.id = 'attached:' || t.receipt
      WHERE t.session = ? AND t.id = ?`).get(this.session, id);
    if (!task) throw new SetupError("이 세션에서 위임한 작업을 찾을 수 없습니다.");
    const attempts = this.db.query<{attempt: number; outcome: string; feedback: string; evidence: string | null}, [string]>(
      "SELECT attempt, outcome, feedback, evidence FROM verification_attempts WHERE task = ? ORDER BY attempt").all(id);
    return { ...task, attempts: attempts.map(row => ({ ...row, evidence: row.evidence ? JSON.parse(row.evidence) : null })) };
  }
}
