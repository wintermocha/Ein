import type { Database } from "bun:sqlite";

export type JobInput = {
  key: string;
  conversation: string;
  channel: string;
  threadTs: string | null;
  ts: string;
  source: string;
  user: string;
  text: string;
};

export type Job = JobInput & {
  id: number;
  status: "queued" | "active" | "held" | "waiting" | "done";
  stage: string;
  attempt: number;
  project: string | null;
  sessionId: string | null;
  context: string | null;
  clarification: string | null;
  question: string | null;
  reason: string | null;
};

export function jobDeliveryId(installationId: string, job: Pick<Job, "conversation" | "key" | "attempt">,
  purpose: "ask" | "reply"): string {
  return JSON.stringify([installationId, job.conversation, job.key, job.attempt, purpose]);
}

export const jobWatermarkSchema = `
  CREATE TABLE IF NOT EXISTS pruned_job_id (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1), id INTEGER NOT NULL
  );
`;

// Allocate inside the INSERT so concurrent writers cannot reserve the same ID.
export const lastJobIdSql = `MAX(COALESCE((SELECT MAX(id) FROM jobs), 0), COALESCE((SELECT id FROM pruned_job_id), 0))`;
export const nextJobIdSql = `${lastJobIdSql} + 1`;

export const jobsSchema = `
  CREATE TABLE IF NOT EXISTS installation (id INTEGER PRIMARY KEY CHECK (id = 1), uuid TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS jobs (
    id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE,
    conversation TEXT NOT NULL, channel TEXT NOT NULL, threadTs TEXT,
    ts TEXT NOT NULL, source TEXT NOT NULL, user TEXT NOT NULL, text TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued'
      CHECK (status IN ('queued', 'active', 'held', 'waiting', 'done')),
    stage TEXT NOT NULL DEFAULT 'new', attempt INTEGER NOT NULL DEFAULT 0,
    project TEXT, sessionId TEXT, context TEXT, clarification TEXT, question TEXT, reason TEXT,
    answer TEXT, questionDelivery TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS jobs_question ON jobs(questionDelivery) WHERE questionDelivery IS NOT NULL;
  CREATE INDEX IF NOT EXISTS jobs_open ON jobs(conversation, id) WHERE status != 'done';
  CREATE INDEX IF NOT EXISTS jobs_mentioned_thread ON jobs(channel, threadTs) WHERE source IN ('mention', 'thread-mention');
  CREATE INDEX IF NOT EXISTS jobs_history ON jobs(conversation, id) WHERE answer IS NOT NULL;
  CREATE TABLE IF NOT EXISTS job_sessions (
    id TEXT PRIMARY KEY, runner TEXT NOT NULL, cwd TEXT NOT NULL, paneId TEXT, nativeId TEXT
  );
  CREATE TABLE IF NOT EXISTS conversation_projects (
    conversation TEXT PRIMARY KEY, project TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS thread_cursors (
    conversation TEXT NOT NULL, sessionId TEXT NOT NULL, throughTs TEXT NOT NULL,
    PRIMARY KEY (conversation, sessionId)
  );
`;

export function initializeJobRetention(db: Database): void {
  db.transaction(() => {
    if (!db.query("SELECT 1 FROM pragma_table_info('jobs') WHERE name = 'finishedAt'").get()) {
      // Legacy jobs have no completion time: grant them a full retention window after migration.
      db.exec(`ALTER TABLE jobs ADD COLUMN finishedAt INTEGER;
        UPDATE jobs SET finishedAt = unixepoch() * 1000 WHERE status = 'done'`);
    }
    db.exec(`
      ${jobWatermarkSchema}
      CREATE INDEX IF NOT EXISTS jobs_finished ON jobs(finishedAt) WHERE status = 'done';
      CREATE TRIGGER IF NOT EXISTS job_finish_time AFTER UPDATE OF status ON jobs
        WHEN NEW.status = 'done' AND OLD.status != 'done' BEGIN
          UPDATE jobs SET finishedAt = unixepoch() * 1000 WHERE id = NEW.id;
        END;
    `);
  }).immediate();
}
