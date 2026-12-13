import type { Database } from "bun:sqlite";

type Thread = { readonly channel: string; readonly threadTs: string };
type Activity = Thread & { readonly ts: string };

export class ThreadStore {
  constructor(private readonly db: Database) {
    db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS threads (
          channel TEXT NOT NULL, threadTs TEXT NOT NULL, owned INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (channel, threadTs)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS bot_posts (
          channel TEXT NOT NULL, ts TEXT NOT NULL, threadTs TEXT NOT NULL, PRIMARY KEY (channel, ts)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS bot_posts_thread ON bot_posts(channel, threadTs);
      `);
      if (!db.query("SELECT 1 FROM pragma_table_info('threads') WHERE name = 'updatedAt'").get()) {
        // Old inbound-only activity was not recorded on the thread.
        db.exec(`ALTER TABLE threads ADD COLUMN updatedAt INTEGER NOT NULL DEFAULT 0;
          UPDATE threads SET updatedAt = unixepoch() * 1000;
          DROP TRIGGER IF EXISTS track_confirmed_delivery`);
      }
      // Slack can confirm a post even if its Socket Mode echo is lost.
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS track_confirmed_delivery AFTER UPDATE OF status ON slack_deliveries
          WHEN NEW.status = 'sent' AND OLD.status != 'sent' BEGIN
            INSERT INTO threads (channel, threadTs, owned, updatedAt)
              VALUES (NEW.channel, COALESCE(NEW.threadTs, NEW.slackTs), 1, unixepoch() * 1000)
              ON CONFLICT(channel, threadTs) DO UPDATE SET owned = 1, updatedAt = MAX(updatedAt, excluded.updatedAt);
            INSERT OR IGNORE INTO bot_posts (channel, ts, threadTs)
              VALUES (NEW.channel, NEW.slackTs, COALESCE(NEW.threadTs, NEW.slackTs));
          END;
        CREATE TRIGGER IF NOT EXISTS prune_thread_posts AFTER DELETE ON threads BEGIN
          DELETE FROM bot_posts WHERE channel = OLD.channel AND threadTs = OLD.threadTs;
        END;
      `);
    }).immediate();
  }

  record(activity: Activity, owned: boolean): void {
    const { channel, threadTs, ts } = activity;
    this.db.query(`INSERT INTO threads (channel, threadTs, owned, updatedAt) VALUES (?, ?, ?, CAST(? AS REAL) * 1000)
      ON CONFLICT(channel, threadTs) DO UPDATE SET owned = MAX(owned, excluded.owned),
        updatedAt = MAX(updatedAt, excluded.updatedAt)`).run(channel, threadTs, Number(owned), ts);
    if (owned) this.db.query("INSERT OR IGNORE INTO bot_posts (channel, ts, threadTs) VALUES (?, ?, ?)").run(channel, ts, threadTs);
  }

  /** Recorded Slack activity only; live attached work can exist without a thread row. */
  ownership(channel: string, threadTs: string): "untracked" | "tracked" | "owned" {
    const row = this.db.query<{ owned: number }, [string, string]>(
      "SELECT owned FROM threads WHERE channel = ? AND threadTs = ?").get(channel, threadTs);
    return !row ? "untracked" : row.owned ? "owned" : "tracked";
  }

  parentOf(channel: string, ts: string): string | undefined {
    return this.db.query<Pick<Thread, "threadTs">, [string, string]>(
      "SELECT threadTs FROM bot_posts WHERE channel = ? AND ts = ?",
    ).get(channel, ts)?.threadTs;
  }

  channels(): string[] {
    return this.db.query<Pick<Thread, "channel">, []>(
      "SELECT DISTINCT channel FROM threads WHERE channel GLOB 'D*' ORDER BY channel",
    ).all().map(row => row.channel);
  }

  list(): Thread[] {
    return this.db.query<Thread, []>("SELECT channel, threadTs FROM threads ORDER BY channel, threadTs").all();
  }
}
