import { realpathSync } from "node:fs";
import { utimes, writeFile } from "node:fs/promises";
import { SetupError } from "../config";
import { createTaskWorktree, reportTaskWorktree, worktreeCwd, worktreeEnvironment } from "./git-worktree";
import { orchestrationRunner, parseTask, taskUsage, worktreeSettings } from "./task-options";
import { runWorker, WorkerCleanupError } from "./worker-task";
import { cleanUsage } from "./worktree-clean";
import { cloneWorktreeDependencies } from "./worktree-dependencies";

export async function workerTask(args: string[]) {
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    console.log(`${taskUsage}\n${cleanUsage}\n--effort로 이번 Codex 워커의 추론 강도를 지정합니다.`);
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
    if (options.selection) console.error(`Ein: requested ${options.selection}`);
    const cwd = realpathSync(process.cwd());
    if (options.worktree) {
      const settings = worktreeSettings();
      worktree = await createTaskWorktree(cwd, controller.signal);
      await cloneWorktreeDependencies(worktree.root, worktree.directory, { settings, signal: controller.signal });
    }
    const reply = await runWorker({ ...options, purpose: "task", cwd: worktree ? await worktreeCwd(worktree.cwd) : cwd,
      task, signal: controller.signal, showStderr: true, ...(worktree && { env: worktreeEnvironment() }) });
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
        await reportTaskWorktree(worktree);
      }
    } finally {
      process.off("SIGTERM", cancel);
      process.off("SIGINT", cancel);
    }
  }
}
