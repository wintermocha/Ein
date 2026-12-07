import { SetupError, type Config, type MainSession } from "../config";
import { TaskBudget } from "./task-budget";
import { TaskRunner } from "./task-runner";
import type { VerificationStore, VerificationTask } from "./verification-store";
import { groupHasExited } from "./worker-process";
import { WorkerCleanupError, type WorkerObserver, type WorkerProcess } from "./worker-task";

type LiveTask = {
  readonly id: string;
  readonly abort: AbortController;
  readonly meter: TaskBudget;
  worker: WorkerProcess | undefined;
  done: Promise<void>;
  gate: ReturnType<typeof Promise.withResolvers<void>> | undefined;
};

export class TaskScheduler {
  private readonly live = new Map<string, LiveTask>();
  private slot: LiveTask | undefined;
  private operations = Promise.resolve();

  constructor(private store: VerificationStore, private config: Config, private main: MainSession,
    private signal: AbortSignal, private wake: () => void, private failed: (error: unknown) => void) {}

  // A command may await process-group confirmation. The next command and queue claim must wait for it.
  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operations.then(operation);
    this.operations = result.then(() => {}, () => {});
    return result;
  }

  dispatch() {
    return this.serialize(async () => {
      if (this.slot || this.signal.aborted) return;
      for (const task of this.live.values()) {
        if (this.store.controlPhase(task.id) === "resume_pending") {
          await this.resume(task, true);
          return;
        }
      }
      const task = this.store.claim();
      if (task) this.start(task);
    });
  }

  private start(task: VerificationTask) {
    const abort = new AbortController();
    const signal = AbortSignal.any([this.signal, abort.signal]);
    const meter = new TaskBudget(this.config.taskVerification, task.spec, this.store.totals(task.id), sample => {
      this.store.recordMeter(task.id, sample);
      if (sample.limit) abort.abort();
      if (sample.warning !== undefined || sample.limit) this.wake();
    });
    const live: LiveTask = { id: task.id, abort, meter, worker: undefined, gate: undefined, done: Promise.resolve() };
    this.slot = live;
    this.live.set(task.id, live);
    const observer: WorkerObserver = {
      process: worker => {
        this.store.setProcessGroup(task.id, worker?.groupId ?? null);
        live.worker = worker;
      },
      progress: () => meter.progress(),
      usage: tokens => meter.check(tokens),
    };
    const release = () => live.gate?.resolve();
    signal.addEventListener("abort", release, { once: true });
    const checkpoint = async () => {
      if (live.gate && !signal.aborted) await live.gate.promise;
      meter.check();
    };
    const runner = new TaskRunner(this.store, this.config, this.wake, signal, this.main, {
      ...observer, checkpoint,
      // In the runner this is checked only after runWorker settles, never while
      // stopping. The observer drops the handle only after group exit is verified.
      workerEndedWhilePaused: () => live.gate !== undefined && live.worker === undefined,
    });
    meter.start();
    const interval = setInterval(() => {
      try { meter.check(); } catch (error) { this.failed(error); }
    }, 1000);
    live.done = (signal.aborted ? Promise.resolve() : runner.run(task)).finally(() => {
      clearInterval(interval);
      signal.removeEventListener("abort", release);
      live.gate = undefined;
      meter.pause();
      if (this.slot === live) this.slot = undefined;
      this.live.delete(task.id);
      this.wake();
    });
    void live.done.catch(error => {
      if (error instanceof WorkerCleanupError) {
        this.store.cancellationUnverified(task.id);
        this.wake();
      } else {
        this.failed(error);
      }
    });
  }

  private async resume(task: LiveTask, deferred: boolean) {
    const worker = task.worker;
    if (!worker || !await worker.resume() || task.worker !== worker || this.signal.aborted) {
      this.store.resumeUnverified(task.id, deferred);
      this.wake();
      return "재개 미검증: 같은 워커의 실행 상태를 확인할 수 없습니다.";
    }
    if (!this.store.claimResumed(task.id)) throw new SetupError("재개 대기 상태가 변경됐습니다.");
    this.slot = task;
    task.meter.start();
    task.gate?.resolve();
    task.gate = undefined;
    this.wake();
    return "작업이 재개됐습니다.";
  }

  control(id: string, action: "cancel" | "pause" | "resume" | "confirm"): Promise<string> {
    return this.serialize(async () => {
      this.signal.throwIfAborted();
      const phase = this.store.controlPhase(id);
      const task = this.live.get(id);
      switch (action) {
        case "cancel":
          if (phase === "cancelled") return "이미 취소된 작업입니다.";
          if (!task) {
            const pgid = this.store.processGroup(id);
            const uncertain = phase === "cancel_unverified" || phase === "pause_unverified";
            const verified = pgid === null ? !uncertain : await groupHasExited(pgid);
            if (!verified) {
              this.store.cancellationUnverified(id);
              return "취소 미검증: 기존 프로세스 그룹의 종료를 확인할 수 없습니다.";
            }
          } else {
            if (!this.store.beginCancel(id)) return "이 상태에서는 취소할 수 없습니다.";
            task.abort.abort();
            try { await task.done; }
            catch (error) {
              if (error instanceof WorkerCleanupError) return "취소 미검증: 하위 프로세스 그룹의 종료를 확인할 수 없습니다.";
              throw error;
            }
          }
          if (!this.store.cancelTask(id)) return "이 상태에서는 취소할 수 없습니다.";
          this.wake();
          return "작업이 취소됐습니다.";
        case "confirm":
          if (phase !== "awaiting_approval") return "이관 승인 대기 중인 작업이 아닙니다.";
          if (task) await task.done;
          if (!this.store.confirmEscalation(id)) return "이관 대기 상태가 변경됐습니다.";
          this.wake();
          return "메인 세션으로 이관했습니다.";
        case "pause": {
          if (phase === "paused") return "이미 일시정지된 작업입니다.";
          if (phase === "pending" && this.store.setPaused(id, "pending")) {
            this.wake();
            return "대기 작업을 일시정지했습니다.";
          }
          if (phase !== "running") return "이 상태에서는 일시정지할 수 없습니다.";
          const worker = task?.worker;
          if (!task || !worker || !await worker.pause() || task.worker !== worker || this.signal.aborted) {
            return "일시정지 미검증: 하위 프로세스 그룹의 정지를 확인할 수 없습니다.";
          }
          task.meter.pause();
          if (!this.store.setPaused(id, "running")) return "작업 상태가 변경됐습니다.";
          task.gate = Promise.withResolvers<void>();
          this.slot = undefined;
          this.wake();
          return "작업이 일시정지됐습니다.";
        }
        case "resume":
          if (phase === "resume_pending") return "이미 재개 대기 중입니다.";
          if (phase !== "paused") return "일시정지된 작업만 재개할 수 있습니다.";
          if (this.store.resumeQueued(id)) {
            this.wake();
            return "작업을 실행 대기열로 되돌렸습니다.";
          }
          if (!task?.worker) return "재개 미검증: 원래 워커의 실행 상태를 확인할 수 없습니다.";
          if (!this.store.setResumePending(id)) return "작업 상태가 변경됐습니다.";
          if (!this.slot) return this.resume(task, false);
          this.wake();
          return "현재 작업이 끝나면 재개합니다.";
      }
    });
  }

  async stopped() {
    await this.operations;
    await Promise.all([...this.live.values()].map(task => task.done));
  }
}
