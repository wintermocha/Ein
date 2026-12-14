import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { sessionModel, type Config, type Runner } from "../config";
import { withWorkspaceLock } from "./herdr-workspace-lock";
import { herdrEnvironment } from "./herdr-environment";
import { omoIdentity } from "./herdr-omo";
import { steerStatus, type CorrectionInput, type SteerStatus } from "./turn-steering";
import { findCodexSession, liveCodexSession } from "./herdr-codex-index";
import { ensurePrivateDirectory } from "../private-directory";
import { snifferPaneEnvironment } from "../memory/sniffer";
import type { ProjectMemoryEnvironment } from "../orchestrator/turn-contract";
import { agentEinCommand, standalone } from "../cli-invocation";
import { foregroundAgent, processGroup } from "./foreground-agent";

export interface SessionRef {
  id: string;
  runner: Runner;
  cwd: string;
  paneId?: string;
  nativeId?: string;
  resultDir?: string;
  /** Manual resend must verify the live native ID, never a past index or a new launch. */
  requireLiveSession?: true;
}

export type SessionHealth = "present" | "blocked" | "gone" | "unknown";
export class RunnerError extends Error {}
export class DeliveryAmbiguousError extends Error {
  constructor() { super("DELIVERY-AMBIGUOUS"); }
}
class OmoRequestError extends RunnerError {
  constructor(readonly status: number) {
    super("OMO session refused the request or could not confirm admission.");
  }
}
export class AmbiguousWorkspaceError extends RunnerError {
  constructor() {
    super("Ein has an ambiguous workspace label. Rename the duplicate in herdr so the assigned workspace name is unique.");
  }
}
export const claudeSessionUnreported = "Claude native session ID is unreported; no input sent.";
const uuid = z.string().uuid();
const pane = z.object({ pane_id: z.string(), tab_id: z.string(), cwd: z.string().nullish() });
const agent = z.object({
  pane_id: z.string(), agent: z.string().nullish(), name: z.string().nullish(),
  agent_status: z.string(), interactive_ready: z.boolean().optional(),
  launch_pending: z.boolean().optional(),
  agent_session: z.object({ agent: z.string(), kind: z.string(), value: z.string() }).nullish(),
});
const snapshot = z.object({
  workspaces: z.array(z.object({ workspace_id: z.string(), label: z.string() })),
  tabs: z.array(z.object({ tab_id: z.string(), workspace_id: z.string(), label: z.string() })),
  panes: z.array(pane), agents: z.array(agent),
});
const digest = (input: string) => createHash("sha256").update(input).digest("hex");
const quote = (arg: string) => "'" + arg.replaceAll("'", "'\\''") + "'";
const ready = (live: z.infer<typeof agent>) =>
  ["idle", "done"].includes(live.agent_status) && live.interactive_ready !== false && !live.launch_pending;
const legacySessionId = /^hogu-[0-9a-f]{32}$/u;
function missingSocket(error: unknown): boolean {
  return error instanceof Error && "code" in error &&
    ["ECONNREFUSED", "ENOENT", "FailedToOpenSocket", "ConnectionRefused"].includes(String(error.code));
}

interface RunnerOptions {
  models?: Config["models"];
  workspaceLabel?: string | undefined;
  namespace?: string;
  installationId?: string;
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
}

export class HerdrRunner {
  private readonly models: Config["models"];
  private readonly workspaceLabel: string;
  private readonly namespace: string | undefined;
  private readonly installationId: string;
  private readonly stateDir: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly codexHome: string;

  constructor(options: RunnerOptions = {}) {
    this.models = options.models;
    this.workspaceLabel = options.workspaceLabel ?? "Ein";
    this.namespace = options.namespace;
    this.installationId = options.installationId ?? "";
    this.stateDir = options.stateDir ?? join(homedir(), ".local", "state", "ein", "sessions");
    this.env = herdrEnvironment(options.env);
    this.codexHome = resolve(this.env.CODEX_HOME || join(this.env.HOME || homedir(), ".codex"));
  }

  private legacy(id: string) { return legacySessionId.test(id); }

  private namespaceFor(id: string) { return this.namespace ?? (this.legacy(id) ? "hogu" : "ein"); }

  private labelFor(id: string) {
    const prefix = this.legacy(id) ? "hogu" : "ein";
    return `${prefix}-${digest(JSON.stringify([this.stateDir, this.installationId, id])).slice(0, 26)}`;
  }

  private executable(name: string) {
    const path = Bun.which(name, { PATH: this.env.PATH ?? "" });
    if (!path) throw new RunnerError(`Missing executable on PATH: ${name}.`);
    return path;
  }

  private async call(args: string[], signal: AbortSignal, namespace: string) {
    signal.throwIfAborted();
    const child = Bun.spawn([this.executable("herdr"), "--session", namespace, ...args], {
      env: this.env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
      signal: AbortSignal.any([signal, AbortSignal.timeout(42_000)]),
    });
    const [code, stdout, stderr] = await Promise.all([child.exited,
      new Response(child.stdout).text(), new Response(child.stderr).text()]);
    signal.throwIfAborted();
    if (code !== 0) {
      // Herdr stderr may echo the submitted prompt or include private command arguments.
      const error = /"code"\s*:\s*"([a-z][a-z0-9_]{0,62})"/.exec(stderr)?.[1];
      throw new RunnerError(`herdr ${args.slice(0, 2).join(" ")} failed (${error ?? code}). Check the ${namespace} server and pane.`);
    }
    if (!stdout.trim() && ((args[0] === "pane" && args[1] === "run") ||
        (args[0] === "agent" && args[1] === "prompt"))) return undefined;
    try { return z.object({ result: z.unknown() }).parse(JSON.parse(stdout)).result; }
    catch { throw new RunnerError("Invalid response from herdr."); }
  }

  private async layout(namespace: string, signal: AbortSignal) {
    return z.object({ snapshot }).parse(await this.call(["api", "snapshot"], signal, namespace)).snapshot;
  }

  private workspaceId(layout: z.infer<typeof snapshot>) {
    const matches = layout.workspaces.filter(workspace => workspace.label === this.workspaceLabel);
    if (matches.length > 1) throw new AmbiguousWorkspaceError();
    return matches[0]?.workspace_id;
  }

  async ensureWorkspace(cwd: string, signal: AbortSignal, namespace = this.namespace ?? "ein"): Promise<string> {
    const existing = this.workspaceId(await this.layout(namespace, signal));
    return existing ?? this.createWorkspace(cwd, signal, namespace);
  }

  private async createWorkspace(cwd: string, signal: AbortSignal, namespace: string) {
    return withWorkspaceLock(namespace, signal, async () => {
      const id = this.workspaceId(await this.layout(namespace, signal));
      if (id) return id;
      const result = await this.call(["workspace", "create", "--label", this.workspaceLabel, "--cwd", cwd, "--no-focus"], signal, namespace);
      return z.object({ workspace: z.object({ workspace_id: z.string() }) }).parse(result).workspace.workspace_id;
    });
  }

  private async createTab(label: string, ref: SessionRef, workspace: string | undefined, signal: AbortSignal,
    projectEnv?: ProjectMemoryEnvironment) {
    const { cwd } = ref;
    const workspaceId = workspace ?? await this.createWorkspace(cwd, signal, this.namespaceFor(ref.id));
    const args = ["tab", "create", "--workspace", workspaceId, "--cwd", cwd, "--label", label, "--no-focus"];
    const memory = snifferPaneEnvironment(projectEnv, this.env);
    for (const [name, value] of Object.entries(memory)) args.push("--env", name + "=" + value);
    // The native index and the pane must address the same Codex profile.
    if (ref.runner === "codex") args.push("--env", "CODEX_HOME=" + this.codexHome);
    const result = await this.call(args, signal, this.namespaceFor(ref.id));
    return z.object({ root_pane: z.object({ pane_id: z.string() }) }).parse(result).root_pane.pane_id;
  }

  private socket(ref: SessionRef) {
    // sockaddr_un is limited to ~100 bytes on macOS; configured state paths can be much longer.
    const uid = process.getuid?.();
    if (uid === undefined) throw new RunnerError("OMO bridge requires a Unix user.");
    const prefix = this.legacy(ref.id) ? "hogu" : "ein";
    const dir = join("/tmp", `${prefix}-rpc-${uid}`);
    ensurePrivateDirectory(dir);
    return join(dir, digest(JSON.stringify([this.stateDir, this.namespaceFor(ref.id), ref.id, ref.paneId])).slice(0, 32) + ".sock");
  }

  private async omoRequest(ref: SessionRef, body: object, signal: AbortSignal) {
    const reply = await fetch("http://localhost/rpc", {
      unix: this.socket(ref), method: "POST", body: JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    });
    if (!reply.ok) throw new OmoRequestError(reply.status);
    return reply.json();
  }

  private async atShell(ref: SessionRef, paneId: string, signal: AbortSignal) {
    const reply = await this.call(["pane", "process-info", "--pane", paneId], signal, this.namespaceFor(ref.id));
    const info = z.object({ process_info: z.object({
      pane_id: z.string(), shell_pid: z.number().nullish(), foreground_process_group_id: z.number().nullish(),
      foreground_processes: z.array(z.object({ pid: z.number(), name: z.string() })).optional(),
    }) }).parse(reply).process_info;
    return info.pane_id === paneId && !!info.shell_pid && info.foreground_process_group_id === info.shell_pid &&
      !!info.foreground_processes?.some(p => p.pid === info.shell_pid && /^-?(bash|zsh|sh|dash|ksh|fish)$/.test(p.name));
  }

  private async ensureOmo(ref: SessionRef, start: boolean, signal: AbortSignal) {
    const file = join(this.stateDir, this.labelFor(ref.id) + ".jsonl");
    if (!ref.requireLiveSession && !start && ref.nativeId && ref.paneId && await this.atShell(ref, ref.paneId, signal)) {
      // A restored herdr layout can reopen the old tab as a shell. Resume only its verified file.
      try {
        const identity = omoIdentity.parse(await this.omoRequest(ref, { command: "state" }, signal));
        if (identity.nativeId !== ref.nativeId) throw new RunnerError("OMO native session identity changed.");
      } catch (error) {
        signal.throwIfAborted();
        if (!missingSocket(error)) throw error;
        start = true;
      }
    }
    if (start) {
      if (!ref.paneId || !await this.atShell(ref, ref.paneId, signal))
        throw new RunnerError("OMO launch requires an idle shell in the reserved pane.");
      const executable = this.executable("omo");
      mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
      if (ref.nativeId) {
        if (!existsSync(file)) throw new RunnerError("OMO native session file is missing.");
        // Check the durable header before opening: a missing or replaced file could start a fresh conversation.
        const handle = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const stat = fstatSync(handle);
          if (!stat.isFile() || stat.uid !== process.getuid?.()) throw new RunnerError("Invalid OMO native session file.");
          const buffer = Buffer.alloc(16_384);
          const length = readSync(handle, buffer);
          const header = z.object({ type: z.literal("session"), id: uuid, cwd: z.string() }).parse(
            JSON.parse(buffer.toString("utf8", 0, length).split("\n")[0] ?? ""));
          if (header.id !== ref.nativeId || realpathSync(header.cwd) !== realpathSync(ref.cwd)) throw new RunnerError("OMO native session identity changed.");
        } finally { closeSync(handle); }
      }
      const bridge = standalone ? [process.execPath, "__omo-bridge"] : [process.execPath, join(import.meta.dir, "herdr-omo.ts")];
      const command = [...bridge, executable, file, this.socket(ref)];
      if (!ref.nativeId && !existsSync(file)) {
        const model = sessionModel("omo", this.models);
        if (model) command.push(model);
      }
      await this.call(["pane", "run", ref.paneId ?? "", "exec " + command.map(quote).join(" ")], signal, this.namespaceFor(ref.id));
    }
    const deadline = Date.now() + 30_000;
    const connectDeadline = start ? deadline : Date.now() + 1_500;
    for (;;) {
      let identity: z.infer<typeof omoIdentity> | undefined;
      try { identity = omoIdentity.parse(await this.omoRequest(ref, { command: "state" }, signal)); }
      catch (error) {
        signal.throwIfAborted();
        if (Date.now() >= connectDeadline) throw new RunnerError("OMO bridge could not verify the session.", { cause: error });
      }
      if (identity) {
        if (identity.blocked || (ref.nativeId && ref.nativeId !== identity.nativeId))
          throw new RunnerError("OMO session identity or readiness could not be confirmed.");
        if (identity.ready) return identity.nativeId;
      }
      await delay(150, undefined, { signal });
    }
  }

  private async launchProject(ref: SessionRef, label: string, native: string[], project: ProjectMemoryEnvironment,
    signal: AbortSignal, recovering: boolean) {
    const paneId = ref.paneId;
    if (!paneId) throw new RunnerError("Missing project pane.");
    const namespace = this.namespaceFor(ref.id);
    const env = { ...snifferPaneEnvironment(project), ...(ref.runner === "codex" && { CODEX_HOME: this.codexHome }) };
    const argv = ["run", ref.runner, "--", ...native];
    // Herdr's agent start only accepts the canonical executable. Keep the shell
    // so the launcher's process group remains distinct from the shell's.
    const command = [agentEinCommand(env), ...argv.map(quote)].join(" ");
    if (/[\x00-\x1f\x7f]/.test(command)) throw new RunnerError("Invalid terminal launch argument.");
    const pending = join(this.stateDir, label + ".launch");
    const receipt = digest(JSON.stringify([paneId, ref.cwd, command]));
    if (recovering) {
      if (!this.matchesReceipt(pending, receipt)) throw new RunnerError("Cannot verify the pending project launch.");
    } else {
      if (!await this.atShell(ref, paneId, signal))
        throw new RunnerError("Project launch requires an idle shell in the reserved pane.");
      mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
      rmSync(pending, { force: true });
      writeFileSync(pending, receipt, { mode: 0o600, flag: "wx" });
      await this.call(["pane", "run", paneId, command], signal, namespace);
    }
    const deadline = Date.now() + 30_000;
    do {
      const live = (await this.layout(namespace, signal)).agents.find(a => a.pane_id === paneId);
      if (live?.agent) {
        if (live.agent !== ref.runner || live.name)
          throw new RunnerError("Unexpected agent in the project pane.");
        if (ready(live)) {
          await this.verifyForeground(ref, signal, [env.EIN_SNIFFER_BIN, ...argv]);
          await this.call(["agent", "rename", paneId, label], signal, namespace);
          rmSync(pending, { force: true });
          return;
        }
      }
      await delay(200, undefined, { signal });
    } while (Date.now() < deadline);
    throw new RunnerError("Project agent did not become ready. Check ein run in the reserved pane.");
  }

  private async builtIn(ref: SessionRef, label: string, start: boolean, signal: AbortSignal,
    options: { captureOnly?: boolean; project?: ProjectMemoryEnvironment | undefined; recovering?: boolean } = {}) {
    const binding = join(this.stateDir, label + ".codex-pane");
    if (start || options.recovering) {
      // A former pane's local rename receipt must never attest a new foreground process.
      if (start && ref.runner === "codex") rmSync(binding, { force: true });
      const args = ["agent", "start", label, "--kind", ref.runner, "--pane", ref.paneId ?? ""];
      const native: string[] = ref.runner === "codex" ? ["--no-daemon"] : [];
      if (ref.nativeId) {
        if (!uuid.safeParse(ref.nativeId).success) throw new RunnerError("Invalid native session ID.");
        native.push(ref.runner === "claude" ? "--resume" : "resume", ref.nativeId);
      } else {
        const model = sessionModel(ref.runner, this.models);
        if (model) native.push("--model", model);
      }
      if (ref.resultDir && ref.runner === "claude") native.push("--settings", this.claudeSettings(label, ref.resultDir));
      else if (ref.resultDir) native.push("--add-dir", ref.resultDir);
      if (options.project && existsSync(join(options.project.EIN_HOME, "bin", "sniffer"))) {
        await this.launchProject(ref, label, native, options.project, signal, !!options.recovering);
        start = true;
      } else if (!options.recovering) {
        await this.call(native.length ? [...args, "--", ...native] : args, signal, this.namespaceFor(ref.id));
      }
    }
    const resumeDeadline = Date.now() + 2_500;
    let expectedId = ref.nativeId;
    for (;;) {
      const result = await this.call(["agent", "get", ref.paneId ?? ""], signal, this.namespaceFor(ref.id));
      const live = z.object({ agent }).parse(result).agent;
      if (live.pane_id !== ref.paneId || live.agent !== ref.runner || live.name !== label)
        throw new RunnerError("Agent foreground identity changed.");
      const recorded = live.agent_session;
      let writerPid: number | undefined;
      let id = recorded?.agent === ref.runner && recorded.kind === "id" && uuid.safeParse(recorded.value).success
        ? recorded.value : undefined;
      if (!recorded && !ref.requireLiveSession && ref.runner === "codex") {
        const named = !start && this.matchesReceipt(binding, live.pane_id);
        const candidate = named ? findCodexSession(this.codexHome, label, ref.cwd) : expectedId;
        expectedId ??= candidate;
        if (candidate && candidate === expectedId) {
          // Herdr can register the agent while the pane still reports its launch shell.
          const foreground = await this.verifyForeground(ref, signal).catch(error => {
            signal.throwIfAborted();
            if (!start || !(error instanceof RunnerError)) throw error;
            return undefined;
          });
          if (foreground) {
            id = await liveCodexSession(this.codexHome, candidate, ref.cwd, named ? "initial" : "resume", signal, foreground);
            writerPid = foreground.pid;
          }
        }
      }
      if (expectedId && expectedId !== id) {
        // Disk indexes describe past sessions. Only the newly started live agent can
        // confirm a cold resume; a missing initial hook report may arrive just after startup.
        if (start && !recorded && Date.now() < resumeDeadline) {
          await delay(100, undefined, { signal });
          continue;
        }
        throw new RunnerError("Native session identity could not be verified.");
      }
      expectedId ??= id;
      if (options.captureOnly) return { id, writerPid };
      if (ready(live)) {
        if (!id && ref.runner === "claude") {
          // Claude reports its conversation only through herdr's SessionStart hook. Without it the
          // pane may hold another conversation (for example after /clear), so never type into it.
          if (start && Date.now() < resumeDeadline) {
            await delay(100, undefined, { signal });
            continue;
          }
          throw new RunnerError(claudeSessionUnreported);
        }
        if (!recorded && start && !ref.nativeId && ref.runner === "codex")
          id = await this.identifyNewCodex(label, ref, live.pane_id, binding, signal);
        return { id, writerPid };
      }
      if (live.agent_status !== "working")
        throw new RunnerError(`${ref.runner} session is not ready for input.`);
      await this.verifyForeground(ref, signal);
      await delay(250, undefined, { signal });
    }
  }

  /** Claude asks a person to trust an --add-dir folder; a settings grant opens none. */
  private claudeSettings(label: string, resultDir: string) {
    const file = join(this.stateDir, label + ".claude-settings.json");
    mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    rmSync(file, { force: true });
    writeFileSync(file, JSON.stringify({ permissions: { additionalDirectories: [resultDir] } }), { mode: 0o600, flag: "wx" });
    return file;
  }

  private matchesReceipt(file: string, expected: string) {
    try {
      const info = lstatSync(file);
      return info.isFile() && info.size === Buffer.byteLength(expected) && readFileSync(file, "utf8") === expected;
    } catch { return false; }
  }

  private async identifyNewCodex(label: string, ref: SessionRef, paneId: string, binding: string, signal: AbortSignal) {
    // Codex can expose the first UUID only after a local /rename. Older or unavailable
    // stores keep using the verified live agent until herdr reports a native UUID.
    if (!existsSync(join(this.codexHome, "state_5.sqlite"))) return undefined;
    if (findCodexSession(this.codexHome, label, ref.cwd))
      throw new RunnerError("Codex reservation name already belongs to an indexed session.");
    await this.verifyForeground(ref, signal);
    try { await this.call(["agent", "prompt", label, "/rename " + label], signal, this.namespaceFor(ref.id)); }
    catch (error) {
      // Identification is best-effort; no turn prompt has been attempted.
      signal.throwIfAborted();
      if (!(error instanceof RunnerError)) throw error;
      return undefined;
    }
    mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(binding, paneId, { mode: 0o600, flag: "wx" });
    const deadline = Date.now() + 2_500;
    do {
      const id = findCodexSession(this.codexHome, label, ref.cwd);
      if (id) return id;
      await delay(100, undefined, { signal });
    } while (Date.now() < deadline);
    return undefined;
  }

  async ensure(ref: SessionRef, signal: AbortSignal, onUpdate: (current: SessionRef) => void,
    projectEnv?: ProjectMemoryEnvironment): Promise<SessionRef> {
    this.executable(ref.runner);
    const label = this.labelFor(ref.id);
    const layout = await this.layout(this.namespaceFor(ref.id), signal);
    const tabs = layout.tabs.filter(tab => tab.label === label);
    const matches = layout.panes.filter(p => tabs.some(t => t.tab_id === p.tab_id));
    if (tabs.length > 1 || (tabs.length && matches.length !== 1))
      throw new RunnerError("Ein reservation has an ambiguous pane.");
    const matched = matches[0];
    if (matched && (!matched.cwd || realpathSync(matched.cwd) !== realpathSync(ref.cwd)))
      throw new RunnerError("Reserved pane working directory differs from its registered project.");
    const found = matched?.pane_id;
    if ((ref.paneId && ref.paneId !== found && layout.panes.some(p => p.pane_id === ref.paneId)) ||
        layout.agents.some(a => a.name === label && a.pane_id !== found))
      throw new RunnerError("Reserved session moved; its pane could not be reconciled.");
    if (ref.paneId && ref.paneId !== found && !ref.nativeId)
      throw new RunnerError("Previous pane is missing and no verified native session ID is available.");
    const workspace = this.workspaceId(layout);
    const foreign = matched && tabs[0]?.workspace_id !== workspace;
    const existing = layout.agents.find(a => a.pane_id === found && a.agent);
    if (ref.requireLiveSession && (!ref.nativeId || !found || found !== ref.paneId || (ref.runner !== "omo" && !existing)))
      throw new RunnerError("The original pane and live native session are required for resend.");
    if (foreign && (ref.paneId !== found || (!ref.nativeId && (ref.runner === "omo" || !existing))))
      throw new RunnerError("Reservation outside the assigned workspace requires its recorded pane and session identity.");
    // A cleared or replaced conversation keeps the pane but reports another native ID (and loses its
    // name); compare identities before any readiness or interrupted-launch recovery.
    const reported = existing?.agent_session;
    if (ref.nativeId && reported?.agent === ref.runner && reported.kind === "id" && reported.value !== ref.nativeId)
      throw new RunnerError("Native session identity could not be verified.");
    const paneId = found ?? await this.createTab(label, ref, workspace, signal, projectEnv);
    const current = { ...ref, paneId };
    if (paneId !== ref.paneId) onUpdate(current);
    // A persisted pane without a live agent may have run previously. Never restart it as a fresh session.
    let start = !found || (!existing && !ref.paneId);
    if (found && ref.runner !== "omo" && !existing && ref.nativeId) start = true;
    const recovering = !!projectEnv && !foreign && !ref.requireLiveSession && ref.paneId === found &&
      existing?.agent === ref.runner && !existing.name;
    const nativeId = ref.runner === "omo"
      ? await this.ensureOmo(current, start, signal)
      : (await this.builtIn(current, label, start, signal, { project: projectEnv, recovering })).id;
    if (!nativeId || nativeId === ref.nativeId) return current;
    const verified = { ...current, nativeId };
    onUpdate(verified);
    return verified;
  }

  async capture(ref: SessionRef, signal: AbortSignal): Promise<SessionRef | undefined> {
    if (ref.runner === "omo" || !ref.paneId || ref.nativeId) return undefined;
    try {
      const { id } = await this.builtIn(ref, this.labelFor(ref.id), false, signal, { captureOnly: true });
      return id ? { ...ref, nativeId: id } : undefined;
    } catch { return undefined; } // Completion already has a valid result; identity is best-effort.
  }

  /** Observe the reservation without starting a replacement or sending a prompt. */
  async probe(ref: SessionRef, signal: AbortSignal): Promise<SessionHealth> {
    if (!ref.paneId) return "unknown";
    const layout = await this.layout(this.namespaceFor(ref.id), signal);
    if (!layout.panes.some(pane => pane.pane_id === ref.paneId)) return "gone";
    if (ref.runner === "omo") {
      try {
        const state = omoIdentity.parse(await this.omoRequest(ref, { command: "state" }, signal));
        if (!ref.nativeId) return "unknown";
        if (state.nativeId !== ref.nativeId) return "gone";
        return state.blocked ? "blocked" : "present";
      } catch (error) {
        signal.throwIfAborted();
        if (!missingSocket(error)) throw error;
        return await this.atShell(ref, ref.paneId, signal) ? "gone" : "unknown";
      }
    }
    const live = layout.agents.find(agent => agent.pane_id === ref.paneId);
    if (live?.launch_pending) return "unknown";
    if (!live?.agent) return await this.atShell(ref, ref.paneId, signal) ? "gone" : "unknown";
    if (live.agent !== ref.runner) return "gone";
    const native = live.agent_session;
    if (ref.nativeId && native?.agent === ref.runner && native.kind === "id" && uuid.safeParse(native.value).success) {
      if (native.value !== ref.nativeId) return "gone";
    } else if (live.name !== this.labelFor(ref.id)) {
      // A renamed agent without a comparable native ID is inconclusive.
      return "unknown";
    }
    if (live.agent_status === "blocked" || live.agent_status === "error") return "blocked";
    return ["idle", "working", "done"].includes(live.agent_status) ? "present" : "unknown";
  }

  async prompt(ref: SessionRef, text: string, signal: AbortSignal, turnKey?: string): Promise<void> {
    signal.throwIfAborted();
    if (!ref.paneId) throw new RunnerError("Session has no verified pane.");
    if (ref.runner === "omo") {
      if (!ref.nativeId) throw new RunnerError("Missing OMO native session identity.");
      try {
        z.object({ accepted: z.literal(true) }).parse(await this.omoRequest(ref, { command: "prompt", nativeId: ref.nativeId, text, turnKey }, signal));
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof Error && error.name === "AbortError") throw error;
        // A conflict is rejected by the bridge before it forwards the prompt.
        if (error instanceof OmoRequestError && error.status === 409)
          throw new RunnerError("OMO bridge rejected the prompt before admission.");
        if (missingSocket(error)) throw new RunnerError("OMO bridge could not verify the session.");
        if (error instanceof RunnerError && !(error instanceof OmoRequestError)) throw error;
        throw new DeliveryAmbiguousError();
      }
      return;
    }
    const { writerPid } = await this.builtIn(ref, this.labelFor(ref.id), false, signal);
    if (/[\x00-\x08\x0b-\x0c\x0e-\x1f\x7f]/.test(text))
      throw new RunnerError("Prompt contains unsupported terminal controls.");
    // This CLI parses a standalone "--" as prompt text. Keep leading dashes out of option position.
    const input = text.startsWith("-") ? "Ein\n" + text : text;
    await this.submitNative(ref, input, signal, writerPid);
  }

  private async verifyForeground(ref: SessionRef, signal: AbortSignal, launcher?: string[]) {
    if (!ref.paneId || ref.runner === "omo") throw new RunnerError("No native pane for prompt delivery.");
    const info = z.object({ process_info: processGroup }).safeParse(
      await this.call(["pane", "process-info", "--pane", ref.paneId], signal, this.namespaceFor(ref.id)));
    const foreground = info.success && foregroundAgent(info.data.process_info, ref.paneId, ref.runner);
    if (!foreground) throw new RunnerError("Cannot verify the foreground agent; no input sent.");
    if (launcher) {
      const group = info.data.process_info;
      const argv = group.foreground_processes.find(p => p.pid === group.foreground_process_group_id)?.argv;
      if (argv?.length !== launcher.length || !launcher.every((arg, i) => argv[i] === arg))
        throw new RunnerError("Cannot verify the project launcher; no input sent.");
    }
    return foreground;
  }

  private async submitNative(ref: SessionRef, input: string, signal: AbortSignal, writerPid: number | undefined) {
    // Neither a pane ID nor an agent name pins the native session at the terminal write.
    if (ref.requireLiveSession) throw new RunnerError("herdr cannot condition input on the original native session.");
    const foreground = await this.verifyForeground(ref, signal);
    if (writerPid !== undefined && writerPid !== foreground.pid) throw new RunnerError("Codex writer identity changed.");
    try { await this.call(["agent", "prompt", this.labelFor(ref.id), input], signal, this.namespaceFor(ref.id)); }
    catch (error) {
      signal.throwIfAborted();
      if (error instanceof Error && error.name === "AbortError") throw error;
      throw new DeliveryAmbiguousError();
    }
  }

  private async correction(ref: SessionRef, input: object, signal: AbortSignal): Promise<SteerStatus> {
    if (ref.runner !== "omo") return "unsupported";
    if (!ref.nativeId || !ref.paneId) return "unavailable";
    try {
      const result = await this.omoRequest(ref, { ...input, nativeId: ref.nativeId }, signal);
      return z.object({ status: steerStatus }).parse(result).status;
    } catch {
      signal.throwIfAborted();
      return "uncertain";
    }
  }

  steer(ref: SessionRef, turnKey: string, correction: CorrectionInput, signal: AbortSignal) {
    return this.correction(ref, { command: "steer", turnKey, ...correction }, signal);
  }

  inspectSteer(ref: SessionRef, turnKey: string, id: number, signal: AbortSignal) {
    return this.correction(ref, { command: "steer_status", turnKey, id }, signal);
  }
}
