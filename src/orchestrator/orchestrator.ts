import { join } from "node:path";
import { z } from "zod";
import { createRunTurn } from "./agent-turn";
import type { Config, Runner } from "../config";
import { Dispatcher } from "./dispatch";
import type { JobQueue } from "./job-queue";
import type { ScheduleTarget } from "./schedule-store";
import { ensurePrivateDirectory } from "../private-directory";
import { HerdrRunner } from "../herdr/runners";
import type { ChoiceStore } from "../slack/choice-store";
import { startChoiceWorker } from "../slack/choice-worker";
import { startProgress, type ProgressHandle } from "../slack/progress";
import type { ProgressStore } from "../slack/progress-store";
import { runSender } from "../slack/sender";
import { fetchThreadHistory } from "../slack/thread-history";

type ServiceOptions = {
  readonly config: Config;
  readonly runner: Runner;
  readonly queue: JobQueue;
  readonly progress?: ProgressStore | undefined;
  readonly choices?: ChoiceStore | undefined;
  readonly botToken: string;
  readonly signal: AbortSignal;
  readonly onFatal: () => void;
};

type ScheduleTimerOptions = {
  readonly queue: Pick<JobQueue, "schedules">;
  readonly target: ScheduleTarget;
  readonly signal: AbortSignal;
  readonly onFired: () => void;
  readonly onFatal: () => void;
  readonly now?: () => number;
  readonly intervalMs?: number;
};

/** Fires due schedules on the receiver's own clock, so a Slack delivery backlog never delays an occurrence. */
export function startScheduleTimer(options: ScheduleTimerOptions): void {
  const { queue, target, signal, onFired, onFatal, now = Date.now, intervalMs = 1_000 } = options;
  if (signal.aborted) return;
  const timer = setInterval(() => {
    let fired: number;
    try {
      fired = queue.schedules.fireDue(now(), target).length;
    } catch (error) {
      // lint-ratchet: fail-open -- a CLI holding the state lock delays due schedules to the next tick instead of stopping the receiver
      if (error instanceof Error && "code" in error && error.code === "SQLITE_BUSY") return;
      clearInterval(timer);
      if (!signal.aborted) onFatal();
      return;
    }
    if (fired > 0) onFired();
  }, intervalMs);
  signal.addEventListener("abort", () => clearInterval(timer), { once: true });
}

export type Orchestration = {
  readonly start: () => void;
  readonly wake: () => void;
  readonly stop: () => Promise<void>;
};

/** Prepare local storage now. Work starts after the first authenticated Socket Mode hello. */
export function prepareOrchestration(options: ServiceOptions): Orchestration {
  const { config, runner, queue, onFatal } = options;
  const base = ensurePrivateDirectory(config.stateFile + ".orchestration");
  // A database recreated at the same path must not consume an older installation's results.
  const installationId = z.uuid().parse(queue.installationId);
  const root = ensurePrivateDirectory(join(base, installationId));
  const neutralDirectory = ensurePrivateDirectory(join(root, "workspaces"));
  const stateDir = ensurePrivateDirectory(join(root, "sessions"));
  const turnDir = ensurePrivateDirectory(join(root, "turns"));
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, options.signal]);
  const onIssue = (reason: string) => console.error(`Ein: ${reason}`);
  let sender: Promise<void> | undefined;
  let progress: ProgressHandle | undefined;
  let choiceWorker: ReturnType<typeof startChoiceWorker> | undefined;
  queue.catchUpOwnedChoices();
  const dispatcher = new Dispatcher({
    config, queue, runner, neutralDirectory, turnDir, onFatal, onIssue,
    onChange: () => progress?.wake(),
    runTurn: createRunTurn(new HerdrRunner({ stateDir, installationId, workspaceLabel: config.herdrWorkspace, models: config.models }), turnDir, {
      onIssue,
      corrections: queue.corrections,
      onCorrectionChange: () => progress?.wake(),
      readThread: (window, signal) => fetchThreadHistory({
        ...window, botToken: options.botToken, botUser: config.botUser, blockedUsers: config.blockedUsers, signal,
      }),
    }),
  });
  function wake() {
    if (sender && !signal.aborted) dispatcher.wake();
    progress?.wake();
    choiceWorker?.wake();
  }
  return {
    start() {
      if (sender || signal.aborted) return;
      queue.corrections.recover();
      for (const task of queue.verification.recover(Boolean(config.taskVerification?.enabled))) {
        void queue.verification.handOverInterrupted(task, signal).then(confirmed => {
          if (confirmed) wake();
          else onIssue(`작업 ${task.id}의 이전 워커 프로세스 그룹 종료를 확인하지 못해 메인 세션 이관을 보류합니다. 그룹이 종료된 뒤 수신기를 다시 시작하세요.`);
        }, () => { if (!signal.aborted) onFatal(); });
      }
      dispatcher.cleanTurns();
      if (options.choices) {
        choiceWorker = startChoiceWorker({
          store: options.choices, botToken: options.botToken, signal, onIssue, onFatal, onChange: wake,
        });
      }
      let observed = queue.dataVersion();
      sender = runSender({
        queue, signal, botUser: config.botUser, botToken: options.botToken, onIssue, onSettled: wake,
        onIdle: () => {
          const current = queue.dataVersion();
          if (current !== observed) wake();
          observed = current;
        },
      }).catch(() => { if (!signal.aborted) onFatal(); });
      startScheduleTimer({ queue, target: config, signal, onFired: wake, onFatal });
      if (options.progress) {
        progress = startProgress({
          store: options.progress,
          scope: "orchestrate",
          botUser: config.botUser,
          botToken: options.botToken,
          signal,
          onIssue,
        });
      }
      wake();
    },
    wake,
    async stop() {
      controller.abort();
      await Promise.all([dispatcher.stop().catch(onFatal), sender, progress?.stop(), choiceWorker?.stop()]);
    },
  };
}
