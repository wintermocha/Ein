import type { Database } from "bun:sqlite";
import { SetupError, type Config } from "../config";
import { redactCredentials } from "../redaction";
import { StateError } from "../state-file";
import { jobWatermarkSchema, nextJobIdSql } from "./job-schema";

export type Cadence =
  | { readonly kind: "once" }
  | { readonly kind: "interval"; readonly everyMs: number }
  | { readonly kind: "cron"; readonly cron: string };
export type ScheduleInput = { readonly project: string; readonly prompt: string; readonly cadence: Cadence; readonly firstAt: number };
export type ScheduleTarget = Pick<Config, "team" | "ownerUser" | "ownerDm" | "projects">;
export type Occurrence = {
  readonly id: string; readonly schedule: number; readonly n: number; readonly dueAt: number;
  readonly status: "delivered" | "failed"; readonly jobKey: string | null; readonly reason: string | null;
};
export type ScheduleSummary = {
  readonly id: number; readonly project: string; readonly kind: Cadence["kind"]; readonly everyMs: number | null;
  readonly cron: string | null; readonly nextAt: number | null; readonly status: "active" | "cancelled" | "completed";
  readonly lastId: string | null; readonly lastStatus: Occurrence["status"] | null; readonly lastReason: string | null;
  readonly jobId: number | null; readonly jobStatus: string | null;
};
type ScheduleRow = Pick<ScheduleSummary, "id" | "project" | "kind" | "everyMs" | "cron" | "status"> & {
  readonly prompt: string; readonly nextAt: number; readonly fired: number;
};

export const schedulesSchema = `
  ${jobWatermarkSchema}
  CREATE TABLE IF NOT EXISTS schedules (
    id INTEGER PRIMARY KEY, project TEXT NOT NULL, prompt TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('once', 'interval', 'cron')),
    everyMs INTEGER CHECK ((kind = 'interval') = (everyMs IS NOT NULL AND everyMs > 0)),
    cron TEXT CHECK ((kind = 'cron') = (cron IS NOT NULL)),
    nextAt INTEGER, fired INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'cancelled', 'completed')),
    createdAt INTEGER NOT NULL, cancelledAt INTEGER,
    CHECK ((status = 'active') = (nextAt IS NOT NULL))
  );
  CREATE INDEX IF NOT EXISTS schedules_due ON schedules(nextAt) WHERE status = 'active';
  CREATE TABLE IF NOT EXISTS schedule_occurrences (
    id TEXT PRIMARY KEY, schedule INTEGER NOT NULL REFERENCES schedules(id), n INTEGER NOT NULL,
    dueAt INTEGER NOT NULL, claimedAt INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('delivered', 'failed')), jobKey TEXT, reason TEXT,
    UNIQUE (schedule, n)
  );
`;

export const occurrenceJobKey = (occurrence: string) => "schedule:" + occurrence;
const credentialReason = "예약 프롬프트에 자격 증명 포함";
const hasCredentials = (prompt: string) => redactCredentials(prompt) !== prompt;

function cadence(row: ScheduleRow): Cadence {
  switch (row.kind) {
    case "once": return { kind: "once" };
    case "interval":
      if (row.everyMs === null) break;
      return { kind: "interval", everyMs: row.everyMs };
    case "cron":
      if (row.cron === null) break;
      return { kind: "cron", cron: row.cron };
    default: return row.kind satisfies never;
  }
  throw new StateError(`예약 #${row.id}의 반복 설정이 손상되었습니다.`);
}

export function nextRun(value: Cadence, previous: number, after: number): number | null {
  switch (value.kind) {
    case "once": return null;
    case "interval":
      // Runs missed while Ein was stopped coalesce into the single catch-up occurrence being claimed.
      return previous > after ? previous : previous + value.everyMs * (Math.floor((after - previous) / value.everyMs) + 1);
    case "cron":
      return Bun.cron.parse(value.cron, after)?.getTime() ?? null;
    default: return value satisfies never;
  }
}

/** Slack-style timestamp so a scheduled turn orders like an inbound message in its DM conversation. */
function slackTs(ms: number): string {
  return `${Math.floor(ms / 1000)}.${String((ms % 1000) * 1000).padStart(6, "0")}`;
}

/** Owns user schedules. Callers construct it on a connection where the jobs schema already exists. */
export class ScheduleStore {
  constructor(private readonly db: Database) {
    db.exec(schedulesSchema);
  }

  create(input: ScheduleInput, now: number): number {
    const { project, prompt, cadence: value, firstAt } = input;
    if (hasCredentials(prompt)) throw new SetupError("예약 프롬프트에서 자격 증명을 제거하세요.");
    return Number(this.db.query(`INSERT INTO schedules (project, prompt, kind, everyMs, cron, nextAt, createdAt)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(project, prompt, value.kind, value.kind === "interval" ? value.everyMs : null,
        value.kind === "cron" ? value.cron : null, firstAt, now).lastInsertRowid);
  }

  /** The tombstone commits before any later claim, and claims only take schedules that are still active. */
  cancel(id: number, now: number): boolean {
    return this.db.query(`UPDATE schedules SET status = 'cancelled', cancelledAt = ?, nextAt = NULL
      WHERE id = ? AND status = 'active'`).run(now, id).changes > 0;
  }

  list(): ScheduleSummary[] {
    return this.db.query<ScheduleSummary, []>(`SELECT s.id, s.project, s.kind, s.everyMs, s.cron, s.nextAt, s.status,
        o.id AS lastId, o.status AS lastStatus, o.reason AS lastReason, j.id AS jobId, j.status AS jobStatus
      FROM schedules s LEFT JOIN schedule_occurrences o ON o.schedule = s.id AND o.n = s.fired
      LEFT JOIN jobs j ON j.key = o.jobKey ORDER BY s.id DESC`).all();
  }

  fireDue(now: number, target: ScheduleTarget): Occurrence[] {
    const fired: Occurrence[] = [];
    for (let next = this.claim(now, target); next; next = this.claim(now, target)) fired.push(next);
    return fired;
  }

  /** Runs one extra occurrence now without moving a recurring schedule's regular next run. */
  runNow(id: number, now: number, target: ScheduleTarget): Occurrence | null {
    return this.claim(now, target, id);
  }

  private claim(now: number, target: ScheduleTarget, id?: number): Occurrence | null {
    return this.db.transaction(() => {
      const row = id === undefined
        ? this.db.query<ScheduleRow, [number]>(`SELECT * FROM schedules WHERE status = 'active' AND nextAt <= ?
            ORDER BY nextAt, id LIMIT 1`).get(now)
        : this.db.query<ScheduleRow, [number]>("SELECT * FROM schedules WHERE status = 'active' AND id = ?").get(id);
      if (!row) return null;
      const n = row.fired + 1;
      const next = nextRun(cadence(row), row.nextAt, now);
      this.db.query("UPDATE schedules SET fired = ?, nextAt = ?, status = ? WHERE id = ?")
        .run(n, next, next === null ? "completed" : "active", row.id);
      const occurrenceId = `${row.id}@${n}`;
      const occurrence = { id: occurrenceId, schedule: row.id, n, dueAt: Math.min(row.nextAt, now),
        ...this.deliver(row, occurrenceId, now, target) };
      this.db.query(`INSERT INTO schedule_occurrences (id, schedule, n, dueAt, claimedAt, status, jobKey, reason)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(occurrence.id, row.id, n, occurrence.dueAt, now,
          occurrence.status, occurrence.jobKey, occurrence.reason);
      return occurrence;
    }).immediate();
  }

  /**
   * Runs inside the claim transaction: the job row is the delivery ledger for the occurrence.
   * The validated project travels in `jobs.project` so routing never reads it from the prompt text.
   */
  private deliver(row: ScheduleRow, occurrence: string, now: number, target: ScheduleTarget):
    Pick<Occurrence, "status" | "jobKey" | "reason"> {
    const key = occurrenceJobKey(occurrence);
    if (this.db.query("SELECT 1 FROM jobs WHERE key = ?").get(key)) return { status: "delivered", jobKey: key, reason: null };
    if (hasCredentials(row.prompt)) return { status: "failed", jobKey: null, reason: credentialReason };
    if (!Object.hasOwn(target.projects, row.project)) return { status: "failed", jobKey: null, reason: "등록되지 않은 프로젝트" };
    if (!target.ownerDm) return { status: "failed", jobKey: null, reason: "설정 파일에 ownerDm 없음" };
    this.db.query(`INSERT INTO jobs (id, key, conversation, channel, threadTs, ts, source, user, text, project)
      VALUES (${nextJobIdSql}, ?, ?, ?, NULL, ?, 'schedule', ?, ?, ?)`).run(key, JSON.stringify([target.team, target.ownerDm, null]),
        target.ownerDm, slackTs(now), target.ownerUser, row.prompt, row.project);
    return { status: "delivered", jobKey: key, reason: null };
  }
}
