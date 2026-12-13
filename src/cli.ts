import { loadConfig, PublicSetupError, SetupError } from "./config";
import { replay } from "./slack/input";
import { listen } from "./slack/live";
import { SocketFailure } from "./slack/socket";
import { StateError } from "./state";
import { cueInvocation, einCommand } from "./cli-invocation";
import { debugTrace } from "./debug";
import { runSniffer } from "./memory/sniffer";

const help = `Ein (아인) — Slack 오케스트레이션과 프로젝트 기억
  ${einCommand} update
  ${einCommand} desktop install|update|status|uninstall
  ${einCommand} desktop cue [setup|status]
  ${cueInvocation} setup | enable | disable | status
  ${cueInvocation} demo | doctor | record | file | text [--help]
  ${einCommand} setup [--help]
  ${einCommand} [--debug] check
  ${einCommand} doctor
  ${einCommand} replay < events.jsonl
  ${einCommand} listen
  ${einCommand} jobs [show NUMBER | recheck NUMBER | resend-reply NUMBER [--not-posted] | drop-reply NUMBER [--not-posted]
    | drop-question NUMBER ATTEMPT --checked | deliveries [--unconfirmed] | recheck --delivery ID
    | dismiss --delivery ID --checked | resend-reply --delivery ID | drop-reply --delivery ID]
  ${einCommand} schedule create --project ID (--at TIME | --in DURATION | --every DURATION | --cron EXPR) [--] PROMPT
  ${einCommand} schedule list | cancel NUMBER | run [NUMBER]
  ${einCommand} slack connect [--pane PANE_ID | --session NAME]
  ${einCommand} slack next [--pane PANE_ID | --session NAME]
  ${einCommand} slack read RECEIPT
  ${einCommand} slack reply RECEIPT TEXT|--stdin
  ${einCommand} slack ask RECEIPT --stdin
  ${einCommand} slack recheck
  ${einCommand} slack delegate RECEIPT --stdin [--main-session RUNNER MODEL]
  ${einCommand} slack task status|cancel|pause|resume ID
  ${einCommand} orchestration enable [codex|claude|omo] | disable | status
  ${einCommand} task [--worktree] [--runner codex|claude|omo] [--model ID] [--effort LEVEL] [--] [TEXT]
  ${einCommand} task clean [ID [--force | --confirm-ended]]
  ${einCommand} orchestrate
  ${einCommand} service install|uninstall|status|restart|logs
  ${einCommand} project connect [--id ID] [--runner codex|claude|omo] [--channel CHANNEL_ID] [--yes]
  ${einCommand} project add --id ID --path DIRECTORY
  ${einCommand} folder bind --path DIRECTORY [--project ID]
  ${einCommand} memory search --query TEXT
  ${einCommand} memory read --id ID [--if-revision BLOB] [--format json|markdown]
  ${einCommand} history search --query TEXT
  ${einCommand} eval-mcp --root ABSOLUTE_DIRECTORY
  ${einCommand} run claude|codex|agy [-- NATIVE_ARGUMENTS]
  ${einCommand} handoff [claude|codex|agy]
  ${einCommand} handoff prepare [--test-result TEXT] [--question TEXT] [--next TEXT]
  ${einCommand} delegate [--cwd DIRECTORY] [--project ID] [-- COMMAND ARG...]
  ${einCommand} sniffer help

환경 변수 EIN_CONFIG로 JSON 설정 파일을 지정합니다 (기본 ~/.config/ein/config.json).
EIN_HOME으로 Sniffer 설치 및 기억 저장 폴더를 지정합니다 (기본 ~/.ein).
EIN_TASK_SILENCE_MS와 EIN_TASK_TIMEOUT_MS로 작업 경고와 실행 제한 시간을 지정합니다 (기본 900000ms, 3600000ms).
명령 앞에 --debug를 붙이거나 EIN_DEBUG=1로 실행하면 오류 원인과 호출 위치를 표준 오류로 출력합니다.
doctor는 설치와 설정 상태를 점검합니다. listen은 표준 출력으로 INBOUND 레코드를 보냅니다.
slack connect로 열린 에이전트에 연결하고, 해당 폴더에서 orchestration enable로 작업 위임을 켭니다.
orchestrate는 설정된 에이전트 세션을 실행하고 Slack으로 답장을 보냅니다.`;

async function withShutdown(run: (controller: AbortController) => Promise<void>) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  // A closed terminal (SIGHUP) is a normal shutdown too, so workers are stopped and confirmed gone.
  const signals = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
  for (const signal of signals) process.once(signal, stop);
  try {
    await run(controller);
  } catch (error) {
    if (!(controller.signal.aborted && error instanceof Error && error.name === "AbortError")) throw error;
  } finally {
    for (const signal of signals) process.off(signal, stop);
  }
}

async function main(args: string[], debug: boolean) {
  const [command] = args;
  if (!command || command === "--help" || command === "-h") {
    console.log(help);
    return;
  }
  const configPath = process.env["EIN_CONFIG"] ?? "~/.config/ein/config.json";
  if (command === "jobs") {
    const { jobsCommand } = await import("./orchestrator/jobs");
    return withShutdown(controller => jobsCommand(configPath, args.slice(1), controller.signal));
  }
  if (command === "schedule") {
    const { scheduleCommand } = await import("./orchestrator/schedule");
    return scheduleCommand(configPath, args.slice(1));
  }
  if (command === "history") {
    const { historyCommand } = await import("./memory/history");
    return withShutdown(controller => historyCommand(args.slice(1), controller.signal));
  }
  if (command === "cue" || command === "voice") {
    const { cueCommand } = await import("./cue/command");
    return cueCommand(args.slice(1));
  }
  if (command === "update") {
    const { update } = await import("./update");
    return update(args.slice(1));
  }
  if (command === "desktop") {
    const { desktopCommand } = await import("../desktop/command");
    return desktopCommand(args.slice(1));
  }
  if (command === "service") {
    const { serviceCommand } = await import("./service");
    return serviceCommand(args.slice(1));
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
    if (args[1] === "clean") {
      const { cleanTaskWorktrees } = await import("./orchestrator/worktree-clean");
      return withShutdown(controller => cleanTaskWorktrees(args.slice(2), controller.signal));
    }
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
  if (command === "eval-mcp") return runSniffer(args);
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
  if (args.length !== 1 || !["check", "doctor", "listen", "replay", "orchestrate"].includes(command)) {
    throw new PublicSetupError("명령이나 인자를 확인하세요. 사용법은 --help로 볼 수 있습니다.");
  }
  if (command === "doctor") {
    const { doctor } = await import("./doctor");
    return doctor(configPath, debug);
  }
  const config = loadConfig(configPath);
  switch (command) {
    case "check":
      (await import("./setup/project-validation")).validateProjectRoots(config.projects);
      console.log("Ein 설정을 확인했습니다 (오프라인).");
      return;
    case "replay":
      return replay(config);
    case "listen":
    case "orchestrate":
      return withShutdown(controller => listen(config, controller, command));
  }
}

const argv = process.argv.slice(2);
const debugFlag = argv[0] === "--debug";
const debug = debugFlag || process.env.EIN_DEBUG === "1";
try {
  await main(debugFlag ? argv.slice(1) : argv, debug);
} catch (error) {
  const safe = (error instanceof SetupError && (!debug || error instanceof PublicSetupError)) || error instanceof StateError || error instanceof SocketFailure;
  console.error(`Ein: ${safe ? error.message : "명령을 실행하지 못했습니다. 설정 파일, 상태 저장 권한과 출력 연결을 확인하세요."}`);
  if (debug) console.error(debugTrace(error));
  process.exitCode = 1;
}
