import type { Config, Runner } from "../config";
import type { Job, JobQueue } from "./job-queue";
import { SessionRouting, nonOwnerReply, role, type Target } from "./session-routing";
import { AmbiguousWorkspaceError, claudeSessionUnreported, DeliveryAmbiguousError, RunnerError, type SessionRef } from "../herdr/runners";
import { DispatchHold, turnResultSchema, type RunTurn } from "./turn-contract";
import { TaskRunner } from "./task-runner";
import { removeFinishedTurns, SessionLostError, TurnError, TurnLimitError } from "./turn-files";

// HerdrRunner.call failures: keep only the fixed subcommand words and the herdr error token or exit code.
const herdrFailure = /^herdr ([a-z][a-z-]{0,31} [a-z][a-z-]{0,31}) failed \(([a-z][a-z0-9_]{0,62}|-?\d{1,5})\)\. /u;
const herdrHold = "Check that the Ein herdr server is running and its pane is available.";

function holdReason(error: unknown, runner: Runner): string {
  if (error instanceof DeliveryAmbiguousError) return error.message;
  if (error instanceof SessionLostError || error instanceof TurnLimitError) return error.message;
  if (error instanceof DispatchHold || error instanceof AmbiguousWorkspaceError) return error.message;
  if (error instanceof RunnerError) {
    if (error.message === "The original pane and live native session are required for resend.")
      return "원래 pane과 실행 중인 세션을 확인할 수 없습니다.";
    if (error.message === "OMO bridge could not verify the session.")
      return "예약한 pane의 OMO 브리지에서 세션을 확인할 수 없습니다.";
    if (error.message === "OMO bridge rejected the prompt before admission.")
      return "OMO 브리지가 세션 일치 여부나 준비 상태를 확인하지 못해 입력을 거부했습니다.";
    if (error.message === "Cannot verify the foreground agent; no input sent.")
      return "pane 전경에서 예약한 에이전트를 확인할 수 없어 입력하지 않았습니다.";
    if (error.message === claudeSessionUnreported)
      return "Claude 세션 ID를 확인할 수 없어 입력하지 않았습니다. herdr integration install claude로 herdr Claude 연동을 설치한 뒤 다시 시도하세요.";
    for (const executable of [runner, "herdr"]) {
      if (error.message === `Missing executable on PATH: ${executable}.`) {
        return `Missing executable on PATH: ${executable}. Install it before resuming this session.`;
      }
    }
    if (error.message.startsWith("herdr ")) {
      const failed = herdrFailure.exec(error.message);
      return failed ? `herdr ${failed[1]} failed (${failed[2]}). ${herdrHold}` : herdrHold;
    }
    if (/identity|native session|missing.*pane|ambiguous pane|moved/iu.test(error.message)) {
      return `Verify the saved ${runner} session identity and herdr pane before resuming.`;
    }
    return `Check the ${runner} session's readiness in its reserved pane.`;
  }
  if (error instanceof TurnError) {
    if (error.message.includes("timed out")) return "Turn result timed out. Check whether the original prompt completed.";
    if (error.message.includes("reservation")) return "Check the saved turn reservation before resuming.";
    return "Check the result file's format, job, attempt, and permitted decision.";
  }
  return "Agent turn requires review.";
}

// A RunnerError outside a resend means the runner accepted no input; keep in sync with holdReason.
const runnerHolds = [/^Missing executable on PATH: /u, /^(?:herdr [a-z-]+ [a-z-]+ failed \([a-z0-9_-]+\)\. )?Check that the Ein herdr server is running/u,
  /^Verify the saved \S+ session identity/u, /^Check the \S+ session's readiness/u,
  /^예약한 pane의 OMO 브리지에서 세션을/u, /^OMO 브리지가 .+ 입력을 거부했습니다\.$/u, /입력하지 않았습니다\.$/u,
  /^Claude 세션 ID를 확인할 수 없어 입력하지 않았습니다\. /u];

/** True when a held job never reached its agent, so a new attempt cannot repeat delivered work. */
export function heldBeforeInput(job: Pick<Job, "stage" | "reason">): boolean {
  const { reason } = job;
  return !job.stage.startsWith("running/") || (reason !== null && runnerHolds.some(hold => hold.test(reason)));
}

type DispatchOptions = {
  readonly queue: JobQueue;
  readonly config: Config;
  readonly runner: Runner;
  readonly neutralDirectory: string;
  readonly runTurn: RunTurn;
  /** The private turn root given to `runTurn`; finished attempts' files there are removed. */
  readonly turnDir?: string;
  readonly onChange?: () => void;
  readonly onIssue?: (message: string) => void;
  readonly onFatal?: (error: Error) => void;
};

export class Dispatcher {
  private readonly routing: SessionRouting;
  private readonly verifier: TaskRunner;
  private readonly lifetime = new AbortController();
  private readonly running = new Map<number, { readonly main: boolean; readonly task: Promise<void> }>();
  private scanTask: Promise<void> | undefined;
  private failure: Error | undefined;

  constructor(private readonly options: DispatchOptions) {
    this.routing = new SessionRouting(options.queue, options.config, options.runner, options.neutralDirectory);
    this.verifier = new TaskRunner(options.queue.verification, options.config, () => this.changed(),
      this.lifetime.signal, { runner: options.runner });
  }

  wake(): void {
    if (this.lifetime.signal.aborted || this.scanTask) return;
    this.scanTask = Promise.resolve().then(() => {
      this.scanTask = undefined;
      if (!this.lifetime.signal.aborted) this.scan();
    }).catch(error => this.fail(error));
  }

  async idle(): Promise<void> {
    this.wake();
    while (this.scanTask || this.running.size) {
      await Promise.race([
        ...(this.scanTask ? [this.scanTask] : []),
        ...Array.from(this.running.values(), lane => lane.task),
      ]);
    }
    if (this.failure) throw this.failure;
  }

  async stop(): Promise<void> {
    this.lifetime.abort();
    await Promise.all([this.scanTask, ...Array.from(this.running.values(), lane => lane.task)]);
  }

  private fail(error: unknown): void {
    if (this.failure) return;
    // Never expose SQLite paths, prompt text or provider output through status logs.
    this.failure = new Error("Could not persist or schedule orchestration work.", { cause: error });
    this.lifetime.abort();
    this.options.onFatal?.(this.failure);
  }

  /** Remove private files of turns that can no longer run. Never interrupts dispatching. */
  cleanTurns(): void {
    const { turnDir, queue } = this.options;
    if (!turnDir) return;
    try {
      if (removeFinishedTurns(turnDir, (id, attempt) => queue.turnLifetime(id, attempt))) {
        this.options.onIssue?.("예약 파일이나 결과 폴더를 확인할 수 없는 턴 파일은 정리하지 않았습니다. 턴 폴더의 권한과 심볼릭 링크를 확인하세요.");
      }
    } catch {
      // lint-ratchet: fail-open -- leftover turn files are retried after the next committed turn or restart
      this.options.onIssue?.("완료된 턴 파일을 정리하지 못했습니다. 다음 턴이 끝나거나 다시 시작할 때 재시도합니다.");
    }
  }

  private changed(): void {
    this.options.onChange?.();
    this.wake();
  }

  private hold(job: Job, reason: string, options: { readonly lost?: boolean; readonly detail?: string } = {}): void {
    this.options.queue.hold(job.id, job.attempt, options.lost ? { lost: reason } : reason);
    this.options.onIssue?.(`Job ${job.id} is held. ${reason}${options.detail ? `: ${options.detail}` : ""}`);
    this.changed();
  }

  private scan(): void {
    const queue = this.options.queue;
    queue.catchUpOwnedChoices();
    // On restart a previously submitted main turn owns its session ahead of newly eligible requests.
    const jobs = queue.ready().sort((a, b) =>
      Number(b.stage.startsWith("running/")) - Number(a.stage.startsWith("running/")) || a.id - b.id);
    for (const job of jobs) {
      if (this.lifetime.signal.aborted || this.running.has(job.id)) continue;
      if (job.user !== this.options.config.ownerUser) {
        queue.answer(job.id, job.attempt, nonOwnerReply);
        this.changed();
        continue;
      }
      try {
        if (job.stage === "verification") {
          if (this.hasCapacity(false)) {
            const task = queue.verification.claim(job);
            if (task) this.start(job, false, () => this.verifier.run(task));
          }
          continue;
        }
        const target = this.routing.target(job);
        if (target.stage === "verification-plan" && !this.options.config.taskVerification?.enabled) {
          queue.advance(job.id, job.attempt, { stage: "verification-review", sessionId: null,
            context: "Task Verification was disabled before project work was delegated." });
          this.changed();
          continue;
        }
        const main = role(target.stage) === "main";
        if (!this.hasCapacity(main)) continue;
        const session = this.routing.reserve(job, target);
        if (queue.hasAmbiguousDelivery(session.id)) continue;
        let active = job;
        if (!job.stage.startsWith("running/")) {
          const claimed = queue.advance(job.id, job.attempt, {
            stage: `running/${target.stage}`, project: target.project, sessionId: session.id,
          });
          if (!claimed) continue;
          active = claimed;
          this.options.onChange?.();
        } else if (job.sessionId !== session.id) {
          throw new DispatchHold("The interrupted turn has a different session reservation.");
        }
        const bound = active.reason === `resend:${active.attempt}` ? { ...session, requireLiveSession: true as const } : session;
        this.start(active, main, () => this.execute(active, target, bound));
      } catch (error) {
        if (!(error instanceof DispatchHold)) throw error;
        this.hold(job, error.message);
      }
    }
  }

  private hasCapacity(main: boolean): boolean {
    const used = Array.from(this.running.values()).filter(lane => lane.main === main).length;
    return used < (main ? 1 : 3);
  }

  private start(job: Job, main: boolean, execute: () => Promise<void>): void {
    const task = Promise.resolve()
      .then(execute)
      .catch(error => this.fail(error))
      .finally(() => {
        this.running.delete(job.id);
        this.wake();
      });
    this.running.set(job.id, { main, task });
  }

  private async execute(job: Job, target: Target, session: SessionRef): Promise<void> {
    const { queue, runTurn } = this.options;
    const signal = this.lifetime.signal;
    if (signal.aborted) return;
    const request = this.routing.request(job, target, session);
    let threadDelivered = true;
    let raw: unknown;
    try {
      raw = await runTurn(request, signal, ref => {
        if (signal.aborted) return;
        if (ref.id !== session.id || ref.runner !== session.runner || ref.cwd !== session.cwd) {
          throw new DispatchHold("Runner returned an inconsistent session identity.");
        }
        try {
          queue.updateSession(ref);
        } catch (error) {
          this.fail(error);
          throw error;
        }
      }, () => { threadDelivered = false; });
    } catch (error) {
      if (!signal.aborted) {
        const reason = holdReason(error, session.runner);
        if (session.requireLiveSession && error instanceof RunnerError) this.hold(job, "DELIVERY-AMBIGUOUS", { detail: reason });
        else this.hold(job, reason, { lost: error instanceof SessionLostError });
      }
      return;
    }
    if (signal.aborted) return;
    const current = queue.get(job.id);
    if (current?.status !== "active" || current.attempt !== job.attempt || current.sessionId !== session.id) return;
    const result = turnResultSchema.safeParse(raw);
    if (!result.success) {
      this.hold(job, "Agent returned an invalid decision.");
      return;
    }
    try {
      const apply = () => this.routing.apply(job, target, request, result.data);
      if (request.threadWindow && threadDelivered) {
        queue.withThreadCursor(job.conversation, session.id, request.threadWindow.before, apply);
      } else {
        apply();
      }
      this.cleanTurns();
      this.changed();
    } catch (error) {
      if (!(error instanceof DispatchHold)) throw error;
      this.hold(job, error.message);
    }
  }
}
