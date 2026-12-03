import type { HerdrRunner, SessionRef } from "../herdr/runners";
import type { JobQueue } from "./job-queue";
import type { TurnRequest } from "./turn-contract";

type Steering = Partial<Pick<HerdrRunner, "steer" | "inspectSteer">>;
export type TurnCorrections = Pick<JobQueue["corrections"], "awaiting" | "claim" | "settle">;

export function trackCorrections(store: TurnCorrections, runtime: Steering, request: TurnRequest) {
  const turn = { jobId: request.jobId, attempt: request.attempt, sessionId: request.session.id };
  let nextInspection = 0;
  return async (session: SessionRef, nonce: string, signal: AbortSignal, finished: boolean) => {
    if (!finished && Date.now() < nextInspection) return;
    const queued = store.awaiting(turn);
    if (finished && !queued) return;
    const correction = queued ? undefined : store.claim(turn);
    const id = queued?.id ?? correction?.id;
    if (id === undefined) return;

    let outcome: Awaited<ReturnType<HerdrRunner["steer"]>>;
    try {
      const timeout = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
      if (queued) {
        outcome = await runtime.inspectSteer?.(session, nonce, queued.id, timeout) ?? "uncertain";
      } else if (correction && runtime.steer) {
        outcome = await runtime.steer(session, nonce, correction, timeout);
      } else {
        outcome = "unsupported";
      }
    } catch {
      signal.throwIfAborted();
      outcome = "uncertain";
    }
    if (finished && outcome === "pending") outcome = "uncertain";
    store.settle(id, outcome);
    if (outcome === "pending") nextInspection = Date.now() + 1_000;
    return !queued || outcome !== "pending";
  };
}
