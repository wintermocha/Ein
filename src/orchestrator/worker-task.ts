import { execFile, spawn } from "node:child_process";
import { utimes, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { once } from "node:events";
import { realpathSync, watch, type FSWatcher } from "node:fs";
import { guardWorker, signalGroup, terminateWorkerGroup, workerControl, WorkerCleanupError, type WorkerObserver } from "./worker-process";
import { finalReply } from "./worker-output";
export { WorkerCleanupError, groupHasExited, type WorkerObserver, type WorkerProcess } from "./worker-process";
import { z } from "zod";
import agentPrinciples from "../../docs/AGENT-PRINCIPLES.md" with { type: "text" };
import { SetupError, type Runner } from "../config";
import { herdrEnvironment } from "../herdr/herdr-environment";
import { orchestrationRunner, parseTask, taskUsage, worktreeConfig, type CodexEffort } from "./task-options";
import { createTaskWorktree, reportTaskWorktree, worktreeCwd, worktreeEnvironment } from "./git-worktree";
import { cleanUsage } from "./worktree-clean";
import { cloneWorktreeDependencies } from "./worktree-dependencies";

function durationMs(key: string, fallback: number): number {
  const raw = process.env[key];
  if (raw === undefined) return fallback;
  const ms = Number(raw);
  if (!Number.isInteger(ms) || ms <= 0 || ms > 2_147_483_647)
    throw new SetupError(`${key} must be a positive integer in milliseconds, at most 2147483647.`);
  return ms;
}

type WorkerRequest = {
  readonly observer?: WorkerObserver;
  // Receives the worker group when it starts and null once its exit is confirmed, so a restart can verify it.
  readonly processGroup?: (groupId: number | null) => void;
  readonly purpose: "task" | "verification";
  readonly runner: Runner;
  readonly model: string | undefined;
  readonly effort?: CodexEffort | undefined;
  readonly env?: NodeJS.ProcessEnv;
  readonly access?: "read" | "write";
  readonly cwd: string;
  readonly task: string;
  readonly signal: AbortSignal;
  // Only the interactive `ein task` command shows worker diagnostics; receiver paths discard them unread.
  readonly showStderr?: boolean;
};

async function workerArgs({ purpose, runner, model, effort, cwd, signal, access, observer }: WorkerRequest, executable: string,
  env: NodeJS.ProcessEnv): Promise<string[]> {
  const modelArgs = model ? ["--model", model] : [];
  const appendedPrompt = purpose === "task" ? ["--append-system-prompt", agentPrinciples] : [];
  switch (runner) {
    case "codex": {
      const isolation = ["--disable", "plugins", "--disable", "hooks"];
      // Codex merges MCP table overrides, so an empty table would retain inherited servers.
      let overrides: string;
      try {
        const inventory = await promisify(execFile)(executable, [...isolation, "mcp", "list", "--json"], {
          cwd, env, signal, timeout: 10_000, maxBuffer: 4 * 1024 * 1024,
        });
        const servers = z.array(z.object({ name: z.string(), enabled: z.boolean() })).parse(JSON.parse(inventory.stdout));
        overrides = servers.filter(s => s.enabled).map(s => JSON.stringify(s.name) + "={enabled=false}").join(",");
      } catch { throw new SetupError("Could not verify the worker's Codex MCP configuration."); }
      const sandbox = access ? ["--sandbox", access === "read" ? "read-only" : "workspace-write"] : [];
      const reasoning = effort ? ["-c", `model_reasoning_effort=${JSON.stringify(effort)}`] : [];
      // Codex appends stdin to a positional user prompt. Claude and OMO append the principles to their system prompt.
      return ["exec", ...modelArgs, ...reasoning, ...isolation, ...sandbox, "--ephemeral", "--skip-git-repo-check", "--json",
        "-c", "mcp_servers={" + overrides + "}", "-c", 'shell_environment_policy.set.EIN_SNIFFER_DELEGATION="none"',
        "--", purpose === "task" ? agentPrinciples : "-"];
    }
    case "claude": return ["--print", ...modelArgs, ...appendedPrompt, ...(access === "read" ? ["--tools", "Read,Grep,Glob"] : []),
      ...(observer ? ["--verbose", "--output-format", "stream-json"] : ["--output-format", "text"]), "--no-session-persistence", "--strict-mcp-config", "--safe-mode"];
    case "omo": return ["--print", ...modelArgs, ...appendedPrompt, "--mode", "json", "--no-session", "--no-extensions",
      "--tools", access === "read" ? "read,grep,find,ls" : "read,bash,edit,write,grep,find,ls", "-"];
  }
}

export async function workerTask(args: string[], { showStderr = true } = {}) {
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    console.log(taskUsage + "\n--effort sets the Codex worker's reasoning effort for this task.\n" + cleanUsage);
    return;
  }
  const folderRunner = orchestrationRunner();
  if (!folderRunner) throw new SetupError("Run ein orchestration enable in this directory first.");
  const options = parseTask(args, folderRunner);
  const task = options.task ?? (process.stdin.isTTY ? "" : await Bun.stdin.text());
  if (!task.trim()) throw new SetupError("Provide task text as one argument or on stdin.");
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.on("SIGTERM", cancel);
  process.on("SIGINT", cancel);
  let worktree: Awaited<ReturnType<typeof createTaskWorktree>> | undefined;
  let uncertainExit = false;
  try {
    if (showStderr && options.selection) console.error(`Ein: requested ${options.selection}`);
    const cwd = realpathSync(process.cwd());
    if (options.worktree) {
      const config = worktreeConfig();
      worktree = await createTaskWorktree(cwd, controller.signal);
      await cloneWorktreeDependencies(worktree.root, worktree.directory, { settings: config?.taskWorktrees, config, signal: controller.signal });
    }
    const reply = await runWorker({ ...options, purpose: "task", cwd: worktree ? await worktreeCwd(worktree.cwd) : cwd,
      task, signal: controller.signal, showStderr, ...(worktree && { env: worktreeEnvironment() }) });
    if (!showStderr && worktree) console.log("워크트리 " + worktree.directory);
    process.stdout.write(reply.endsWith("\n") ? reply : reply + "\n");
  } catch (error) {
    uncertainExit = error instanceof WorkerCleanupError;
    throw error;
  } finally {
    try {
      if (worktree) {
        if (controller.signal.aborted || uncertainExit)
          await writeFile(worktree.directory + ".preserved", "", { mode: 0o600 });
        const now = new Date();
        await utimes(worktree.directory + ".owner", now, now);
        if (showStderr) await reportTaskWorktree(worktree);
      }
    } finally {
      process.off("SIGTERM", cancel);
      process.off("SIGINT", cancel);
    }
  }
}

/** Reports each silent period once: after `ms` without progress, and again only after new progress. */
export function silenceReporter(ms: number, report: () => void) {
  const timer = setTimeout(report, ms);
  return { progress: () => { timer.refresh(); }, stop: () => clearTimeout(timer) };
}

export async function runWorker(request: WorkerRequest): Promise<string> {
  const { runner, cwd, task, signal, access, observer } = request;
  signal.throwIfAborted();
  const silenceMs = observer ? undefined : durationMs("EIN_TASK_SILENCE_MS", 15 * 60_000);
  const timeoutMs = observer ? undefined : durationMs("EIN_TASK_TIMEOUT_MS", 60 * 60_000);
  const executable = Bun.which(runner, request.env?.PATH ? { PATH: request.env.PATH } : undefined);
  if (!executable) throw new SetupError(`Missing executable on PATH: ${runner}.`);
  const inheritedSession = /^(?:EIN_(?:SNIFFER_|AGENT_SESSION$)|SLACK_|CLAUDECODE$|CLAUDE_CODE_(?:SESSION|ENTRYPOINT|PARENT|SSE|REMOTE_SESSION)|CODEX_(?:THREAD|SESSION|PARENT|INTERNAL|APP_TOOLS_PIPE|TOOL_CALL|TASK_WORKSPACE)|(?:OMO|PI|SENPI)_(?:RPC|SESSION|PARENT|TASK|AGENT_ID))/;
  const env = Object.fromEntries(Object.entries(request.env ?? herdrEnvironment()).filter(([key]) => !inheritedSession.test(key)));
  env.EIN_SNIFFER_DELEGATION = "none";
  if (access) delete env.EIN_CONFIG;
  const argv = await workerArgs(request, executable, env);
  signal.throwIfAborted();
  // Hold the worker until the independent crash guard is listening. EOF before the
  // handshake makes this shell exit, including a receiver crash during startup.
  // Every worker is guarded: its detached group must not outlive the process that owns it.
  const child = spawn("/bin/sh", [
    "-c", 'IFS= read -r ready && exec "$@"', "ein-worker", executable, ...argv,
  ], {
    cwd: realpathSync(cwd), env,
    stdio: ["pipe", "pipe", request.showStderr ? "inherit" : "ignore"], detached: true,
  });
  const closed = once(child, "close").catch(() => {
    throw new SetupError(`Could not start the ${runner} worker. Check its executable on PATH.`);
  });
  void closed.catch(() => {});
  // A CLI may exit before reading stdin, for example if it rejects an option.
  child.stdin.on("error", () => {});
  const guard = child.pid ? guardWorker(child.pid) : undefined;
  const interrupted = Promise.withResolvers<never>();
  void interrupted.promise.catch(() => {});
  const pid = child.pid;
  // Descendants can keep stdout open after the group leader exits, including during a
  // control transition. Reap them on exit so waiting for pipe EOF cannot strand them.
  let terminating: Promise<void> | undefined;
  const terminate = () => terminating ??= (async () => {
    if (!pid) return;
    try { observer?.cleanupPending?.(pid); }
    finally { await terminateWorkerGroup(pid); }
  })();
  if (pid) child.once("exit", () => { void terminate().catch(interrupted.reject); });
  let output: Promise<string> | undefined;
  let files: FSWatcher | undefined;
  let stopped: "cancelled" | "timeout" | undefined;
  let killed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function forceStop() {
    if (killed) return;
    killed = true;
    try { if (child.pid) signalGroup(child.pid, "SIGKILL"); }
    catch (error) {
      // Darwin can deny SIGKILL while reaping; terminate() independently confirms the group is gone.
      if (!(error instanceof Error && "code" in error && error.code === "EPERM")) throw error;
    }
    finally {
      child.stdout.destroy();
      child.stdin.destroy();
    }
  }
  function stop(reason: "cancelled" | "timeout") {
    if (stopped) return;
    stopped = reason;
    if (observer) {
      interrupted.reject(signal.reason);
      return;
    }
    if (child.pid) signalGroup(child.pid, "SIGTERM");
    timer = setTimeout(forceStop, 1500);
  }
  const cancel = () => stop("cancelled");
  const started = performance.now();
  let lastActivity = started;
  let lastEvent = "worker start";
  const warn = () => {
    if (stopped) return;
    const elapsed = Math.floor((performance.now() - started) / 1000);
    const quiet = Math.floor((performance.now() - lastActivity) / 1000);
    const detail = runner === "claude" ? "intermediate progress unavailable"
      : `no progress event for ${quiet}s (last: ${lastEvent})`;
    console.error(`Ein: ${runner} task running for ${elapsed}s; ${detail}.`);
  };
  const silence = silenceMs ? silenceReporter(silenceMs, warn) : undefined;
  const deadline = timeoutMs && setTimeout(() => stop("timeout"), timeoutMs);
  function progress(type: string) {
    lastActivity = performance.now();
    lastEvent = type;
    silence?.progress();
  }
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  try {
    // Keep the group identifiable even if the guard or file watcher fails during startup.
    if (pid) request.processGroup?.(pid);
    if (observer && pid) observer.process(workerControl(child, pid, () => {
      interrupted.reject(new WorkerCleanupError());
      void terminate().catch(interrupted.reject);
    }));
    if (guard) await guard.ready;
    signal.throwIfAborted();
    if (observer && access === "write") {
      files = watch(cwd, { recursive: true }, (_event, filename) => {
        if (filename && !filename.split("/").some(name => name === ".git" || name === "node_modules")) observer.progress();
      });
      // Output remains observable if the OS loses the watch while a task is running.
      files.on("error", () => files?.close());
    }
    child.stdin.end("ready\n" + task);
    output = finalReply(runner, child.stdout, progress, observer);
    const result = Promise.all([closed, output]);
    // A cleanup failure after the leader exits rejects interrupted even without an observer,
    // so a descendant still holding stdout cannot keep the run waiting.
    const [[code, exitSignal], reply] = await Promise.race([result, interrupted.promise, ...(guard ? [guard.lost] : [])]);
    // Confirm the group is gone before judging the run, so a cancellation or timeout that
    // arrives while cleanup is pending still fails it and no descendant outlives success.
    if (!observer) await terminate();
    if (stopped || code !== 0) throw new SetupError(`${runner} task failed (${exitSignal ?? code}).`);
    if (!reply.trim()) throw new SetupError(`${runner} returned no final reply.`);
    return reply;
  } catch (error) {
    if (!observer) {
      forceStop();
      // Failures confirm the group too, before waiting for close: a leader that survives a denied
      // SIGKILL never closes, while terminate() is bounded. A cleanup failure outranks the original
      // error, because TaskRunner must hold a task whose descendants may still be running.
      await terminate();
      await closed;
    }
    if (stopped === "timeout" && !(error instanceof WorkerCleanupError)) {
      throw new SetupError(`${runner} task exceeded EIN_TASK_TIMEOUT_MS (${timeoutMs} ms).`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    if (deadline) clearTimeout(deadline);
    silence?.stop();
    signal.removeEventListener("abort", cancel);
    files?.close();
    let confirmed = false;
    try {
      child.stdout.destroy();
      child.stdin.destroy();
      await terminate();
      confirmed = true;
      // Finish accounting any buffered events before the scheduler releases this task.
      if (output) await Promise.allSettled([closed, output]);
    } catch (cause) {
      throw cause instanceof WorkerCleanupError ? cause : new WorkerCleanupError(cause);
    } finally {
      try {
        if (guard) await guard.close(confirmed);
      } catch (cause) {
        throw new WorkerCleanupError(cause);
      } finally {
        if (confirmed) {
          observer?.process(undefined);
          request.processGroup?.(null);
        }
      }
    }
  }
}
