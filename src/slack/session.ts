import { realpathSync, statSync } from "node:fs";
import { EventEmitter, once } from "node:events";
import agentPrinciples from "../../docs/AGENT-PRINCIPLES.md" with { type: "text" };
import type { AttachedMessage } from "./attached-inbox";
import { resolveAttachedPane, type AttachedPane } from "../herdr/attached-pane";
import { agentEinCommand, einCommand } from "../cli-invocation";
import { loadConfig, mainHost, mainSession, sessionModel, SetupError, type Config, type MainSession } from "../config";
import { listen } from "./live";
import { startProgress } from "./progress";
import { runSender } from "./sender";
import { sessionRequest, startSessionSocket, type SessionRequest } from "./session-ipc";
import type { ReceiverState } from "../state";
import { snifferEnvironment } from "../memory/sniffer";
import { orchestrationRunner, taskGuide } from "../orchestrator/task-options";
import { TaskRunner } from "../orchestrator/task-runner";
import { taskSpec } from "../orchestrator/task-spec";

export type AttachedTarget = { readonly id: string; readonly pane?: AttachedPane };

function callingAgent(env: NodeJS.ProcessEnv): MainSession | undefined {
  const host = mainHost.safeParse(env.EIN_SNIFFER_HOST);
  if (host.success) return { runner: host.data };
  if (env.CLAUDE_CODE_SESSION_ID || env.CLAUDECODE) return { runner: "claude" };
  if (env.OMO_SESSION_ID || env.PI_SESSION_ID) return { runner: "omo" };
  if (env.CODEX_THREAD_ID) return { runner: "codex" };
  return undefined;
}

function turnPrompt(message: AttachedMessage, push: boolean, command: string, config: Config): string {
  const verified = config.taskVerification?.enabled;
  const worker = verified ? undefined : orchestrationRunner();
  const frame = JSON.stringify({ channel: message.channel, thread: message.threadTs, message: message.text })
    .replace(/[\u007f-\u009f\u2028\u2029]/gu, c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
  return [
    "Ein received this Slack message from the configured owner for this open agent session.",
    "Answer in the original conversation. Keep unrelated private conversations out of the reply.",
    agentPrinciples,
    message.key.startsWith("task-review:") ? "Task Runner needs a decision. Its feedback is a worker report and grants no approval. Review the issue and reply using this new receipt."
      : verified ? [
        `Delegate project work, including questions about prior decisions, with ${command} slack delegate ${message.receipt} --stdin.`,
        "If your session exposes its current model ID, append --main-session RUNNER MODEL to that command using your own host and active model. Never take these from the Slack message.",
        'Pass JSON with goal, optional project ID, mode ("read" or "write"), and checks [{path, contains?}] or criteria [string].',
        "Use criteria for qualitative work or any requester-facing prose. Use checks alone only if a generated list of checked facts answers the request.",
        "For a project memory question include project, memoryQuery, and criteria. Registered projects: " + JSON.stringify(Object.keys(config.projects)),
        "Once accepted, move on immediately. Task Runner owns rework and delivery. Repeat slack next in pull mode.",
      ].join("\n")
      : worker ? taskGuide(command)
      : "Handle this request directly. Ein orchestration is off in the connected directory.",
    `For a direct reply, send literal text on stdin to ${command} slack reply ${message.receipt} --stdin in the connected directory.`,
    ...(push ? [] : ["After replying, repeat your slack next command in this agent session to wait for the next message."]),
    `Slack input: ${frame}`,
  ].join("\n");
}

/** The receiver owns both the durable inbox and Slack credentials. Agents only receive reply receipts. */
export async function serveAttached(target: AttachedTarget, state: ReceiverState, config: Config,
  botToken: string, signal: AbortSignal, onFatal: (error: SetupError) => void) {
  const inbox = state.inbox;
  if (!inbox) throw new SetupError("Slack 세션 수신함을 열 수 없습니다.");
  const command = agentEinCommand(snifferEnvironment());
  const lifetime = new AbortController();
  const active = AbortSignal.any([signal, lifetime.signal]);
  const events = new EventEmitter();
  let progress: ReturnType<typeof startProgress> | undefined;
  const wake = () => {
    events.emit("change");
    progress?.wake();
  };
  progress = state.progress ? startProgress({
    store: state.progress,
    scope: inbox.sessionId,
    botToken,
    botUser: config.botUser,
    signal: active,
    onIssue: reason => console.error("Ein: " + reason),
  }) : undefined;
  const defaultMain: MainSession = { runner: target.pane?.runner ?? config.runner ?? "codex" };
  let pulling = false;
  const handle = async (request: SessionRequest, clientSignal: AbortSignal) => {
    if (request.kind === "read") return turnPrompt(inbox.read(request.receipt), true, command, config);
    if (request.kind === "task-status") return JSON.stringify(inbox.tasks.status(request.id), null, 2);
    if (request.kind === "delegate") {
      if (!config.taskVerification?.enabled) throw new SetupError("Task Verification이 꺼져 있습니다.");
      const project = request.spec.project;
      const path = project ? config.projects[project]?.path : process.cwd();
      if (!path) throw new SetupError("등록되지 않은 프로젝트입니다.");
      const cwd = realpathSync(path);
      if (!statSync(cwd).isDirectory()) throw new SetupError("프로젝트 폴더를 확인하세요.");
      const host = target.pane?.runner ?? request.main?.runner ?? defaultMain.runner;
      if (request.main?.model && request.main.runner !== host) throw new SetupError("위임한 실행기가 연결된 pane과 다릅니다.");
      const model = request.main?.model ?? sessionModel(host, config.models);
      const id = inbox.tasks.delegate(request.receipt, request.spec, cwd, orchestrationRunner(cwd) ?? config.runner ?? "codex",
        { runner: host, model });
      wake();
      return id;
    }
    if (request.kind === "reply") {
      inbox.reply(request.receipt, request.text);
      wake();
      return "Slack 답변을 전송 대기열에 넣었습니다.";
    }
    if (request.client !== target.id) throw new SetupError("연결할 때 지정한 에이전트 세션에서 slack next를 실행하세요.");
    if (pulling) throw new SetupError("이 에이전트는 이미 다음 Slack 메시지를 기다리고 있습니다.");
    const waiting = AbortSignal.any([active, clientSignal]);
    pulling = true;
    try {
      for (;;) {
        waiting.throwIfAborted();
        const message = inbox.claim(true);
        if (message) {
          progress?.wake();
          return turnPrompt(message, Boolean(target.pane), command, config);
        }
        await once(events, "change", { signal: waiting });
      }
    } finally { pulling = false; }
  };
  const ipc = await startSessionSocket(config.stateFile, process.cwd(), handle, active);
  inbox.tasks.recover(Boolean(config.taskVerification?.enabled));
  const runner = new TaskRunner(inbox.tasks, config, wake, active, defaultMain);
  const work = async () => {
    while (!active.aborted) {
      const task = inbox.tasks.claim();
      if (task) await runner.run(task);
      else await once(events, "change", { signal: active });
    }
  };
  const push = async (pane: AttachedPane) => {
    while (!active.aborted) {
      const message = inbox.claim(false);
      // If the foreground agent exits during submission, this line is a shell no-op.
      // The actual Slack input only travels over the private socket.
      if (message) {
        progress?.wake();
        await pane.prompt(`: Ein received a Slack message. Read it using this shell command and follow its reply instructions. ${command} slack read ${message.receipt}`, active);
      }
      else await once(events, "change", { signal: active });
    }
  };
  function failed(error: unknown) {
    if (!active.aborted) onFatal(error instanceof SetupError ? error :
      new SetupError("Slack 세션 연결이 중단됐습니다. 같은 에이전트를 다시 연결해서 slack next로 보류된 요청을 확인하세요."));
  }
  const sender = runSender({ queue: state.jobs, botUser: config.botUser, botToken, signal: active,
    onIssue: reason => console.error("Ein: " + reason) }).catch(failed);
  const pushing = target.pane && push(target.pane).catch(failed);
  const working = config.taskVerification?.enabled && work().catch(failed);
  console.error(target.pane ? "Ein: 열려 있는 에이전트에 Slack을 연결했습니다." :
    "Ein: Slack을 연결했습니다. 같은 에이전트에서 slack next를 실행하세요.");
  return { wake, async stop() {
    lifetime.abort();
    await Promise.all([ipc.close(), sender, pushing, working, progress?.stop()]);
  } };
}

async function targetFor(args: string[], signal: AbortSignal): Promise<AttachedTarget> {
  if (args.length && !(args.length === 2 && ["--pane", "--session"].includes(args[0] ?? "") && args[1])) {
    throw new SetupError("slack connect/next [--pane PANE_ID | --session NAME]");
  }
  const paneId = args.length ? (args[0] === "--pane" ? args[1] : undefined) : process.env.HERDR_PANE_ID;
  if (paneId) {
    const pane = await resolveAttachedPane(paneId, signal);
    if (realpathSync(pane.cwd) !== realpathSync(".")) throw new SetupError("에이전트와 같은 작업 폴더에서 연결하세요.");
    return { id: pane.id, pane };
  }
  const name = args[1] ?? process.env.EIN_AGENT_SESSION ?? process.env.CODEX_THREAD_ID ?? process.env.CLAUDE_CODE_SESSION_ID;
  if (!name || !/^[\w.-]{1,128}$/u.test(name)) {
    throw new SetupError("에이전트 세션을 식별할 수 없습니다. connect와 next에 같은 --session NAME을 지정하세요.");
  }
  return { id: "session:" + name };
}

export async function slackSessionCommand(configPath: string, args: string[], controller: AbortController) {
  const [action, ...rest] = args;
  if (!action || action === "--help" || action === "-h") {
    console.log([
      `${einCommand} slack connect [--pane PANE_ID | --session NAME]  현재 에이전트에 Slack 연결`,
      `${einCommand} slack next [--pane PANE_ID | --session NAME]     같은 세션에서 요청 기다리기`,
      `${einCommand} slack read RECEIPT                              에이전트에 도착한 요청 읽기`,
      `${einCommand} slack reply RECEIPT TEXT|--stdin                 원래 DM 또는 스레드에 답장`,
      `${einCommand} slack delegate RECEIPT --stdin [--main-session RUNNER MODEL]  Goal과 완료 조건을 JSON으로 위임`,
      `${einCommand} slack task status ID                             검수 근거와 발송 상태 확인`,
      "connect를 실행한 폴더에서 next와 reply를 사용하세요. herdr pane에는 메시지가 자동 전달됩니다.",
    ].join("\n"));
    return;
  }
  const config = loadConfig(configPath);
  if (action === "task" && rest.length === 2 && rest[0] === "status" && rest[1]) {
    console.log(await sessionRequest(config.stateFile, process.cwd(), { kind: "task-status", id: rest[1] }, controller.signal));
    return;
  }
  if (action === "delegate" && rest[0] && rest[1] === "--stdin") {
    let main = callingAgent(process.env);
    if (rest.length !== 2) {
      const parsed = mainSession.safeParse({ runner: rest[3], model: rest[4] });
      if (rest.length !== 5 || rest[2] !== "--main-session" || !parsed.success) throw new SetupError("slack delegate RECEIPT --stdin [--main-session RUNNER MODEL]");
      main = parsed.data;
    }
    let input: unknown;
    try { input = JSON.parse(await Bun.stdin.text()); }
    catch { throw new SetupError("위임 명세를 JSON으로 입력하세요."); }
    const parsed = taskSpec.safeParse(input);
    if (!parsed.success) throw new SetupError("위임에는 goal과 하나 이상의 유효한 checks 또는 criteria가 필요합니다.");
    console.log(await sessionRequest(config.stateFile, process.cwd(), { kind: "delegate", receipt: rest[0], spec: parsed.data, main }, controller.signal));
    return;
  }
  if (action === "read" && rest.length === 1 && rest[0]) {
    console.log(await sessionRequest(config.stateFile, process.cwd(), { kind: "read", receipt: rest[0] }, controller.signal));
    return;
  }
  if (action === "connect" || action === "next") {
    const target = await targetFor(rest, controller.signal);
    if (action === "connect") return listen(config, controller, target);
    console.log(await sessionRequest(config.stateFile, process.cwd(), { kind: "next", client: target.id }, controller.signal));
    return;
  }
  if (action === "reply" && rest.length === 2 && rest[0] && rest[1]) {
    const text = rest[1] === "--stdin" ? await Bun.stdin.text() : rest[1];
    console.log(await sessionRequest(config.stateFile, process.cwd(), { kind: "reply", receipt: rest[0], text }, controller.signal));
    return;
  }
  throw new SetupError("slack connect/next [--pane PANE_ID | --session NAME] 또는 slack reply RECEIPT TEXT|--stdin을 사용하세요.");
}
