import type { Database } from "bun:sqlite";
import { redactCredentials } from "../redaction";
import type { ProgressPhase, ProgressStore } from "../slack/progress-store";
import { compareSlackTs } from "../slack/thread-history";
import type { Job, JobInput } from "./job-schema";

export type CorrectionTurn = { jobId: number; attempt: number; sessionId: string };
export type Correction = { id: number; text: string };
export type CorrectionResult = "pending" | "confirmed" | "uncertain" | "unsupported" | "unavailable";
type Status = Exclude<CorrectionResult, "pending"> | "waiting" | "claimed" | "awaiting" | "invalid" | "rejected";
type Source = Pick<JobInput, "key" | "channel" | "threadTs" | "ts" | "user" | "text">;
type Receipt = { key: string; jobId: number | null; status: Status };
type Settlement = Receipt & { sessionId: string | null; text: string | null };

const labels: Record<Status, [ProgressPhase, string]> = {
  waiting: ["received", "정정 반영 대기 · 다음 입력 시점에 전달합니다."],
  claimed: ["running", "정정 반영 대기 · 실행기의 수신을 확인하고 있습니다."],
  awaiting: ["running", "정정 반영 대기 · 실행기의 수신을 확인하고 있습니다."],
  confirmed: ["completed", "정정 전달 확인 · 실행기가 정정 내용을 받았습니다."],
  unsupported: ["held", "정정 미전달 · 실행기가 진행 중인 작업의 정정 수신을 지원하지 않습니다. 새 요청으로 보내세요."],
  unavailable: ["held", "정정 미전달 · 대상 실행이 종료되었거나 입력을 받을 수 없습니다. 새 요청으로 보내세요."],
  uncertain: ["held", "정정 전달 미확인 · 실행기에서 수신 여부를 확인한 뒤 필요하면 새 요청으로 보내세요."],
  rejected: ["held", "이 대화에서 정정을 받을 수 있는 실행 중 작업을 찾지 못했습니다. 작업 번호와 원래 스레드를 확인하세요."],
  invalid: ["held", "사용법: 정정 #작업번호 수정할 내용"],
};

const active = `jobs.status = 'active' AND jobs.stage LIKE 'running/%'
  AND jobs.id = c.jobId AND jobs.attempt = c.attempt AND jobs.sessionId = c.sessionId`;

export class JobCorrections {
  constructor(private readonly db: Database, private readonly progress: () => ProgressStore | undefined) {
    db.exec(`CREATE TABLE IF NOT EXISTS job_corrections (
      id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE, jobId INTEGER, attempt INTEGER, sessionId TEXT,
      text TEXT, status TEXT NOT NULL CHECK (status IN
        ('waiting','claimed','awaiting','confirmed','unsupported','unavailable','uncertain','invalid','rejected'))
    );
    CREATE INDEX IF NOT EXISTS job_corrections_turn ON job_corrections(jobId,attempt,sessionId,id)
      WHERE status IN ('waiting','claimed','awaiting');
    CREATE INDEX IF NOT EXISTS job_corrections_confirmed ON job_corrections(jobId,id)
      WHERE status='confirmed' AND text IS NOT NULL;`);
  }

  private publish(receipt: Receipt) {
    const [phase, label] = labels[receipt.status];
    const detail = receipt.jobId === null ? label : `작업 #${receipt.jobId} · ${label}`;
    this.progress()?.transition("correction:" + receipt.key, { phase, detail });
  }

  /** The receiver authenticates the owner and supplies the original Slack channel and thread. */
  submit(jobId: number | null, input: Source) {
    return this.db.transaction(() => {
      const job = jobId === null ? null : this.db.query<Job, [number]>("SELECT * FROM jobs WHERE id = ?").get(jobId);
      const eligible = job && job.user === input.user && job.channel === input.channel &&
        (job.threadTs === input.threadTs || (job.threadTs === null && job.source === "dm" && input.threadTs === job.ts)) &&
        compareSlackTs(input.ts, job.ts) > 0 && job.status === "active" && job.stage.startsWith("running/") && job.sessionId;
      const status = jobId === null ? "invalid" : eligible ? "waiting" : "rejected";
      const receipt = this.db.query<Receipt, [string, number | null, number | null, string | null, string | null, Status]>(`
        INSERT INTO job_corrections(key,jobId,attempt,sessionId,text,status) VALUES(?,?,?,?,?,?)
        ON CONFLICT(key) DO NOTHING RETURNING key,jobId,status`).get(input.key, jobId,
          eligible ? job.attempt : null, eligible ? job.sessionId : null, eligible ? redactCredentials(input.text) : null, status);
      if (!receipt) return;
      this.progress()?.register({ key: "correction:" + input.key, scope: "orchestrate",
        channel: input.channel, threadTs: input.threadTs, messageTs: input.ts });
      this.publish(receipt);
    }).immediate();
  }

  claim(turn: CorrectionTurn): Correction | undefined {
    // Most turn polls have no correction. Leave SQLite's writer available to Slack intake.
    const head = this.db.query<{ id: number; status: Status }, [number, number, string]>(`
      SELECT id,status FROM job_corrections WHERE jobId=? AND attempt=? AND sessionId=?
        AND status IN ('waiting','claimed','awaiting') ORDER BY id LIMIT 1
    `).get(turn.jobId, turn.attempt, turn.sessionId);
    if (head?.status !== "waiting") return;
    return this.db.transaction(() => {
      const row = this.db.query<Correction & Receipt, [number]>(`
        UPDATE job_corrections AS c SET status='claimed' WHERE id=? AND status='waiting'
        AND EXISTS(SELECT 1 FROM jobs WHERE ${active})
        RETURNING id,text,key,jobId,status`).get(head.id);
      if (!row) return;
      this.publish(row);
      return { id: row.id, text: row.text };
    }).immediate();
  }

  awaiting(turn: CorrectionTurn): { id: number } | undefined {
    return this.db.query<{ id: number }, [number, number, string]>(`
      SELECT c.id FROM job_corrections c JOIN jobs ON ${active} WHERE c.jobId=? AND c.attempt=? AND c.sessionId=?
        AND c.status='awaiting' ORDER BY c.id LIMIT 1`).get(turn.jobId, turn.attempt, turn.sessionId) ?? undefined;
  }

  settle(id: number, result: CorrectionResult) {
    const status = result === "pending" ? "awaiting" : result;
    return this.db.transaction(() => {
      const row = this.db.query<Settlement, [Status, Status, number, Status]>(`UPDATE job_corrections
        SET status=?, text=CASE WHEN ? IN ('awaiting','confirmed') THEN text ELSE NULL END
        WHERE id=? AND status IN ('claimed','awaiting') AND status != ?
        RETURNING key,jobId,status,sessionId,text`).get(status, status, id, status);
      if (row) this.publish(row);
      return row;
    }).immediate();
  }

  prior(jobId: number, attempt: number): string[] {
    return this.db.query<{ text: string }, [number, number]>(`SELECT text FROM job_corrections
      WHERE jobId=? AND attempt<? AND status='confirmed' AND text IS NOT NULL ORDER BY id`)
      .all(jobId, attempt).map(row => row.text);
  }

  /** Runs in the same transaction as the job's attempt or status change. */
  closeAttempt(jobId: number, attempt: number) {
    const rows = this.db.query<Receipt, [number, number]>(`UPDATE job_corrections
      SET status=CASE status WHEN 'waiting' THEN 'unavailable' ELSE 'uncertain' END, text=NULL
      WHERE jobId=? AND attempt=? AND status IN ('waiting','claimed','awaiting')
      RETURNING key,jobId,status`).all(jobId, attempt);
    for (const row of rows) this.publish(row);
  }

  finishJob(jobId: number, attempt: number) {
    this.closeAttempt(jobId, attempt);
    this.db.query("UPDATE job_corrections SET text=NULL WHERE jobId=? AND status='confirmed' AND text IS NOT NULL").run(jobId);
  }

  /** An interrupted native write may have succeeded. Only inspect its receipt after restarting. */
  recover() {
    this.db.transaction(() => {
      for (const turn of this.db.query<Pick<CorrectionTurn, "jobId" | "attempt">, []>(`
        SELECT DISTINCT c.jobId,c.attempt FROM job_corrections c WHERE c.status IN ('waiting','claimed','awaiting')
        AND NOT EXISTS(SELECT 1 FROM jobs WHERE ${active})`).all()) this.closeAttempt(turn.jobId, turn.attempt);
      this.db.query("UPDATE job_corrections SET status='awaiting' WHERE status='claimed'").run();
    }).immediate();
  }
}
