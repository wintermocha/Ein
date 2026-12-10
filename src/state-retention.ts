import type { Database } from "bun:sqlite";

function hasTable(db: Database, table: string): boolean {
  return Boolean(db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table));
}

export function pruneHistory(db: Database, cutoff: number): void {
  db.transaction(() => {
    // Keep the ID watermark: job numbers survive in Slack, choice prompts and local turn files.
    db.exec(`INSERT INTO pruned_job_id (singleton, id) SELECT 1, MAX(id) FROM jobs HAVING MAX(id) IS NOT NULL
      ON CONFLICT(singleton) DO UPDATE SET id = MAX(id, excluded.id)`);

    db.query(`DELETE FROM jobs AS j WHERE j.status = 'done' AND j.finishedAt < ?
      AND NOT EXISTS (SELECT 1 FROM slack_deliveries d WHERE d.channel = j.channel
        AND d.threadTs IS j.threadTs AND d.status != 'sent'
        AND (d.id = j.questionDelivery OR (d.conversation = j.conversation AND
          CASE WHEN json_valid(d.id) THEN json_extract(d.id, '$[2]') END = j.key)))
    `).run(cutoff);

    // A sent question can still be the anchor of a waiting job or open choice; a standing command grant
    // keeps its approval post so the owner can still revoke it from Slack.
    db.query(`DELETE FROM slack_deliveries AS d WHERE d.status = 'sent'
      AND d.createdAt < ? AND CAST(d.slackTs AS REAL) * 1000 > 0 AND CAST(d.slackTs AS REAL) * 1000 < ?
      AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.questionDelivery = d.id AND j.status != 'done')
      AND NOT EXISTS (SELECT 1 FROM slack_choice_prompts p WHERE p.deliveryId = d.id
        AND p.status IN ('queued', 'pending', 'held'))
      ${hasTable(db, "verified_tasks") ? `AND NOT EXISTS (SELECT 1 FROM verified_tasks v
        WHERE d.id = 'task-confirm:' || v.id AND v.phase = 'awaiting_approval')` : ""}
      ${hasTable(db, "command_requests") ? `AND NOT EXISTS (SELECT 1 FROM command_requests r
        WHERE d.id = 'check-approval:' || r.id AND (r.decision = 'waiting'
          OR EXISTS (SELECT 1 FROM command_grants g WHERE g.source = r.id)))` : ""}
      ${hasTable(db, "bookmarks") ? `AND NOT EXISTS (SELECT 1 FROM bookmarks b
        WHERE b.phase = 'lookup' AND b.channel = d.channel AND b.itemTs = d.slackTs)` : ""}
    `).run(cutoff, cutoff);

    // An idle thread is removed together with all of its bot-post parent mappings.
    db.query(`DELETE FROM threads AS t WHERE t.updatedAt < ?
      AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.channel = t.channel AND COALESCE(j.threadTs, j.ts) = t.threadTs
        AND j.status != 'done')
      AND NOT EXISTS (SELECT 1 FROM jobs j JOIN slack_deliveries d ON d.id = j.questionDelivery
        WHERE j.status != 'done' AND d.channel = t.channel AND COALESCE(d.threadTs, d.slackTs) = t.threadTs)
      AND NOT EXISTS (SELECT 1 FROM slack_deliveries d WHERE d.channel = t.channel
        AND (d.threadTs = t.threadTs OR d.threadTs IS NULL) AND d.status != 'sent')
      AND NOT EXISTS (SELECT 1 FROM slack_choice_prompts p WHERE p.channel = t.channel
        AND (p.threadTs = t.threadTs OR p.threadTs IS NULL) AND p.status IN ('queued', 'pending', 'held'))
      AND NOT EXISTS (SELECT 1 FROM slack_voice_inputs v WHERE v.channel = t.channel
        AND v.threadTs = t.threadTs AND v.phase = 'pending')
      AND NOT EXISTS (SELECT 1 FROM outbox o WHERE (o.line IS NOT NULL OR o.voiceBlocker IS NOT NULL)
        AND substr(o.key, 3, length(t.channel) + 1) = t.channel || ':')
      ${hasTable(db, "attached_inbox") ? `AND NOT EXISTS (SELECT 1 FROM attached_inbox a WHERE a.channel = t.channel
        AND (a.threadTs = t.threadTs OR a.threadTs IS NULL) AND a.answerHash IS NULL)` : ""}
      ${hasTable(db, "bookmarks") ? `AND NOT EXISTS (SELECT 1 FROM bookmarks b WHERE b.channel = t.channel
        AND b.threadTs = t.threadTs AND b.phase != 'closed')` : ""}
      ${hasTable(db, "command_grants") ? `AND NOT EXISTS (SELECT 1 FROM command_grants g
        JOIN slack_deliveries d ON d.id = 'check-approval:' || g.source
        WHERE d.channel = t.channel AND COALESCE(d.threadTs, d.slackTs) = t.threadTs)` : ""}
    `).run(cutoff);
  }).immediate();
}
