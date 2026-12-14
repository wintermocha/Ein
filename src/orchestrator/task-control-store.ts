import type { Database } from "bun:sqlite";
import { SetupError } from "../config";
import { redactCredentials } from "../redaction";
import type { DeliveryStore } from "../slack/delivery-store";
import type { ProgressPhase, ProgressStore } from "../slack/progress-store";
import { cancelChoicePrompt } from "../slack/choice-store";
import { compareSlackTs } from "../slack/thread-history";
import type { HookEvent, LifecycleRecorder } from "./lifecycle-hooks";
import type { BudgetSample } from "./task-budget";
import { VerificationLedger } from "./verification-ledger";

const phasesByAction = new Map<string, string[]>([
  ["pause", ["pending", "running"]],
  ["resume", ["paused"]],
  ["cancel", ["pending", "running", "paused", "resume_pending", "awaiting_approval", "awaiting_command", "cancel_unverified", "pause_unverified"]],
  ["confirm", ["awaiting_approval"]],
]);

// An escalated task stays cancellable only while the main session still owes its review an
// answer: the review is unanswered, or a choice question on it is open or awaits recovery.
// Once answered the task is finished even though its phase stays 'escalated'.
const openEscalation = (task: string) => `(${task}.phase = 'escalated' AND EXISTS (
  SELECT 1 FROM attached_inbox review WHERE review.session = ${task}.session AND review.receipt = ${task}.escalation
    AND (review.answerHash IS NULL OR EXISTS (SELECT 1 FROM slack_choice_prompts p WHERE p.sourceReceipt = review.receipt
      AND p.targetKind = 'attached' AND p.targetId = ${task}.session AND p.status IN ('queued','pending','held','cancelled')))))`;

// Delivery records `done` itself because only it holds the answer text.
const hookStatus: Readonly<Record<ProgressPhase, HookEvent["status"] | undefined>> = {
  received: undefined, running: "running", rework: "running", verifying: "verifying", held: "held", completed: undefined,
};

type UsageRow = { activeMs: number; tokens: number; usageUnavailable: number; usageReported: number };

function confirmedExitNotice(id: string) {
  return `워커 종료를 확인했습니다. 요청을 보존 중입니다. 작업을 취소하려면 ‘작업 취소 ${id}’를 보내 주세요.`;
}

export abstract class TaskControlStore extends VerificationLedger {
  constructor(db: Database, protected readonly deliveries: DeliveryStore, session: string,
    protected readonly progress?: ProgressStore, protected readonly hooks?: LifecycleRecorder) {
    super(db, session, (receipt, change) => {
      progress?.transition("attached:" + receipt, change);
      const status = hookStatus[change.phase];
      if (!hooks || !status) return;
      const task = db.query<{ attempt: number }, [string]>("SELECT attempt FROM verified_tasks WHERE receipt = ?").get(receipt);
      hooks.record({ taskId: receipt, attempt: task?.attempt ?? 1, project: null, status, text: change.detail ?? "",
        ...(change.detail && { transition: change.detail }) });
    });
    this.initializeControls();
  }

  private initializeControls() {
    this.db.transaction(() => {
      const columns = new Set(this.db.query<{name: string}, []>("PRAGMA table_info(verified_tasks)").all().map(c => c.name));
      for (const [name, type] of Object.entries({
        pausedFrom: "TEXT", holdReason: "TEXT",
        activeMs: "INTEGER NOT NULL DEFAULT 0",
        tokens: "INTEGER NOT NULL DEFAULT 0", usageUnavailable: "INTEGER NOT NULL DEFAULT 0",
        usageReported: "INTEGER NOT NULL DEFAULT 0", resumeRequest: "INTEGER NOT NULL DEFAULT 0",
      })) {
        if (!columns.has(name)) this.db.exec(`ALTER TABLE verified_tasks ADD COLUMN ${name} ${type}`);
      }
      if (!columns.has("usageUnavailable")) this.db.exec(
        "UPDATE verified_tasks SET usageUnavailable = 1 WHERE phase != 'pending' OR attempt > 1");
      this.db.exec("CREATE INDEX IF NOT EXISTS verified_cleanup ON verified_tasks(session) WHERE groupCleanup = 'unverified'");
    })();
  }

  controlPhase(id: string): string {
    const row = this.db.query<{phase: string}, [string, string]>(
      "SELECT phase FROM verified_tasks WHERE session = ? AND id = ?").get(this.session, id);
    if (!row) throw new SetupError("이 세션에서 위임한 작업을 찾을 수 없습니다.");
    return row.phase;
  }

  processGroup(id: string): number | null {
    const row = this.db.query<{processGroup: number | null}, [string, string]>(
      "SELECT processGroup FROM verified_tasks WHERE session = ? AND id = ?").get(this.session, id);
    if (!row) throw new SetupError("이 세션에서 위임한 작업을 찾을 수 없습니다.");
    return row.processGroup;
  }

  blockProcessGroup(id: string, pgid?: number): void {
    this.db.query(`UPDATE verified_tasks SET groupCleanup = 'unverified' WHERE session = ? AND id = ?
      AND processGroup = COALESCE(?, processGroup)`).run(this.session, id, pgid ?? null);
  }

  cleanupBlockers() {
    return this.db.query<{id: string; processGroup: number}, [string]>(`SELECT id, processGroup FROM verified_tasks
      WHERE session = ? AND groupCleanup = 'unverified' AND processGroup IS NOT NULL`).all(this.session);
  }

  groupExitConfirmed(id: string): boolean {
    return Boolean(this.db.query("SELECT 1 FROM verified_tasks WHERE session = ? AND id = ? AND groupCleanup = 'exited'")
      .get(this.session, id));
  }

  override confirmGroupExit(id: string, pgid: number) {
    return this.db.transaction(() => {
      const row = super.confirmGroupExit(id, pgid);
      if (row?.phase === "cancel_unverified") {
        const reason = confirmedExitNotice(id);
        this.db.query("UPDATE verified_tasks SET holdReason = ? WHERE session = ? AND id = ?").run(reason, this.session, id);
        this.report(row.receipt, { phase: "held", detail: reason });
      }
      return row;
    })();
  }

  setPaused(id: string, from: "running" | "pending"): boolean {
    return this.db.transaction(() => {
      const row = this.db.query<{receipt: string}, [string, string, string]>(`UPDATE verified_tasks
        SET pausedFrom = phase, phase = 'paused' WHERE session = ? AND id = ? AND phase = ? RETURNING receipt`)
        .get(this.session, id, from);
      if (row) this.report(row.receipt, { phase: "held", detail: "일시정지" });
      return Boolean(row);
    })();
  }

  resumeQueued(id: string): boolean {
    return this.db.query(`UPDATE verified_tasks SET phase = 'pending', pausedFrom = NULL
      WHERE session = ? AND id = ? AND phase = 'paused' AND pausedFrom = 'pending'`).run(this.session, id).changes === 1;
  }

  setResumePending(id: string): boolean {
    return this.db.query(`UPDATE verified_tasks SET phase = 'resume_pending', resumeRequest = resumeRequest + 1
      WHERE session = ? AND id = ? AND phase = 'paused' AND pausedFrom = 'running'`).run(this.session, id).changes === 1;
  }

  claimResumed(id: string): boolean {
    return this.db.transaction(() => {
      const row = this.db.query<{receipt: string}, [string, string]>(`UPDATE verified_tasks SET phase = 'running', pausedFrom = NULL, holdReason = NULL
        WHERE session = ? AND id = ? AND phase = 'resume_pending' RETURNING receipt`).get(this.session, id);
      if (row) this.report(row.receipt, { phase: "running" });
      return Boolean(row);
    })();
  }

  resumeUnverified(id: string, notify = true): void {
    this.db.transaction(() => {
      const reason = "재개 미검증: 하위 작업이 재개되었는지 확인할 수 없습니다.";
      const row = this.db.query<{receipt: string; resumeRequest: number}, [string, string, string]>(
        `UPDATE verified_tasks SET phase = 'paused', holdReason = ? WHERE session = ? AND id = ? AND phase = 'resume_pending'
          RETURNING receipt, resumeRequest`).get(reason, this.session, id);
      if (!row) return;
      if (notify) this.notify(row.receipt, `task-resume:${id}:${row.resumeRequest}`, `작업 ${id} · ${reason}`);
      this.report(row.receipt, { phase: "held", detail: reason });
    })();
  }

  beginCancel(id: string): boolean {
    return this.db.transaction(() => {
      const changed = this.db.query(`UPDATE verified_tasks SET phase = 'cancelling' WHERE session = ? AND id = ?
        AND phase IN ('pending','running','paused','resume_pending','awaiting_approval','awaiting_command','cancel_unverified','pause_unverified')`)
        .run(this.session, id).changes === 1;
      if (changed) this.withdrawConfirmation(id);
      return changed;
    })();
  }

  cancellationUnverified(id: string): boolean {
    // The group must still block dispatch if queuing its Slack notice fails.
    this.blockProcessGroup(id);
    return this.db.transaction(() => {
      const reason = this.groupExitConfirmed(id) ? confirmedExitNotice(id) : "취소 미검증: 하위 프로세스 그룹의 종료를 확인할 수 없습니다.";
      const row = this.db.query<{receipt: string}, [string, string, string]>(
        `UPDATE verified_tasks SET phase = 'cancel_unverified', holdReason = ?
          WHERE session = ? AND id = ? AND phase IN ('cancelling','running','paused','resume_pending','awaiting_approval','awaiting_command','pause_unverified') RETURNING receipt`).get(reason, this.session, id);
      if (!row) return false;
      this.withdrawConfirmation(id);
      this.notify(row.receipt, "task-cancel-unverified:" + id, `작업 ${id} · ${reason}`);
      this.report(row.receipt, { phase: "held", detail: reason });
      return true;
    })();
  }

  cancelTask(id: string): boolean {
    return this.db.transaction(() => {
      // Read the open review before the update: once withdrawn it no longer looks open.
      const review = this.db.query<{escalation: string}, [string, string]>(
        `SELECT escalation FROM verified_tasks WHERE session = ? AND id = ? AND ${openEscalation("verified_tasks")}`).get(this.session, id)?.escalation;
      const row = this.db.query<{receipt: string}, [string, string]>(`UPDATE verified_tasks SET phase = 'cancelled', pausedFrom = NULL, holdReason = NULL,
        processGroup = NULL, processGroupBootId = NULL, groupCleanup = NULL
        WHERE session = ? AND id = ? AND (phase IN ('pending','running','paused','resume_pending','awaiting_approval','awaiting_command','cancelling','pause_unverified')
        OR ${openEscalation("verified_tasks")} OR (phase = 'cancel_unverified' AND (processGroup IS NOT NULL OR groupCleanup = 'exited')))
        RETURNING receipt`).get(this.session, id);
      if (!row) return false;
      if (review) this.withdrawReview(review);
      this.withdrawConfirmation(id);
      this.notify(row.receipt, "attached:" + row.receipt, `작업 ${id}을 취소했습니다.`);
      this.db.query("UPDATE attached_inbox SET text = NULL WHERE session = ? AND receipt = ?").run(this.session, row.receipt);
      this.report(row.receipt, { phase: "held", detail: "취소됨" });
      return true;
    })();
  }

  /** Retires the handed-off review of an escalated task so the main session is neither asked again nor blocked by its question. */
  private withdrawReview(review: string) {
    // A pending choice question already hashed the review; its text must go as well.
    this.db.query("UPDATE attached_inbox SET answerHash = COALESCE(answerHash, 'cancelled'), text = NULL WHERE session = ? AND receipt = ?")
      .run(this.session, review);
    const prompts = this.db.query<{deliveryId: string}, [string]>(
      "SELECT deliveryId FROM slack_choice_prompts WHERE targetKind = 'attached' AND sourceReceipt = ?").all(review);
    for (const { deliveryId } of prompts) cancelChoicePrompt(this.db, deliveryId);
    this.db.query(`UPDATE slack_deliveries SET status = 'held', terminal = 1, text = NULL, reason = 'task_cancelled'
      WHERE terminal = 0 AND status != 'sent' AND id = ?`).run("attached-ask:" + review);
  }

  private withdrawConfirmation(id: string) {
    // Keep sent receipts, but discard unconfirmed handoffs so neither a late settlement
    // nor a future history scan can reopen the approval or block later replies.
    this.db.query(`UPDATE slack_deliveries SET status = 'held', terminal = 1, text = NULL, reason = 'task_cancelled'
      WHERE terminal = 0 AND ((id = ? AND status != 'sent') OR (status = 'queued' AND id IN (
        SELECT 'check-approval:' || id FROM command_requests WHERE task = ? AND decision = 'waiting'
      )))`).run("task-confirm:" + id, id);
  }

  holdForApproval(id: string, reason: string): boolean {
    return this.db.transaction(() => {
      const detail = redactCredentials(reason);
      const row = this.db.query<{receipt: string}, [string, string, string]>(`UPDATE verified_tasks
        SET phase = 'awaiting_approval', holdReason = ? WHERE session = ? AND id = ? AND phase = 'running' RETURNING receipt`)
        .get(detail, this.session, id);
      if (!row) return false;
      this.notify(row.receipt, "task-confirm:" + id, `작업 ${id}의 실행을 멈췄습니다. ${detail}\n메인 세션에 이관할까요? 이 대화에 \`작업 이관 승인 ${id}\` 또는 \`작업 이관 보류 ${id}\`를 보내 주세요. 종료하려면 \`작업 취소 ${id}\`를 보내 주세요.`);
      this.report(row.receipt, { phase: "held", detail: "이관 승인 대기" });
      return true;
    })();
  }

  warnStalled(id: string, episode = 0): void {
    const row = this.db.query<{receipt: string; attempt: number}, [string, string]>(
      "SELECT receipt, attempt FROM verified_tasks WHERE session = ? AND id = ? AND phase = 'running'").get(this.session, id);
    if (row) this.notify(row.receipt, `task-stall:${id}:${row.attempt}:${episode}`,
      `작업 ${id}에서 15분 동안 파일이나 작업 출력의 변화가 없습니다. 1시간 동안 변화가 없으면 이관 여부를 묻습니다.`);
  }

  private notify(receipt: string, key: string, text: string) {
    const dest = this.db.query<{channel: string; threadTs: string | null}, [string, string]>(
      "SELECT channel, threadTs FROM attached_inbox WHERE session = ? AND receipt = ?").get(this.session, receipt);
    if (!dest) throw new SetupError("작업에 연결된 Slack 대화를 찾을 수 없습니다.");
    this.deliveries.queueDelivery(key, this.session, dest.channel, dest.threadTs, text);
  }

  /** With `anyPhase`, only ownership is checked; the caller decides the transition when the command runs. */
  matchingTasks(channel: string, threadTs: string | null, action: string, eventTs?: string, anyPhase = false): string[] {
    const phases = phasesByAction.get(action);
    if (!phases) return [];
    const rows = this.db.query<{id: string; messageTs: string | null; slackTs: string | null},
      [string, string, string, string | null, string | null, string | null, string | null, number, ...string[]]>(`SELECT t.id, i.messageTs, q.slackTs
      FROM verified_tasks t JOIN attached_inbox i ON i.receipt = t.receipt AND i.session = t.session
      LEFT JOIN slack_deliveries q ON q.id = 'task-confirm:' || t.id
      LEFT JOIN command_requests r ON ? = 'cancel' AND r.task = t.id AND r.decision = 'waiting'
      LEFT JOIN slack_deliveries prompt ON prompt.id = 'check-approval:' || r.id
      WHERE t.session = ? AND i.channel = ? AND (i.threadTs IS ? OR (i.threadTs IS NULL
        AND (i.messageTs = ? OR q.slackTs = ? OR prompt.slackTs = ?)))
      AND (? = 1 OR t.phase IN (${phases.map(() => "?").join(",")})${action === "cancel" ? ` OR ${openEscalation("t")}` : ""}) ORDER BY t.rowid`)
      .all(action, this.session, channel, threadTs, threadTs, threadTs, threadTs, Number(anyPhase), ...phases);
    return rows.filter(row => {
      if (eventTs && row.messageTs && compareSlackTs(eventTs, row.messageTs) <= 0) return false;
      return action !== "confirm" || (row.slackTs !== null && eventTs !== undefined && compareSlackTs(eventTs, row.slackTs) > 0);
    }).map(row => row.id);
  }

  protected recoverControlCommands(enabled: boolean): void {
    if (!this.db.query("SELECT 1 FROM sqlite_schema WHERE name = 'slack_task_commands' AND type = 'table'").get()) return;
    this.db.transaction(() => {
      const commands = this.db.query<{key: string; channel: string; threadTs: string | null; task: string; action: "cancel" | "pause"},
        [string, number]>(`SELECT c.key, c.channel, c.threadTs, c.task, c.action FROM slack_task_commands c
         JOIN verified_tasks t ON t.id = c.task AND t.session = c.session
         WHERE c.session = ? AND c.action IN ('cancel','pause')
         AND (t.phase IN ('running','cancelling') OR (t.phase = 'pending' AND ? = 0)) ORDER BY c.seq`).all(this.session, Number(enabled));
      for (const { key, task, action, channel, threadTs } of commands) {
        let reply: string | undefined;
        const phase = this.controlPhase(task);
        if (phase === "pending") {
          if (action === "cancel") this.cancelTask(task);
          else {
            this.setPaused(task, "pending");
            reply = "대기 작업을 일시정지했습니다.";
          }
        } else if ((phase === "running" || phase === "cancelling") && action === "cancel") {
          this.cancellationUnverified(task);
        } else if (phase === "running" && action === "pause") {
          const reason = "일시정지 미검증: 수신기가 재시작되어 하위 작업의 정지를 확인할 수 없습니다.";
          const row = this.db.query<{receipt: string}, [string, string, string]>(`UPDATE verified_tasks SET phase = 'pause_unverified',
            pausedFrom = 'running', holdReason = ? WHERE session = ? AND id = ? AND phase = 'running' RETURNING receipt`)
            .get(reason, this.session, task);
          if (row) this.report(row.receipt, { phase: "held", detail: reason });
          reply = `작업 ${task} · ${reason} 작업 상태를 확인해 주세요.`;
        } else {
          continue;
        }
        if (reply) this.deliveries.queueDelivery("task-command:" + key, this.session, channel, threadTs, reply);
        this.db.query("DELETE FROM slack_task_commands WHERE session = ? AND key = ?").run(this.session, key);
      }
    })();
  }

  protected usage(id: string): UsageRow {
    const row = this.db.query<UsageRow, [string, string]>(
      "SELECT activeMs, tokens, usageUnavailable, usageReported FROM verified_tasks WHERE session = ? AND id = ?").get(this.session, id);
    if (!row) throw new SetupError("이 세션에서 위임한 작업을 찾을 수 없습니다.");
    return row;
  }

  totals(id: string) {
    const { activeMs, tokens, usageUnavailable } = this.usage(id);
    return { activeMs, tokens, usageUnavailable: Boolean(usageUnavailable) };
  }

  recordMeter(id: string, sample: BudgetSample): void {
    this.db.transaction(() => {
      if (sample.activeMs > 0) this.addActive(id, sample.activeMs);
      if (sample.tokens !== undefined) this.addUsage(id, sample.tokens);
      if (sample.warning !== undefined) this.warnStalled(id, sample.warning);
      if (sample.limit !== undefined) this.holdForApproval(id, sample.limit);
    })();
  }

  addUsage(id: string, tokens: number | null): void {
    this.db.query(`UPDATE verified_tasks SET tokens = tokens + COALESCE(?, 0),
      usageUnavailable = MAX(usageUnavailable, ?), usageReported = MAX(usageReported, ?) WHERE session = ? AND id = ?`)
      .run(tokens, Number(tokens === null), Number(tokens !== null), this.session, id);
  }

  addActive(id: string, ms: number): void {
    this.db.query("UPDATE verified_tasks SET activeMs = activeMs + ? WHERE session = ? AND id = ?").run(ms, this.session, id);
  }
}
