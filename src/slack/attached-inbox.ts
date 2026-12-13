import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { SetupError } from "../config";
import { retireSupersededQuestion, type DeliveryStore } from "./delivery-store";
import type { ProgressStore } from "./progress-store";
import { redactCredentials } from "../redaction";
import { VerificationStore } from "../orchestrator/verification-store";
import type { LifecycleRecorder } from "../orchestrator/lifecycle-hooks";
import { cancelChoicePrompt, ChoiceStore, registerChoicePrompt, type ChoicePrompt } from "./choice-store";
import { MAX_SLACK_TEXT_LENGTH, sanitizeChoicePrompt, type ChoiceSpec } from "./choice-spec";
import { compareSlackTs } from "./thread-history";

type Incoming = {
  readonly key: string;
  readonly channel: string;
  readonly threadTs: string | null;
  readonly ts?: string;
  readonly user?: string;
  readonly text: string;
};

export type AttachedMessage = Incoming & {
  readonly receipt: string;
};

// Cancelled and escalated tasks leave the original receipt unhashed. After handoff only a
// pending review or a question still bound to it needs the original destination.
export const liveAttachedReceipt = `a.answerHash IS NULL AND NOT EXISTS (
  SELECT 1 FROM verified_tasks v LEFT JOIN attached_inbox review ON review.receipt = v.escalation
  WHERE v.receipt = a.receipt AND v.session = a.session AND (v.phase IN ('approved','cancelled')
    OR (v.phase = 'escalated' AND review.answerHash IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM slack_choice_prompts p WHERE p.sourceReceipt = v.escalation
        AND p.targetKind = 'attached' AND p.targetId = v.session AND p.status IN ('queued','pending','held')))))`;

export class AttachedInbox {
  readonly tasks: VerificationStore;
  readonly sessionId: string;
  constructor(private readonly db: Database, private readonly deliveries: DeliveryStore,
    private readonly session: string, private readonly progress?: ProgressStore, private readonly hooks?: LifecycleRecorder) {
    this.sessionId = session;
    db.exec(`
      CREATE TABLE IF NOT EXISTS attached_inbox (
        id INTEGER PRIMARY KEY, session TEXT NOT NULL, key TEXT NOT NULL UNIQUE,
        channel TEXT NOT NULL, threadTs TEXT, text TEXT, receipt TEXT NOT NULL UNIQUE,
        offered INTEGER NOT NULL DEFAULT 0, answerHash TEXT, delegatedTask TEXT, user TEXT, messageTs TEXT
      );
      CREATE INDEX IF NOT EXISTS attached_pending ON attached_inbox(session, id) WHERE answerHash IS NULL;
      CREATE INDEX IF NOT EXISTS attached_threads ON attached_inbox(session, channel, threadTs);
    `);
    const columns = db.query<{ name: string }, []>("PRAGMA table_info(attached_inbox)").all();
    for (const name of ["delegatedTask", "user", "messageTs"]) {
      if (!columns.some(column => column.name === name)) db.exec(`ALTER TABLE attached_inbox ADD COLUMN ${name} TEXT`);
    }
    db.exec(`CREATE INDEX IF NOT EXISTS attached_available ON attached_inbox(session, id)
      WHERE delegatedTask IS NULL AND answerHash IS NULL`);
    this.tasks = new VerificationStore(db, deliveries, session, progress, hooks);
  }

  enqueue(input: Incoming): string {
    const receipt = randomUUID();
    this.db.transaction(() => {
      this.db.query(`INSERT INTO attached_inbox(session, key, channel, threadTs, user, messageTs, text, receipt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(this.session, input.key, input.channel, input.threadTs,
          input.user ?? null, input.ts ?? null, input.text, receipt);
      const ts = input.ts;
      if (ts) {
        this.progress?.register({
          key: "attached:" + receipt,
          scope: this.session,
          channel: input.channel,
          threadTs: input.threadTs,
          messageTs: ts,
        });
        const prompts = this.db.query<Pick<ChoicePrompt, "deliveryId" | "sourceReceipt" | "messageTs">,
          [string, string, string | null, string | null, string | null]>(`SELECT deliveryId, sourceReceipt, messageTs
          FROM slack_choice_prompts WHERE targetKind = 'attached' AND targetId = ? AND channel = ?
          AND expectedUser = COALESCE(?, expectedUser) AND status = 'pending' AND needsCatchup = 0
          AND (threadTs IS ? OR (threadTs IS NULL AND messageTs = ?)) ORDER BY threadTs IS NULL, id`)
          .all(this.session, input.channel, input.user ?? null, input.threadTs, input.threadTs);
        const prompt = prompts.find(row => compareSlackTs(ts, row.messageTs) > 0);
        if (prompt) this.acceptText(prompt, receipt);
      }
    })();
    return receipt;
  }

  createChoiceStore(): ChoiceStore {
    return new ChoiceStore(this.db, { targetKind: "attached", targetId: this.session }, {
      answer: (prompt, text) => this.enqueueChoiceAnswer(prompt, text),
      catchUpText: prompt => this.catchUpChoiceText(prompt),
      queueDelivery: this.deliveries.queueDelivery.bind(this.deliveries),
    });
  }

  private acceptText(prompt: Pick<ChoicePrompt, "deliveryId" | "sourceReceipt">, receipt: string): void {
    cancelChoicePrompt(this.db, prompt.deliveryId);
    if (prompt.sourceReceipt) this.tasks.rebindEscalation(prompt.sourceReceipt, receipt);
  }

  private catchUpChoiceText(prompt: ChoicePrompt): void {
    const replies = this.db.query<{ receipt: string; messageTs: string }, [string, string, string, string | null, string | null, string]>(
      `SELECT receipt, messageTs FROM attached_inbox WHERE session = ? AND channel = ?
        AND (user = ? OR user IS NULL) AND messageTs IS NOT NULL
        AND (threadTs IS ? OR (? IS NULL AND threadTs = ?))`)
      .all(this.session, prompt.channel, prompt.expectedUser, prompt.threadTs, prompt.threadTs, prompt.messageTs);
    const reply = replies.filter(row => compareSlackTs(row.messageTs, prompt.messageTs) > 0)
      .sort((a, b) => compareSlackTs(a.messageTs, b.messageTs))[0];
    if (reply) this.acceptText(prompt, reply.receipt);
  }

  enqueueChoiceAnswer(prompt: ChoicePrompt, text: string): boolean {
    if (prompt.targetKind !== "attached" || prompt.targetId !== this.session) return false;
    const receipt = this.enqueue({ key: "choice-answer:" + prompt.id, channel: prompt.channel,
      threadTs: prompt.threadTs, user: prompt.expectedUser, text });
    if (prompt.sourceReceipt) this.tasks.rebindEscalation(prompt.sourceReceipt, receipt);
    return true;
  }

  ownsThread(channel: string, threadTs: string): boolean {
    // Confirmed posts belong to ThreadStore. Answer hashes alone are permanent dedup records.
    return Boolean(this.db.query(`SELECT 1 FROM attached_inbox a
      WHERE a.session = ? AND a.channel = ? AND a.threadTs = ? AND (
        (${liveAttachedReceipt})
        OR EXISTS (SELECT 1 FROM slack_deliveries d WHERE d.id IN ('attached:' || a.receipt, 'attached-ask:' || a.receipt)
          AND d.status != 'sent' AND d.terminal = 0)) LIMIT 1`).get(this.session, channel, threadTs));
  }

  read(receipt: string): AttachedMessage {
    const message = this.db.query<AttachedMessage, [string, string]>(`SELECT key, channel, threadTs, text, receipt
      FROM attached_inbox WHERE session = ? AND receipt = ? AND offered = 1 AND answerHash IS NULL AND delegatedTask IS NULL`).get(this.session, receipt);
    if (!message) throw new SetupError("이 세션에 해당하는 미응답 Slack 요청이 없습니다.");
    return message;
  }

  /** One open turn per attached agent. Pull clients can recover a receipt lost in transit. */
  claim(recover: boolean): AttachedMessage | undefined {
    return this.db.transaction(() => {
      this.tasks.recoverCancelledQuestions();
      const message = this.db.query<AttachedMessage & { offered: number }, [string]>(`SELECT key, channel, threadTs, text, receipt, offered
        FROM attached_inbox i WHERE i.session = ? AND i.answerHash IS NULL AND i.delegatedTask IS NULL
        AND NOT EXISTS (SELECT 1 FROM slack_choice_prompts p WHERE p.targetKind = 'attached' AND p.targetId = i.session
          AND p.channel = i.channel AND p.sourceReceipt IS NOT NULL
          AND (p.status IN ('queued','held') OR (p.status = 'pending' AND p.needsCatchup = 1))
          AND (p.threadTs IS i.threadTs OR (p.threadTs IS NULL AND (p.messageTs IS NULL OR p.messageTs = i.threadTs))))
        ORDER BY i.offered DESC, i.id LIMIT 1`).get(this.session);
      if (!message) return;
      if (message.offered) return recover ? message : undefined;
      this.db.query("UPDATE attached_inbox SET offered = 1 WHERE receipt = ?").run(message.receipt);
      if (!this.tasks.isEscalationReceipt(message.receipt)) {
        this.progress?.transition("attached:" + message.receipt, { phase: "running" });
        this.hooks?.record({ taskId: message.receipt, attempt: 1, project: null, status: "running", text: "" });
      }
      return message;
    })();
  }

  ask(receipt: string, question: string, choices: ChoiceSpec, fallbackUser: string): void {
    const sanitized = sanitizeChoicePrompt(question, choices);
    if (sanitized.renderedText.length > MAX_SLACK_TEXT_LENGTH) throw new SetupError("질문과 선택지는 합쳐서 40,000자까지 입력하세요.");
    const spec = { mode: sanitized.mode, options: sanitized.options };
    const digest = createHash("sha256").update(JSON.stringify({ kind: "ask", question: sanitized.question, spec })).digest("hex");
    this.db.transaction(() => {
      const isReview = this.tasks.isEscalationReceipt(receipt);
      const message = this.acceptableReceipt(receipt, digest, isReview);
      if (!message) return;
      const expectedUser = message.user ?? fallbackUser;
      const open = this.db.query<Pick<ChoicePrompt, "deliveryId" | "sourceReceipt">, [string, string, string | null, string]>(
        `SELECT deliveryId, sourceReceipt FROM slack_choice_prompts WHERE targetKind = 'attached'
          AND targetId = ? AND channel = ? AND threadTs IS ? AND expectedUser = ? AND status IN ('queued','pending','held')`)
        .all(this.session, message.channel, message.threadTs, expectedUser);
      for (const prompt of open) {
        if (prompt.sourceReceipt && prompt.sourceReceipt !== receipt && this.tasks.isEscalationReceipt(prompt.sourceReceipt)) {
          throw new SetupError("이 대화에는 검수 작업의 답변을 기다리는 질문이 있습니다.");
        }
        cancelChoicePrompt(this.db, prompt.deliveryId);
        retireSupersededQuestion(this.db, prompt.deliveryId);
      }
      const deliveryId = "attached-ask:" + receipt;
      this.deliveries.queueDelivery(deliveryId, this.session, message.channel, message.threadTs, sanitized.renderedText);
      registerChoicePrompt(this.db, { deliveryId, targetKind: "attached", targetId: this.session,
        channel: message.channel, threadTs: message.threadTs, expectedUser, sourceReceipt: isReview ? receipt : null }, sanitized);
      if (!isReview) this.progress?.transition("attached:" + receipt, { phase: "completed" });
      this.hooks?.record({ taskId: this.tasks.deliveryReceipt(receipt), attempt: 1, project: null, status: "held",
        text: sanitized.question, ...(isReview && { transition: "review-question" }) });
    }).immediate();
  }

  private acceptableReceipt(receipt: string, digest: string, keepReviewContext = false) {
    const message = this.db.query<{ channel: string; threadTs: string | null; user: string | null; answerHash: string | null },
      [string, string]>(`SELECT channel, threadTs, user, answerHash FROM attached_inbox
      WHERE session = ? AND receipt = ? AND offered = 1 AND delegatedTask IS NULL`).get(this.session, receipt);
    if (!message) throw new SetupError("이 세션에 해당하는 Slack 요청이 없습니다.");
    if (message.answerHash === digest) return;
    if (message.answerHash !== null) throw new SetupError("이 요청의 답변은 이미 접수됐습니다.");
    this.db.query("UPDATE attached_inbox SET answerHash = ?, text = CASE WHEN ? THEN text END WHERE receipt = ?")
      .run(digest, Number(keepReviewContext), receipt);
    return message;
  }

  reply(receipt: string, value: string): void {
    const answer = redactCredentials(value.trim());
    if (!answer || answer.length > 40_000) throw new SetupError("답변은 1~40,000자로 입력하세요.");
    const digest = createHash("sha256").update(answer).digest("hex");
    this.db.transaction(() => {
      const message = this.acceptableReceipt(receipt, digest);
      if (!message) return;
      const targetReceipt = this.tasks.deliveryReceipt(receipt);
      const destination = targetReceipt === receipt ? message : this.db.query<{ channel: string; threadTs: string | null }, [string, string]>(
        "SELECT channel, threadTs FROM attached_inbox WHERE session = ? AND receipt = ?").get(this.session, targetReceipt);
      if (!destination) throw new SetupError("검수 작업의 원래 Slack 대화를 찾을 수 없습니다.");
      this.deliveries.queueDelivery("attached:" + targetReceipt, this.session, destination.channel, destination.threadTs, answer);
      this.progress?.transition("attached:" + targetReceipt, { phase: "completed" });
      this.hooks?.record({ taskId: targetReceipt, attempt: 1, project: null, status: "done", text: answer });
    })();
  }
}
