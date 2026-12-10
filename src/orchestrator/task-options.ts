import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { agentEinCommand } from "../cli-invocation";
import { defaultStateFile, modelId, pathFrom, runnerSchema, sessionModel, sessionModels, SetupError, taskWorktreesSchema, type Runner } from "../config";
import { snifferEnvironment } from "../memory/sniffer";

const usage = "Usage: ein orchestration enable [codex|claude|omo] | disable | status";

function parseRunner(value: string): Runner {
  const runner = runnerSchema.safeParse(value);
  if (runner.success) return runner.data;
  throw new SetupError(usage);
}

function settingPath(cwd: string) {
  const key = createHash("sha256").update(realpathSync(cwd)).digest("hex");
  return join(snifferEnvironment().EIN_HOME, "orchestration", key);
}

export function orchestrationRunner(cwd = process.cwd()): Runner | undefined {
  const path = settingPath(cwd);
  try { return parseRunner(readFileSync(path, "utf8").trim()); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

export function verificationWorkerRunner(cwd: string, configured: Runner | undefined): Runner {
  return orchestrationRunner(cwd) ?? configured ?? "codex";
}

function showEnabled(runner: Runner) {
  console.log("enabled " + runner);
  console.log(taskGuide(agentEinCommand(snifferEnvironment())));
}

export function orchestrationCommand(args: string[]) {
  const [command, value] = args;
  if (args.length > (command === "enable" ? 2 : 1)) throw new SetupError(usage);
  const path = settingPath(process.cwd());
  switch (command) {
    case "enable": {
      const runner = parseRunner(value ?? "codex");
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const temp = path + "." + randomUUID();
      try {
        writeFileSync(temp, runner + "\n", { mode: 0o600, flag: "wx" });
        renameSync(temp, path);
      } finally { rmSync(temp, { force: true }); }
      showEnabled(runner);
      return;
    }
    case "disable":
      rmSync(path, { force: true });
      console.log("disabled");
      return;
    case "status": {
      const runner = orchestrationRunner();
      if (runner) showEnabled(runner);
      else console.log("disabled");
      return;
    }
    default: throw new SetupError(usage);
  }
}

function workerModel(runner: Runner) {
  try {
    const input: unknown = JSON.parse(readFileSync(snifferEnvironment().EIN_CONFIG, "utf8"));
    return sessionModel(runner, z.object({ models: sessionModels.optional() }).parse(input).models);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return sessionModel(runner);
    throw new SetupError("Could not read session models from EIN_CONFIG.");
  }
}

const worktreeConfigSchema = z.object({
  taskWorktrees: taskWorktreesSchema.optional(), stateFile: z.string().min(1).optional(),
  botTokenFile: z.string().min(1).optional(), appTokenFile: z.string().min(1).optional(),
});

/**
 * Worktree settings and the receiver's private paths, resolved like the receiver config but without
 * requiring Slack settings; undefined when EIN_CONFIG does not exist.
 */
export function worktreeConfig() {
  const file = pathFrom(process.cwd(), snifferEnvironment().EIN_CONFIG);
  try {
    const input = worktreeConfigSchema.parse(JSON.parse(readFileSync(file, "utf8")));
    const relative = (path: string) => pathFrom(dirname(file), path);
    return { taskWorktrees: input.taskWorktrees, stateFile: relative(input.stateFile ?? defaultStateFile),
      ...(input.botTokenFile && { botTokenFile: relative(input.botTokenFile) }),
      ...(input.appTokenFile && { appTokenFile: relative(input.appTokenFile) }) };
  } catch (error) {
    // lint-ratchet: fail-open -- A missing config file means no worktree settings; defaults apply.
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    if (!(error instanceof Error)) throw error;
    throw new SetupError("EIN_CONFIG에서 taskWorktrees 설정을 읽을 수 없습니다.", { cause: error });
  }
}

export function worktreeSettings() {
  return worktreeConfig()?.taskWorktrees;
}

export const taskUsage = "Usage: ein task [--worktree] [--runner codex|claude|omo] [--model ID] [--effort LEVEL] [--] [TEXT] (or pipe text to stdin)";

export function taskGuide(command: string): string {
  return `To delegate in this folder, run ${command} task 'TASK' or pass the task on stdin. The worker sees only this text, so write it as a self-contained instruction that states the goal, the deliverable, the scope with anything out of scope and any undecided decision the worker must leave to the owner, how to verify the result, when to stop, and the context it needs. Translate the user's worker choices into one-shot options. For example, “Codex Astra ultra” means --runner codex --model gpt-6.2-astra --effort ultra. Omit unspecified options. Tell the user which settings you requested and report the worker's stdout or the error from stderr.`;
}

const codexEffort = z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
export type CodexEffort = z.infer<typeof codexEffort>;

export function parseTask(args: string[], folderRunner: Runner) {
  const values: { runner?: string; model?: string; effort?: string } = {};
  let worktree = false;
  let index = 0;
  while (index < args.length) {
    const arg = args[index] ?? "";
    if (arg === "--") { index++; break; }
    if (arg === "--worktree") {
      if (worktree) throw new SetupError("Provide --worktree only once.");
      worktree = true;
      index++;
      continue;
    }
    const equals = arg.indexOf("=");
    if (!arg.startsWith("--")) break;
    const flag = equals === -1 ? arg : arg.slice(0, equals);
    const key = flag.slice(2);
    if (key !== "runner" && key !== "model" && key !== "effort") break;
    if (values[key] !== undefined) throw new SetupError(`Provide ${flag} only once.`);
    const value = equals === -1 ? args[++index] : arg.slice(equals + 1);
    if (!value || value.startsWith("--")) throw new SetupError(`Provide a value for ${flag}. ${taskUsage}`);
    values[key] = value;
    index++;
  }
  if (args.length - index > 1) throw new SetupError(taskUsage);
  const runner = runnerSchema.safeParse(values.runner ?? folderRunner);
  if (!runner.success) throw new SetupError("--runner must be codex, claude or omo.");
  if (values.model !== undefined && !modelId.safeParse(values.model).success)
    throw new SetupError("--model must be a model ID, such as gpt-6.2-astra.");
  const model = values.model ?? workerModel(runner.data);
  const effort = codexEffort.optional().safeParse(values.effort);
  if (!effort.success)
    throw new SetupError(`Unsupported --effort ${JSON.stringify(values.effort)} for runner=${runner.data}, model=${model ?? "(runner default)"}. Codex levels: ${codexEffort.options.join(", ")}.`);
  const selection = Object.keys(values).length
    ? `runner=${runner.data} model=${model ?? "(runner default)"} effort=${effort.data ?? "(runner default)"}`
    : undefined;
  if (effort.data && runner.data !== "codex")
    throw new SetupError(`--effort is supported for Codex workers only (requested ${selection}).`);
  return { worktree, task: args[index], runner: runner.data, model, effort: effort.data, selection };
}
