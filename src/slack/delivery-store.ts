import type { Database } from "bun:sqlite";
import { activateChoicePromptOnSent, cancelChoicePrompt, initializeChoiceStore } from "./choice-store";

export type OutgoingDelivery = {
  readonly id: string;
  readonly channel: string;
  readonly threadTs: string | null;
  readonly text: string;
  readonly mode: "send" | "reconcile";
  readonly createdAt: number;
  readonly cursor?: string;
};

export type DeliverySettlement =
  | { readonly kind: "sent"; readonly ts: string }
  | { readonly kind: "retry"; readonly at: number }
  | { readonly kind: "uncertain"; readonly at: number; readonly cursor?: string; readonly readLimited?: true }
  | { readonly kind: "held"; readonly reason: string; readonly rejected?: true };

export function saveDeliveryLimit(db: Database, method: "post" | "history" | "replies", until: number): void {
  db.query(`INSERT INTO slack_delivery_limits(method, untilMs) VALUES (?, ?)
    ON CONFLICT(method) DO UPDATE SET untilMs = MAX(untilMs, excluded.untilMs)`).run(method, until);
}

/** A queued POST (including a definitive 429) can still be withdrawn before Slack receives it. */
export function retireSupersededQuestion(db: Database, id: string): void {
  db.query(`UPDATE slack_deliveries SET status = 'held', terminal = 1, text = NULL, reason = 'choice_superseded'
    WHERE id = ? AND status = 'queued' AND EXISTS (SELECT 1 FROM slack_choice_prompts
      WHERE deliveryId = slack_deliveries.id AND targetKind = 'attached' AND status = 'cancelled')`).run(id);
}

export function hasDeliveryColumn(db: Database, name: "terminal" | "rejected"): boolean {
  return Boolean(db.query("SELECT 1 FROM pragma_table_info('slack_deliveries') WHERE name = ?").get(name));
}

/** Safe for a second connection inspecting a live receiver: never resets an in-flight delivery. */
export function initializeDeliveryRecovery(db: Database): void {
  db.transaction(() => {
    if (!hasDeliveryColumn(db, "terminal")) db.exec("ALTER TABLE slack_deliveries ADD COLUMN terminal INTEGER NOT NULL DEFAULT 0");
    // Set only when Slack refused the POST itself, so the reply is known never to have been posted.
    if (!hasDeliveryColumn(db, "rejected")) db.exec("ALTER TABLE slack_deliveries ADD COLUMN rejected INTEGER NOT NULL DEFAULT 0");
    initializeChoiceStore(db);
  }).immediate();
}

/**
 * After the operator fixes the cause, post the same delivery ID again. `notPosted` also admits a held row the
 * operator confirmed absent from Slack, such as one held before refusals were recorded. Uncertain rows never qualify.
 */
export function resendRejectedDelivery(db: Database, id: string, notPosted = false): boolean {
  return db.query(`UPDATE slack_deliveries SET status = 'queued', rejected = 0, reason = NULL, dueAt = 0
    WHERE id = ? AND status = 'held' AND (rejected = 1 OR ? = 1) AND terminal = 0 AND text IS NOT NULL`)
    .run(id, Number(notPosted)).changes > 0;
}

export function dropRejectedDelivery(db: Database, id: string, notPosted = false): boolean {
  return db.transaction(() => {
    const dropped = db.query(`UPDATE slack_deliveries SET terminal = 1, text = NULL
      WHERE id = ? AND status = 'held' AND (rejected = 1 OR ? = 1) AND terminal = 0`).run(id, Number(notPosted)).changes > 0;
    if (dropped) cancelChoicePrompt(db, id);
    return dropped;
  }).immediate();
}

export class DeliveryStore {
  readonly #db: Database;

  /** One instance per exclusive receiver connection. Interrupted POSTs may already be visible on Slack. */
  constructor(db: Database) {
    this.#db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS slack_deliveries (
        seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, conversation TEXT NOT NULL,
        channel TEXT NOT NULL, threadTs TEXT, text TEXT, createdAt INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued'
          CHECK(status IN ('queued', 'sending', 'uncertain', 'checking', 'sent', 'held')),
        dueAt INTEGER NOT NULL DEFAULT 0, slackTs TEXT, reason TEXT, cursor TEXT, terminal INTEGER NOT NULL DEFAULT 0,
        rejected INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS delivery_destination
        ON slack_deliveries(channel, threadTs, seq) WHERE status != 'sent';
      CREATE INDEX IF NOT EXISTS delivery_ready
        ON slack_deliveries(seq) WHERE status IN ('queued', 'uncertain');
      CREATE TABLE IF NOT EXISTS slack_delivery_limits (
        method TEXT PRIMARY KEY, untilMs INTEGER NOT NULL
      );
      UPDATE slack_deliveries SET status = 'uncertain' WHERE status IN ('sending', 'checking');
    `);
    initializeDeliveryRecovery(db);
  }

  queueDelivery(id: string, conversation: string, channel: string, threadTs: string | null, text: string): void {
    this.#db.query(`INSERT INTO slack_deliveries(id, conversation, channel, threadTs, text, createdAt)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`).run(id, conversation, channel, threadTs, text, Date.now());
  }

  /** idPrefix limits a sender that owns only one kind of delivery. Earlier rows in a thread still go first. */
  claimDelivery(nowMs: number, idPrefix = ""): OutgoingDelivery | null {
    return this.#db.transaction(() => {
      const row = this.#db.query<Omit<OutgoingDelivery, "cursor"> & { cursor: string | null }, [number, number, string, string]>(`
        SELECT id, channel, threadTs, text, createdAt, cursor,
          CASE d.status WHEN 'queued' THEN 'send' ELSE 'reconcile' END AS mode
        FROM slack_deliveries AS d
        WHERE d.status IN ('queued', 'uncertain') AND d.dueAt <= ?
          AND NOT EXISTS (
            SELECT 1 FROM slack_delivery_limits WHERE untilMs > ? AND method =
              CASE WHEN d.status = 'queued' THEN 'post'
                   WHEN d.threadTs IS NULL THEN 'history' ELSE 'replies' END
          )
          AND NOT EXISTS (
            SELECT 1 FROM slack_deliveries AS earlier
            WHERE earlier.status != 'sent' AND earlier.terminal = 0 AND earlier.rejected = 0 AND earlier.channel = d.channel
              AND earlier.threadTs IS d.threadTs AND earlier.seq < d.seq
          )
          AND substr(d.id, 1, length(?)) = ?
        ORDER BY d.seq LIMIT 1
      `).get(nowMs, nowMs, idPrefix, idPrefix);
      if (!row) return null;
      this.#db.query("UPDATE slack_deliveries SET status = ? WHERE id = ?")
        .run(row.mode === "send" ? "sending" : "checking", row.id);
      const {cursor, ...next} = row;
      return cursor === null ? next : {...next, cursor};
    }).immediate();
  }

  protected rejectQuestion(id: string, _reason: string): boolean {
    return id.startsWith("attached-ask:") || id.startsWith("check-approval:") || id.startsWith("task-confirm:");
  }

  settleDelivery(id: string, result: DeliverySettlement): void {
    switch (result.kind) {
      case "sent":
        this.#db.transaction(() => {
          const claim = this.#db.query<{ status: string }, [string]>(
            "SELECT status FROM slack_deliveries WHERE id = ? AND status IN ('sending', 'checking')",
          ).get(id);
          if (!claim) return;
          this.#db.query("UPDATE slack_deliveries SET status = 'sent', slackTs = ?, text = NULL WHERE id = ?")
            .run(result.ts, id);
          activateChoicePromptOnSent(this.#db, id, result.ts, { reconciled: claim.status === "checking" });
        }).immediate();
        return;
      case "retry":
        this.#db.transaction(() => {
          // Only a rejected POST (429) may become sendable again.
          const updated = this.#db.query(`UPDATE slack_deliveries SET status = 'queued', dueAt = ?
            WHERE id = ? AND status = 'sending'`).run(result.at, id);
          if (updated.changes > 0) {
            saveDeliveryLimit(this.#db, "post", result.at);
            retireSupersededQuestion(this.#db, id);
          }
        }).immediate();
        return;
      case "uncertain":
        this.#db.transaction(() => {
          const updated = this.#db.query<{ threadTs: string | null }, [number, string | null, string]>(`
            UPDATE slack_deliveries SET status = 'uncertain', dueAt = ?, cursor = ?
            WHERE id = ? AND status IN ('sending', 'checking') RETURNING threadTs
          `).get(result.at, result.cursor ?? null, id);
          if (result.readLimited && updated) {
            saveDeliveryLimit(this.#db, updated.threadTs === null ? "history" : "replies", result.at);
          }
        }).immediate();
        return;
      case "held":
        this.#db.transaction(() => {
          const updated = this.#db.query(`UPDATE slack_deliveries SET status = 'held', reason = ?
            WHERE id = ? AND status IN ('sending', 'checking')`).run(result.reason, id);
          if (!updated.changes) return;
          if (result.rejected && this.rejectQuestion(id, result.reason)) {
            this.#db.query("UPDATE slack_deliveries SET terminal = 1 WHERE id = ?").run(id);
            cancelChoicePrompt(this.#db, id);
          } else {
            // A refused POST never reached Slack, so it no longer holds back later deliveries.
            if (result.rejected) this.#db.query("UPDATE slack_deliveries SET rejected = 1 WHERE id = ?").run(id);
            this.#db.query("UPDATE slack_choice_prompts SET status = 'held' WHERE deliveryId = ? AND status = 'queued'").run(id);
          }
        }).immediate();
        return;
    }
  }
}
