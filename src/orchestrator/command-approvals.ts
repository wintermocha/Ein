import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { SetupError } from "../config";
import { redactCredentials } from "../redaction";
import type { DeliveryStore } from "../slack/delivery-store";
import { compareSlackTs } from "../slack/thread-history";
import { checkEvidence, commandCheck, type CommandCheck } from "./task-checks";
import type { VerificationTask } from "./verification-ledger";

const checkpoint = z.object({
  revision: z.string().min(1), reply: z.string(), workerEvidence: z.array(z.string()),
  commands: z.array(commandCheck), checks: z.array(checkEvidence), memory: z.string(),
});
export type CommandCheckpoint = z.infer<typeof checkpoint>;
export type ApprovalAction = "once" | "always" | "deny" | "revoke";
type Answer = { channel: string; threadTs: string | null; ts: string; user?: string };
type Destination = { channel: string; threadTs: string | null; owner: string };

function display(value: string | readonly string[]): string {
  // Keep argv and worker-authored reasons inside a single literal line in Slack.
  return JSON.stringify(value).replace(/[<>&`\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
    char => char.split("").map(unit => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0")).join(""));
}

export class CommandApprovals {
  constructor(private readonly db: Database, private readonly deliveries: DeliveryStore, private readonly session: string,
    private readonly held: (receipt: string) => void) {
    db.exec(`CREATE TABLE IF NOT EXISTS command_checkpoints (
      task TEXT PRIMARY KEY, attempt INTEGER NOT NULL, payload TEXT NOT NULL
    ); CREATE TABLE IF NOT EXISTS required_commands (
      task TEXT PRIMARY KEY, checks TEXT NOT NULL
    ); CREATE TABLE IF NOT EXISTS command_requests (
      id TEXT PRIMARY KEY, task TEXT NOT NULL, attempt INTEGER NOT NULL, revision TEXT NOT NULL,
      argv TEXT NOT NULL, reason TEXT NOT NULL, owner TEXT NOT NULL, project TEXT NOT NULL, cwd TEXT NOT NULL,
      decision TEXT NOT NULL DEFAULT 'waiting'
    ); CREATE INDEX IF NOT EXISTS command_requests_task ON command_requests(task, attempt, argv);
    CREATE TABLE IF NOT EXISTS command_grants (
      owner TEXT NOT NULL, project TEXT NOT NULL, cwd TEXT NOT NULL, argv TEXT NOT NULL, source TEXT NOT NULL,
      PRIMARY KEY(owner, project, cwd, argv)
    );
    CREATE TRIGGER IF NOT EXISTS close_required_commands AFTER UPDATE OF phase ON verified_tasks
      WHEN NEW.phase IN ('approved','escalated','cancelled')
      BEGIN DELETE FROM required_commands WHERE task = NEW.id; END;
    CREATE TRIGGER IF NOT EXISTS close_command_checkpoint AFTER UPDATE OF phase, attempt ON verified_tasks
      WHEN NEW.attempt != OLD.attempt OR NEW.phase IN ('approved','escalated','cancelled')
      BEGIN
        DELETE FROM command_checkpoints WHERE task = NEW.id;
        UPDATE slack_deliveries SET status = 'held', terminal = 1, text = NULL, reason = 'task_closed'
          WHERE status <> 'sent' AND terminal = 0 AND id IN (SELECT 'check-approval:' || id FROM command_requests
            WHERE task = NEW.id AND decision = 'waiting');
        UPDATE command_requests SET decision = 'closed' WHERE task = NEW.id AND decision = 'waiting';
      END;`);
  }

  resume(task: Pick<VerificationTask, "id" | "attempt">): CommandCheckpoint | undefined {
    const row = this.db.query<{payload: string}, [string, string, number]>(`SELECT c.payload FROM command_checkpoints c
      JOIN verified_tasks t ON t.id = c.task AND t.attempt = c.attempt
      WHERE t.session = ? AND c.task = ? AND c.attempt = ?`).get(this.session, task.id, task.attempt);
    return row ? checkpoint.parse(JSON.parse(row.payload)) : undefined;
  }

  requiredCommands(task: VerificationTask, proposed: readonly CommandCheck[]): CommandCheck[] {
    return this.db.transaction(() => {
      const row = this.db.query<{checks: string | null}, [string, string, number]>(
        `SELECT r.checks FROM verified_tasks t LEFT JOIN required_commands r ON r.task = t.id
         WHERE t.session = ? AND t.id = ? AND t.attempt = ? AND t.phase = 'running'`).get(this.session, task.id, task.attempt);
      if (!row) throw new SetupError("검수 작업 상태가 변경됐습니다.");
      const stored = row.checks ? z.array(commandCheck).parse(JSON.parse(row.checks)) : [];
      const required = new Map<string, CommandCheck>();
      for (const check of [...stored, ...proposed]) {
        const key = JSON.stringify([check.command, check.stdoutMatches ?? null]);
        if (!required.has(key)) required.set(key, check);
      }
      const checks = [...required.values()];
      if (checks.length > stored.length && checks.length + task.spec.checks.filter(item => "path" in item).length <= 20) {
        const payload = checks.map(check => check.reason ? { ...check, reason: redactCredentials(check.reason) } : check);
        this.db.query("INSERT OR REPLACE INTO required_commands(task, checks) VALUES (?, ?)").run(task.id, JSON.stringify(payload));
      }
      return checks;
    })();
  }

  private destination(task: VerificationTask): Destination {
    const dest = this.db.query<Destination, [string, string, number]>(`SELECT i.channel, i.threadTs,
      COALESCE(i.user, t.session) AS owner FROM verified_tasks t JOIN attached_inbox i
      ON i.receipt = t.receipt AND i.session = t.session
      WHERE t.session = ? AND t.id = ? AND t.attempt = ? AND t.phase = 'running'`).get(this.session, task.id, task.attempt);
    if (!dest) throw new SetupError("검수 작업 상태가 변경됐습니다.");
    return dest;
  }

  private grant(task: VerificationTask, argv: string, owner: string): boolean {
    return Boolean(this.db.query("SELECT 1 FROM command_grants WHERE owner = ? AND project = ? AND cwd = ? AND argv = ?")
      .get(owner, task.spec.project ?? "", task.cwd, argv));
  }

  isAllowed(task: VerificationTask, command: CommandCheck): boolean {
    return this.grant(task, JSON.stringify(command.command), this.destination(task).owner);
  }

  authorize(task: VerificationTask, command: CommandCheck, saved: CommandCheckpoint, prerequisite?: CommandCheck): "allowed" | "waiting" | "denied" {
    return this.db.transaction(() => {
      const dest = this.destination(task);
      const once: string[] = [];
      for (const check of prerequisite ? [prerequisite, command] : [command]) {
        const argv = JSON.stringify(check.command);
        const prior = this.db.query<{id: string; decision: string}, [string, number, string, string]>(
          `SELECT id, decision FROM command_requests WHERE task = ? AND attempt = ? AND revision = ? AND argv = ?
            AND decision IN ('once','deny') ORDER BY rowid DESC LIMIT 1`).get(task.id, task.attempt, saved.revision, argv);
        if (prior?.decision === "deny") return "denied" as const;
        if (prior?.decision === "once") once.push(prior.id);
        else if (!this.grant(task, argv, dest.owner)) {
          this.request(task, check, saved, dest, argv);
          return "waiting" as const;
        }
      }
      // The setup and check run together. Preserve one-time grants while either command is waiting.
      for (const id of once) this.db.query("UPDATE command_requests SET decision = 'consumed' WHERE id = ?").run(id);
      return "allowed" as const;
    })();
  }

  private request(task: VerificationTask, command: CommandCheck, saved: CommandCheckpoint, dest: Destination, argv: string) {
    const id = randomUUID();
    const project = task.spec.project ?? "";
    const reason = redactCredentials(command.reason ?? task.spec.goal);
    const text = [
      `작업 ${task.id}의 검수 명령 승인이 필요합니다.`,
      "프로젝트 `" + display(project || task.cwd) + "` · 실행 인자 `" + display(command.command) + "`",
      "검수 이유 `" + display(reason) + "`", "이 대화에 아래 명령 중 하나를 보내 주세요.",
      `작업 검수 이번만 허용 ${id}`, `작업 검수 항상 허용 ${id}`, `작업 검수 거절 ${id}`,
    ].join("\n");
    if (redactCredentials(argv) !== argv || text.length > 40_000) {
      throw new SetupError("검수 명령의 전체 인자를 소유자에게 안전하게 표시할 수 없습니다.");
    }
    this.db.query(`INSERT OR REPLACE INTO command_checkpoints(task, attempt, payload) VALUES (?, ?, ?)`)
      .run(task.id, task.attempt, JSON.stringify(saved, (_key, value: unknown) =>
        typeof value === "string" ? redactCredentials(value) : value));
    this.db.query(`INSERT INTO command_requests(id, task, attempt, revision, argv, reason, owner, project, cwd)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, task.id, task.attempt, saved.revision, argv, reason, dest.owner, project, task.cwd);
    this.db.query("UPDATE verified_tasks SET phase = 'awaiting_command', holdReason = ? WHERE id = ?").run(reason, task.id);
    this.deliveries.queueDelivery("check-approval:" + id, this.session, dest.channel, dest.threadTs, text);
    this.held(task.receipt);
  }

  respond(id: string, action: ApprovalAction, message: Answer): boolean {
    if (!message.user) return false;
    return this.db.transaction(() => {
      const row = this.db.query<{task: string; slackTs: string}, [string, string, string, string, string, string | null, string | null, string | null, string]>(
        `SELECT r.task, q.slackTs FROM command_requests r
         JOIN verified_tasks t ON t.id = r.task JOIN attached_inbox i ON i.receipt = t.receipt AND i.session = t.session
         JOIN slack_deliveries q ON q.id = 'check-approval:' || r.id
         WHERE r.id = ? AND (t.session = ? OR (? = 'revoke' AND i.user IS NOT NULL))
         AND (i.user IS NULL OR i.user = ?) AND i.channel = ?
         AND (i.threadTs IS ? OR (i.threadTs IS NULL AND (i.messageTs = ? OR q.slackTs = ?)))
         AND q.slackTs IS NOT NULL AND ((? = 'revoke' AND r.decision = 'always')
           OR (r.attempt = t.attempt AND r.decision = 'waiting' AND t.phase = 'awaiting_command'))`)
        .get(id, this.session, action, message.user ?? "", message.channel, message.threadTs, message.threadTs, message.threadTs, action);
      if (!row || compareSlackTs(message.ts, row.slackTs) <= 0) return false;
      if (action === "revoke") return this.db.query("DELETE FROM command_grants WHERE source = ?").run(id).changes === 1;
      if (action === "always") this.db.query(`INSERT OR REPLACE INTO command_grants(owner, project, cwd, argv, source)
          SELECT owner, project, cwd, argv, id FROM command_requests WHERE id = ?`).run(id);
      this.db.query("UPDATE command_requests SET decision = ? WHERE id = ?").run(action, id);
      this.db.query("UPDATE verified_tasks SET phase = 'pending', holdReason = NULL WHERE id = ?").run(row.task);
      return true;
    })();
  }

  rejected() {
    return this.db.query<{id: string; attempt: number; reason: string}, [string]>(
      `SELECT t.id, t.attempt, d.reason FROM verified_tasks t
       JOIN command_requests r ON r.task = t.id AND r.attempt = t.attempt
       JOIN slack_deliveries d ON d.id = 'check-approval:' || r.id
       WHERE t.session = ? AND t.phase = 'awaiting_command' AND r.decision = 'waiting'
         AND d.status = 'held' AND d.terminal = 1`).all(this.session);
  }

  pending(id: string) {
    const request = this.db.query<{id: string; argv: string; reason: string; payload: string; delivery: string}, [string, string]>(
      `SELECT r.id, r.argv, r.reason, c.payload, d.status AS delivery FROM command_requests r
       JOIN slack_deliveries d ON d.id = 'check-approval:' || r.id
       JOIN verified_tasks t ON t.id = r.task AND t.attempt = r.attempt
       JOIN command_checkpoints c ON c.task = t.id AND c.attempt = t.attempt
       WHERE t.session = ? AND t.id = ? AND t.phase = 'awaiting_command' AND r.decision = 'waiting'`).get(this.session, id);
    if (!request) return;
    return { id: request.id, delivery: request.delivery, command: z.array(z.string()).parse(JSON.parse(request.argv)), reason: request.reason,
      checks: checkpoint.parse(JSON.parse(request.payload)).checks };
  }
}
