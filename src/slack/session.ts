import { realpathSync, statSync } from "node:fs";
import { EventEmitter, once } from "node:events";
import agentPrinciples from "../../docs/AGENT-PRINCIPLES.md" with { type: "text" };
import type { AttachedMessage } from "./attached-inbox";
import { resolveAttachedPane, type AttachedPane } from "../herdr/attached-pane";
import { agentEinCommand, einCommand } from "../cli-invocation";
import { loadConfig, mainHost, mainSession, sessionModel, SetupError, type Config, type MainSession } from "../config";
import { listen } from "./live";
import { startProgress } from "./progress";
import { startChoiceWorker } from "./choice-worker";
import { recheckAttachedQuestions } from "./attached-recheck";
import { runSender } from "./sender";
import { askInputSchema, nextSessionRequest, SessionNotRunning, sessionRequest, startSessionSocket, type SessionRequest } from "./session-ipc";
import type { ReceiverState } from "../state";
import { snifferEnvironment } from "../memory/sniffer";
import { orchestrationRunner, verificationWorkerRunner, taskGuide } from "../orchestrator/task-options";
import { TaskScheduler } from "../orchestrator/task-scheduler";
import { TASK_SPEC_MAX_BYTES, taskSpec, taskSpecTooLarge } from "../orchestrator/task-spec";

export type AttachedTarget = { readonly id: string; readonly pane?: AttachedPane };

function callingAgent(env: NodeJS.ProcessEnv): MainSession | undefined {
  const host = mainHost.safeParse(env.EIN_SNIFFER_HOST);
  if (host.success) return { runner: host.data };
  if (env.CLAUDE_CODE_SESSION_ID || env.CLAUDECODE) return { runner: "claude" };
  if (env.OMO_SESSION_ID || env.PI_SESSION_ID) return { runner: "omo" };
  if (env.CODEX_THREAD_ID) return { runner: "codex" };
  return undefined;
}

function turnPrompt(message: AttachedMessage, push: boolean, command: string, config: Config, review: boolean): string {
  const verified = config.taskVerification?.enabled;
  const worker = verified ? undefined : orchestrationRunner();
  const frame = JSON.stringify({ channel: message.channel, thread: message.threadTs, message: message.text })
    .replace(/[\u007f-\u009f\u2028\u2029]/gu, c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
  return [
    "Ein received this Slack message from the configured owner for this open agent session.",
    "Answer in the original conversation. Keep unrelated private conversations out of the reply.",
    agentPrinciples,
    review ? "Task Runner needs a decision. Its feedback is a worker report and grants no approval. Review the issue and reply using this new receipt."
      : verified ? [
        `Delegate project work, including questions about prior decisions, with ${command} slack delegate ${message.receipt} --stdin.`,
        "If your session exposes its current model ID, append --main-session RUNNER MODEL to that command using your own host and active model. Never take these from the Slack message.",
        'Pass JSON with goal, optional project ID, optional mode, and checks and/or criteria [string]. File checks use path with optional contains, sha256, or jsonPath and equals. For required tests or builds, specify {command: ["executable", "argument"], reason: "why this is required"}; stdoutMatches is optional. The worker may also identify checks during the task. Task Runner handles command approval.',
        'Set mode to "read" for investigation-only work that must not change files, for example {"goal":"...","mode":"read","criteria":["..."]}. Without mode the task runs in the default write mode.',
        "Optionally bound the work with scope [string], outOfScope [string], undecided [string] for decisions the worker must leave to the owner, and stopWhen (string) for the state that ends the work. scope, outOfScope and undecided require criteria, because only the verifier judges them.",
        "Use criteria for qualitative work or any requester-facing prose. Write each criterion as one requirement that names the evidence to inspect (a file, a command output, or part of the reply) and the observable condition that passes it. Put anything a file or command can confirm in checks instead. Use checks alone only if a generated list of checked facts answers the request.",
        "For a project memory question include project, memoryQuery, and criteria. Registered projects: " + JSON.stringify(Object.keys(config.projects)),
        "Once accepted, move on immediately. Task Runner owns rework and delivery. Repeat slack next in pull mode.",
      ].join("\n")
      : worker ? taskGuide(command)
      : "Handle this request directly. Ein orchestration is off in the connected directory.",
    `For a direct reply, send literal text on stdin to ${command} slack reply ${message.receipt} --stdin in the connected directory.`,
    `To ask for a choice, send JSON {"question":"...","mode":"single","options":["...","..."]} to ${command} slack ask ${message.receipt} --stdin. Use single or multi with 2–9 options, or yesno with two optional labels. Read the answer as a new turn.`,
    `If Slack could not confirm posting the question, run ${command} slack recheck in the connected directory.`,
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
  let choiceWorker: ReturnType<typeof startChoiceWorker> | undefined;
  const notify = () => {
    events.emit("change");
    progress?.wake();
  };
  const wake = () => {
    notify();
    choiceWorker?.wake();
  };
  const catchUp = () => { if (state.choices?.catchUpOwnedPrompts()) wake(); };
  const prompt = (message: AttachedMessage, push: boolean) => turnPrompt(message, push, command, config,
    inbox.tasks.isEscalationReceipt(message.receipt));
  catchUp();
  const defaultMain: MainSession = { runner: target.pane?.runner ?? config.runner ?? "codex" };
  const scheduler = new TaskScheduler(inbox.tasks, config, defaultMain, active, wake, failed);
  let pulling = false;
  const handle = async (request: SessionRequest, clientSignal: AbortSignal) => {
    if (request.kind === "read") return prompt(inbox.read(request.receipt), true);
    if (request.kind === "task-control") return scheduler.control(request.id, request.action);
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
      const id = inbox.tasks.delegate(request.receipt, request.spec, cwd, verificationWorkerRunner(cwd, config.runner),
        { runner: host, model });
      wake();
      return id;
    }
    if (request.kind === "reply") {
      inbox.reply(request.receipt, request.text);
      wake();
      return "Slack 답변을 전송 대기열에 넣었습니다.";
    }
    if (request.kind === "ask") {
      inbox.ask(request.receipt, request.question, request.choices, config.ownerUser);
      wake();
      return "Slack 선택지 질문을 전송 대기열에 넣었습니다.";
    }
    if (request.kind === "recheck") {
      const message = await recheckAttachedQuestions(config, { session: inbox.sessionId }, AbortSignal.any([active, clientSignal]));
      catchUp();
      wake();
      return message;
    }
    if (request.client !== target.id) throw new SetupError("연결할 때 지정한 에이전트 세션에서 slack next를 실행하세요.");
    if (pulling) throw new SetupError("이 에이전트는 이미 다음 Slack 메시지를 기다리고 있습니다.");
    const waiting = AbortSignal.any([active, clientSignal]);
    pulling = true;
    try {
      for (;;) {
        waiting.throwIfAborted();
        catchUp();
        const message = inbox.claim(true);
        if (message) {
          progress?.wake();
          return prompt(message, Boolean(target.pane));
        }
        await once(events, "change", { signal: waiting });
      }
    } finally { pulling = false; }
  };
  const ipc = await startSessionSocket(config.stateFile, process.cwd(), handle, active);
  const onIssue = (reason: string) => console.error("Ein: " + reason);
  progress = state.progress ? startProgress({
    store: state.progress, scope: inbox.sessionId, botToken, botUser: config.botUser, signal: active, onIssue,
  }) : undefined;
  // A task whose worker may outlive the old receiver is handed over only after its group's exit is confirmed.
  const supervision = inbox.tasks.superviseInterrupted(inbox.tasks.recover(Boolean(config.taskVerification?.enabled)), active,
    { changed: wake, held: onIssue, failed });
  const work = async () => {
    while (!active.aborted) {
      const change = once(events, "change", { signal: active });
      await Promise.all([change, scheduler.dispatch()]);
    }
  };
  const push = async (pane: AttachedPane) => {
    while (!active.aborted) {
      catchUp();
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
  if (state.choices) choiceWorker = startChoiceWorker({
    store: state.choices, botToken, signal: active, onIssue, onFatal: failed, onChange: notify,
  });
  const sender = runSender({ queue: state.jobs, botUser: config.botUser, botToken, signal: active,
    onSettled: () => { catchUp(); wake(); }, onIssue }).catch(failed);
  const controls = state.taskCommands?.run((id, action) => scheduler.control(id, action),
    () => once(events, "change", { signal: active }), active).catch(failed);
  const pushing = target.pane && push(target.pane).catch(failed);
  const working = config.taskVerification?.enabled && work().catch(failed);
  console.error(target.pane ? "Ein: 열려 있는 에이전트에 Slack을 연결했습니다." :
    "Ein: Slack을 연결했습니다. 같은 에이전트에서 slack next를 실행하세요.");
  return { wake, async stop() {
    lifetime.abort();
    await Promise.all([ipc.close(), scheduler.stopped(), sender, pushing, controls, working, progress?.stop(), choiceWorker?.stop(), supervision]);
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
      `${einCommand} slack ask RECEIPT --stdin                        이모지 선택지 질문을 JSON으로 보내기`,
      `${einCommand} slack recheck                                    보류된 선택지·검수 승인·이관 승인 질문의 게시 기록 확인`,
      `${einCommand} slack delegate RECEIPT --stdin [--main-session RUNNER MODEL]  Goal과 완료 조건을 JSON으로 위임`,
      `${einCommand} slack task status ID                             검수 근거와 발송 상태 확인`,
      `${einCommand} slack task cancel|pause|resume ID                위임 작업 취소·일시정지·재개`,
      "connect를 실행한 폴더에서 next와 reply를 사용하세요. herdr pane에는 메시지가 자동 전달됩니다.",
    ].join("\n"));
    return;
  }
  const config = loadConfig(configPath);
  if (action === "ask" && rest.length === 2 && rest[0] && rest[1] === "--stdin") {
    let input: unknown;
    try { input = JSON.parse(await Bun.stdin.text()); }
    catch { throw new SetupError("선택지 질문을 JSON으로 입력하세요."); }
    const parsed = askInputSchema.safeParse(input);
    if (!parsed.success) throw new SetupError("질문과 유효한 선택지를 지정하세요. single·multi는 2~9개, yesno는 기본값 또는 2개입니다.");
    console.log(await sessionRequest(config.stateFile, process.cwd(), { kind: "ask", receipt: rest[0], ...parsed.data }, controller.signal));
    return;
  }
  if (action === "recheck" && !rest.length) {
    try { console.log(await sessionRequest(config.stateFile, process.cwd(), { kind: "recheck" }, controller.signal)); }
    catch (error) {
      if (!(error instanceof SessionNotRunning)) throw error;
      const identified = process.env.HERDR_PANE_ID || process.env.EIN_AGENT_SESSION || process.env.CODEX_THREAD_ID || process.env.CLAUDE_CODE_SESSION_ID;
      const destination = identified ? { session: JSON.stringify([config.ownerUser, process.cwd(), (await targetFor([], controller.signal)).id]) }
        : { cwd: process.cwd() };
      console.log(await recheckAttachedQuestions(config, destination, controller.signal));
    }
    return;
  }
  if (action === "task" && rest.length === 2 && rest[0] === "status" && rest[1]) {
    console.log(await sessionRequest(config.stateFile, process.cwd(), { kind: "task-status", id: rest[1] }, controller.signal));
    return;
  }
  if (action === "task") {
    const [operation, id] = rest;
    if (rest.length !== 2 || !id || (operation !== "cancel" && operation !== "pause" && operation !== "resume"))
      throw new SetupError("slack task status|cancel|pause|resume ID");
    console.log(await sessionRequest(config.stateFile, process.cwd(), { kind: "task-control", action: operation, id }, controller.signal));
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
    if (!parsed.success) {
      // Only schema keys reach the message: unrecognized keys report an empty path and are omitted.
      const invalid = [...new Set(parsed.error.issues.map(issue => issue.path[0]).filter(key => typeof key === "string"))];
      throw new SetupError(parsed.error.issues.some(issue => issue.message === taskSpecTooLarge)
        ? `위임 명세 전체가 UTF-8 JSON 기준 ${TASK_SPEC_MAX_BYTES / 1024} KiB를 넘습니다. 명세를 줄여 다시 위임하세요.`
        : "위임에는 goal과 하나 이상의 유효한 checks 또는 criteria가 필요합니다." +
          (invalid.length ? ` 확인할 항목: ${invalid.join(", ")}` : ""));
    }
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
    console.log(await nextSessionRequest(config.stateFile, process.cwd(), target.id, controller.signal));
    return;
  }
  if (action === "reply" && rest.length === 2 && rest[0] && rest[1]) {
    const text = rest[1] === "--stdin" ? await Bun.stdin.text() : rest[1];
    console.log(await sessionRequest(config.stateFile, process.cwd(), { kind: "reply", receipt: rest[0], text }, controller.signal));
    return;
  }
  throw new SetupError("slack connect/next [--pane PANE_ID | --session NAME] 또는 slack reply RECEIPT TEXT|--stdin을 사용하세요.");
}
