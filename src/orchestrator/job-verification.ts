import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import type { MainSession, Runner } from "../config";
import type { ProgressStore } from "../slack/progress-store";
import { StateError } from "../state-file";
import type { JobQueue } from "./job-queue";
import { jobClarifications } from "./job-questions";
import type { Job } from "./job-schema";
import type { TaskSpec } from "./task-spec";
import { VerificationLedger, type VerificationTask } from "./verification-ledger";

type Assignment = {
  readonly spec: Omit<TaskSpec, "maxMinutes" | "maxTokens"> & { project: string };
  readonly cwd: string;
  readonly worker: Runner;
  readonly main: MainSession;
  readonly bindProject: boolean;
};

const jobReceiptPrefix = "job:";

export class JobVerification extends VerificationLedger {
  constructor(db: Database, private readonly queue: JobQueue, progress: () => ProgressStore | undefined) {
    super(db, "orchestrate", (receipt, change) => {
      progress()?.transition(receipt, change);
      // Every other job transition is reported by the queue itself.
      if (change.phase === "verifying") queue.reportVerifying(receipt.slice(jobReceiptPrefix.length), change.attempt ?? 1);
    });
  }

  delegate(job: Job, { spec, cwd, worker, main, bindProject }: Assignment) {
    this.db.transaction(() => {
      const next = this.queue.advance(job.id, job.attempt, {
        stage: "verification", project: spec.project, sessionId: null,
      });
      if (!next) return;
      if (bindProject) this.queue.bindProject(job.conversation, spec.project);
      this.insert({ id: randomUUID(), receipt: jobReceiptPrefix + job.key, spec: JSON.stringify(spec), cwd, runner: worker }, main);
    })();
  }

  claim(job: Job): VerificationTask | undefined {
    return this.db.transaction(() => {
      const current = this.queue.get(job.id);
      if (current?.attempt !== job.attempt || current.status !== "active" || current.stage !== "verification") return;
      const clarifications = jobClarifications(current);
      const corrections = this.queue.corrections.prior(current.id, current.attempt);
      const request = clarifications.length || corrections.length || current.context
        ? JSON.stringify({ text: current.text, clarifications, corrections, context: current.context })
        : current.text;
      return this.claimReceipt(jobReceiptPrefix + current.key, request);
    })();
  }

  private activeJob(receipt: string): Pick<Job, "id" | "attempt"> {
    const job = this.db.query<Pick<Job, "id" | "attempt">, [string]>(
      "SELECT id, attempt FROM jobs WHERE key = ? AND status = 'active' AND stage = 'verification'",
    ).get(receipt.slice(jobReceiptPrefix.length));
    if (!job) throw new StateError("검수할 오케스트레이션 작업을 찾을 수 없습니다.");
    return job;
  }

  /** Releases groups of an earlier boot before deferring the rest; see `VerificationLedger.recover`. */
  override recover(enabled: boolean) {
    this.recoverProcessGroups();
    return super.recover(enabled);
  }

  protected deliver(task: VerificationTask, answer: string) {
    const job = this.activeJob(task.receipt);
    this.queue.answer(job.id, job.attempt, answer);
  }

  protected requestReview(original: string, _escalation: string, _id: string, context: string) {
    const job = this.activeJob(original);
    this.queue.advance(job.id, job.attempt, { stage: "verification-review", sessionId: null, context });
  }
}
