import { Database } from "bun:sqlite";
import { JobQueue } from "./orchestrator/job-queue";
import { LifecycleHooks } from "./orchestrator/lifecycle-hooks";
import type { Config } from "./config";
import { AttachedInbox } from "./slack/attached-inbox";
import type { ChoiceStore } from "./slack/choice-store";
import type { DeliveryStore } from "./slack/delivery-store";
import { BookmarkStore, type BookmarkPolicy } from "./slack/bookmark-store";
import { jobCorrectionCommand } from "./slack/job-correction-command";
import { TaskCommands } from "./slack/task-commands";
import { ProgressStore } from "./slack/progress-store";
import { formatInboundRecord, route, type Policy, type RoutedEvent } from "./slack/routing";
import { VoiceStore, type PendingVoiceInput, type VoiceReceiver } from "./slack/voice-store";
import { checkReceiverIdentity, lockReceiver, prepareStateFile, StateError } from "./state-file";
export { StateError } from "./state-file";

type Thread = { readonly channel: string; readonly threadTs: string };
type HookOptions = Pick<Config, "hooks" | "ownerUser"> & { readonly signal?: AbortSignal };
type Inbound = NonNullable<RoutedEvent["inbound"]>;

const schema = `
  CREATE TABLE IF NOT EXISTS receiver (
    id INTEGER PRIMARY KEY CHECK (id = 1), team TEXT NOT NULL, botUser TEXT NOT NULL, cursor TEXT
  );
  CREATE TABLE IF NOT EXISTS delivery_limit (
    id INTEGER PRIMARY KEY CHECK (id = 1), endTime INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS threads (
    channel TEXT NOT NULL, threadTs TEXT NOT NULL, owned INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (channel, threadTs)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS bot_posts (
    channel TEXT NOT NULL, ts TEXT NOT NULL, threadTs TEXT NOT NULL, PRIMARY KEY (channel, ts)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS outbox (id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE, line TEXT);
  CREATE INDEX IF NOT EXISTS pending ON outbox(id) WHERE line IS NOT NULL;
`;

const voiceNoticePrefix = "voice-error:";

export class ReceiverState {
  readonly #db: Database;
  readonly #lock?: Database;
  readonly jobs: JobQueue;
  readonly inbox?: AttachedInbox;
  readonly bookmarks?: BookmarkStore;
  readonly choices?: ChoiceStore;
  readonly taskCommands?: TaskCommands;
  private readonly voice: VoiceStore;
  readonly progress?: ProgressStore;
  #closed = false;

  constructor(path: string, private readonly team: string, botUser: string,
    private readonly mode: VoiceReceiver = "listen", blockedUsers: readonly string[] = [], hookOptions?: HookOptions) {
    if (path !== ":memory:") prepareStateFile(path);
    this.#db = new Database(path, { strict: true });
    try {
      if (path !== ":memory:") this.#lock = lockReceiver(path);
      this.#db.exec(`
        PRAGMA busy_timeout = 200;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = FULL;
        PRAGMA secure_delete = ON;
      `);
      this.#db.transaction(() => {
        this.#db.exec(schema);
        const columns = this.#db.query<{ name: string }, []>("PRAGMA table_info(outbox)").all();
        if (!columns.some(column => column.name === "voiceBlocker")) {
          this.#db.exec("ALTER TABLE outbox ADD COLUMN voiceBlocker INTEGER");
          this.#db.exec("ALTER TABLE outbox ADD COLUMN deferredInbound TEXT");
        }
        this.#db.exec(`CREATE INDEX IF NOT EXISTS outbox_voice_blocker ON outbox(voiceBlocker, id)
          WHERE voiceBlocker IS NOT NULL`);
        this.#db.query("INSERT OR IGNORE INTO receiver (id, team, botUser) VALUES (1, ?, ?)")
          .run(team, botUser);
        checkReceiverIdentity(this.#db, team, botUser);
      }).immediate();
      const lifecycle = hookOptions?.hooks && {
        hooks: new LifecycleHooks(this.#db, hookOptions.hooks, hookOptions.signal),
        ownerUser: hookOptions.ownerUser,
      };
      this.jobs = new JobQueue(this.#db, undefined, lifecycle);
      this.voice = new VoiceStore(this.#db, mode);
      if (mode !== "listen") {
        this.progress = new ProgressStore(this.#db, this.jobs.installationId);
        this.jobs.setProgress(this.progress);
        this.bookmarks = new BookmarkStore(this.#db, this.jobs);
      }
      if (typeof mode === "object") {
        this.inbox = new AttachedInbox(this.#db, this.jobs, mode.session, this.progress, lifecycle?.hooks);
        this.choices = this.inbox.createChoiceStore();
        this.taskCommands = new TaskCommands(this.#db, this.jobs, this.inbox.tasks, mode.session);
      } else if (mode === "orchestrate") {
        this.choices = this.jobs.createChoiceStore();
      }
      this.choices?.setReactionPolicy({ botUser, blockedUsers });
      // A confirmed Slack post is authoritative even if the corresponding Socket Mode echo is lost.
      this.#db.exec(`CREATE TRIGGER IF NOT EXISTS track_confirmed_delivery AFTER UPDATE OF status ON slack_deliveries
        WHEN NEW.status = 'sent' AND OLD.status != 'sent' BEGIN
          INSERT INTO threads (channel, threadTs, owned) VALUES (NEW.channel, COALESCE(NEW.threadTs, NEW.slackTs), 1)
            ON CONFLICT(channel, threadTs) DO UPDATE SET owned = 1;
          INSERT OR IGNORE INTO bot_posts (channel, ts, threadTs)
            VALUES (NEW.channel, NEW.slackTs, COALESCE(NEW.threadTs, NEW.slackTs));
        END`);
    } catch (error) {
      this.close();
      if (error instanceof Error && "code" in error && error.code === "SQLITE_BUSY") {
        throw new StateError("다른 Ein 수신기가 이 상태 파일을 사용 중입니다.", { cause: error });
      }
      throw error;
    }
  }

  consume(event: unknown, policy: Policy & BookmarkPolicy, transcribeVoice = true): RoutedEvent["track"] {
    const ownsThread = (channel: string, threadTs: string) => {
      if (this.#db.query("SELECT 1 FROM threads WHERE channel = ? AND threadTs = ? AND owned = 1")
        .get(channel, threadTs)) return true;
      // Orchestration accepts follow-ups as soon as a first mention queues, even before our reply.
      if (this.mode !== "listen" && this.voice.ownsThread(channel, threadTs)) return true;
      if (this.inbox) return this.inbox.ownsThread(channel, threadTs);
      return this.mode === "orchestrate" && Boolean(this.#db.query(`SELECT 1 FROM jobs
        WHERE channel = ? AND threadTs = ? AND source IN ('mention', 'thread-mention') LIMIT 1`)
        .get(channel, threadTs));
    };
    const { track, inbound } = route(event, policy, {
      ownsThread,
      mayBufferReaction: (channel, itemTs, user, emoji) => this.choices?.mayBufferReaction(channel, itemTs, user, emoji) ?? false,
      parentOf: (channel, ts) => this.#db.query<{ readonly threadTs: string }, [string, string]>(
        "SELECT threadTs FROM bot_posts WHERE channel = ? AND ts = ?",
      ).get(channel, ts)?.threadTs,
      random: Math.random,
    });
    if (!track && !inbound) return;
    return this.#db.transaction(() => {
      if (track) {
        this.#db.query(`INSERT INTO threads (channel, threadTs, owned) VALUES (?, ?, 1)
          ON CONFLICT(channel, threadTs) DO UPDATE SET owned = 1`).run(track.channel, track.threadTs);
        this.#db.query("INSERT OR IGNORE INTO bot_posts (channel, ts, threadTs) VALUES (?, ?, ?)")
          .run(track.channel, track.ts, track.threadTs);
      }
      if (inbound) {
        if (inbound.recoverThread !== false) {
          this.#db.query("INSERT OR IGNORE INTO threads (channel, threadTs) VALUES (?, ?)")
            .run(inbound.channel, inbound.threadTs);
        }
        const { key, channel, source, user, ts } = inbound;
        const voiceBlocker = !inbound.voice && !inbound.reaction ? this.voice.blockingVoice(inbound) : null;
        const line = this.mode === "listen" && !inbound.voice && voiceBlocker === null ? inbound.line : null;
        const marker = this.#db.query(`INSERT OR IGNORE INTO outbox (key, line, voiceBlocker, deferredInbound)
          VALUES (?, ?, ?, ?)`).run(key, line, voiceBlocker, voiceBlocker === null ? null : JSON.stringify(inbound));
        if (marker.changes) {
          if (inbound.voice && source !== "reaction") {
            if (transcribeVoice) this.voice.enqueue({
              key,
              channel,
              threadTs: inbound.threadTs,
              ts,
              source,
              user,
              caption: inbound.voice.caption,
              files: inbound.voice.files,
            });
          } else if (voiceBlocker === null && this.deliverInbound(inbound, policy) === "command") {
            return track;
          }
        }
        // Recovery can discover this mention after the live socket has already skipped a follow-up.
        if (this.mode !== "listen" && (source === "mention" || source === "thread-mention")
          && ownsThread(channel, inbound.threadTs)) {
          return { channel, threadTs: inbound.threadTs, ts };
        }
      }
      return track;
    })();
  }

  private deliverInbound(inbound: Inbound, policy: Policy & BookmarkPolicy): "command" | void {
    const { key, channel, source, user, text, ts } = inbound;
    if (user === policy.ownerUser && this.bookmarks?.consume(inbound, policy)) return "command";
    if (inbound.reaction) {
      this.choices?.consumeReaction({ eventKey: key, channel, user, eventTs: ts,
        itemTs: inbound.reaction.itemTs, reaction: inbound.reaction.name });
      return;
    }
    if (this.inbox && source !== "reaction" && user === policy.ownerUser) {
      const message = { key, channel, threadTs: source === "dm" ? null : inbound.threadTs, ts, user, text };
      if (this.taskCommands?.enqueue(message, policy.botUser)) return "command";
      this.inbox.enqueue(message);
    }
    if (this.mode === "orchestrate" && source !== "reaction" && inbound.allowReply) {
      const threadTs = source === "dm" ? null : inbound.threadTs;
      const correction = jobCorrectionCommand(text, policy.botUser);
      if (correction) {
        if (user === policy.ownerUser) this.jobs.corrections.submit(correction.jobId,
          { key, channel, threadTs, ts, user, text: correction.text });
        return "command";
      }
      const conversation = JSON.stringify([this.team, channel, threadTs]);
      const outcome = this.jobs.enqueue({ key, conversation, channel, threadTs, ts, source, user, text });
      if (outcome === "queued" && user === policy.ownerUser) {
        this.progress?.register({ key: "job:" + key, scope: "orchestrate", channel, threadTs, messageTs: ts });
      }
    }
  }

  nextVoice(ownerUser?: string): PendingVoiceInput | undefined {
    return this.voice.next(ownerUser);
  }

  completeVoice(id: number, rawText: string, policy: Policy & BookmarkPolicy): boolean {
    return this.#db.transaction(() => {
      const row = this.voice.getPending(id);
      if (!row || row.user !== policy.ownerUser) return false;
      const trimmed = rawText.trim();
      if (!trimmed) return false;
      const resolved = formatInboundRecord(
        {
          source: row.source,
          channel: row.channel,
          threadTs: row.threadTs,
          ts: row.ts,
          user: row.user,
          text: trimmed,
          key: row.eventKey,
        },
        policy,
        { random: Math.random },
      );
      if (!resolved.text.trim()) return false;
      this.voice.markDone(id);
      if (this.mode === "listen") {
        this.#db.query("UPDATE outbox SET line = ? WHERE key = ?").run(resolved.line, row.eventKey);
      } else {
        this.deliverInbound(resolved, policy);
      }
      this.releaseVoiceFollowers(id, policy);
      return true;
    })();
  }

  private releaseVoiceFollowers(id: number, policy: Policy & BookmarkPolicy): void {
    const followers = this.#db.query<{ id: number; deferredInbound: string }, [number]>(
      "SELECT id, deferredInbound FROM outbox WHERE voiceBlocker = ? ORDER BY id",
    ).all(id);
    const release = this.#db.query("UPDATE outbox SET voiceBlocker = NULL, deferredInbound = NULL, line = ? WHERE id = ?");
    for (const follower of followers) {
      // Only consume writes this payload, after routing and redacting the event.
      const inbound: Inbound = JSON.parse(follower.deferredInbound);
      if (this.mode !== "listen") this.deliverInbound(inbound, policy);
      release.run(this.mode === "listen" ? inbound.line : null, follower.id);
    }
  }

  /**
   * listen mode has no orchestrator or session to answer choices, so its sender takes only voice-failure
   * notices. Deliveries another mode left in the same database wait for that mode's sender.
   */
  readonly voiceNotices: Pick<DeliveryStore, "claimDelivery" | "settleDelivery"> = {
    claimDelivery: nowMs => this.jobs.claimDelivery(nowMs, voiceNoticePrefix),
    settleDelivery: (id, result) => this.jobs.settleDelivery(id, result),
  };

  /** The notice commits with the failure, so the sender retries or confirms it after any restart. */
  failVoice(id: number, notice: string | null, policy: Policy & BookmarkPolicy): void {
    this.#db.transaction(() => {
      const row = this.voice.getPending(id);
      if (!row) return;
      this.voice.markFailed(id, notice);
      if (notice !== null) {
        this.jobs.queueDelivery(voiceNoticePrefix + row.eventKey, "voice:" + row.id, row.channel, row.threadTs, notice);
      }
      this.releaseVoiceFollowers(id, policy);
    })();
  }

  /** A crash after write succeeds and before SQLite commits can repeat the last line. */
  drain(write: (line: string) => void): void {
    const next = this.#db.query<{ readonly id: number; readonly line: string }, []>(
      "SELECT id, line FROM outbox WHERE line IS NOT NULL ORDER BY id LIMIT 1",
    );
    const delivered = this.#db.query("UPDATE outbox SET line = NULL WHERE id = ?");
    for (let row = next.get(); row; row = next.get()) {
      write(row.line);
      delivered.run(row.id);
    }
  }

  channels(): string[] {
    return this.#db.query<{ readonly channel: string }, []>(
      "SELECT DISTINCT channel FROM threads WHERE channel GLOB 'D*' ORDER BY channel",
    ).all().map(row => row.channel);
  }

  threads(): Thread[] {
    return this.#db.query<Thread, []>("SELECT channel, threadTs FROM threads ORDER BY channel, threadTs").all();
  }

  recoveryCursor(): string | undefined {
    return this.#db.query<{ readonly cursor: string | null }, []>(
      "SELECT cursor FROM receiver WHERE id = 1",
    ).get()?.cursor ?? undefined;
  }

  setRecoveryCursor(ts: string): void {
    this.#db.query("UPDATE receiver SET cursor = ? WHERE id = 1").run(ts);
  }

  readLimitEnd(): number | undefined {
    return this.#db.query<{ readonly endTime: number }, []>(
      "SELECT endTime FROM delivery_limit WHERE id = 1",
    ).get()?.endTime;
  }

  saveRateLimit(oldest: string, end: number): void {
    this.#db.transaction(() => {
      this.setRecoveryCursor(oldest);
      this.#db.query("INSERT OR REPLACE INTO delivery_limit (id, endTime) VALUES (1, ?)").run(end);
    })();
  }

  clearLimit(): void {
    this.#db.query("DELETE FROM delivery_limit WHERE id = 1").run();
  }

  close(): void {
    if (this.#closed) return;
    try {
      this.#db.close();
    } finally {
      this.#lock?.close();
      this.#closed = true;
    }
  }
}
