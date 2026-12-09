import type { Database } from "bun:sqlite";
import { z } from "zod";
import { SetupError } from "../config";
import type { ApprovalAction } from "../orchestrator/command-approvals";
import type { VerificationStore } from "../orchestrator/verification-store";
import type { DeliveryStore } from "./delivery-store";

type TaskAction = "cancel" | "pause" | "resume" | "confirm";
const commands = new Map<string, TaskAction | "hold">([
  ["취소", "cancel"], ["일시정지", "pause"], ["재개", "resume"], ["이관 승인", "confirm"], ["이관 보류", "hold"],
]);
const approvalActions = new Map<string, ApprovalAction>([
  ["이번만 허용", "once"], ["항상 허용", "always"], ["거절", "deny"], ["허용 해제", "revoke"],
]);
type CommandMessage = { readonly key: string; readonly channel: string; readonly threadTs: string | null;
  readonly ts: string; readonly text: string; readonly user?: string };
type QueuedCommand = Omit<CommandMessage, "text" | "ts"> & {
  readonly task: string; readonly action: TaskAction | "hold"; readonly phaseAtStart: string | null;
};

export class TaskCommands {
  constructor(private readonly db: Database, private readonly deliveries: DeliveryStore,
    private readonly tasks: VerificationStore, private readonly session: string) {
    db.exec(`CREATE TABLE IF NOT EXISTS slack_task_commands (
      seq INTEGER PRIMARY KEY, key TEXT UNIQUE NOT NULL, session TEXT NOT NULL, channel TEXT NOT NULL,
      threadTs TEXT, task TEXT NOT NULL, action TEXT NOT NULL, phaseAtStart TEXT
    ); CREATE INDEX IF NOT EXISTS task_commands_session ON slack_task_commands(session, seq)`);
  }

  /** Called for an authenticated owner message inside the receiver's event-deduplication transaction. */
  enqueue(message: CommandMessage, botUser: string): boolean {
    let text = message.text.trim();
    const mention = /^<@([UW][A-Z0-9]+)(?:\|[^<>]+)?>\s*/u.exec(text);
    if (mention?.[1] === botUser) text = text.slice(mention[0].length);
    const approval = /^작업\s+검수\s+(이번만 허용|항상 허용|거절|허용 해제)\s+(\S+)$/u.exec(text);
    if (approval?.[1] && approval[2]) {
      const action = approvalActions.get(approval[1]);
      const id = approval[2];
      if (!action || !z.uuid().safeParse(id).success || !this.tasks.commandApprovals.respond(id, action, message)) {
        this.reply(message, "이 대화에서 적용할 수 있는 검수 승인 요청을 찾을 수 없습니다.");
      } else {
        const detail = action === "always" ? ` · 해제하려면 ‘작업 검수 허용 해제 ${id}’를 보내 주세요.` : "";
        this.reply(message, `검수 명령 · ${approval[1]}${detail}`);
      }
      return true;
    }
    const match = /^작업\s+(이관 \S+|\S+)(?:\s+([\s\S]+))?$/u.exec(text);
    if (!match?.[1]) return false;
    const label = match[1];
    const action = commands.get(label);
    if (!action) return false;
    const id = match[2];
    if (id !== undefined && !z.uuid().safeParse(id).success) {
      // Phrases such as "작업 취소 방법 알려줘" are ordinary requests.
      if (!/^[A-Za-z0-9_<>{}#-]+$/u.test(id)) return false;
      this.reply(message, `작업 ID를 확인하세요. 사용법: 작업 ${label} [ID]`);
      return true;
    }
    // An explicit ID is queued once this conversation owns the task: the transition is judged when the command
    // runs, after earlier queued commands, so a resume sent while a pause awaits confirmation is not dropped.
    // Approval stays tied to the posted question, so it keeps the intake state check.
    const deferred = id !== undefined && action !== "confirm" && action !== "hold";
    const candidates = this.tasks.matchingTasks(message.channel, message.threadTs, action === "hold" ? "confirm" : action,
      message.ts, deferred);
    const task = id ? candidates.find(item => item === id) : candidates.length === 1 ? candidates[0] : undefined;
    if (!task) {
      this.reply(message, !id && candidates.length > 1
        ? `대상 작업을 골라 ‘작업 ${label} ID’로 보내 주세요.\n${candidates.slice(0, 40).join("\n")}`
        : "이 대화에서 해당 명령을 적용할 작업이 없습니다.");
      return true;
    }
    this.db.query(`INSERT INTO slack_task_commands (key, session, channel, threadTs, task, action)
      VALUES (?, ?, ?, ?, ?, ?)`).run(message.key, this.session, message.channel, message.threadTs, task, action);
    return true;
  }

  private reply(message: Pick<CommandMessage, "key" | "channel" | "threadTs">, text: string): void {
    this.deliveries.queueDelivery("task-command:" + message.key, this.session, message.channel, message.threadTs, text);
  }

  async run(execute: (id: string, action: TaskAction) => Promise<string>, idle: () => Promise<unknown>, signal: AbortSignal) {
    while (!signal.aborted) {
      const row = this.db.query<QueuedCommand, [string]>(`SELECT key, channel, threadTs, task, action, phaseAtStart
        FROM slack_task_commands WHERE session = ? ORDER BY seq LIMIT 1`).get(this.session);
      if (!row) { await idle(); continue; }
      const phaseAtStart = row.phaseAtStart ?? this.tasks.controlPhase(row.task);
      let result: string;
      if (row.action === "hold") {
        result = this.tasks.controlPhase(row.task) === "awaiting_approval"
          ? `작업 ${row.task}의 이관을 보류합니다. 나중에 ‘작업 이관 승인 ${row.task}’ 또는 ‘작업 취소 ${row.task}’를 보낼 수 있습니다.`
          : "이관 승인 대기 중인 작업이 아닙니다.";
      } else if (row.phaseAtStart !== null) {
        result = `수신기 재시작으로 제어 결과를 확인할 수 없습니다. 작업 ${row.task}의 상태를 확인한 뒤 다시 요청하세요.`;
      } else {
        this.db.query("UPDATE slack_task_commands SET phaseAtStart = ? WHERE key = ?").run(phaseAtStart, row.key);
        try { result = await execute(row.task, row.action); }
        catch (error) {
          if (!(error instanceof SetupError)) throw error;
          result = error.message;
        }
      }
      this.db.transaction(() => {
        const phase = this.tasks.controlPhase(row.task);
        const cancelNotified = row.action === "cancel" && ((phase === "cancelled" && phaseAtStart !== "cancelled") ||
          (phase === "cancel_unverified" && phaseAtStart !== "cancel_unverified"));
        const handedOff = row.action === "confirm" && phase === "escalated";
        if (!cancelNotified && !handedOff) this.reply(row, result);
        this.db.query("DELETE FROM slack_task_commands WHERE key = ?").run(row.key);
      })();
    }
  }
}
