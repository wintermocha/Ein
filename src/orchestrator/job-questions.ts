import type { Database } from "bun:sqlite";
import { projectId } from "../config";
import { cancelChoicePrompt } from "../slack/choice-store";
import type { ProgressStore } from "../slack/progress-store";
import { compareSlackTs } from "../slack/thread-history";
import type { Job, JobInput } from "./job-schema";

type ConfirmedQuestion = Job & { question: string; questionTs: string; questionDelivery: string };
type Response = Pick<Job, "id" | "key" | "text" | "ts">;
type Clarification = { question: string; answer: string; ts?: string; selectedProject?: string };
const confirmedQuestion = `SELECT jobs.*, d.slackTs AS questionTs FROM jobs
  JOIN slack_deliveries d ON d.id = jobs.questionDelivery
  WHERE jobs.status = 'waiting' AND d.status = 'sent'`;

export function jobClarifications(job: Job): Clarification[] {
  return job.clarification ? JSON.parse(job.clarification) as Clarification[] : [];
}

function projectSelector(text: string): string | undefined {
  const selector = text.trim();
  if (!selector.startsWith("project:")) return;
  return projectId.safeParse(selector.slice("project:".length)).data;
}

export function confirmedProject(answers: readonly Clarification[]): string | undefined {
  for (const entry of answers.toReversed()) {
    const project = entry.selectedProject ?? projectSelector(entry.answer);
    if (project) return project;
  }
}

export function threadCutoff(job: Job, answers = jobClarifications(job)): string {
  let cutoff = job.ts;
  for (const { ts } of answers) {
    if (ts && compareSlackTs(ts, cutoff) > 0) cutoff = ts;
  }
  return cutoff;
}

/** All callers already hold the transaction that accepts or replays the input. */
export class JobQuestions {
  constructor(private readonly db: Database, private readonly progress: () => ProgressStore | undefined) {}

  receive(input: JobInput, id: number): boolean {
    const { channel, conversation, source, threadTs, user } = input;
    const direct = this.db.query<ConfirmedQuestion, [string, string]>(
      `${confirmedQuestion} AND jobs.conversation = ? AND jobs.user = ?`,
    ).get(conversation, user);
    const waiting = direct ?? (source === "dm-thread" && threadTs !== null
      ? this.db.query<ConfirmedQuestion, [string, string, string]>(`${confirmedQuestion}
          AND jobs.channel = ? AND jobs.user = ? AND jobs.threadTs IS NULL AND d.slackTs = ?`).get(channel, user, threadTs)
      : null);
    if (!waiting || compareSlackTs(input.ts, waiting.questionTs) <= 0) return false;
    // A reply saved before POST settlement takes precedence during owner catch-up.
    if (this.db.query(`SELECT 1 FROM slack_choice_prompts WHERE deliveryId = ?
      AND status = 'pending' AND needsCatchup = 1`).get(waiting.questionDelivery)) return false;
    return this.catchUpText(waiting) === id;
  }

  answerChoice(deliveryId: string, answer: Pick<Response, "text" | "ts">, singleOption?: string): boolean {
    const waiting = this.db.query<ConfirmedQuestion, [string]>(`${confirmedQuestion} AND d.id = ?`).get(deliveryId);
    if (!waiting) return false;
    this.resume(waiting, answer, singleOption && projectSelector(singleOption));
    return true;
  }

  catchUp(deliveryId: string): void {
    const waiting = this.db.query<ConfirmedQuestion, [string]>(`${confirmedQuestion} AND d.id = ?`).get(deliveryId);
    if (waiting) this.catchUpText(waiting);
  }

  catchUpPlain(deliveryId?: string): void {
    const plain = `${confirmedQuestion}
      AND NOT EXISTS (SELECT 1 FROM slack_choice_prompts p WHERE p.deliveryId = d.id)`;
    if (deliveryId !== undefined) {
      const job = this.db.query<ConfirmedQuestion, [string]>(plain + " AND d.id = ?").get(deliveryId);
      if (job) this.catchUpText(job);
    } else {
      for (const job of this.db.query<ConfirmedQuestion, []>(plain).all()) this.catchUpText(job);
    }
  }

  private catchUpText(waiting: ConfirmedQuestion): number | undefined {
    // Scheduled turns share the owner's DM and user ID, but only inbound messages can answer.
    const candidates = this.db.query<Response, [string, string, string | null, string, string]>(`
      SELECT id, key, ts, text FROM jobs WHERE user = ? AND status = 'queued'
        AND source IN ('dm', 'dm-thread', 'mention', 'thread-mention', 'own-thread')
        AND (conversation = ? OR (? IS NULL AND source = 'dm-thread' AND channel = ? AND threadTs = ?))
      ORDER BY id`).all(waiting.user, waiting.conversation, waiting.threadTs, waiting.channel, waiting.questionTs);
    const first = candidates.filter(row => compareSlackTs(row.ts, waiting.questionTs) > 0)
      .sort((a, b) => compareSlackTs(a.ts, b.ts))[0];
    if (first) this.consumeClarification(waiting, first);
    return first?.id;
  }

  private consumeClarification(job: ConfirmedQuestion, response: Response): void {
    this.resume(job, response);
    this.db.query("UPDATE jobs SET status = 'done' WHERE id = ?").run(response.id);
    cancelChoicePrompt(this.db, job.questionDelivery);
    this.progress()?.suppress("job:" + response.key);
  }

  private resume(job: ConfirmedQuestion, { text, ts }: Pick<Response, "text" | "ts">, selectedProject?: string): void {
    const history = jobClarifications(job);
    history.push({ question: job.question, answer: text, ts, ...(selectedProject && { selectedProject }) });
    const stage = job.stage.replace(/^running\//u, "");
    this.db.query(`UPDATE jobs SET status = 'active', attempt = attempt + 1, stage = ?, clarification = ?,
      question = NULL, questionDelivery = NULL WHERE id = ?`).run(stage, JSON.stringify(history), job.id);
    this.progress()?.transition("job:" + job.key, { phase: "running" });
  }
}
