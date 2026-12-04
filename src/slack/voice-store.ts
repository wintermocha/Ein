import type { Database } from "bun:sqlite";
import type { AudioAttachment } from "./routing";

export type VoiceSource = "dm" | "dm-thread" | "mention" | "thread-mention" | "own-thread";

export type PendingVoiceInput = {
  readonly id: number;
  readonly eventKey: string;
  readonly channel: string;
  readonly threadTs: string;
  readonly ts: string;
  readonly source: VoiceSource;
  readonly user: string;
  readonly caption: string;
  readonly files: readonly AudioAttachment[];
};

type VoiceRow = Omit<PendingVoiceInput, "caption" | "files"> & {
  readonly caption: string | null;
  readonly filesJson: string | null;
};

type EnqueueVoiceInput = {
  readonly key: string;
  readonly channel: string;
  readonly threadTs: string;
  readonly ts: string;
  readonly source: VoiceSource;
  readonly user: string;
  readonly caption: string;
  readonly files: readonly AudioAttachment[];
};

export class VoiceStore {
  constructor(private readonly db: Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS slack_voice_inputs (
        id INTEGER PRIMARY KEY,
        eventKey TEXT NOT NULL UNIQUE,
        channel TEXT NOT NULL,
        threadTs TEXT NOT NULL,
        ts TEXT NOT NULL,
        source TEXT NOT NULL,
        user TEXT NOT NULL,
        caption TEXT,
        filesJson TEXT,
        phase TEXT NOT NULL DEFAULT 'pending' CHECK(phase IN ('pending', 'done', 'failed')),
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS slack_voice_pending ON slack_voice_inputs(user, id) WHERE phase = 'pending';
    `);
  }

  enqueue(input: EnqueueVoiceInput): void {
    this.db.query(`
      INSERT OR IGNORE INTO slack_voice_inputs (eventKey, channel, threadTs, ts, source, user, caption, filesJson)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.key,
      input.channel,
      input.threadTs,
      input.ts,
      input.source,
      input.user,
      input.caption,
      JSON.stringify(input.files),
    );
  }

  ownsThread(channel: string, threadTs: string): boolean {
    return Boolean(this.db.query(`
      SELECT 1 FROM slack_voice_inputs
      WHERE channel = ? AND threadTs = ? AND source IN ('mention', 'thread-mention') AND phase IN ('pending', 'done')
      LIMIT 1
    `).get(channel, threadTs));
  }

  next(ownerUser: string): PendingVoiceInput | undefined {
    const row = this.db.query<VoiceRow, [string]>(`
      SELECT id, eventKey, channel, threadTs, ts, source, user, caption, filesJson
      FROM slack_voice_inputs
      WHERE user = ? AND phase = 'pending'
      ORDER BY id LIMIT 1
    `).get(ownerUser);
    return row ? this.decode(row) : undefined;
  }

  getPending(id: number): PendingVoiceInput | undefined {
    const row = this.db.query<VoiceRow, [number]>(`
      SELECT id, eventKey, channel, threadTs, ts, source, user, caption, filesJson
      FROM slack_voice_inputs
      WHERE id = ? AND phase = 'pending'
    `).get(id);
    return row ? this.decode(row) : undefined;
  }

  markDone(id: number): void {
    this.db.query(`
      UPDATE slack_voice_inputs
      SET phase = 'done', caption = NULL, filesJson = NULL, error = NULL
      WHERE id = ?
    `).run(id);
  }

  markFailed(id: number, notice: string): void {
    this.db.query(`
      UPDATE slack_voice_inputs
      SET phase = 'failed', caption = NULL, filesJson = NULL, error = ?
      WHERE id = ?
    `).run(notice, id);
  }

  private decode(row: VoiceRow): PendingVoiceInput {
    let files: AudioAttachment[] = [];
    if (row.filesJson) {
      const parsed = JSON.parse(row.filesJson) as unknown;
      if (Array.isArray(parsed)) files = parsed as AudioAttachment[];
    }
    return {
      id: row.id,
      eventKey: row.eventKey,
      channel: row.channel,
      threadTs: row.threadTs,
      ts: row.ts,
      source: row.source,
      user: row.user,
      caption: row.caption ?? "",
      files,
    };
  }
}
