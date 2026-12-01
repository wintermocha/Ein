import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { z } from "zod";
import { sessionModel, sessionModels, SetupError, type Runner } from "../config";
import { agentEinCommand } from "../cli-invocation";
import { herdrEnvironment } from "../herdr/herdr-environment";
import { snifferEnvironment } from "../memory/sniffer";

const usage = "Usage: ein orchestration enable [codex|claude|omo] | disable | status";

function parseRunner(value: string): Runner {
  if (value === "codex" || value === "claude" || value === "omo") return value;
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

function showEnabled(runner: Runner) {
  console.log("enabled " + runner);
  console.log(`To delegate work in this folder, run ${agentEinCommand(snifferEnvironment())} task 'TASK' with the task instructions. Read the worker's stdout and report the result to the user.`);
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

const textBlock = z.object({ type: z.literal("text"), text: z.string() });
const codexItem = z.object({ type: z.literal("item.completed"),
  item: z.object({ type: z.literal("agent_message"), text: z.string() }) });
const omoMessage = z.object({ type: z.literal("message_end"), message: z.object({
  role: z.literal("assistant"), stopReason: z.string(), content: z.array(z.unknown()),
}) });
const progressTypes = {
  codex: new Set(["thread.started", "turn.started", "item.started", "item.updated", "item.completed", "turn.completed"]),
  omo: new Set(["agent_start", "turn_start", "message_start", "message_update", "message_end",
    "tool_execution_start", "tool_execution_update", "tool_execution_end", "turn_end", "agent_end"]),
};
const typedEvent = z.object({ type: z.string() });

async function finalReply(runner: Runner, stream: Readable, onProgress: (type: string) => void) {
  if (runner === "claude") return text(stream);
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  // Destroying the worker pipe after SIGKILL can emit close without end.
  stream.once("close", () => lines.close());
  let reply = "";
  let completed = false;
  for await (const line of lines) {
    if (!line.trim()) continue;
    let event: unknown;
    try { event = JSON.parse(line); }
    catch { throw new SetupError(`Invalid ${runner} task output.`); }
    const parsed = typedEvent.safeParse(event);
    if (!parsed.success) {
      if (runner === "codex") throw new SetupError("Invalid codex task output.");
      continue;
    }
    const { type } = parsed.data;
    if (progressTypes[runner].has(type)) onProgress(type);
    if (runner === "codex") {
      if (type === "turn.failed") throw new SetupError("Codex task failed before completion.");
      if (type === "turn.completed") completed = true;
      const result = codexItem.safeParse(event);
      if (result.success) reply = result.data.item.text;
    } else {
      const result = omoMessage.safeParse(event);
      if (!result.success) continue;
      const { stopReason, content } = result.data.message;
      reply = stopReason === "stop" ? content.flatMap(block => {
        const parsed = textBlock.safeParse(block);
        return parsed.success ? [parsed.data.text] : [];
      }).join("\n") : "";
    }
  }
  return runner === "codex" && !completed ? "" : reply;
}

function durationMs(key: string, fallback: number): number {
  const raw = process.env[key];
  if (raw === undefined) return fallback;
  const ms = Number(raw);
  if (!Number.isInteger(ms) || ms <= 0 || ms > 2_147_483_647)
    throw new SetupError(`${key} must be a positive integer in milliseconds, at most 2147483647.`);
  return ms;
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

async function workerArgs(runner: Runner, executable: string, env: NodeJS.ProcessEnv, model: string | undefined,
  cwd: string, signal: AbortSignal, access?: "read" | "write"): Promise<string[]> {
  const modelArgs = model ? ["--model", model] : [];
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
      return ["exec", ...modelArgs, ...isolation, ...sandbox, "--ephemeral", "--skip-git-repo-check", "--json",
        "-c", "mcp_servers={" + overrides + "}", "-c", 'shell_environment_policy.set.EIN_SNIFFER_DELEGATION="none"', "-"];
    }
    case "claude": return ["--print", ...modelArgs, ...(access === "read" ? ["--tools", "Read,Grep,Glob"] : []),
      "--output-format", "text", "--no-session-persistence", "--strict-mcp-config", "--safe-mode"];
    case "omo": return ["--print", ...modelArgs, "--mode", "json", "--no-session", "--no-extensions",
      "--tools", access === "read" ? "read,grep,find,ls" : "read,bash,edit,write,grep,find,ls", "-"];
  }
}

export async function workerTask(args: string[]) {
  const runner = orchestrationRunner();
  if (!runner) throw new SetupError("Run ein orchestration enable in this directory first.");
  if (args.length > 1) throw new SetupError("Usage: ein task 'TEXT' (or pipe text to stdin)");
  const task = args[0] ?? (process.stdin.isTTY ? "" : await Bun.stdin.text());
  if (!task.trim()) throw new SetupError("Provide task text as one argument or on stdin.");
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.on("SIGTERM", cancel);
  process.on("SIGINT", cancel);
  try {
    const reply = await runWorker({ runner, cwd: process.cwd(), task, signal: controller.signal, model: workerModel(runner) });
    process.stdout.write(reply.endsWith("\n") ? reply : reply + "\n");
  } finally {
    process.off("SIGTERM", cancel);
    process.off("SIGINT", cancel);
  }
}

export async function runWorker({ runner, cwd, task, signal, model, access }: {
  runner: Runner; cwd: string; task: string; signal: AbortSignal; model: string | undefined; access?: "read" | "write";
}): Promise<string> {
  signal.throwIfAborted();
  const silenceMs = durationMs("EIN_TASK_SILENCE_MS", 15 * 60_000);
  const timeoutMs = durationMs("EIN_TASK_TIMEOUT_MS", 60 * 60_000);
  const executable = Bun.which(runner);
  if (!executable) throw new SetupError(`Missing executable on PATH: ${runner}.`);
  const inheritedSession = /^(?:EIN_(?:SNIFFER_|AGENT_SESSION$)|SLACK_|CLAUDECODE$|CLAUDE_CODE_(?:SESSION|ENTRYPOINT|PARENT|SSE|REMOTE_SESSION)|CODEX_(?:THREAD|SESSION|PARENT|INTERNAL|APP_TOOLS_PIPE|TOOL_CALL|TASK_WORKSPACE)|(?:OMO|PI|SENPI)_(?:RPC|SESSION|PARENT|TASK|AGENT_ID))/;
  const env = Object.fromEntries(Object.entries(herdrEnvironment()).filter(([key]) => !inheritedSession.test(key)));
  env.EIN_SNIFFER_DELEGATION = "none";
  if (access) delete env.EIN_CONFIG;
  const argv = await workerArgs(runner, executable, env, model, cwd, signal, access);
  signal.throwIfAborted();
  const child = spawn(executable, argv, {
    cwd: realpathSync(cwd), env,
    stdio: ["pipe", "pipe", "inherit"], detached: true,
  });
  const closed = once(child, "close").catch(() => {
    throw new SetupError(`Could not start the ${runner} worker. Check its executable on PATH.`);
  });
  // A CLI may exit before reading stdin, for example if it rejects an option.
  child.stdin.on("error", () => {});
  child.stdin.end(task);
  let stopped: "cancelled" | "timeout" | undefined;
  let killed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function kill(signal: NodeJS.Signals) {
    if (child.pid === undefined) return;
    try { process.kill(-child.pid, signal); }
    catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
    }
  }
  function forceStop() {
    if (killed) return;
    kill("SIGKILL");
    killed = true;
    child.stdout.destroy();
    child.stdin.destroy();
  }
  function stop(reason: "cancelled" | "timeout") {
    if (stopped) return;
    stopped = reason;
    kill("SIGTERM");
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
  const silence = setTimeout(warn, silenceMs);
  const deadline = setTimeout(() => stop("timeout"), timeoutMs);
  function progress(type: string) {
    lastActivity = performance.now();
    lastEvent = type;
    silence.refresh();
  }
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  try {
    const [[code, signal], reply] = await Promise.all([closed, finalReply(runner, child.stdout, progress)]);
    if (stopped || code !== 0) throw new SetupError(`${runner} task failed (${signal ?? code}).`);
    if (!reply.trim()) throw new SetupError(`${runner} returned no final reply.`);
    return reply;
  } catch (error) {
    forceStop();
    await closed;
    if (stopped === "timeout") throw new SetupError(`${runner} task exceeded EIN_TASK_TIMEOUT_MS (${timeoutMs} ms).`);
    throw error;
  } finally {
    clearTimeout(timer);
    clearTimeout(deadline);
    clearTimeout(silence);
    signal.removeEventListener("abort", cancel);
  }
}
