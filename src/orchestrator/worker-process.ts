import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { SetupError } from "../config";

export class WorkerCleanupError extends SetupError {
  constructor(cause?: unknown) {
    super("작업 프로세스 그룹의 종료를 확인하지 못했습니다.", { cause });
  }
}

export type WorkerProcess = { readonly groupId: number; pause(): Promise<boolean>; resume(): Promise<boolean> };
export type WorkerObserver = {
  process(control: WorkerProcess | undefined): void;
  cleanupPending?(groupId: number): void;
  progress(): void;
  usage(tokens: number | null): void;
};

const exec = promisify(execFile);

export function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try { process.kill(-pid, signal); return true; }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
    throw error;
  }
}

async function groupStates(pid: number) {
  const { stdout } = await exec("/bin/ps", ["-axo", "pgid=,stat="], { timeout: 1000, maxBuffer: 8 * 1024 * 1024 });
  const states: string[] = [];
  for (const line of stdout.split("\n")) {
    const [group, state] = line.trim().split(/\s+/u);
    if (Number(group) === pid && state) states.push(state);
  }
  return states;
}

export function workerControl(child: ChildProcess, groupId: number, onUncertain: () => void): WorkerProcess {
  const alive = () => child.exitCode === null && child.signalCode === null;
  async function setState(pid: number, pause: boolean) {
    if (!signalGroup(pid, pause ? "SIGSTOP" : "SIGCONT")) return false;
    const deadline = performance.now() + 1200;
    do {
      const states = (await groupStates(pid)).filter(state => !state.startsWith("Z"));
      if (!alive() || !states.length) return false;
      if (states.every(state => /^[Tt]/u.test(state) === pause)) return true;
      await delay(25);
    } while (performance.now() < deadline);
    return false;
  }
  async function transition(pause: boolean) {
    const pid = groupId;
    if (!alive()) return false;
    try {
      if (await setState(pid, pause)) return true;
    } catch { /* A signal or the independent process-state check failed. */ }
    if (!alive()) {
      // Descendants can outlive the leader after the group received SIGCONT.
      onUncertain();
      return false;
    }
    // An unverified resume may have left the group running. Stop the task if its
    // original state cannot be restored either.
    try {
      if (!await setState(pid, !pause)) onUncertain();
    } catch { onUncertain(); }
    return false;
  }
  return { groupId, pause: () => transition(true), resume: () => transition(false) };
}

/** Saved group IDs are used only for this read-only probe, never to control a new process. */
export async function groupHasExited(pid: number): Promise<boolean> {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    if (!signalGroup(pid, 0)) return true;
    const states = await groupStates(pid);
    if (states.length) return states.every(state => state.startsWith("Z"));
    // ps can race the exit. A second kernel probe distinguishes absence from a
    // process hidden by ps permissions.
    return !signalGroup(pid, 0);
  } catch { return false; }
}

/** Waits up to `ms` for the group to disappear; false means its exit is still unconfirmed. */
export async function waitForGroupExit(pid: number, ms: number, signal?: AbortSignal): Promise<boolean> {
  const deadline = performance.now() + ms;
  while (!await groupHasExited(pid)) {
    if (performance.now() >= deadline) return false;
    await delay(25, undefined, { signal });
  }
  return true;
}

export async function terminateWorkerGroup(pid: number) {
  let denied;
  try {
    if (!signalGroup(pid, "SIGKILL")) return;
  } catch (cause) {
    // Darwin can deny SIGKILL while reaping a process that has already exited.
    // Independently confirm that the group disappeared before reporting success.
    if (!(cause instanceof Error && "code" in cause && cause.code === "EPERM")) throw new WorkerCleanupError(cause);
    denied = cause;
  }
  if (!await waitForGroupExit(pid, 2000)) throw new WorkerCleanupError(denied);
}

// The receiver owns the write end of this pipe. Even a SIGKILL closes it.
// The separate guard stays runnable while the worker group is suspended.
export function guardWorker(pid: number) {
  const guard = spawn("/bin/sh", ["-c", 'IFS= read -r done || kill -KILL -"$1" 2>/dev/null', "ein-worker-guard", String(pid)], {
    env: {}, detached: true, stdio: ["pipe", "ignore", "ignore"],
  });
  guard.stdin.on("error", () => {});
  const ready = once(guard, "spawn");
  const closed = once(guard, "close");
  let closing = false;
  const lost = new Promise<never>((_, reject) => {
    void closed.then(() => {
      if (!closing) reject(new WorkerCleanupError("작업 감시자가 먼저 종료됐습니다."));
    }, reject);
  });
  void lost.catch(() => {});
  return { ready, lost, close(confirmed: boolean) {
    closing = true;
    guard.stdin.end(confirmed ? "done\n" : undefined);
    return closed;
  } };
}
