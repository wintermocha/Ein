import { randomUUID } from "node:crypto";
import { SetupError, type MainSession, type Runner } from "../config";
import { taskSpec, type TaskSpec } from "./task-spec";
import type { VerificationTask } from "./verification-ledger";
import { TaskControlStore } from "./task-control-store";

export type { VerificationTask, VerificationEvidence } from "./verification-ledger";

export class VerificationStore extends TaskControlStore {
  delegate(receipt: string, spec: TaskSpec, cwd: string, runner: Runner, main?: MainSession): string {
    const body = JSON.stringify(spec);
    return this.db.transaction(() => {
      const existing = this.db.query<{id: string; spec: string}, [string, string]>(
        "SELECT id, spec FROM verified_tasks WHERE session = ? AND receipt = ?").get(this.session, receipt);
      if (existing) {
        const stored = taskSpec.parse(JSON.parse(existing.spec));
        if (JSON.stringify(stored) !== body) throw new SetupError("이미 다른 기준으로 위임한 요청입니다.");
        return existing.id;
      }
      const id = randomUUID();
      const claimed = this.db.query(`UPDATE attached_inbox SET delegatedTask = ? WHERE session = ? AND receipt = ?
        AND offered = 1 AND answerHash IS NULL AND delegatedTask IS NULL AND receipt NOT IN
        (SELECT escalation FROM verified_tasks WHERE escalation IS NOT NULL)`).run(id, this.session, receipt);
      if (!claimed.changes) throw new SetupError("위임할 수 있는 미응답 Slack 요청이 없습니다.");
      this.insert({ id, receipt, spec: body, cwd, runner }, main);
      this.report(receipt, { phase: "running" });
      return id;
    })();
  }

  claim(): VerificationTask | undefined {
    return this.db.transaction(() => {
      const row = this.db.query<{ receipt: string; request: string }, [string]>(`SELECT t.receipt, i.text AS request
        FROM verified_tasks t JOIN attached_inbox i ON i.receipt = t.receipt
        WHERE t.session = ? AND phase = 'pending' ORDER BY t.rowid LIMIT 1`).get(this.session);
      if (row) return this.claimReceipt(row.receipt, row.request);
    })();
  }

  protected deliver(task: VerificationTask, answer: string, digest: string) {
    const message = this.db.query<{channel: string; threadTs: string | null}, [string, string]>(
      "SELECT channel, threadTs FROM attached_inbox WHERE receipt = ? AND delegatedTask = ?").get(task.receipt, task.id);
    if (!message) throw new Error("Task lost its Slack destination");
    this.deliveries.queueDelivery("attached:" + task.receipt, this.session, message.channel, message.threadTs, answer);
    this.db.query("UPDATE attached_inbox SET answerHash = ?, text = NULL WHERE receipt = ?").run(digest, task.receipt);
    this.report(task.receipt, { phase: "completed" });
  }

  protected requestReview(original: string, escalation: string, id: string, context: string) {
    this.db.query(`INSERT INTO attached_inbox(session, key, channel, threadTs, user, text, receipt)
      SELECT session, ?, channel, threadTs, user, text || ?, ? FROM attached_inbox WHERE receipt = ?`)
      .run("task-review:" + id, "\n\n" + context, escalation, original);
    this.db.query("UPDATE attached_inbox SET text = NULL WHERE receipt = ?").run(original);
    this.report(original, { phase: "held" });
  }

  confirmEscalation(id: string): boolean {
    return this.db.transaction(() => {
      const row = this.db.query<{attempt: number; holdReason: string}, [string, string]>(
        `SELECT attempt, holdReason FROM verified_tasks WHERE session = ? AND id = ? AND phase = 'awaiting_approval'
          AND EXISTS (SELECT 1 FROM slack_deliveries WHERE id = 'task-confirm:' || verified_tasks.id AND slackTs IS NOT NULL)`)
        .get(this.session, id);
      return row ? this.handoff(id, row.attempt, row.holdReason, true) : false;
    })();
  }

  recover(enabled: boolean) {
    // No saved worker (including a paused one) has a live controller in the new receiver.
    this.db.query("UPDATE verified_tasks SET groupCleanup = 'unverified' WHERE session = ? AND processGroup IS NOT NULL")
      .run(this.session);
    // A receiver interruption may lose the final usage event of an in-flight worker or verifier.
    this.db.query(`UPDATE verified_tasks SET usageUnavailable = 1 WHERE session = ?
      AND (phase IN ('running','cancelling') OR (phase IN ('paused','resume_pending') AND pausedFrom = 'running'))`).run(this.session);
    this.recoverControlCommands(enabled);
    const controls = this.db.query<{id: string; phase: "resume_pending" | "cancelling"}, [string]>(
      "SELECT id, phase FROM verified_tasks WHERE session = ? AND phase IN ('resume_pending','cancelling')").all(this.session);
    for (const control of controls) {
      if (control.phase === "cancelling") this.cancellationUnverified(control.id);
      else this.resumeUnverified(control.id);
    }
    super.recover(enabled);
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
      pausedFrom: string | null; holdReason: string | null; delivery: string | null}, [string, string]>(`SELECT t.id, t.phase, t.attempt, t.revision, t.answerHash, t.pausedFrom, t.holdReason, d.status AS delivery
      FROM verified_tasks t LEFT JOIN slack_deliveries d ON d.id = 'attached:' || t.receipt
      WHERE t.session = ? AND t.id = ?`).get(this.session, id);
    if (!task) throw new SetupError("이 세션에서 위임한 작업을 찾을 수 없습니다.");
    const attempts = this.db.query<{attempt: number; outcome: string; feedback: string; evidence: string | null}, [string]>(
      "SELECT attempt, outcome, feedback, evidence FROM verification_attempts WHERE task = ? ORDER BY attempt").all(id);
    const usage = this.usage(id);
    const usageStatus = usage.usageUnavailable ? "usage_unavailable" : usage.usageReported ? "reported" : "not_reported";
    return { ...task, activeMs: usage.activeMs, tokens: usageStatus === "reported" ? usage.tokens : null,
      reportedTokens: usage.usageReported ? usage.tokens : null, usageStatus,
      attempts: attempts.map(row => ({ ...row, evidence: row.evidence ? JSON.parse(row.evidence) : null })) };
  }
}
