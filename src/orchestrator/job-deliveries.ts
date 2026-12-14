import { Database } from "bun:sqlite";
import { einCommand } from "../cli-invocation";
import { loadConfig, SetupError, type Config } from "../config";
import { redactCredentials } from "../redaction";
import { dropRejectedDelivery, hasDeliveryColumn, resendRejectedDelivery } from "../slack/delivery-store";
import { checkReceiverIdentity, hasPrivateStateFile, StateError } from "../state-file";
import { recheckHeldDelivery } from "./job-recheck";

export const deliveryUsage = `jobs deliveries [--unconfirmed] | jobs recheck --delivery <전송 ID>
  | jobs dismiss --delivery <전송 ID> --checked | jobs resend-reply|drop-reply --delivery <전송 ID>`;

export function terminalText(value: string): string {
  return redactCredentials(Bun.stripANSI(value)).replace(/[\p{Cc}]/gu, " ");
}

type Held = { id: string; channel: string; threadTs: string | null; reason: string | null; createdAt: number };
type Kind = "rejected" | "unconfirmed";

// Never retire a job, a choice, or an approval through the notification path.
// New delivery types must opt in after their lifecycle has been checked.
const standalone = `(d.id GLOB 'attached:*' OR d.id GLOB 'voice-error:*' OR d.id GLOB 'bookmark:*'
  OR d.id GLOB 'choice-notice:*' OR d.id GLOB 'task-stall:*' OR d.id GLOB 'task-command:*')`;

function held(db: Database, config: Config, kind: Kind, id?: string): Held[] {
  return db.transaction(() => {
    if (!db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'slack_deliveries'").get()) return [];
    checkReceiverIdentity(db, config.team, config.botUser);
    if (!hasDeliveryColumn(db, "terminal") || !hasDeliveryColumn(db, "rejected")) return [];
    const notQuestion = db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'jobs'").get()
      ? "AND NOT EXISTS (SELECT 1 FROM jobs WHERE questionDelivery = d.id)" : "";
    const policy = kind === "unconfirmed" ? `rejected = 0 AND ${standalone}` : "rejected = 1";
    return db.query<Held, [string | null]>(`SELECT id, channel, threadTs, reason, createdAt FROM slack_deliveries d
      WHERE status = 'held' AND terminal = 0 AND text IS NOT NULL AND ${policy} ${notQuestion}
      AND (?1 IS NULL OR id = ?1) ORDER BY seq`).all(id ?? null);
  }).deferred();
}

function unconfirmedHint(db: Database, config: Config): void {
  const pending = held(db, config, "unconfirmed");
  if (pending.length) console.log(`게시 미확인 답장·알림 ${pending.length}건: ${einCommand} jobs deliveries --unconfirmed`);
}

export function deliveryHints(db: Database, config: Config): void {
  const refused = held(db, config, "rejected").length;
  if (refused) console.log(`Slack이 게시를 거부한 전송 ${refused}건: ${einCommand} jobs deliveries`);
  unconfirmedHint(db, config);
}

function listDeliveries(rows: Held[], kind: Kind): void {
  const unconfirmed = kind === "unconfirmed";
  if (!rows.length) {
    console.log(unconfirmed ? "게시 미확인 답장·알림이 없습니다." : "Slack이 게시를 거부한 전송이 없습니다.");
    return;
  }
  console.log(`전송 ID\t종류\t대화\t${unconfirmed ? "보류" : "거부"} 사유\t생성 시각`);
  for (const d of rows) {
    const type = d.id.startsWith("[") ? (d.id.endsWith("\"reply\"]") ? "작업 답장" : "작업 질문") : d.id.split(":")[0] ?? d.id;
    console.log([d.id, type, `${d.channel}${d.threadTs ? " / " + d.threadTs : ""}`, d.reason ?? "기록 없음",
      new Date(d.createdAt).toISOString()].map(terminalText).join("\t"));
  }
  if (unconfirmed) {
    console.log(`게시 기록 재확인: ${einCommand} jobs recheck --delivery <전송 ID>`,
      `\n대화를 직접 확인하고 재전송 없이 종결: ${einCommand} jobs dismiss --delivery <전송 ID> --checked`);
  } else {
    console.log(`원인을 고친 뒤 재전송: ${einCommand} jobs resend-reply --delivery <전송 ID>`,
      `\n폐기: ${einCommand} jobs drop-reply --delivery <전송 ID>`);
  }
}

export async function deliveriesCommand(configPath: string, args: string[], signal: AbortSignal): Promise<void> {
  const [command, flag, id, confirmation] = args;
  const list = command === "deliveries";
  const dismiss = command === "dismiss";
  if (list ? args.length !== 1 && !(args.length === 2 && flag === "--unconfirmed") :
    flag !== "--delivery" || !id || (dismiss ? args.length !== 4 || confirmation !== "--checked" : args.length !== 3)) {
    throw new SetupError(`사용법: ${einCommand} ${deliveryUsage}`);
  }
  const config = loadConfig(configPath);
  try {
    using db = hasPrivateStateFile(config.stateFile) ? new Database(config.stateFile,
      list ? { readonly: true, strict: true } : { readwrite: true, strict: true }) : null;
    db?.exec("PRAGMA busy_timeout = 200");
    if (list) {
      const kind = flag === "--unconfirmed" ? "unconfirmed" : "rejected";
      listDeliveries(db ? held(db, config, kind) : [], kind);
      if (db && kind === "rejected") unconfirmedHint(db, config);
      return;
    }
    if (command === "recheck" || dismiss) {
      const target = db ? held(db, config, "unconfirmed", id)[0] : undefined;
      if (!db || !target) throw new SetupError(`해당 미확인 전송이 없습니다. ${einCommand} jobs deliveries --unconfirmed로 확인하세요.`);
      if (dismiss) {
        const result = db.query(`UPDATE slack_deliveries SET terminal = 1, text = NULL, reason = 'operator_dismissed'
          WHERE id = ? AND status = 'held' AND rejected = 0 AND terminal = 0`).run(target.id);
        if (!result.changes) throw new SetupError("전송 상태가 바뀌어 종결하지 않았습니다.");
        console.log("미확인 전송을 재전송 없이 종결했습니다.");
        return;
      }
      const retry = await recheckHeldDelivery(db, config, target.id, signal);
      const pending = held(db, config, "unconfirmed", target.id)[0];
      if (pending) {
        console.log(`게시 미확인: ${terminalText(pending.reason ?? "기록 없음")}`);
        if (retry !== undefined) console.log(`${Math.max(1, Math.ceil((retry - Date.now()) / 1000))}초 후 재확인하세요.`);
      } else if (db.query("SELECT 1 FROM slack_deliveries WHERE id = ? AND status = 'sent'").get(target.id)) {
        console.log("Slack 게시를 확인했습니다.");
      } else console.log("전송이 이미 종결됐습니다.");
      return;
    }
    const target = db ? held(db, config, "rejected", id)[0] : undefined;
    const changed = db !== null && target !== undefined &&
      (command === "resend-reply" ? resendRejectedDelivery(db, target.id) : dropRejectedDelivery(db, target.id));
    if (!changed) throw new SetupError(`Slack이 게시를 거부한 전송 중 ID가 일치하는 것이 없습니다. ${einCommand} jobs deliveries로 목록을 확인하세요. 게시 확인 중이거나 --not-posted 확인이 필요한 보류 전송은 작업 번호로 처리하세요.`);
    console.log(command === "resend-reply" ? "수신기가 같은 전송을 다시 보냅니다." : "전송을 폐기했습니다.");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "SQLITE_BUSY") {
      throw new StateError("상태 파일이 잠겨 있습니다. 잠시 후 다시 시도하세요.");
    }
    throw error;
  }
}
