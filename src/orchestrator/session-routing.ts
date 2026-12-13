import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { sessionModel, SetupError, type Config, type Runner } from "../config";
import { confirmedProject, jobClarifications, threadCutoff, type Job, type JobQueue } from "./job-queue";
import { ensurePrivateDirectory } from "../private-directory";
import type { SessionRef } from "../herdr/runners";
import { snifferEnvironment } from "../memory/sniffer";
import { compareSlackTs } from "../slack/thread-history";
import { verificationWorkerRunner } from "./task-options";
import { DispatchHold, unavailableDecision, type MemoryScope, type TurnRequest, type TurnResult } from "./turn-contract";

export type Stage = "main" | "conversation" | "project" | "summary" | "review-conversation" |
  "review-project" | "resolved-conversation" | "resolved-project" | "verification-plan" | "verification-review";
export type Target = { readonly stage: Stage; readonly project: string | null; readonly context?: string | null };

export function role(stage: Stage): TurnRequest["role"] {
  switch (stage) {
    case "main": case "review-conversation": case "review-project":
    case "verification-plan": case "verification-review": return "main";
    case "project": case "resolved-project": return "project";
    case "conversation": case "summary": case "resolved-conversation": return "conversation";
    default: return stage satisfies never;
  }
}

export function savedTarget(job: Job): Target {
  const stage = job.stage.replace(/^running\//u, "");
  switch (stage) {
    case "main": case "conversation": case "project": case "summary":
    case "review-conversation": case "review-project": case "resolved-conversation": case "resolved-project":
    case "verification-plan": case "verification-review":
      return { stage, project: job.project };
    default: throw new DispatchHold("Unrecognized stored orchestration stage.");
  }
}

export const nonOwnerReply = "메시지를 받았습니다. 아인은 Slack 스레드에서 프로젝트 작업을 이어갈 수 있습니다. 작업이나 에이전트 답변이 필요하면 워크스페이스의 아인 소유자에게 요청해 주세요. 소유자는 project:<id>로 프로젝트를 지정할 수 있습니다.";

export class SessionRouting {
  constructor(
    private readonly queue: JobQueue,
    private readonly config: Config,
    private readonly runner: Runner,
    private readonly neutralDirectory: string,
  ) {}

  private sessionIds(job: Job, kind: TurnRequest["role"], project?: string | null) {
    const parts = [this.config.team, this.config.botUser, kind];
    if (kind !== "main") parts.push(job.conversation);
    if (kind === "project" && project) parts.push(project);
    const suffix = createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);
    return { current: "ein-" + suffix, legacy: "hogu-" + suffix };
  }

  private primary(job: Job): SessionRef | undefined {
    const ids = this.sessionIds(job, "conversation");
    return this.queue.session(ids.current) ?? this.queue.session(ids.legacy);
  }

  private registered(id: string): boolean {
    return Object.hasOwn(this.config.projects, id);
  }

  private forProject(job: Job, project: string, resolved = false): Target {
    if (!this.registered(project)) throw new DispatchHold("The selected project is not registered.");
    const existing = this.primary(job);
    const primaryProject = this.queue.projectFor(job.conversation);
    const secondary = (existing !== undefined || primaryProject !== undefined) && primaryProject !== project;
    if (secondary) return { stage: resolved ? "resolved-project" : "project", project };
    return { stage: resolved ? "resolved-conversation" : "conversation", project };
  }

  target(job: Job): Target {
    if (job.stage === "new") return this.initial(job);
    const saved = savedTarget(job);
    // Upgrade legacy main turns between attempts. A running/main reservation still uses the delegate contract.
    if (job.stage === "main" && saved.project !== null && this.config.taskVerification?.enabled) {
      const initial = this.initial(job);
      if (initial.stage === "verification-plan" && initial.project === saved.project) return initial;
    }
    return saved;
  }

  initial(job: Job): Target {
    if (job.source === "schedule" && job.project !== null) {
      // The schedule store validated this project at claim time; the prompt text is data and never routes.
      if (this.config.taskVerification?.enabled && this.registered(job.project)) {
        return { stage: "verification-plan", project: job.project };
      }
      return this.forProject(job, job.project);
    }
    const tags = Array.from(job.text.matchAll(/(?:^|[\s(`])project:([^\s)`]*)/giu),
      match => (match[1] ?? "").replace(/[.,;!?]+$/u, ""));
    const ids = [...new Set(tags)];
    const [id] = ids;
    const explicit = ids.length === 1 && id && this.registered(id) ? id : undefined;
    if (explicit && this.config.taskVerification?.enabled) return { stage: "verification-plan", project: explicit };
    const directoryHint = /(?:^|[\s(`"'=<])(?:~\/|\.{1,2}\/|\/(?!\/)|[a-z]:[\\/])/iu.test(job.text);
    const bound = this.queue.projectFor(job.conversation);
    const channel = Object.entries(this.config.projects).find(([, p]) => p.channels.includes(job.channel))?.[0];
    const project = explicit ?? bound ?? channel;
    const verifiedProject = this.config.taskVerification?.enabled ? project ?? null : null;
    const ambiguous = directoryHint || (ids.length > 0 && !explicit);
    if (ambiguous || verifiedProject !== null) {
      return { stage: "main", project: verifiedProject };
    }
    if (this.primary(job) || bound) {
      if (explicit) return this.forProject(job, explicit);
      return { stage: "conversation", project: bound ?? null };
    }
    if (explicit && channel && explicit !== channel) {
      return { stage: "main", project: null };
    }
    if (project) return this.forProject(job, project);
    return { stage: Object.keys(this.config.projects).length ? "main" : "conversation", project: null };
  }

  reserve(job: Job, target: Target): SessionRef {
    const kind = role(target.stage);
    const ids = this.sessionIds(job, kind, target.project);
    const resumed = job.sessionId === ids.current || job.sessionId === ids.legacy
      ? this.queue.session(job.sessionId) : undefined;
    const existing = resumed ?? this.queue.session(ids.current) ?? this.queue.session(ids.legacy);
    const id = existing?.id ?? ids.current;
    let cwd: string;
    if (kind !== "main" && target.project !== null) {
      const project = this.registered(target.project) ? this.config.projects[target.project] : undefined;
      if (!project) throw new DispatchHold("The recorded project is no longer registered.");
      cwd = project.path;
      if (kind === "conversation") this.queue.bindProject(job.conversation, target.project);
    } else {
      cwd = ensurePrivateDirectory(join(this.neutralDirectory, id));
    }
    const session = existing ?? this.queue.reserveSession({ id, runner: this.runner, cwd });
    if (session.cwd !== cwd) throw new DispatchHold("The configured directory differs from the session reservation.");
    return session;
  }

  request(job: Job, target: Target, session: SessionRef): TurnRequest {
    const projects = Object.entries(this.config.projects).map(([id, project]) => ({ id, channels: project.channels }));
    const stage = target.stage;
    const kind = role(stage);
    const canAssign = (kind === "main" || stage === "conversation") && stage !== "verification-review";
    const verification = stage === "verification-review" ? "review" : stage === "verification-plan" ? "plan"
      : canAssign && this.config.taskVerification?.enabled ? "delegate" : undefined;
    const answers = jobClarifications(job);
    let scopedProject: string | null = null;
    if (verification === "plan" || verification === "delegate") {
      // Earlier versions persisted some mapped-channel main turns without their project.
      scopedProject = confirmedProject(answers) ?? target.project ?? this.initial(job).project;
    }
    const corrections = this.queue.corrections.prior(job.id, job.attempt);
    const fields = {
      text: job.text, sender: job.user, channel: job.channel, thread: job.threadTs,
      context: job.context, project: scopedProject ?? job.project, registeredProjects: projects,
      ...(corrections.length > 0 && { corrections }),
    };
    const legacyInput = () => JSON.stringify({
      ...fields, history: this.queue.history(job.conversation, job.id, this.config.ownerUser),
      clarifications: answers.map(({ question, answer }) => ({ question, answer })),
    });
    const threadWindow = job.threadTs === null ? undefined : {
      channel: job.channel, threadTs: job.threadTs,
      after: this.queue.threadCursor(job.conversation, session.id), before: threadCutoff(job, answers),
    };
    const after = threadWindow?.after;
    const clarifications = after ? answers.filter(entry => entry.ts && compareSlackTs(entry.ts, after) > 0) : answers;
    const input = threadWindow ? JSON.stringify({ ...fields, clarifications }) : legacyInput();
    const memoryScope = this.memoryScope(job, kind, target.project, session);
    return { jobId: job.id, attempt: job.attempt, role: kind, input, session, memoryScope,
      ...(memoryScope?.kind === "project" && { recallQuery: job.text }),
      ...(verification && { verification }),
      ...(verification === "plan" && answers.length > 0 && { canCancelPlan: true }),
      ...(threadWindow ? { threadWindow, legacyInput } : {}),
      projects: projects.map(p => p.id).filter(id => scopedProject === null || id === scopedProject), canAssign,
      canEscalate: stage === "conversation" || stage === "project" };
  }

  private memoryScope(job: Job, kind: TurnRequest["role"], projectId: string | null, session: SessionRef): MemoryScope | null {
    if (kind === "main" || job.user !== this.config.ownerUser) return null;
    if (projectId === null) return { kind: "workspace" };
    const { EIN_HOME, EIN_CONFIG } = snifferEnvironment();
    // reserve() pinned this session to the selected registration before the turn was claimed.
    return { kind: "project", projectId, projectRoot: session.cwd, workingDirectory: session.cwd,
      command: { executable: join(EIN_HOME, "bin", "sniffer"),
        env: { EIN_HOME, EIN_CONFIG, EIN_SNIFFER_EXPECT_PROJECT: projectId, EIN_SNIFFER_DELEGATION: "assigned" } } };
  }

  apply(job: Job, target: Target, request: TurnRequest, result: TurnResult): void {
    const reason = unavailableDecision(request, result);
    if (reason) throw new DispatchHold(reason);
    const next = (t: Target) => this.queue.advance(job.id, job.attempt, { ...t, sessionId: null });
    switch (result.kind) {
      case "cancel":
        this.queue.answer(job.id, job.attempt, "프로젝트 작업 요청을 취소했습니다.");
        return;
      case "assign": {
        const resolved = target.stage.startsWith("review-");
        const route = this.forProject(job, result.project, resolved);
        if (result.task) {
          const project = this.config.projects[result.project];
          if (!project) throw new DispatchHold("The selected project is not registered.");
          const runner = request.session.runner;
          try {
            const cwd = realpathSync(project.path);
            this.queue.verification.delegate(job, {
              spec: { ...result.task, project: result.project }, cwd, worker: verificationWorkerRunner(cwd, this.runner),
              main: { runner, model: result.mainModel ?? sessionModel(runner, this.config.models) }, bindProject: role(route.stage) === "conversation",
            });
          } catch (error) {
            if (!(error instanceof SetupError || (error instanceof Error && "syscall" in error))) throw error;
            throw new DispatchHold("Check the registered project directory and its runner before delegating this task.");
          }
          return;
        }
        if (request.role === "conversation" && role(route.stage) !== "project") {
          throw new DispatchHold("The conversation session requested its own project again.");
        }
        next({ ...route, context: job.context });
        return;
      }
      case "escalate":
        next({ stage: request.role === "project" ? "review-project" : "review-conversation",
          project: target.project, context: result.reason });
        return;
      case "ask":
        this.queue.ask(job.id, job.attempt, result.question, result.choices);
        return;
      case "reply":
        if (target.stage === "review-project" || target.stage === "review-conversation") {
          next({ stage: target.stage === "review-project" ? "resolved-project" : "resolved-conversation",
            project: target.project, context: JSON.stringify({ review: job.context, decision: result.text }) });
        } else if (request.role === "project") {
          this.queue.advance(job.id, job.attempt, { stage: "summary",
            project: this.queue.projectFor(job.conversation) ?? null, sessionId: null,
            context: JSON.stringify({ project: target.project, result: result.text }),
            report: { project: target.project, text: result.text } });
        } else {
          if (target.stage === "main" && target.project === null && !this.primary(job) && !this.queue.projectFor(job.conversation)) {
            this.reserve(job, { stage: "conversation", project: null });
          }
          this.queue.answer(job.id, job.attempt, result.text);
        }
        return;
      default: return result satisfies never;
    }
  }
}
