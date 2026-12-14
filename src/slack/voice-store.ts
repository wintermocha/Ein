import type { Database } from "bun:sqlite";
import type { AudioAttachment, RecordFields } from "./routing";

export type VoiceSource = "dm" | "dm-thread" | "mention" | "thread-mention" | "own-thread";
export type VoiceReceiver = "listen" | "orchestrate" | { readonly session: string };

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
  private readonly mode: "listen" | "orchestrate" | "attached";
  private readonly session: string;

  constructor(private readonly db: Database, receiver: VoiceReceiver) {
    this.mode = typeof receiver === "string" ? receiver : "attached";
    this.session = typeof receiver === "string" ? "" : receiver.session;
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
        error TEXT,
        receiveMode TEXT,
        receiveSession TEXT
      );
      CREATE INDEX IF NOT EXISTS slack_voice_pending ON slack_voice_inputs(user, id) WHERE phase = 'pending';
    `);
    db.transaction(() => {
      const columns = db.query<{ name: string }, []>("PRAGMA table_info(slack_voice_inputs)").all();
      // NULL scope on existing rows is unknown, not the empty session of a non-attached receiver.
      for (const name of ["receiveMode", "receiveSession"]) {
        if (!columns.some(column => column.name === name)) db.exec(`ALTER TABLE slack_voice_inputs ADD COLUMN ${name} TEXT`);
      }
      db.exec(`CREATE INDEX IF NOT EXISTS slack_voice_pending_thread
        ON slack_voice_inputs(receiveMode, receiveSession, channel, id) WHERE phase = 'pending'`);
    }).immediate();
  }

  enqueue(input: EnqueueVoiceInput): void {
    this.db.query(`
      INSERT OR IGNORE INTO slack_voice_inputs
        (eventKey, channel, threadTs, ts, source, user, caption, filesJson, receiveMode, receiveSession)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.key,
      input.channel,
      input.threadTs,
      input.ts,
      input.source,
      input.user,
      input.caption,
      JSON.stringify(input.files),
      this.mode,
      this.session,
    );
  }

  ownsThread(channel: string, threadTs: string): boolean {
    // Completion atomically hands ownership to the job or attached receipt.
    return Boolean(this.db.query(`
      SELECT 1 FROM slack_voice_inputs
      WHERE channel = ? AND threadTs = ? AND source IN ('mention', 'thread-mention') AND phase = 'pending'
        AND receiveMode = ? AND receiveSession = ?
      LIMIT 1
    `).get(channel, threadTs, this.mode, this.session));
  }

  /** The worker settles voice rows by id, so followers only need the last preceding reservation. */
  blockingVoice({ channel, threadTs, source }: Pick<RecordFields, "channel" | "threadTs" | "source">): number | null {
    return this.db.query<{ id: number }, [string, string, string, string, string]>(`
      SELECT id FROM slack_voice_inputs
      WHERE phase = 'pending' AND receiveMode = ? AND receiveSession = ? AND channel = ?
        AND (threadTs = ? OR (source = 'dm' AND ? = 'dm'))
      ORDER BY id DESC LIMIT 1
    `).get(this.mode, this.session, channel, threadTs, source)?.id ?? null;
  }

  next(ownerUser?: string): PendingVoiceInput | undefined {
    const row = this.db.query<VoiceRow, [string, string, string | null, string | null]>(`
      SELECT id, eventKey, channel, threadTs, ts, source, user, caption, filesJson
      FROM slack_voice_inputs
      WHERE phase = 'pending' AND receiveMode = ? AND receiveSession = ? AND (? IS NULL OR user = ?)
      ORDER BY id LIMIT 1
    `).get(this.mode, this.session, ownerUser ?? null, ownerUser ?? null);
    return row ? this.decode(row) : undefined;
  }

  getPending(id: number): PendingVoiceInput | undefined {
    const row = this.db.query<VoiceRow, [number, string, string]>(`
      SELECT id, eventKey, channel, threadTs, ts, source, user, caption, filesJson
      FROM slack_voice_inputs
      WHERE id = ? AND phase = 'pending' AND receiveMode = ? AND receiveSession = ?
    `).get(id, this.mode, this.session);
    return row ? this.decode(row) : undefined;
  }

  markDone(id: number): void {
    this.db.query(`
      UPDATE slack_voice_inputs
      SET phase = 'done', caption = NULL, filesJson = NULL, error = NULL
      WHERE id = ?
    `).run(id);
  }

  markFailed(id: number, notice: string | null): void {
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
