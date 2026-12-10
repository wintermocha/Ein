import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import { redactCredentials } from "../redaction";
import { getApiLimit, initializeApiLimits, saveApiLimit } from "./api-limits";

export type ProgressPhase = "received" | "running" | "rework" | "verifying" | "held" | "completed";
export type ProgressLimitMethod = "reactions.add" | "chat.postMessage" | "chat.update" | "reconcile";

export type ProgressInput = {
  readonly key: string;
  readonly scope: string;
  readonly channel: string;
  readonly threadTs: string | null;
  readonly messageTs: string;
  readonly nowMs?: number;
};

export type ProgressTransition = {
  readonly phase: ProgressPhase;
  readonly attempt?: number;
  readonly detail?: string | null;
  readonly nowMs?: number;
};

export type ProgressRecord = {
  readonly id: number;
  readonly key: string;
  readonly scope: string;
  readonly channel: string;
  readonly threadTs: string | null;
  readonly messageTs: string;
  readonly phase: ProgressPhase;
  readonly attempt: number;
  readonly detail: string | null;
  readonly startedAt: number;
  readonly phaseUpdatedAt: number;
  readonly lastRenderedText: string | null;
  readonly lastRenderedAt: number;
  readonly reactionStatus: "pending" | "done" | "failed";
  readonly reactionDueAt: number;
  readonly reactionAttempts: number;
  readonly statusTs: string | null;
  readonly statusState: "pending" | "posting" | "uncertain" | "posted" | "failed";
  readonly statusDueAt: number;
  readonly statusAttempts: number;
  readonly suppressed: number;
};

export type ProgressAction =
  | { readonly kind: "react"; readonly key: string; readonly channel: string; readonly messageTs: string; readonly attempts: number }
  | {
    readonly kind: "reconcile"; readonly key: string; readonly channel: string; readonly threadTs: string | null;
    readonly startedAt: number; readonly marker: string; readonly attempts: number;
  }
  | {
    readonly kind: "post"; readonly key: string; readonly channel: string; readonly threadTs: string | null;
    readonly text: string; readonly marker: string; readonly attempts: number;
  }
  | { readonly kind: "update"; readonly key: string; readonly channel: string; readonly statusTs: string; readonly text: string; readonly attempts: number };

export type ReactionOutcome =
  | { readonly kind: "done" }
  | { readonly kind: "rate_limited"; readonly retryAfterMs: number }
  | { readonly kind: "retry" }
  | { readonly kind: "failed" };

export type PostOutcome =
  | { readonly kind: "posted"; readonly ts: string; readonly text: string }
  | { readonly kind: "rate_limited"; readonly retryAfterMs: number }
  | { readonly kind: "uncertain" }
  | { readonly kind: "failed" };

export type ReconcileOutcome =
  | { readonly kind: "found"; readonly ts: string; readonly text: string }
  | { readonly kind: "absent" }
  | { readonly kind: "rate_limited"; readonly retryAfterMs: number }
  | { readonly kind: "retry" }
  | { readonly kind: "failed" };

export type UpdateOutcome =
  | { readonly kind: "updated"; readonly text: string }
  | { readonly kind: "rate_limited"; readonly retryAfterMs: number }
  | { readonly kind: "retry" }
  | { readonly kind: "failed" };

const maxTransientAttempts = 5;
const activePhases = new Set<ProgressPhase>(["received", "running", "rework", "verifying"]);

function backoffMs(attempts: number): number {
  return Math.min(60_000, 1_000 * 2 ** Math.max(0, attempts - 1));
}

export function statusMarker(installationId: string, key: string): string {
  return createHash("sha256").update("ein-status-v1\0").update(installationId).update("\0").update(key).digest("hex");
}

function phaseLabel(phase: ProgressPhase, attempt: number): string {
  switch (phase) {
    case "received": return "요청 접수 · 대기 중";
    case "running": return "실행 중";
    case "rework": return `보완 재작업 ${Math.max(1, attempt)}차`;
    case "verifying": return "검수 중";
    case "held": return "보류/이관";
    case "completed": return "완료";
    default: return phase satisfies never;
  }
}

function formatElapsed(bucketMs: number): string {
  if (bucketMs >= 3_600_000) {
    const hours = Math.floor(bucketMs / 3_600_000);
    const minutes = Math.floor((bucketMs % 3_600_000) / 60_000);
    return minutes > 0 ? `${hours}시간 ${minutes}분 경과` : `${hours}시간 경과`;
  }
  if (bucketMs >= 60_000) {
    return `${Math.floor(bucketMs / 60_000)}분 경과`;
  }
  return `${Math.max(1, Math.floor(bucketMs / 1_000))}초 경과`;
}

export function formatProgressText(
  row: Pick<ProgressRecord, "phase" | "attempt" | "detail" | "startedAt">,
  nowMs: number,
  elapsedIntervalMs = 60_000,
): string {
  const parts = [phaseLabel(row.phase, row.attempt)];
  const detail = row.detail?.trim();
  if (detail) parts.push(detail);
  const elapsedMs = nowMs - row.startedAt;
  if (activePhases.has(row.phase) && elapsedIntervalMs > 0 && elapsedMs >= elapsedIntervalMs) {
    const bucket = Math.floor(elapsedMs / elapsedIntervalMs) * elapsedIntervalMs;
    parts.push(formatElapsed(bucket));
  }
  return redactCredentials(parts.join(" · "));
}

// Standalone jobs commands must not run the store constructor's sender crash recovery.
export function transitionProgress(db: Database, key: string, next: ProgressTransition): void {
  const now = next.nowMs ?? Date.now();
  const detail = next.detail === undefined ? null : next.detail ? redactCredentials(next.detail.trim()) || null : null;
  db.query(`
    UPDATE slack_progress
    SET phase = ?,
        attempt = COALESCE(?, attempt),
        detail = ?,
        phaseUpdatedAt = ?,
        statusAttempts = CASE WHEN statusState IN ('failed', 'uncertain') THEN statusAttempts ELSE 0 END,
        statusDueAt = CASE WHEN statusState IN ('failed', 'uncertain') THEN statusDueAt ELSE 0 END
    WHERE key = ? AND suppressed = 0
  `).run(next.phase, next.attempt ?? null, detail, now, key);
}

/** Dedicated SQLite store for Slack `:eyes:` receipts and single in-place status messages, isolated from `DeliveryStore`. */
export class ProgressStore {
  readonly #db: Database;
  readonly #installationId: string;

  constructor(db: Database, installationId: string) {
    this.#db = db;
    this.#installationId = installationId;
    initializeApiLimits(db);
    db.exec(`
      CREATE TABLE IF NOT EXISTS slack_progress (
        id INTEGER PRIMARY KEY,
        key TEXT NOT NULL UNIQUE,
        scope TEXT NOT NULL,
        channel TEXT NOT NULL,
        threadTs TEXT,
        messageTs TEXT NOT NULL,
        phase TEXT NOT NULL CHECK (phase IN ('received', 'running', 'rework', 'verifying', 'held', 'completed')),
        attempt INTEGER NOT NULL DEFAULT 1,
        detail TEXT,
        startedAt INTEGER NOT NULL,
        phaseUpdatedAt INTEGER NOT NULL,
        lastRenderedText TEXT,
        lastRenderedAt INTEGER NOT NULL DEFAULT 0,
        reactionStatus TEXT NOT NULL DEFAULT 'pending' CHECK (reactionStatus IN ('pending', 'done', 'failed')),
        reactionDueAt INTEGER NOT NULL DEFAULT 0,
        reactionAttempts INTEGER NOT NULL DEFAULT 0,
        statusTs TEXT,
        statusState TEXT NOT NULL DEFAULT 'pending' CHECK (statusState IN ('pending', 'posting', 'uncertain', 'posted', 'failed')),
        statusDueAt INTEGER NOT NULL DEFAULT 0,
        statusAttempts INTEGER NOT NULL DEFAULT 0,
        suppressed INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS slack_progress_scope ON slack_progress(scope, id) WHERE suppressed = 0;
      CREATE TABLE IF NOT EXISTS slack_progress_limits (
        method TEXT PRIMARY KEY,
        untilMs INTEGER NOT NULL
      );
      INSERT INTO slack_api_limits(method, untilMs)
        SELECT method, untilMs FROM slack_progress_limits WHERE method = 'reactions.add'
        ON CONFLICT(method) DO UPDATE SET untilMs = MAX(untilMs, excluded.untilMs);
      DELETE FROM slack_progress_limits WHERE method = 'reactions.add';
      UPDATE slack_progress SET statusState = 'uncertain' WHERE statusState = 'posting';
    `);
  }

  register(input: ProgressInput): void {
    const now = input.nowMs ?? Date.now();
    this.#db.query(`
      INSERT OR IGNORE INTO slack_progress (
        key, scope, channel, threadTs, messageTs, phase, startedAt, phaseUpdatedAt
      ) VALUES (?, ?, ?, ?, ?, 'received', ?, ?)
    `).run(input.key, input.scope, input.channel, input.threadTs, input.messageTs, now, now);
  }

  transition(key: string, next: ProgressTransition): void {
    transitionProgress(this.#db, key, next);
  }

  suppress(key: string): void {
    this.#db.query("UPDATE slack_progress SET suppressed = 1 WHERE key = ?").run(key);
  }

  get(key: string): ProgressRecord | undefined {
    return this.#db.query<ProgressRecord, [string]>("SELECT * FROM slack_progress WHERE key = ?").get(key) ?? undefined;
  }

  claimNext(scope: string, nowMs: number, elapsedIntervalMs = 60_000): ProgressAction | null {
    return this.#db.transaction(() => {
      const limited = new Set(
        this.#db.query<{ method: string }, [number]>("SELECT method FROM slack_progress_limits WHERE untilMs > ?")
          .all(nowMs)
          .map(row => row.method),
      );
      if (getApiLimit(this.#db, "reactions.add") <= nowMs) {
        const reaction = this.#db.query<{ key: string; channel: string; messageTs: string; attempts: number }, [string, number]>(`
          SELECT key, channel, messageTs, reactionAttempts AS attempts
          FROM slack_progress
          WHERE scope = ? AND suppressed = 0 AND reactionStatus = 'pending' AND reactionDueAt <= ?
          ORDER BY id LIMIT 1
        `).get(scope, nowMs);
        if (reaction) return { kind: "react", ...reaction } as const;
      }
      if (!limited.has("reconcile")) {
        const uncertain = this.#db.query<{
          key: string; channel: string; threadTs: string | null; startedAt: number; attempts: number;
        }, [string, number]>(`
          SELECT key, channel, threadTs, startedAt, statusAttempts AS attempts
          FROM slack_progress
          WHERE scope = ? AND suppressed = 0 AND statusState = 'uncertain' AND statusDueAt <= ?
          ORDER BY id LIMIT 1
        `).get(scope, nowMs);
        if (uncertain) {
          return {
            kind: "reconcile",
            ...uncertain,
            marker: statusMarker(this.#installationId, uncertain.key),
          } as const;
        }
      }
      if (!limited.has("chat.postMessage")) {
        const pending = this.#db.query<Pick<ProgressRecord, "id" | "key" | "channel" | "threadTs" | "phase" | "attempt" | "detail" | "startedAt"> & { attempts: number }, [string, number]>(`
          SELECT id, key, channel, threadTs, phase, attempt, detail, startedAt, statusAttempts AS attempts
          FROM slack_progress
          WHERE scope = ? AND suppressed = 0 AND statusState = 'pending' AND statusDueAt <= ?
          ORDER BY id LIMIT 1
        `).get(scope, nowMs);
        if (pending) {
          this.#db.query("UPDATE slack_progress SET statusState = 'posting' WHERE id = ?").run(pending.id);
          return {
            kind: "post",
            key: pending.key,
            channel: pending.channel,
            threadTs: pending.threadTs,
            text: formatProgressText(pending, nowMs, elapsedIntervalMs),
            marker: statusMarker(this.#installationId, pending.key),
            attempts: pending.attempts,
          } as const;
        }
      }
      if (!limited.has("chat.update")) {
        const posted = this.#db.query<Pick<ProgressRecord, "key" | "channel" | "phase" | "attempt" | "detail" | "startedAt" | "lastRenderedText"> & { statusTs: string; attempts: number }, [string, number]>(`
          SELECT key, channel, statusTs, phase, attempt, detail, startedAt, lastRenderedText, statusAttempts AS attempts
          FROM slack_progress
          WHERE scope = ? AND suppressed = 0 AND statusState = 'posted' AND statusTs IS NOT NULL AND statusDueAt <= ?
          ORDER BY CASE WHEN phaseUpdatedAt > lastRenderedAt THEN 0 ELSE 1 END, id
        `).all(scope, nowMs);
        for (const row of posted) {
          const text = formatProgressText(row, nowMs, elapsedIntervalMs);
          if (text !== row.lastRenderedText) {
            return {
              kind: "update",
              key: row.key,
              channel: row.channel,
              statusTs: row.statusTs,
              text,
              attempts: row.attempts,
            } as const;
          }
        }
      }
      return null;
    }).immediate();
  }

  nextWakeAt(scope: string, nowMs: number, elapsedIntervalMs = 60_000): number | null {
    const limits = new Map(
      this.#db.query<{ method: string; untilMs: number }, [number]>(
        "SELECT method, untilMs FROM slack_progress_limits WHERE untilMs > ?",
      ).all(nowMs).map(row => [row.method, row.untilMs]),
    );
    let earliest: number | null = null;
    const consider = (at: number) => {
      if (earliest === null || at < earliest) earliest = at;
    };
    const reaction = this.#db.query<{ dueAt: number }, [string]>(
      "SELECT MIN(reactionDueAt) AS dueAt FROM slack_progress WHERE scope = ? AND suppressed = 0 AND reactionStatus = 'pending'",
    ).get(scope);
    if (reaction && reaction.dueAt !== null) {
      consider(Math.max(reaction.dueAt, getApiLimit(this.#db, "reactions.add")));
    }
    const uncertain = this.#db.query<{ dueAt: number }, [string]>(
      "SELECT MIN(statusDueAt) AS dueAt FROM slack_progress WHERE scope = ? AND suppressed = 0 AND statusState = 'uncertain'",
    ).get(scope);
    if (uncertain && uncertain.dueAt !== null) {
      consider(Math.max(uncertain.dueAt, limits.get("reconcile") ?? 0));
    }
    const pending = this.#db.query<{ dueAt: number }, [string]>(
      "SELECT MIN(statusDueAt) AS dueAt FROM slack_progress WHERE scope = ? AND suppressed = 0 AND statusState = 'pending'",
    ).get(scope);
    if (pending && pending.dueAt !== null) {
      consider(Math.max(pending.dueAt, limits.get("chat.postMessage") ?? 0));
    }
    const posted = this.#db.query<Pick<ProgressRecord, "phase" | "attempt" | "detail" | "startedAt" | "lastRenderedText" | "statusDueAt">, [string]>(`
      SELECT phase, attempt, detail, startedAt, lastRenderedText, statusDueAt
      FROM slack_progress
      WHERE scope = ? AND suppressed = 0 AND statusState = 'posted' AND statusTs IS NOT NULL
    `).all(scope);
    const updateLimit = limits.get("chat.update") ?? 0;
    for (const row of posted) {
      const rendered = formatProgressText(row, nowMs, elapsedIntervalMs);
      if (rendered !== row.lastRenderedText) {
        consider(Math.max(row.statusDueAt, updateLimit));
      } else if (activePhases.has(row.phase) && elapsedIntervalMs > 0) {
        const nextTick = row.startedAt + (Math.floor(Math.max(0, nowMs - row.startedAt) / elapsedIntervalMs) + 1) * elapsedIntervalMs;
        consider(Math.max(nextTick, row.statusDueAt, updateLimit));
      }
    }
    return earliest;
  }

  settleReaction(key: string, outcome: ReactionOutcome, nowMs = Date.now()): void {
    switch (outcome.kind) {
      case "done":
        this.#db.query(`
          UPDATE slack_progress SET reactionStatus = 'done', reactionDueAt = 0, reactionAttempts = 0
          WHERE key = ? AND reactionStatus = 'pending'
        `).run(key);
        return;
      case "rate_limited": {
        const until = nowMs + outcome.retryAfterMs;
        this.#db.transaction(() => {
          saveApiLimit(this.#db, "reactions.add", until);
          this.#db.query(`
            UPDATE slack_progress SET reactionDueAt = ? WHERE key = ? AND reactionStatus = 'pending'
          `).run(until, key);
        }).immediate();
        return;
      }
      case "retry":
        this.#db.transaction(() => {
          const row = this.#db.query<{ reactionAttempts: number }, [string]>(
            "SELECT reactionAttempts FROM slack_progress WHERE key = ? AND reactionStatus = 'pending'",
          ).get(key);
          if (!row) return;
          const attempts = row.reactionAttempts + 1;
          if (attempts >= maxTransientAttempts) {
            this.#db.query(`
              UPDATE slack_progress SET reactionStatus = 'failed', reactionAttempts = ?, reactionDueAt = 0
              WHERE key = ? AND reactionStatus = 'pending'
            `).run(attempts, key);
          } else {
            this.#db.query(`
              UPDATE slack_progress SET reactionAttempts = ?, reactionDueAt = ?
              WHERE key = ? AND reactionStatus = 'pending'
            `).run(attempts, nowMs + backoffMs(attempts), key);
          }
        }).immediate();
        return;
      case "failed":
        this.#db.query(`
          UPDATE slack_progress SET reactionStatus = 'failed', reactionDueAt = 0
          WHERE key = ? AND reactionStatus = 'pending'
        `).run(key);
        return;
    }
  }

  settlePost(key: string, outcome: PostOutcome, nowMs = Date.now()): void {
    switch (outcome.kind) {
      case "posted":
        this.#db.query(`
          UPDATE slack_progress
          SET statusState = 'posted', statusTs = ?, lastRenderedText = ?, lastRenderedAt = ?, statusDueAt = 0, statusAttempts = 0
          WHERE key = ? AND statusState = 'posting'
        `).run(outcome.ts, outcome.text, nowMs, key);
        return;
      case "rate_limited": {
        const until = nowMs + outcome.retryAfterMs;
        this.#db.transaction(() => {
          this.saveLimit("chat.postMessage", until);
          this.#db.query(`
            UPDATE slack_progress SET statusState = 'pending', statusDueAt = ?
            WHERE key = ? AND statusState = 'posting'
          `).run(until, key);
        }).immediate();
        return;
      }
      case "uncertain":
        this.#db.query(`
          UPDATE slack_progress SET statusState = 'uncertain', statusDueAt = ?
          WHERE key = ? AND statusState = 'posting'
        `).run(nowMs + 1_000, key);
        return;
      case "failed":
        this.#db.query(`
          UPDATE slack_progress SET statusState = 'failed', statusDueAt = 0
          WHERE key = ? AND statusState = 'posting'
        `).run(key);
        return;
    }
  }

  settleReconcile(key: string, outcome: ReconcileOutcome, nowMs = Date.now()): void {
    switch (outcome.kind) {
      case "found":
        this.#db.query(`
          UPDATE slack_progress
          SET statusState = 'posted', statusTs = ?, lastRenderedText = ?, lastRenderedAt = ?, statusDueAt = 0, statusAttempts = 0
          WHERE key = ? AND statusState = 'uncertain'
        `).run(outcome.ts, outcome.text, nowMs, key);
        return;
      case "rate_limited": {
        const until = nowMs + outcome.retryAfterMs;
        this.#db.transaction(() => {
          this.saveLimit("reconcile", until);
          this.#db.query(`
            UPDATE slack_progress SET statusDueAt = ?
            WHERE key = ? AND statusState = 'uncertain'
          `).run(until, key);
        }).immediate();
        return;
      }
      // A missing marker does not prove Slack rejected the post; it may become visible later.
      // Read again a bounded number of times and hold the status rather than posting twice.
      case "absent":
      case "retry":
        this.#db.transaction(() => {
          const row = this.#db.query<{ statusAttempts: number }, [string]>(
            "SELECT statusAttempts FROM slack_progress WHERE key = ? AND statusState = 'uncertain'",
          ).get(key);
          if (!row) return;
          const attempts = row.statusAttempts + 1;
          if (attempts >= maxTransientAttempts) {
            this.#db.query(`
              UPDATE slack_progress SET statusState = 'failed', statusAttempts = ?, statusDueAt = 0
              WHERE key = ? AND statusState = 'uncertain'
            `).run(attempts, key);
          } else {
            this.#db.query(`
              UPDATE slack_progress SET statusAttempts = ?, statusDueAt = ?
              WHERE key = ? AND statusState = 'uncertain'
            `).run(attempts, nowMs + backoffMs(attempts), key);
          }
        }).immediate();
        return;
      case "failed":
        this.#db.query(`
          UPDATE slack_progress SET statusState = 'failed', statusDueAt = 0
          WHERE key = ? AND statusState = 'uncertain'
        `).run(key);
        return;
    }
  }

  settleUpdate(key: string, outcome: UpdateOutcome, nowMs = Date.now()): void {
    switch (outcome.kind) {
      case "updated":
        this.#db.query(`
          UPDATE slack_progress
          SET lastRenderedText = ?, lastRenderedAt = ?, statusDueAt = 0, statusAttempts = 0
          WHERE key = ? AND statusState = 'posted'
        `).run(outcome.text, nowMs, key);
        return;
      case "rate_limited": {
        const until = nowMs + outcome.retryAfterMs;
        this.#db.transaction(() => {
          this.saveLimit("chat.update", until);
          this.#db.query(`
            UPDATE slack_progress SET statusDueAt = ?
            WHERE key = ? AND statusState = 'posted'
          `).run(until, key);
        }).immediate();
        return;
      }
      case "retry":
        this.#db.transaction(() => {
          const row = this.#db.query<{ statusAttempts: number }, [string]>(
            "SELECT statusAttempts FROM slack_progress WHERE key = ? AND statusState = 'posted'",
          ).get(key);
          if (!row) return;
          const attempts = row.statusAttempts + 1;
          const delay = attempts >= maxTransientAttempts ? 60_000 : backoffMs(attempts);
          this.#db.query(`
            UPDATE slack_progress SET statusAttempts = ?, statusDueAt = ?
            WHERE key = ? AND statusState = 'posted'
          `).run(attempts, nowMs + delay, key);
        }).immediate();
        return;
      case "failed":
        this.#db.query(`
          UPDATE slack_progress SET statusState = 'failed', statusDueAt = 0
          WHERE key = ? AND statusState = 'posted'
        `).run(key);
        return;
    }
  }

  private saveLimit(method: ProgressLimitMethod, untilMs: number): void {
    this.#db.query(`
      INSERT INTO slack_progress_limits(method, untilMs) VALUES (?, ?)
      ON CONFLICT(method) DO UPDATE SET untilMs = MAX(untilMs, excluded.untilMs)
    `).run(method, untilMs);
  }
}
