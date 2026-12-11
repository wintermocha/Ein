import { Database } from "bun:sqlite";
import { einCommand } from "../cli-invocation";
import { loadConfig, SetupError, type Config } from "../config";
import { heldBeforeInput } from "./dispatch";
import { jobDeliveryId, type Job } from "./job-schema";
import { recheckHeldDelivery } from "./job-recheck";
import { dropRejectedDelivery, hasDeliveryColumn, resendRejectedDelivery } from "../slack/delivery-store";
import { transitionProgress } from "../slack/progress-store";
import { JobCorrections } from "./job-corrections";
import { redactCredentials } from "../redaction";
import { checkReceiverIdentity, hasPrivateStateFile, StateError } from "../state-file";

const usage = `사용법: ${einCommand} jobs | jobs show|recheck <작업 번호> | jobs drop|resend <작업 번호> <시도> --pane-cleared | jobs drop|rerun <작업 번호> <시도> --checked
  | jobs resend-reply|drop-reply <작업 번호> [--not-posted]
  | jobs deliveries | jobs resend-reply|drop-reply --delivery <전송 ID>`;
const rejectedReplyCommands = ["resend-reply", "drop-reply"];
const positiveId = (value?: string) => value && /^[1-9]\d*$/u.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : undefined;
// A job held before its first claim is still at attempt 0.
const attemptNumber = (value?: string) => value === "0" ? 0 : positiveId(value);
const recentLimit = 20;
const canResend = "s.runner = 'omo' AND s.nativeId IS NOT NULL AND s.paneId IS NOT NULL";

type StoredJob = Pick<Job, "id" | "project" | "status" | "stage" | "attempt" | "reason" | "sessionId" |
  "conversation" | "key" | "channel" | "threadTs"> & {
  paneId: string | null;
  canResend: number;
  installationId: string;
  questionDelivery: string | null;
  hasAnswer: number;
};
const deliveryLabels = {
  queued: "전송 대기", sending: "전송 중", uncertain: "게시 확인 대기",
  checking: "게시 확인 중", sent: "전송 완료", held: "전송 보류",
};
type Delivery = { id: string; status: keyof typeof deliveryLabels; reason: string | null; terminal: number; rejected: number };
type VerificationAttempt = { attempt: number; outcome: string; feedback: string };
type VerificationSummary = { id: string; phase: string; attempt: number };
type InspectedJob = StoredJob & {
  delivery: Delivery | null;
  verification?: VerificationSummary & { attempts: VerificationAttempt[] };
};

function readVerification(db: Database, job: StoredJob) {
  // The read-only jobs command also opens databases created before Task Verification.
  if (!db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'verified_tasks'").get()) return;
  const task = db.query<VerificationSummary, [string]>(
    "SELECT id, phase, attempt FROM verified_tasks WHERE session = 'orchestrate' AND receipt = ?",
  ).get("job:" + job.key);
  if (!task) return;
  const attempts = db.query<VerificationAttempt, [string]>(
    "SELECT attempt, outcome, feedback FROM verification_attempts WHERE task = ? ORDER BY attempt",
  ).all(task.id);
  return { ...task, attempts };
}

function readJobs(db: Database, config: Config, id?: number): InspectedJob[] {
  return db.transaction(() => {
    if (!db.query("SELECT 1 FROM sqlite_schema LIMIT 1").get()) return [];
    checkReceiverIdentity(db, config.team, config.botUser);
    if (!db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'jobs'").get()) return [];
    const select = `SELECT j.id, j.project, j.status, j.stage, j.attempt, j.reason, j.sessionId,
      j.conversation, j.key, j.channel, j.threadTs, j.questionDelivery, j.answer IS NOT NULL AS hasAnswer,
      s.paneId, (${canResend}) AS canResend, i.uuid AS installationId
      FROM jobs j JOIN installation i ON i.id = 1 LEFT JOIN job_sessions s ON s.id = j.sessionId`;
    const jobs = id === undefined
      ? db.query<StoredJob, [number]>(select + " ORDER BY j.id DESC LIMIT ?").all(recentLimit)
      : db.query<StoredJob, [number]>(select + " WHERE j.id = ?").all(id);
    const [terminal, rejected] = (["terminal", "rejected"] as const)
      .map(name => hasDeliveryColumn(db, name) ? name : `0 AS ${name}`);
    const findDelivery = db.query<Delivery, [string]>(
      `SELECT id, status, reason, ${terminal}, ${rejected} FROM slack_deliveries WHERE id = ?`);
    return jobs.map(job => {
      const key = job.questionDelivery ?? (job.hasAnswer ? jobDeliveryId(job.installationId, job, "reply") : null);
      const verification = id === undefined ? undefined : readVerification(db, job);
      return { ...job, delivery: key === null ? null : findDelivery.get(key), ...(verification && { verification }) };
    });
  }).deferred();
}

function status(job: InspectedJob): string {
  const { delivery } = job;
  if (job.hasAnswer || job.questionDelivery) {
    const purpose = job.questionDelivery ? "질문" : "답장";
    if (!delivery) return `Slack ${purpose} 전송 기록 없음`;
    if (delivery.rejected) return `Slack ${purpose} 게시 거부`;
    if (delivery.status !== "sent") return `Slack ${purpose} ${deliveryLabels[delivery.status]}`;
  }
  switch (job.status) {
    case "queued": return "대기 중";
    case "active": return "실행 중";
    case "waiting": return "사용자 응답 대기";
    case "held": return "에이전트 실행 보류";
    case "done": return "완료";
  }
}

function details(job: InspectedJob): string {
  const { delivery } = job;
  const lines = [
    `작업 #${job.id} · ${status(job)}`,
    `프로젝트: ${job.project ?? "미지정"}`,
    `실행 단계: ${job.stage} (시도 ${job.attempt})`,
  ];
  if (job.verification) {
    const { phase, attempt, attempts } = job.verification;
    lines.push(`Task Verification: ${phase} (시도 ${attempt})`);
    for (const row of attempts) lines.push(`  ${row.attempt}차 ${row.outcome}${row.feedback ? " · " + row.feedback : ""}`);
  }
  if (job.hasAnswer) lines.push("결과: 답장 작성 완료");
  if (job.sessionId) lines.push(`세션: ${job.sessionId}${job.paneId ? ` (pane ${job.paneId})` : ""}`);
  const purpose = job.questionDelivery ? "질문" : "답장";
  const channel = `${job.channel.startsWith("D") ? "DM" : "채널"} ${job.channel}`;
  const destination = job.threadTs ? `${channel} / 스레드 ${job.threadTs}` : channel;
  lines.push(`Slack 전송: ${delivery ? purpose + " " + deliveryLabels[delivery.status] : "전송 기록 없음"}`,
    `Slack 대화: ${destination}`);
  if (job.status === "held") {
    lines.push(`보류 사유: ${job.reason ?? "기록 없음"}`, delivery?.terminal
      ? "확인할 곳: 위 Slack 대화에서 봇의 채널 접근과 게시 권한을 확인하세요."
      : "확인할 곳: 수신기 로그와 herdr pane에서 실행기 세션 및 해당 시도의 결과 파일을 확인하세요.");
    if (job.reason === "DELIVERY-AMBIGUOUS") lines.push(
      "원래 작업이 실행됐는지 확인하고 pane에 남은 초안을 지우세요. 자동으로 Enter를 보내지 않습니다.",
      `폐기: ${einCommand} jobs drop ${job.id} ${job.attempt} --pane-cleared`,
      job.canResend ? `새 시도로 재전송: ${einCommand} jobs resend ${job.id} ${job.attempt} --pane-cleared` :
        "원래 pane과 native 세션에 입력을 묶을 수 없어 재전송하지 않습니다.");
    else lines.push(heldBeforeInput(job)
      ? "에이전트에 입력하기 전에 보류됐습니다. 원인을 해결한 뒤 재실행해도 같은 요청이 두 번 실행되지 않습니다."
      : "원래 시도가 에이전트에 입력됐을 수 있습니다. pane과 결과 파일에서 실행 여부를 확인하고, 이미 처리됐다면 재실행하지 말고 폐기하세요.",
      "같은 대화의 다음 요청은 이 작업을 폐기하거나 재실행할 때까지 기다립니다.",
      `폐기: ${einCommand} jobs drop ${job.id} ${job.attempt} --checked`,
      `원인 해결 후 새 시도로 재실행: ${einCommand} jobs rerun ${job.id} ${job.attempt} --checked`);
  } else if (delivery?.status === "held" && delivery.rejected && !job.questionDelivery) {
    lines.push(...rejectedReplyDetails(job.id, delivery));
  } else if (delivery?.status === "held") {
    lines.push(`보류 사유: ${delivery.reason ?? "기록 없음"}`,
      "확인할 곳: 위 Slack 대화에서 실제 게시 여부와 봇의 채널 접근 및 기록 조회 권한을 확인하세요.");
    if (!delivery.terminal) lines.push(`게시 기록 재확인: ${einCommand} jobs recheck ${job.id}`);
    if (!delivery.terminal && !job.questionDelivery) lines.push(
      `Slack에 게시되지 않은 것을 직접 확인했다면 재전송: ${einCommand} jobs resend-reply ${job.id} --not-posted`,
      `또는 폐기: ${einCommand} jobs drop-reply ${job.id} --not-posted`);
  } else if (job.status === "waiting" && delivery?.status === "sent") {
    lines.push("확인할 곳: 위 Slack 대화에 도착한 질문에 답하세요.");
  }
  return lines.map(terminalText).join("\n");
}

/** Slack refused the POST, so the reply never appeared and is safe to resend under the same delivery ID. */
function rejectedReplyDetails(id: number, delivery: Delivery): string[] {
  const lines = [`Slack 게시 거부 사유: ${delivery.reason ?? "기록 없음"}`];
  if (delivery.terminal) return [...lines, "운영자가 이 답장을 폐기했습니다. 같은 대화의 다음 답장은 계속 전송됩니다."];
  return [...lines,
    "같은 대화의 다음 답장은 이 답장을 기다리지 않고 전송됩니다.",
    "확인할 곳: 위 Slack 대화에서 봇의 채널 접근과 게시 권한, 토큰 상태를 확인하세요.",
    `원인을 고친 뒤 같은 답장 재전송: ${einCommand} jobs resend-reply ${id}`,
    `답장 폐기: ${einCommand} jobs drop-reply ${id}`];
}

function settleRejectedReply(db: Database, job: InspectedJob, command: string, notPosted: boolean): void {
  // A job question also settles its job, so only replies are released here.
  if (job.questionDelivery) throw new SetupError(`작업 #${job.id}의 Slack 전송은 답장이 아니라 질문이라 이 명령으로 처리하지 않습니다.`);
  const delivery = job.delivery;
  const changed = delivery !== null && (delivery.rejected === 1 || notPosted) &&
    (command === "resend-reply" ? resendRejectedDelivery(db, delivery.id, notPosted) : dropRejectedDelivery(db, delivery.id, notPosted));
  if (!changed) throw new SetupError(notPosted
    ? `작업 #${job.id}에 보류된 Slack 전송이 없습니다. 게시 확인 중인 전송은 처리하지 않습니다.`
    : `작업 #${job.id}에 Slack이 게시를 거부한 답장이 없습니다. 게시되지 않은 것을 확인한 보류 전송은 --not-posted를 붙이세요. 작업 번호가 없는 전송은 ${einCommand} jobs deliveries로 확인하세요.`);
  console.log(command === "resend-reply" ? "수신기가 같은 답장을 다시 전송합니다." : "답장을 폐기했습니다.");
}

function terminalText(value: string): string {
  return redactCredentials(Bun.stripANSI(value)).replace(/[\p{Cc}]/gu, " ");
}

type RejectedDelivery = { id: string; channel: string; threadTs: string | null; reason: string | null; createdAt: number };

/** Refused, unsettled deliveries. A job question is excluded: only its own job flow may retire it. */
function readRejectedDeliveries(db: Database, config: Config, id?: string): RejectedDelivery[] {
  return db.transaction(() => {
    if (!db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'slack_deliveries'").get()) return [];
    checkReceiverIdentity(db, config.team, config.botUser);
    if (!hasDeliveryColumn(db, "terminal") || !hasDeliveryColumn(db, "rejected")) return [];
    const notQuestion = db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'jobs'").get()
      ? "AND NOT EXISTS (SELECT 1 FROM jobs WHERE questionDelivery = d.id)" : "";
    return db.query<RejectedDelivery, [string | null]>(`SELECT id, channel, threadTs, reason, createdAt FROM slack_deliveries d
      WHERE status = 'held' AND rejected = 1 AND terminal = 0 AND text IS NOT NULL ${notQuestion}
      AND (?1 IS NULL OR id = ?1) ORDER BY seq`).all(id ?? null);
  }).deferred();
}

function deliveryKind(id: string): string {
  if (id.startsWith("[")) return id.endsWith("\"reply\"]") ? "작업 답장" : "작업 질문";
  return id.split(":")[0] ?? id;
}

function listRejectedDeliveries(deliveries: RejectedDelivery[]): void {
  if (!deliveries.length) {
    console.log("Slack이 게시를 거부한 전송이 없습니다.");
    return;
  }
  console.log("전송 ID\t종류\t대화\t거부 사유\t생성 시각");
  for (const d of deliveries) {
    console.log([d.id, deliveryKind(d.id), `${d.channel}${d.threadTs ? " / " + d.threadTs : ""}`, d.reason ?? "기록 없음",
      new Date(d.createdAt).toISOString()].map(terminalText).join("\t"));
  }
  console.log(`원인을 고친 뒤 재전송: ${einCommand} jobs resend-reply --delivery <전송 ID>`,
    `\n폐기: ${einCommand} jobs drop-reply --delivery <전송 ID>`);
}

async function deliveriesCommand(configPath: string, args: string[]): Promise<void> {
  const [command, flag, deliveryId] = args;
  const list = command === "deliveries";
  if (list ? args.length !== 1 : args.length !== 3 || flag !== "--delivery" || !deliveryId) throw new SetupError(usage);
  const config = loadConfig(configPath);
  try {
    using db = hasPrivateStateFile(config.stateFile) ? new Database(config.stateFile,
      list ? { readonly: true, strict: true } : { readwrite: true, strict: true }) : null;
    db?.exec("PRAGMA busy_timeout = 200");
    if (list) {
      listRejectedDeliveries(db ? readRejectedDeliveries(db, config) : []);
      return;
    }
    // Only a refused delivery qualifies, so --not-posted does not exist on this path.
    const target = db ? readRejectedDeliveries(db, config, deliveryId)[0] : undefined;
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

export async function jobsCommand(configPath: string, args: string[], signal: AbortSignal): Promise<void> {
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    console.log(usage);
    return;
  }
  const [command, value, attemptText, confirmation] = args;
  if (command === "deliveries" || (rejectedReplyCommands.includes(command ?? "") && value === "--delivery")) {
    return deliveriesCommand(configPath, args);
  }
  const recover = command === "drop" || command === "resend" || command === "rerun";
  // --pane-cleared confirms a DELIVERY-AMBIGUOUS pane; --checked confirms any other hold's cause.
  const ambiguous = confirmation === "--pane-cleared";
  const recheck = command === "recheck";
  const rejectedReply = rejectedReplyCommands.includes(command ?? "");
  const notPosted = rejectedReply && attemptText === "--not-posted";
  const id = positiveId(value);
  const attempt = attemptNumber(attemptText);
  if (args.length) {
    if (!id || (recover ? args.length !== 4 || attempt === undefined ||
      (ambiguous ? command === "rerun" || !attempt : confirmation !== "--checked" || command === "resend") :
      rejectedReply ? args.length !== (notPosted ? 3 : 2) :
      (command !== "show" && !recheck) || args.length !== 2)) throw new SetupError(usage);
  }
  const config = loadConfig(configPath);
  try {
    using db = hasPrivateStateFile(config.stateFile) ? new Database(config.stateFile,
      recheck || recover || rejectedReply ? { readwrite: true, strict: true } : { readonly: true, strict: true }) : null;
    db?.exec("PRAGMA busy_timeout = 200");
    const jobs = db ? readJobs(db, config, id) : [];
    if (id !== undefined) {
      let [job] = jobs;
      if (!job) throw new SetupError(`작업 #${id} 정보를 찾을 수 없습니다.`);
      if (rejectedReply && db && command) {
        settleRejectedReply(db, job, command, notPosted);
        [job] = readJobs(db, config, id);
        if (!job) throw new StateError(`작업 #${id} 정보를 찾을 수 없습니다.`);
      } else if (recover && db && attempt !== undefined && !ambiguous) {
        if (job.status === "held" && job.reason === "DELIVERY-AMBIGUOUS") {
          throw new SetupError("DELIVERY-AMBIGUOUS 보류는 pane을 확인한 뒤 --pane-cleared로 처리하세요.");
        }
        // Same stage and session; a rerun is a new attempt with its own durable reservation.
        const rerun = command === "rerun";
        db.transaction(() => {
          const changed = db.query<{ key: string; stage: string }, [number, number, number, number, number, number]>(`UPDATE jobs
          SET status = CASE WHEN ? = 0 THEN 'done' WHEN stage = 'new' THEN 'queued' ELSE 'active' END,
            reason = NULL, attempt = attempt + ?,
            question = CASE WHEN ? = 0 THEN question END, questionDelivery = CASE WHEN ? = 0 THEN questionDelivery END
          WHERE id = ? AND attempt = ? AND status = 'held' AND reason IS NOT 'DELIVERY-AMBIGUOUS' RETURNING key, stage`)
            .get(Number(rerun), Number(rerun), Number(rerun), Number(rerun), id, attempt);
          if (!changed) throw new SetupError("해당 보류 시도를 찾을 수 없습니다. 작업 번호와 시도를 확인하세요.");
          if (!rerun) new JobCorrections(db, () => undefined).finishJob(id, attempt);
          transitionProgress(db, "job:" + changed.key, !rerun ? { phase: "completed", detail: "운영자 폐기" } :
            { phase: changed.stage === "new" ? "received" : "running" });
        }).immediate();
        [job] = readJobs(db, config, id);
        if (!job) throw new StateError(`작업 #${id} 정보를 찾을 수 없습니다.`);
      } else if (recover && db && attempt) {
        if (job.status === "held" && job.reason !== "DELIVERY-AMBIGUOUS") {
          throw new SetupError("DELIVERY-AMBIGUOUS 보류가 아닙니다. 보류 원인을 확인한 뒤 --checked로 처리하세요.");
        }
        // Keep the routing stage and session pinned. A new attempt gets a distinct durable reservation.
        const resend = command === "resend";
        db.transaction(() => {
          const changed = db.query<{ key: string }, [string, string | null, number, number, number, number]>(`UPDATE jobs SET status = ?, reason = ?, attempt = attempt + ?
          WHERE id = ? AND attempt = ? AND status = 'held' AND reason = 'DELIVERY-AMBIGUOUS'
          AND stage LIKE 'running/%' AND (? = 0 OR EXISTS (
            SELECT 1 FROM job_sessions s WHERE s.id = jobs.sessionId AND ${canResend})) RETURNING key`)
            .get(resend ? "active" : "done", resend ? `resend:${attempt + 1}` : null, Number(resend), id, attempt, Number(resend));
          if (!changed) throw new SetupError("해당 보류 시도를 찾을 수 없거나 원래 pane과 native 세션에 입력을 묶을 수 없습니다.");
          if (!resend) new JobCorrections(db, () => undefined).finishJob(id, attempt);
          transitionProgress(db, "job:" + changed.key, resend ? { phase: "running" } : { phase: "completed", detail: "운영자 폐기" });
        }).immediate();
        [job] = readJobs(db, config, id);
        if (!job) throw new StateError(`작업 #${id} 정보를 찾을 수 없습니다.`);
      } else if (recheck && db && (job.hasAnswer || job.questionDelivery) && job.delivery?.status === "held" && !job.delivery.terminal && !job.delivery.rejected) {
        const retryAfter = await recheckHeldDelivery(db, config, job.delivery.id, signal);
        [job] = readJobs(db, config, id);
        if (!job) throw new StateError(`작업 #${id} 정보를 찾을 수 없습니다.`);
        if (job.delivery?.status === "held" && retryAfter !== undefined) {
          console.log(`Slack 기록 조회가 지연됐습니다. ${Math.max(1, Math.ceil((retryAfter - Date.now()) / 1000))}초 후 재확인하세요.`);
        }
      } else if (recheck) {
        console.log("재확인할 전송 보류 기록이 없습니다.");
      }
      console.log(details(job));
    } else if (jobs.length) {
      console.log("번호\t프로젝트\t상태");
      for (const job of jobs) console.log(`${job.id}\t${terminalText(job.project ?? "미지정")}\t${status(job)}`);
    } else {
      console.log("기록된 작업이 없습니다.");
    }
    const refused = id === undefined && db ? readRejectedDeliveries(db, config).length : 0;
    if (refused) console.log(`Slack이 게시를 거부한 전송 ${refused}건: ${einCommand} jobs deliveries`);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "SQLITE_BUSY") {
      throw new StateError("상태 파일이 잠겨 있습니다. 잠시 후 다시 조회하세요. 문제가 계속되면 수신기 버전을 확인하세요.");
    }
    throw error;
  }
}
