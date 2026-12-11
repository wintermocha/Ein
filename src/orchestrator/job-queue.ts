import { randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import { DeliveryStore, type DeliverySettlement } from "../slack/delivery-store";
import type { ProgressStore } from "../slack/progress-store";
import { initializeJobRetention, jobDeliveryId, jobsSchema, type Job, type JobInput } from "./job-schema";
import { redactCredentials } from "../redaction";
import type { SessionRef } from "../herdr/runners";
import { compareSlackTs } from "../slack/thread-history";
import { ChoiceStore, registerChoicePrompt } from "../slack/choice-store";
import { MAX_SLACK_TEXT_LENGTH, sanitizeChoicePrompt, type ChoiceSpec } from "../slack/choice-spec";
import { DispatchHold } from "./turn-contract";
import type { TurnLifetime } from "./turn-files";
import { JobQuestions } from "./job-questions";
import { JobVerification } from "./job-verification";
import { JobCorrections } from "./job-corrections";
import type { LifecycleHooks, LifecycleRecorder } from "./lifecycle-hooks";
import { ScheduleStore } from "./schedule-store";

export type { DeliverySettlement, OutgoingDelivery } from "../slack/delivery-store";
export type { Job, JobInput } from "./job-schema";

type SessionRow = Pick<SessionRef, "id" | "runner" | "cwd"> & { paneId: string | null; nativeId: string | null };
type HistoryEntry = { user: string; text: string; answer: string };
type Step = {
  readonly stage: string; readonly project?: string | null; readonly sessionId?: string | null; readonly context?: string | null;
  readonly report?: { readonly project: string | null; readonly text: string };
};
type JobHook = Pick<Job, "id" | "user" | "project" | "attempt">;

export { confirmedProject, jobClarifications, threadCutoff } from "./job-questions";

export class JobQueue extends DeliveryStore {
  readonly installationId: string;
  readonly corrections: JobCorrections;
  readonly verification: JobVerification;
  readonly schedules: ScheduleStore;
  private readonly questions: JobQuestions;
  private choices?: ChoiceStore;
  private progress: ProgressStore | undefined;

  constructor(private readonly db: Database, progress?: ProgressStore,
    private readonly lifecycle?: { readonly hooks: LifecycleRecorder; readonly ownerUser: string }) {
    super(db);
    this.progress = progress;
    db.exec(jobsSchema);
    initializeJobRetention(db);
    this.verification = new JobVerification(db, this, () => this.progress);
    this.questions = new JobQuestions(db, () => this.progress);
    this.corrections = new JobCorrections(db, () => this.progress);
    this.schedules = new ScheduleStore(db);
    db.query("INSERT INTO installation (id, uuid) VALUES (1, ?) ON CONFLICT(id) DO NOTHING").run(randomUUID());
    this.installationId = db.query<{ uuid: string }, []>("SELECT uuid FROM installation WHERE id = 1").get()!.uuid;
  }

  /** SQLite advances this counter only when another connection commits (e.g. jobs recheck). */
  dataVersion(): number {
    return this.db.query<{ data_version: number }, []>("PRAGMA data_version").get()!.data_version;
  }

  setProgress(progress: ProgressStore): void {
    this.progress = progress;
  }

  /** Called inside the receiver's event transaction, before the Socket Mode ACK. */
  enqueue(input: JobInput): "queued" | "clarification" | "duplicate" {
    return this.db.transaction(() => {
      const { key, conversation, channel, threadTs, ts, source, user, text } = input;
      const result = this.db.query(`INSERT INTO jobs (id, key, conversation, channel, threadTs, ts, source, user, text)
        VALUES (MAX(COALESCE((SELECT MAX(id) FROM jobs), 0), COALESCE((SELECT id FROM pruned_job_id), 0)) + 1,
          ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(key) DO NOTHING`)
        .run(key, conversation, channel, threadTs, ts, source, user, text);
      if (!result.changes) return "duplicate";
      if (this.questions.receive(input, Number(result.lastInsertRowid))) return "clarification";
      return "queued";
    })();
  }

  /** Only the oldest unfinished turn per conversation is eligible, across restarts too. */
  ready(): Job[] {
    return this.db.transaction(() => {
      // A standalone recheck also confirms pre-choice questions. Absorb their queued
      // replies in the same snapshot used to select independently runnable threads.
      this.questions.catchUpPlain();
      return this.db.query<Job, []>(`
        SELECT j.* FROM (SELECT MIN(id) AS id FROM jobs WHERE status != 'done' GROUP BY conversation) head
        JOIN jobs j ON j.id = head.id WHERE j.status IN ('queued', 'active')
          AND NOT (j.status = 'queued' AND j.source = 'dm-thread' AND (
            EXISTS (SELECT 1 FROM jobs w JOIN slack_deliveries d ON d.id = w.questionDelivery
              WHERE w.status = 'waiting' AND w.threadTs IS NULL AND w.channel = j.channel AND w.user = j.user
                AND d.status != 'sent' AND d.terminal = 0)
            OR EXISTS (SELECT 1 FROM slack_choice_prompts p WHERE p.targetKind = 'orchestrate'
              AND p.channel = j.channel AND p.expectedUser = j.user AND p.threadTs IS NULL
              AND p.status = 'pending' AND p.needsCatchup = 1)
          ))
        ORDER BY j.id
      `).all();
    }).immediate();
  }

  get(id: number): Job | undefined {
    return this.db.query<Job, [number]>("SELECT * FROM jobs WHERE id = ?").get(id) ?? undefined;
  }

  hasAmbiguousDelivery(sessionId: string): boolean {
    return !!this.db.query("SELECT 1 FROM jobs WHERE sessionId = ? AND status = 'held' AND reason = 'DELIVERY-AMBIGUOUS' LIMIT 1").get(sessionId);
  }

  /**
   * Whether this attempt's turn can still run (`running`), can never run again (`finished`) or belongs to a
   * job removed by retention (`pruned`). A held job keeps every attempt for recovery; a missing job counts as
   * pruned only at or below the retention watermark.
   */
  turnLifetime(id: number, attempt: number): TurnLifetime {
    const job = this.get(id);
    if (!job) {
      const { last } = this.db.query<{ last: number }, []>(`SELECT MAX(COALESCE((SELECT MAX(id) FROM jobs), 0),
        COALESCE((SELECT id FROM pruned_job_id), 0)) AS last`).get()!;
      return id <= last ? "pruned" : "running";
    }
    if (job.status === "held" || job.attempt < attempt) return "running";
    const live = job.attempt === attempt && (job.status === "active" || job.status === "queued") && job.stage.startsWith("running/");
    return live ? "running" : "finished";
  }

  advance(id: number, attempt: number, step: Step): Job | undefined {
    return this.db.transaction(() => {
      const current = this.editable(id, attempt);
      if (!current) return;
      this.corrections.closeAttempt(id, attempt);
      const context = step.context === undefined ? current.context : step.context;
      this.db.query(`UPDATE jobs SET status = 'active', attempt = attempt + 1,
        stage = ?, project = ?, sessionId = ?, context = ? WHERE id = ?`).run(step.stage,
          step.project === undefined ? current.project : step.project,
          step.sessionId === undefined ? current.sessionId : step.sessionId,
          context === null ? null : redactCredentials(context), id);
      const stage = step.stage.replace(/^running\//u, "");
      const phase = stage === "review-conversation" || stage === "review-project" || stage === "verification-review" || stage === "summary"
        ? "verifying"
        : "running";
      this.progress?.transition("job:" + current.key, { phase });
      const next = this.get(id);
      // Claiming `running/<stage>` resumes the stage whose entry was already reported.
      if (next && step.stage !== "running/" + current.stage) this.record(step.report ? { ...next, project: step.report.project } : next,
        { status: phase, text: step.report?.text ?? "" });
      return next;
    })();
  }

  hold(id: number, attempt: number, outcome: string | { readonly lost: string }): void {
    const reason = typeof outcome === "string" ? outcome : outcome.lost;
    this.db.transaction(() => {
      const row = this.db.query<JobHook & { key: string }, [string, number, number]>(`UPDATE jobs SET status = 'held', reason = ?
        WHERE id = ? AND attempt = ? AND status IN ('queued', 'active') RETURNING key, id, user, project, attempt`)
        .get(reason, id, attempt);
      if (row) {
        this.corrections.closeAttempt(id, attempt);
        this.progress?.transition("job:" + row.key, { phase: "held" });
        this.record(row, { status: "held", text: reason });
        if (typeof outcome !== "string") this.record(row, { status: "lost", text: reason });
      }
    })();
  }

  answer(id: number, attempt: number, text: string): void {
    this.db.transaction(() => {
      const job = this.editable(id, attempt);
      if (!job) return;
      const reply = redactCredentials(text);
      this.corrections.finishJob(id, attempt);
      this.queueDelivery(jobDeliveryId(this.installationId, job, "reply"), job.conversation, job.channel, job.threadTs, reply);
      this.db.query("UPDATE jobs SET status = 'done', answer = ? WHERE id = ?").run(reply, id);
      this.progress?.transition("job:" + job.key, { phase: "completed" });
      this.record(job, { status: "done", text: reply });
    })();
  }

  ask(id: number, attempt: number, question: string, choices?: ChoiceSpec): void {
    this.db.transaction(() => {
      const job = this.editable(id, attempt);
      if (!job) return;
      const delivery = jobDeliveryId(this.installationId, job, "ask");
      const prompt = choices && sanitizeChoicePrompt(question, choices);
      if (prompt && prompt.renderedText.length > MAX_SLACK_TEXT_LENGTH) {
        throw new DispatchHold("Slack 질문과 선택지는 합쳐서 40,000자까지 입력하세요.");
      }
      const redacted = prompt?.question ?? redactCredentials(question);
      this.corrections.closeAttempt(id, attempt);
      this.queueDelivery(delivery, job.conversation, job.channel, job.threadTs, prompt?.renderedText ?? redacted);
      if (prompt) registerChoicePrompt(this.db, {
        deliveryId: delivery, targetKind: "orchestrate", targetId: job.conversation,
        jobId: job.id, channel: job.channel, threadTs: job.threadTs, expectedUser: job.user,
      }, prompt);
      this.db.query("UPDATE jobs SET status = 'waiting', question = ?, questionDelivery = ? WHERE id = ?")
        .run(redacted, delivery, id);
      this.progress?.transition("job:" + job.key, { phase: "held", detail: "추가 확인 대기" });
      this.record(job, { status: "held", text: redacted, transition: "waiting" });
    })();
  }

  private editable(id: number, attempt: number): Job | undefined {
    const job = this.get(id);
    return job?.attempt === attempt && (job.status === "queued" || job.status === "active") ? job : undefined;
  }

  /** Verification attempts share one job attempt, so each attempt is its own transition. */
  reportVerifying(key: string, verificationAttempt: number): void {
    const job = this.db.query<JobHook, [string]>("SELECT id, user, project, attempt FROM jobs WHERE key = ?").get(key);
    if (job) this.record(job, { status: "verifying", text: "", transition: "verification:" + verificationAttempt });
  }

  private record(job: JobHook, event: Pick<Parameters<LifecycleHooks["record"]>[0], "status" | "text" | "transition">): void {
    if (this.lifecycle?.ownerUser !== job.user) return;
    this.lifecycle.hooks.record({ ...event, taskId: String(job.id), project: job.project, attempt: job.attempt });
  }

  createChoiceStore(): ChoiceStore {
    this.choices ??= new ChoiceStore(this.db, { targetKind: "orchestrate" }, {
      answer: (prompt, text, ts, singleOption) => this.answerChoiceClarification(prompt.deliveryId, { text, ts }, singleOption),
      catchUpText: prompt => this.questions.catchUp(prompt.deliveryId),
      queueDelivery: this.queueDelivery.bind(this),
    });
    return this.choices;
  }

  answerChoiceClarification(deliveryId: string, answer: { text: string; ts: string }, singleOption?: string): boolean {
    return this.db.transaction(() => this.questions.answerChoice(deliveryId, answer, singleOption)).immediate();
  }

  catchUpOwnedChoices(): void {
    this.choices?.catchUpOwnedPrompts();
  }

  protected override rejectQuestion(id: string, reason: string): boolean {
    const text = `Slack 질문 게시 실패 (${reason})`;
    const held = this.db.query<JobHook & { key: string }, [string, string]>(`UPDATE jobs SET status = 'held', reason = ?
      WHERE status = 'waiting' AND questionDelivery = ? RETURNING key, id, user, project, attempt`).get(text, id);
    if (!held) return super.rejectQuestion(id, reason);
    this.progress?.transition("job:" + held.key, { phase: "held", detail: "Slack 질문 게시 실패" });
    this.record(held, { status: "held", text });
    return true;
  }

  override settleDelivery(id: string, result: DeliverySettlement): void {
    this.db.transaction(() => {
      super.settleDelivery(id, result);
      if (result.kind === "sent") this.questions.catchUpPlain(id);
    }).immediate();
    if (result.kind === "sent") this.choices?.catchUpOwnedPrompts();
  }

  history(conversation: string, beforeJobId: number, ownerUser?: string): HistoryEntry[] {
    return this.db.query<HistoryEntry, [string, number, string | null, string | null]>(`SELECT user, text, answer FROM jobs
      WHERE conversation = ? AND id < ? AND answer IS NOT NULL AND (? IS NULL OR user = ?)
      ORDER BY id DESC LIMIT 8`).all(conversation, beforeJobId, ownerUser ?? null, ownerUser ?? null).reverse();
  }

  threadCursor(conversation: string, sessionId: string): string | null {
    const row = this.db.query<{ throughTs: string }, [string, string]>(`SELECT throughTs FROM thread_cursors
      WHERE conversation = ? AND sessionId = ?`).get(conversation, sessionId);
    return row?.throughTs ?? null;
  }

  /** Commit the session's observed Slack window together with the outcome that acknowledges it. */
  withThreadCursor(conversation: string, sessionId: string, ts: string, apply: () => void): void {
    this.db.transaction(() => {
      apply();
      const previous = this.threadCursor(conversation, sessionId);
      if (previous !== null && compareSlackTs(ts, previous) <= 0) return;
      this.db.query(`INSERT INTO thread_cursors (conversation, sessionId, throughTs) VALUES (?, ?, ?)
        ON CONFLICT(conversation, sessionId) DO UPDATE SET throughTs = excluded.throughTs`)
        .run(conversation, sessionId, ts);
    })();
  }

  projectFor(conversation: string): string | undefined {
    return this.db.query<{ project: string }, [string]>(
      "SELECT project FROM conversation_projects WHERE conversation = ?",
    ).get(conversation)?.project;
  }

  bindProject(conversation: string, project: string): void {
    this.db.query("INSERT INTO conversation_projects VALUES (?, ?) ON CONFLICT(conversation) DO NOTHING")
      .run(conversation, project);
  }

  session(id: string): SessionRef | undefined {
    const row = this.db.query<SessionRow, [string]>("SELECT * FROM job_sessions WHERE id = ?").get(id);
    if (!row) return;
    const { paneId, nativeId, ...ref } = row;
    return { ...ref, ...(paneId === null ? {} : { paneId }), ...(nativeId === null ? {} : { nativeId }) };
  }

  reserveSession(ref: SessionRef): SessionRef {
    this.db.query(`INSERT INTO job_sessions (id, runner, cwd, paneId, nativeId) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO NOTHING`).run(ref.id, ref.runner, ref.cwd, ref.paneId ?? null, ref.nativeId ?? null);
    return this.session(ref.id)!;
  }

  updateSession(ref: SessionRef): void {
    const nativeId = ref.nativeId ?? null;
    const result = this.db.query(`UPDATE job_sessions SET paneId = COALESCE(?, paneId), nativeId = COALESCE(nativeId, ?)
      WHERE id = ? AND runner = ? AND cwd = ? AND (nativeId IS NULL OR ? IS NULL OR nativeId = ?)`)
      .run(ref.paneId ?? null, nativeId, ref.id, ref.runner, ref.cwd, nativeId, nativeId);
    if (!result.changes) throw new Error("The session update disagrees with its reserved identity.");
  }
}
