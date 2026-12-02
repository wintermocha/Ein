import { loadConfig, SetupError } from "./config";
import { replay } from "./slack/input";
import { listen } from "./slack/live";
import { SocketFailure } from "./slack/socket";
import { StateError } from "./state";
import { cueInvocation, einCommand } from "./cli-invocation";
import { runSniffer } from "./memory/sniffer";

const help = `Ein (아인) — Slack orchestration and project memory
  ${einCommand} update
  ${cueInvocation} setup | enable | disable | status
  ${cueInvocation} demo | doctor | record | file | text [--help]
  ${einCommand} setup [--help]
  ${einCommand} check
  ${einCommand} replay < events.jsonl
  ${einCommand} listen
  ${einCommand} jobs [show NUMBER]
  ${einCommand} slack connect [--pane PANE_ID | --session NAME]
  ${einCommand} slack next [--pane PANE_ID | --session NAME]
  ${einCommand} slack read RECEIPT
  ${einCommand} slack reply RECEIPT TEXT|--stdin
  ${einCommand} slack delegate RECEIPT --stdin [--main-session RUNNER MODEL]
  ${einCommand} slack task status ID
  ${einCommand} orchestration enable [codex|claude|omo] | disable | status
  ${einCommand} task [--worktree] [--runner codex|claude|omo] [--model ID] [--effort LEVEL] [--] [TEXT]
  ${einCommand} orchestrate
  ${einCommand} project connect [--id ID] [--runner codex|claude|omo] [--channel CHANNEL_ID] [--yes]
  ${einCommand} project add --id ID --path DIRECTORY
  ${einCommand} folder bind --path DIRECTORY [--project ID]
  ${einCommand} memory search --query TEXT
  ${einCommand} run claude|codex|agy [-- NATIVE_ARGUMENTS]
  ${einCommand} handoff [claude|codex|agy]
  ${einCommand} handoff prepare [--test-result TEXT] [--question TEXT] [--next TEXT]
  ${einCommand} delegate [--cwd DIRECTORY] [--project ID] [-- COMMAND ARG...]
  ${einCommand} sniffer help

EIN_CONFIG selects the JSON config (default ~/.config/ein/config.json).
EIN_HOME selects the Sniffer installation and memory store (default ~/.ein).
EIN_TASK_SILENCE_MS and EIN_TASK_TIMEOUT_MS set the task warning and execution limit (defaults: 900000 and 3600000 ms).
listen writes INBOUND records to stdout and diagnostics to stderr.
slack connect links Slack to an open agent. Enable orchestration in its directory to delegate from Slack or the CLI.
orchestrate runs the configured agent sessions and sends replies to Slack.`;

async function withShutdown(run: (controller: AbortController) => Promise<void>) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    await run(controller);
  } catch (error) {
    if (!(controller.signal.aborted && error instanceof Error && error.name === "AbortError")) throw error;
  } finally {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
  }
}

async function main(args: string[]) {
  const [command] = args;
  if (!command || command === "--help" || command === "-h") {
    console.log(help);
    return;
  }
  const configPath = process.env["EIN_CONFIG"] ?? "~/.config/ein/config.json";
  if (command === "jobs") {
    const { jobsCommand } = await import("./orchestrator/jobs");
    return jobsCommand(configPath, args.slice(1));
  }
  if (command === "cue" || command === "voice") {
    const { cueCommand } = await import("./cue/command");
    return cueCommand(args.slice(1));
  }
  if (command === "update") {
    const { update } = await import("./update");
    return update(args.slice(1));
  }
  if (command === "slack") {
    const { slackSessionCommand } = await import("./slack/session");
    return withShutdown(controller => slackSessionCommand(configPath, args.slice(1), controller));
  }
  if (command === "orchestration") {
    const { orchestrationCommand } = await import("./orchestrator/task-options");
    return orchestrationCommand(args.slice(1));
  }
  if (command === "task") {
    const { workerTask } = await import("./orchestrator/worker-task");
    return workerTask(args.slice(1));
  }
  if (command === "__omo-bridge") {
    const { runOmoBridge } = await import("./herdr/herdr-omo");
    return runOmoBridge(args.slice(1));
  }
  if (command === "project" && args[1] === "connect") {
    const { projectConnect } = await import("./setup/project-connect");
    return withShutdown(controller => projectConnect(configPath, args.slice(2), controller.signal));
  }
  if (command === "sniffer") return runSniffer(args.slice(1));
  if (["memory", "project", "group", "folder", "run", "delegate", "handoff"].includes(command)) {
    if (((command === "run" && ["claude", "codex", "agy"].includes(args[1] ?? "")) ||
        (command === "memory" && args[1] === "save" && !args.some(arg => arg === "--project" || arg.startsWith("--project=") || arg === "--global"))) &&
        process.stdin.isTTY && process.stderr.isTTY && !process.env.EIN_SNIFFER_EXPECT_PROJECT && !process.env.EIN_SNIFFER_ROLE && !process.env.EIN_SNIFFER_DELEGATION) {
      const { hasMemoryEngine, connectFirstFolder } = await import("./setup/folders");
      if (hasMemoryEngine()) await connectFirstFolder();
    }
    return runSniffer(args);
  }
  if (command === "setup") {
    const { setup } = await import("./setup/setup");
    return setup(configPath, args.slice(1));
  }
  if (args.length !== 1 || !["check", "listen", "replay", "orchestrate"].includes(command)) {
    throw new SetupError("Invalid command or arguments. Run with --help.");
  }
  const config = loadConfig(configPath);
  switch (command) {
    case "check":
      console.log("Ein config OK (offline).");
      return;
    case "replay":
      return replay(config);
    case "listen":
    case "orchestrate":
      return withShutdown(controller => listen(config, controller, command));
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  const safe = error instanceof SetupError || error instanceof StateError || error instanceof SocketFailure;
  console.error(`Ein: ${safe ? error.message : "Local I/O failed. Check config, state permissions and the output pipe."}`);
  process.exitCode = 1;
}
