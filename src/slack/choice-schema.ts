import type { Database } from "bun:sqlite";
import { initializeApiLimits } from "./api-limits";
import type { SanitizedChoicePrompt } from "./choice-spec";

type ChoiceTarget = {
  readonly deliveryId: string;
  readonly targetKind: "orchestrate" | "attached";
  readonly targetId: string;
  readonly jobId?: number | null;
  readonly sourceReceipt?: string | null;
  readonly channel: string;
  readonly threadTs: string | null;
  readonly expectedUser: string;
};

export function initializeChoiceStore(db: Database): void {
  initializeApiLimits(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS slack_choice_prompts (
      id INTEGER PRIMARY KEY, deliveryId TEXT NOT NULL UNIQUE, targetKind TEXT NOT NULL
        CHECK(targetKind IN ('orchestrate', 'attached')), targetId TEXT NOT NULL, jobId INTEGER, sourceReceipt TEXT,
      channel TEXT NOT NULL, threadTs TEXT, messageTs TEXT, expectedUser TEXT NOT NULL,
      question TEXT NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('single','multi','yesno')),
      optionsJson TEXT NOT NULL, emojisJson TEXT NOT NULL, confirmEmoji TEXT,
      status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','pending','held','resolved','cancelled')),
      needsCatchup INTEGER NOT NULL DEFAULT 0, needsReconcile INTEGER NOT NULL DEFAULT 0,
      noticeReasonsJson TEXT NOT NULL DEFAULT '[]', createdAt INTEGER NOT NULL,
      resolvedAt INTEGER, resolvedByKey TEXT, selectedJson TEXT, cancelledAt INTEGER
    );
    CREATE INDEX IF NOT EXISTS choice_owner ON slack_choice_prompts(targetKind, targetId, status);
    CREATE INDEX IF NOT EXISTS choice_ready_owner ON slack_choice_prompts(targetKind, targetId, id)
      WHERE status = 'pending' AND needsCatchup = 0 AND needsReconcile = 0;
    CREATE INDEX IF NOT EXISTS choice_catchup ON slack_choice_prompts(targetKind, id, targetId)
      WHERE status = 'pending' AND (needsCatchup = 1 OR needsReconcile = 1);
    CREATE INDEX IF NOT EXISTS choice_unposted ON slack_choice_prompts(channel, expectedUser)
      WHERE status IN ('queued','held');
    CREATE UNIQUE INDEX IF NOT EXISTS choice_message ON slack_choice_prompts(channel, messageTs) WHERE messageTs IS NOT NULL;
    CREATE TABLE IF NOT EXISTS slack_choice_seed_reactions (
      id INTEGER PRIMARY KEY, promptId INTEGER NOT NULL REFERENCES slack_choice_prompts(id), seq INTEGER NOT NULL,
      emoji TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','done','failed')),
      dueAt INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, UNIQUE(promptId, seq)
    );
    CREATE INDEX IF NOT EXISTS choice_seed_work ON slack_choice_seed_reactions(promptId, id) WHERE status = 'pending';
    CREATE TABLE IF NOT EXISTS slack_choice_confirmations (
      id INTEGER PRIMARY KEY, promptId INTEGER NOT NULL REFERENCES slack_choice_prompts(id), eventKey TEXT NOT NULL UNIQUE,
      eventTs TEXT NOT NULL, user TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('confirm','reconcile')),
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','done','ignored','failed')),
      dueAt INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS choice_confirmation_work ON slack_choice_confirmations(promptId, id) WHERE status = 'pending';
    CREATE UNIQUE INDEX IF NOT EXISTS choice_pending_reconcile ON slack_choice_confirmations(promptId)
      WHERE kind = 'reconcile' AND status = 'pending';
    CREATE TABLE IF NOT EXISTS slack_choice_early_reactions (
      id INTEGER PRIMARY KEY, eventKey TEXT NOT NULL UNIQUE, targetKind TEXT NOT NULL, targetId TEXT,
      channel TEXT NOT NULL, itemTs TEXT NOT NULL,
      eventTs TEXT NOT NULL, user TEXT NOT NULL, reaction TEXT NOT NULL, createdAt INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS choice_early_message ON slack_choice_early_reactions(channel, itemTs, user);
    CREATE TRIGGER IF NOT EXISTS choice_discard_unmatched AFTER UPDATE OF status ON slack_choice_prompts
      WHEN OLD.status IN ('queued','held') AND NEW.status IN ('pending','cancelled')
        AND NOT EXISTS (SELECT 1 FROM slack_choice_prompts WHERE channel = NEW.channel
          AND expectedUser = NEW.expectedUser AND status IN ('queued','held')) BEGIN
        DELETE FROM slack_choice_early_reactions WHERE channel = NEW.channel AND user = NEW.expectedUser
          AND NOT EXISTS (SELECT 1 FROM slack_choice_prompts p WHERE p.channel = NEW.channel
            AND p.messageTs = slack_choice_early_reactions.itemTs AND p.expectedUser = NEW.expectedUser AND p.status = 'pending'
            AND p.targetKind = slack_choice_early_reactions.targetKind
            AND (p.targetKind = 'orchestrate' OR p.targetId = slack_choice_early_reactions.targetId));
      END;
    CREATE TRIGGER IF NOT EXISTS choice_close AFTER UPDATE OF status ON slack_choice_prompts
      WHEN NEW.status IN ('resolved','cancelled') AND OLD.status != NEW.status BEGIN
        DELETE FROM slack_choice_seed_reactions WHERE promptId = NEW.id AND status = 'pending';
        UPDATE slack_choice_confirmations SET status = 'ignored' WHERE promptId = NEW.id AND status = 'pending'
          AND eventKey IS NOT NEW.resolvedByKey;
        DELETE FROM slack_choice_early_reactions WHERE channel = NEW.channel AND itemTs = NEW.messageTs;
      END;
  `);
  if (!db.query("SELECT 1 FROM pragma_table_info('slack_choice_prompts') WHERE name = 'cancelledAt'").get()) {
    db.exec("ALTER TABLE slack_choice_prompts ADD COLUMN cancelledAt INTEGER");
  }
  // An interrupted migration may have added the column but not filled the clocks.
  // Give unknown closures a full retention window without resetting known times.
  const now = Date.now();
  db.query("UPDATE slack_choice_prompts SET cancelledAt = ? WHERE status = 'cancelled' AND cancelledAt IS NULL").run(now);
  db.query("UPDATE slack_choice_prompts SET resolvedAt = ? WHERE status = 'resolved' AND resolvedAt IS NULL").run(now);
  // Standalone recovery connections can also close questions.
  db.exec(`CREATE TRIGGER IF NOT EXISTS choice_cancel_time AFTER UPDATE OF status ON slack_choice_prompts
    WHEN NEW.status = 'cancelled' AND OLD.status != NEW.status BEGIN
      UPDATE slack_choice_prompts SET cancelledAt = ROUND(unixepoch('subsec') * 1000) WHERE id = NEW.id;
    END`);
}

export function registerChoicePrompt(db: Database, target: ChoiceTarget, prompt: SanitizedChoicePrompt): void {
  db.query(`INSERT INTO slack_choice_prompts(deliveryId, targetKind, targetId, jobId, sourceReceipt, channel, threadTs,
    expectedUser, question, mode, optionsJson, emojisJson, confirmEmoji, createdAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(target.deliveryId, target.targetKind, target.targetId,
      target.jobId ?? null, target.sourceReceipt ?? null, target.channel, target.threadTs, target.expectedUser,
      prompt.question, prompt.mode, JSON.stringify(prompt.options), JSON.stringify(prompt.emojis), prompt.confirmEmoji, Date.now());
}

/** May run on a standalone recheck connection. The owning receiver alone consumes the resulting work. */
export function activateChoicePromptOnSent(db: Database, deliveryId: string, ts: string, options: { reconciled: boolean }): void {
  db.transaction(() => {
    const row = db.query<{ id: number }, [string, number, string]>(`
      UPDATE slack_choice_prompts SET status = 'pending', messageTs = ?, needsCatchup = 1,
        needsReconcile = MAX(needsReconcile, ?) WHERE deliveryId = ? AND status IN ('queued','held') RETURNING id
    `).get(ts, Number(options.reconciled), deliveryId);
    if (!row) return;
    db.query(`INSERT OR IGNORE INTO slack_choice_seed_reactions(promptId, seq, emoji)
      SELECT p.id, j.key, j.value FROM slack_choice_prompts p, json_each(
        CASE WHEN p.confirmEmoji IS NULL THEN p.emojisJson ELSE json_insert(p.emojisJson, '$[#]', p.confirmEmoji) END
      ) j WHERE p.id = ?`).run(row.id);
  })();
}

export function cancelChoicePrompt(db: Database, deliveryId: string): void {
  db.query(`UPDATE slack_choice_prompts SET status = 'cancelled', needsCatchup = 0, needsReconcile = 0
    WHERE deliveryId = ? AND status IN ('queued','held','pending')`).run(deliveryId);
}
