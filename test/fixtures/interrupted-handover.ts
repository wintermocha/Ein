import { spyOn } from "bun:test";
import * as processes from "../../src/orchestrator/worker-process";
import type { VerificationLedger } from "../../src/orchestrator/verification-ledger";

/**
 * Replaces the exit wait so the in-flight probe observes the exit exactly when the receiver stops: the race a stop
 * must win. The saved PGID is never probed or signalled.
 */
export function exitObservedAtStop() {
  const probing = Promise.withResolvers<void>();
  const wait = spyOn(processes, "waitForGroupExit").mockImplementation((_pid, _ms, signal) => {
    probing.resolve();
    return new Promise(resolve => signal?.addEventListener("abort", () => resolve(true), { once: true }));
  });
  return { probing: probing.promise, [Symbol.dispose]() { wait.mockRestore(); } };
}

/** Records when the receiver's background supervision settles. */
export function supervisionOf(store: VerificationLedger) {
  const original = store.superviseInterrupted.bind(store);
  let settled = false;
  const supervise = spyOn(store, "superviseInterrupted").mockImplementation((...args) => original(...args).then(() => {
    settled = true;
  }));
  return { get settled() { return settled; }, [Symbol.dispose]() { supervise.mockRestore(); } };
}
