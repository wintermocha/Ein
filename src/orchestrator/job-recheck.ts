import type { Database } from "bun:sqlite";
import { token, type Config } from "../config";
import { activateChoicePromptOnSent } from "../slack/choice-store";
import { initializeDeliveryRecovery, saveDeliveryLimit } from "../slack/delivery-store";
import { reconcileDelivery } from "../slack/sender-http";

type HeldReply = {
  channel: string; threadTs: string | null; createdAt: number; cursor: string | null; retryAfter: number;
};

// A manual scan keeps the reply held during HTTP, including if the CLI exits mid-request.
// Only a matching receipt may release it. Concurrent scans cannot revert a confirmed reply.
export async function recheckHeldDelivery(db: Database, config: Config, id: string, signal: AbortSignal): Promise<number | undefined> {
  initializeDeliveryRecovery(db);
  const row = db.query<HeldReply, [string]>(`
    SELECT d.channel, d.threadTs, d.createdAt,
      CASE WHEN d.reason = 'recheck_pending' THEN d.cursor END AS cursor,
      MAX(COALESCE(l.untilMs, 0), CASE WHEN d.reason = 'recheck_pending' THEN d.dueAt ELSE 0 END) AS retryAfter
    FROM slack_deliveries d LEFT JOIN slack_delivery_limits l
      ON l.method = CASE WHEN d.threadTs IS NULL THEN 'history' ELSE 'replies' END
    WHERE d.id = ? AND d.status = 'held' AND d.terminal = 0 AND d.rejected = 0`).get(id);
  if (!row) return;
  if (row.retryAfter > Date.now()) return row.retryAfter;
  const result = await reconcileDelivery({ botToken: token("bot", config.botTokenFile), botUser: config.botUser, signal }, {
    id, channel: row.channel, threadTs: row.threadTs, createdAt: row.createdAt, mode: "reconcile",
    ...(row.cursor && { cursor: row.cursor }),
  }, Infinity);
  if (signal.aborted) return;
  switch (result.kind) {
    case "sent":
      db.transaction(() => {
        const update = db.query(`UPDATE slack_deliveries SET status = 'sent', slackTs = ?, text = NULL, reason = NULL, cursor = NULL, dueAt = 0
          WHERE id = ? AND status = 'held' AND terminal = 0`).run(result.ts, id);
        if (update.changes) activateChoicePromptOnSent(db, id, result.ts, { reconciled: true });
      }).immediate();
      return;
    case "held":
      db.query(`UPDATE slack_deliveries SET reason = ?, cursor = NULL, dueAt = 0
        WHERE id = ? AND status = 'held' AND terminal = 0`).run(result.reason, id);
      return;
    case "uncertain":
      db.transaction(() => {
        db.query(`UPDATE slack_deliveries SET reason = 'recheck_pending', cursor = ?, dueAt = ?
          WHERE id = ? AND status = 'held' AND terminal = 0`).run(result.cursor ?? null, result.at, id);
        if (result.readLimited) saveDeliveryLimit(db, row.threadTs === null ? "history" : "replies", result.at);
      }).immediate();
      return result.at;
    case "retry":
      throw new Error("Unexpected POST retry while reading a Slack receipt");
  }
}
