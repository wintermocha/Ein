import { setTimeout as delay } from "node:timers/promises";
import { graphemes, readPaneFrame, type PaneFrame } from "./pane-frame";
import { basename, isAbsolute } from "node:path";
import { childEnvironment, runCommand } from "./process";
import { createPrompt } from "./prompt";

// Contract inspected in herdrdev/herdr e8d7d970 (TUI 0.9.5):
// src/app/api/panes.rs sends pane.send_text as raw bytes. It does NOT paste-escape
// newlines. src/app/api/agents.rs owns the ordered paste + Enter submission.
// Keep draft input on one line until Herdr offers a guarded non-submitting paste.
export type HerdrDeliveryMode = "draft" | "submit";
export type HerdrAgentKind = "claude" | "codex" | "agy" | "opencode";
export type PreparedHerdrText = { text: string; normalized: boolean };
export type HerdrTargetOptions = {
  /** Explicit pane ID or unique live agent name; never the changing UI focus. */
  target: string;
  executable?: string;
  session?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
};

/** Opaque, process-local binding returned by captureHerdrTarget before recording. */
export type HerdrTarget = Readonly<{
  requestedTarget: string;
  paneId: string;
  terminalId: string;
  agent: HerdrAgentKind;
  cwd?: string;
}>;

type JsonObject = Record<string, unknown>;
type Route = { executable: string; prefix: string[]; env: NodeJS.ProcessEnv };
type Snapshot = {
  paneId: string;
  terminalId: string;
  agent: HerdrAgentKind;
  cwd?: string;
  nativeSession: string;
  processIdentity: string;
};
type Binding = { route: Route; snapshot: Snapshot; attempted: boolean };

const bindings = new WeakMap<HerdrTarget, Binding>();
const kinds = new Set<HerdrAgentKind>(["claude", "codex", "agy", "opencode"]);
const MAX_TEXT_BYTES = 16 * 1024;
const TIMEOUT_MS = 10_000;
const unsafeControls = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u;
const safeIdentifier = /^[A-Za-z0-9][A-Za-z0-9:_.-]{0,255}$/u;

function object(value: unknown, label: string): JsonObject {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Herdr ${label} 응답 형식이 다릅니다. TUI 0.9.5 호환 CLI를 확인하세요.`);
  }
  return value as JsonObject;
}

function identifier(value: unknown, label: string): string {
  if (typeof value !== "string" || !safeIdentifier.test(value)) {
    throw new Error(`Herdr ${label} 식별자를 확인할 수 없습니다.`);
  }
  return value;
}

function positiveId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function responseResult(output: string): JsonObject {
  let response: JsonObject;
  try { response = object(JSON.parse(output), "JSON"); }
  catch { throw new Error("Herdr JSON 응답을 확인할 수 없습니다. TUI 0.9.5 호환 CLI가 필요합니다."); }
  if (response.error !== undefined) {
    // Never echo provider/pane error messages, which may contain the draft.
    const error = object(response.error, "error");
    const code = typeof error.code === "string" && /^[a-z0-9_]{1,80}$/u.test(error.code)
      ? ` (${error.code})` : "";
    throw new Error(`Herdr 요청이 거절되었습니다${code}.`);
  }
  return object(response.result, "result");
}

async function call(route: Route, args: string[], signal?: AbortSignal): Promise<string> {
  return runCommand([route.executable, ...route.prefix, ...args], {
    env: route.env, timeoutMs: TIMEOUT_MS, ...(signal ? { signal } : {}),
  });
}

function routeFor(options: Omit<HerdrTargetOptions, "target">): Route {
  const source = { ...(options.env ?? process.env) };
  const executable = options.executable ?? source.HERDR_BIN_PATH ?? "herdr";
  if (!executable || /[\x00-\x1f\x7f]/u.test(executable)) {
    throw new Error("Herdr 실행 파일 경로가 올바르지 않습니다.");
  }
  const env = childEnvironment(source);
  const prefix: string[] = [];
  if (options.session !== undefined) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u.test(options.session)) {
      throw new Error("Herdr session 이름이 올바르지 않습니다.");
    }
    prefix.push("--session", options.session);
    env.HERDR_SESSION = options.session;
    // An explicit named session must not inherit another plugin's socket.
  } else {
    for (const name of ["HERDR_SOCKET_PATH", "HERDR_SESSION"]) {
      const value = source[name];
      if (value !== undefined) {
        if (!value || /[\x00-\x1f\x7f]/u.test(value)) {
          throw new Error(`Herdr ${name} 설정이 올바르지 않습니다.`);
        }
        env[name] = value;
      }
    }
  }
  return { executable, prefix, env: Object.freeze(env) };
}

function commandName(value: string): string {
  return basename(value.replaceAll("\\", "/")).toLowerCase().replace(/\.(?:exe|cmd|js|mjs|cjs)$/u, "");
}

function isOmo(value: string): boolean {
  return /(?:^|[\s/\\])(?:omo(?:\.(?:exe|js|ts))?|__omo-bridge|herdr-omo\.(?:js|ts))(?:$|\s)/iu.test(value);
}

function nativeKind(value: string): HerdrAgentKind | undefined {
  const name = commandName(value);
  if (/^codex-(aarch64|x86_64)-/.test(name)) return "codex";
  if (kinds.has(name as HerdrAgentKind)) return name as HerdrAgentKind;
  if (name === "claude-code") return "claude";
  if (name === "antigravity") return "agy";
  if (name === "opencode2") return "opencode";
  if (/(?:^|\/)@anthropic-ai\/claude-code\/cli\.(?:js|mjs)$/u.test(value)) return "claude";
  return undefined;
}

function firstOperand(args: string[]): string | undefined {
  // Known native options can precede a headless subcommand. Do not mistake a
  // model/profile/config value for that command (Codex -p is a profile).
  const takesValue = new Set(["--model", "-m", "--profile", "-p", "--config", "-c", "--cd", "-C",
    "--sandbox", "-s", "--ask-for-approval", "-a", "--add-dir", "--enable", "--disable",
    "--local-provider", "--remote", "--remote-auth-token-env", "--log-level", "--port", "--hostname"]);
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--") return undefined;
    if (takesValue.has(arg)) { index++; continue; }
    if (!arg.startsWith("-")) return arg;
  }
  return undefined;
}

function foreground(result: JsonObject, paneId: string, expected: HerdrAgentKind, fallbackCwd: unknown) {
  const info = object(result.process_info, "process_info");
  if (identifier(info.pane_id, "process pane") !== paneId) {
    throw new Error("Herdr pane 대상이 변경되었습니다. 다시 시작하세요.");
  }
  if (!positiveId(info.shell_pid) || !positiveId(info.foreground_process_group_id)
      || !Array.isArray(info.foreground_processes) || info.foreground_processes.length > 256) {
    throw new Error("Herdr foreground 프로세스를 확인할 수 없어 입력하지 않았습니다.");
  }
  const native: { pid: number; name: string; argv0: string; argv: string[] }[] = [];
  const directories = new Set<string>();
  for (const entry of info.foreground_processes) {
    const proc = object(entry, "foreground process");
    if (!positiveId(proc.pid) || typeof proc.name !== "string") {
      throw new Error("Herdr foreground 프로세스 응답이 올바르지 않습니다.");
    }
    const argv0 = typeof proc.argv0 === "string" ? proc.argv0 : "";
    const argv = proc.argv;
    if (argv !== undefined && (!Array.isArray(argv) || argv.length > 512
        || argv.some(arg => typeof arg !== "string" || arg.length > 64 * 1024))) {
      throw new Error("Herdr foreground argv를 확인할 수 없습니다.");
    }
    const args = (argv ?? []) as string[];
    if ([proc.name, argv0, ...args].some(isOmo)
        || (typeof proc.cmdline === "string" && isOmo(proc.cmdline))) {
      throw new Error("OMO observer pane에는 입력할 수 없습니다. 기존 OMO RPC adapter가 필요합니다.");
    }
    const namedKind = nativeKind(proc.name) ?? nativeKind(argv0) ?? nativeKind(args[0] ?? "");
    const runtime = ["node", "bun", "deno"].includes(commandName(argv0 || args[0] || proc.name));
    const scriptKind = runtime && args[1] ? nativeKind(args[1]) : undefined;
    if ((namedKind ?? scriptKind) !== expected) continue;
    if (args.length === 0) {
      throw new Error("에이전트의 foreground argv가 없어 interactive 실행을 확인할 수 없습니다.");
    }
    const flags = args.slice(scriptKind ? 2 : 1);
    const headless = flags.some((arg, index) =>
      ["--print", "--headless", "--rpc", "--input-format", "--output-format"].includes(arg)
      // Codex -p selects a profile; Claude/agy -p selects non-interactive output.
      || ((expected === "claude" || expected === "agy") && arg === "-p")
      || (expected === "agy" && (arg === "--prompt" || arg.startsWith("--prompt=")))
      || /^(?:--print|--headless|--rpc|--input-format|--output-format)=/u.test(arg)
      || (arg === "--mode" && flags[index + 1] === "rpc") || arg === "--mode=rpc")
      || (expected === "codex" && ["exec", "e", "app-server"].includes(firstOperand(flags) ?? ""))
      || (expected === "opencode" && ["run", "serve", "web", "acp"].includes(firstOperand(flags) ?? ""));
    if (headless) throw new Error("Headless/RPC 프로세스에는 터미널 초안을 입력할 수 없습니다.");
    if (typeof proc.cwd === "string") directories.add(proc.cwd);
    native.push({ pid: proc.pid, name: proc.name, argv0, argv: args });
  }
  if (native.length === 0) {
    throw new Error("등록된 에이전트가 실제 foreground 프로세스인지 확인할 수 없어 입력하지 않았습니다.");
  }
  native.sort((a, b) => a.pid - b.pid);
  const cwd = directories.size === 0 ? fallbackCwd : directories.size === 1 ? [...directories][0] : undefined;
  return { processIdentity: JSON.stringify({ shell: info.shell_pid, group: info.foreground_process_group_id, native }),
    ...(typeof cwd === "string" && isAbsolute(cwd) ? { cwd } : {}) };
}

async function inspect(route: Route, target: string, signal?: AbortSignal): Promise<Snapshot> {
  const result = responseResult(await call(route, ["agent", "get", target], signal));
  const agent = object(result.agent, "agent");
  if (typeof agent.agent !== "string" || !kinds.has(agent.agent as HerdrAgentKind)) {
    throw new Error("Claude/Codex/agy/OpenCode의 interactive agent pane만 지원합니다. OMO와 일반 shell은 지원하지 않습니다.");
  }
  if (agent.launch_pending === true || agent.interactive_ready === false || !["idle", "done"].includes(String(agent.agent_status))) {
    throw new Error("에이전트가 idle/done 입력 대기 상태가 아닙니다. 작업이나 승인 화면을 마친 뒤 다시 시작하세요.");
  }
  const paneId = identifier(agent.pane_id, "pane");
  const terminalId = identifier(agent.terminal_id, "terminal");
  let nativeSession = "";
  if (agent.agent_session != null) {
    const session = object(agent.agent_session, "agent_session");
    if ([session.source, session.agent, session.kind, session.value]
      .some(value => typeof value !== "string" || value.length > 4096)) {
      throw new Error("Herdr native session 응답을 확인할 수 없습니다.");
    }
    nativeSession = JSON.stringify([session.source, session.agent, session.kind, session.value]);
  }
  const processes = responseResult(await call(route, ["pane", "process-info", "--pane", paneId], signal));
  return { paneId, terminalId, agent: agent.agent as HerdrAgentKind, nativeSession,
    ...foreground(processes, paneId, agent.agent as HerdrAgentKind, agent.foreground_cwd) };
}

export async function pickHerdrTarget(options: Omit<HerdrTargetOptions, "target">): Promise<HerdrTarget> {
  const route = routeFor(options);
  const result = responseResult(await call(route, ["agent", "list"], options.signal));
  if (!Array.isArray(result.agents)) throw new Error("Herdr 에이전트 목록을 읽을 수 없습니다.");
  const choices = result.agents.map(item => object(item, "agent")).filter(agent =>
    kinds.has(agent.agent as HerdrAgentKind) && ["idle", "done"].includes(String(agent.agent_status)) &&
    agent.interactive_ready !== false && agent.launch_pending !== true);
  if (!choices.length) throw new Error("이 세션에 입력 대기 중인 에이전트가 없습니다.");
  for (const [index, pane] of choices.entries()) {
    console.error(`${index + 1}. ${identifier(pane.pane_id, "pane")}  ${pane.agent}  ${pane.name ? identifier(pane.name, "name") : ""}`);
  }
  const prompt = createPrompt(process.stdin, process.stderr, options.signal);
  try {
    const answer = (await prompt.question("받을 에이전트 번호 (Enter로 취소): ")).trim();
    if (!answer) throw new DOMException("대상 선택을 취소했습니다.", "AbortError");
    const pane = /^\d+$/.test(answer) && choices[Number(answer) - 1];
    if (!pane) throw new Error("목록에 있는 번호를 지정하세요.");
    const target = await captureHerdrTarget({ ...options, target: identifier(pane.pane_id, "pane") });
    const session = pane.agent_session == null ? undefined : object(pane.agent_session, "agent_session");
    const native = session ? JSON.stringify([session.source, session.agent, session.kind, session.value]) : "";
    if (target.terminalId !== pane.terminal_id || target.agent !== pane.agent || bindings.get(target)?.snapshot.nativeSession !== native)
      throw new Error("선택하는 동안 대상 에이전트가 바뀌었습니다.");
    return target;
  } finally { prompt.close(); }
}

/** Capture once before recording. CLI output must match the documented TUI schema. */
export async function captureHerdrTarget(options: HerdrTargetOptions): Promise<HerdrTarget> {
  const requestedTarget = identifier(options.target, "target");
  const route = routeFor(options);
  const snapshot = await inspect(route, requestedTarget, options.signal);
  const target: HerdrTarget = Object.freeze({ requestedTarget, paneId: snapshot.paneId,
    terminalId: snapshot.terminalId, agent: snapshot.agent, ...(snapshot.cwd ? { cwd: snapshot.cwd } : {}) });
  bindings.set(target, { route, snapshot, attempted: false });
  return target;
}

/** Return the exact text to preview; calling this again is idempotent. */
export function prepareHerdrText(input: string, mode: HerdrDeliveryMode = "draft"): PreparedHerdrText {
  if (mode !== "draft" && mode !== "submit") throw new Error("Herdr mode는 draft 또는 submit이어야 합니다.");
  if (typeof input !== "string" || !input.isWellFormed() || unsafeControls.test(input)) {
    throw new Error("입력에 허용되지 않는 터미널 제어 문자 또는 잘못된 Unicode가 있습니다.");
  }
  if (Buffer.byteLength(input, "utf8") > MAX_TEXT_BYTES) {
    throw new Error("음성 초안은 UTF-8 16 KiB 이하로 나누어 입력하세요.");
  }
  let text = input.replace(/\r\n?|[\u2028\u2029]/gu, "\n").replaceAll("\t", " ");
  if (mode === "draft") text = text.replace(/\n+/gu, " ");
  text = text.trim();
  if (!text) throw new Error("빈 초안은 전송할 수 없습니다.");
  // Herdr's current operands are verbatim; prefixing also protects older parsers.
  // Do not insert a '--' argv separator: some Herdr versions treat it as text.
  if (text.startsWith("-")) text = ` ${text}`;
  if (Buffer.byteLength(text, "utf8") > MAX_TEXT_BYTES) {
    throw new Error("정리된 음성 초안은 UTF-8 16 KiB 이하로 나누어 입력하세요.");
  }
  return { text, normalized: text !== input };
}

/** One write attempt, after revalidating the originally captured pane occupant. */
export async function deliverHerdrText(
  target: HerdrTarget,
  input: string,
  mode: HerdrDeliveryMode = "draft",
  signal?: AbortSignal,
): Promise<PreparedHerdrText> {
  const prepared = prepareHerdrText(input, mode);
  const binding = bindings.get(target);
  if (!binding) throw new Error("captureHerdrTarget으로 먼저 대상을 고정하세요.");
  if (binding.attempted) throw new Error("이미 전달을 시도한 초안입니다. pane을 확인한 뒤 새로 시작하세요.");
  const current = await inspect(binding.route, target.paneId, signal);
  if (JSON.stringify(current) !== JSON.stringify(binding.snapshot)) {
    throw new Error("녹음 중 pane/에이전트/session/프로세스가 변경되어 입력하지 않았습니다. 다시 시작하세요.");
  }
  // Another caller may have completed its checks while this one was awaiting CLI output.
  if (binding.attempted) throw new Error("이미 전달을 시도한 초안입니다. pane을 확인한 뒤 새로 시작하세요.");
  binding.attempted = true;
  // No focus, send-keys, shell command, fallback, or retry. A failed write can
  // have partially reached the PTY; the caller must inspect before a new attempt.
  // The CLI has no compare-and-swap identity guard; revalidation narrows but does
  // not eliminate the race between these reads and the final write.
  const command = mode === "draft" ? ["pane", "send-text"] : ["agent", "prompt"];
  const output = await call(binding.route, [...command, target.paneId, prepared.text], signal);
  if (output.trim()) responseResult(output);
  return prepared;
}

export interface HerdrPaneEditor {
  readonly context: string;
  update(text: string, signal?: AbortSignal): Promise<void>;
  commit(text: string, mode: HerdrDeliveryMode, signal?: AbortSignal): Promise<void>;
  cancel(signal?: AbortSignal): Promise<void>;
}

// Compare through the row that closes the composer, so input that wraps past the end is seen.
function sameComposer(before: PaneFrame, after: PaneFrame, firstRow: number, lastRow: number): boolean {
  return before.width === after.width && before.height === after.height
    && before.x === after.x && before.y === after.y && before.left === after.left && before.right === after.right
    && before.rows.slice(firstRow, lastRow + 2).every((row, index) => row === after.rows[firstRow + index]);
}

// Match the insertion ending at the observed cursor. TUI soft wraps can add
// indentation and drop the separating space at a word boundary. Record every
// matched row verbatim for the next pre-write check.
function insertedAtCursor(frame: PaneFrame, prefix: string, text: string): number | undefined {
  const expected = prefix + text;
  if (frame.left === expected) return frame.y;
  if (!text || !frame.y) return;
  let rendered = frame.left.trimStart();
  for (let y = frame.y - 1; y >= 0; y--) {
    const row = frame.rows[y] ?? "";
    const first = row + rendered;
    const spaced = row + " " + rendered;
    if (first === expected || spaced === expected) return y;
    if (expected.endsWith(first.trimStart())) rendered = first.trimStart();
    else if (expected.endsWith(spaced.trimStart())) rendered = spaced.trimStart();
    else return;
  }
}

// The original right side must still end the composer, followed by the same row that closed
// it before the write. Anything after it is new user input, even when that side was empty or
// filled its row, so a frame whose end cannot be confirmed never becomes the editor's baseline.
function suffixEndRow(frame: PaneFrame, suffix: string, closing: string): number | undefined {
  let remaining = suffix.trimEnd();
  for (let y = frame.y; y < frame.height; y++) {
    // With no original right side, a dim one is the agent's placeholder, not composer text.
    const row = y === frame.y ? (frame.dimRight && !remaining ? "" : frame.right) : (frame.rows[y] ?? "").trimStart();
    if (row === remaining) return y + 1 < frame.height && frame.rows[y + 1] === closing ? y : undefined;
    if (!remaining.startsWith(row)) return;
    remaining = remaining.slice(row.length).trimStart();
  }
}

function paneContext(recent: string, visible: string, frame: PaneFrame | undefined, agent: HerdrAgentKind): string {
  const banner = {
    codex: /^(?:OpenAI Codex\s*$|[^\n]*>_ OpenAI Codex \(v[\d.]+\))/gmu,
    claude: /^.*Claude Code v\d[^\n]*$/gm,
    agy: /^\s*Antigravity(?: CLI)?(?: v[\d.]+)?\s*$/gim,
    opencode: /^\s*OpenCode(?: v[\d.]+)?\s*$/gim,
  }[agent];
  // A long-running conversation may have scrolled its banner outside the read window.
  const turn = agent === "codex" ? /^› \S/mu : agent === "claude" ? /^❯ \S/mu : undefined;
  const start = [...recent.matchAll(banner)].at(-1)?.index ?? turn?.exec(recent)?.index;
  const visibleStart = [...visible.matchAll(banner)].at(-1)?.index;
  const viewport = visible.slice(visibleStart ?? 0).trimEnd();
  const history = start === undefined ? "" : recent.slice(start).trimEnd();
  const transcript = history.endsWith(viewport) ? history : [history, viewport].filter(Boolean).join("\n");
  const tail = Array.from(transcript).slice(-4096).join("");
  const input = frame?.rows[frame.y]?.trimEnd();
  if (!input || tail.includes(input)) return tail;
  return Array.from(tail + "\n" + input).slice(-4096).join("");
}

const changedComposer = () => new Error("입력창 내용 또는 커서가 바뀌어 음성 입력을 멈췄습니다. 현재 초안을 확인하세요.");

export async function createHerdrPaneEditor(target: HerdrTarget, signal?: AbortSignal): Promise<HerdrPaneEditor> {
  const binding = bindings.get(target);
  if (!binding || binding.attempted) throw new Error("새로 고정한 Herdr 대상이 필요합니다.");
  const { route, snapshot } = binding;
  const verify = async (stop?: AbortSignal) => {
    if (JSON.stringify(await inspect(route, target.paneId, stop)) !== JSON.stringify(snapshot)) throw changedComposer();
  };
  await verify(signal);
  if (binding.attempted) throw changedComposer();
  binding.attempted = true;
  const observe = (stop?: AbortSignal) => readPaneFrame(
    [route.executable, ...route.prefix, "terminal", "session", "observe", target.terminalId], route.env, stop);
  const visible = (stop?: AbortSignal) => call(route, ["pane", "read", target.paneId, "--source", "visible"], stop);
  // Ask for native scrollback only once, before binding the editor to the restored viewport.
  let recent = "";
  try { recent = await call(route, ["pane", "read", target.paneId, "--source", "recent-unwrapped", "--lines", "64"], signal); }
  catch { signal?.throwIfAborted(); }
  let frame = await observe(signal);
  const screen = frame ? frame.rows.join("\n").trimEnd() : await visible(signal);
  await verify(signal);
  const context = paneContext(recent, screen, frame, target.agent);
  const placeholder = frame?.dimRight && /^\s*[›❯>]\s*$/u.test(frame.left);
  const suffix = placeholder ? "" : frame?.right ?? "";
  const prefix = frame?.left ?? "";
  let firstRow = frame?.y ?? 0;
  let lastRow = firstRow;
  let owned = "";
  let closed = false;
  let busy = false;

  async function exclusive(work: () => Promise<void>) {
    if (closed || busy) throw new Error("이 음성 입력이 종료되었거나 갱신 중입니다.");
    busy = true;
    try { await work(); } finally { busy = false; }
  }

  async function guard(stop?: AbortSignal) {
    try {
      await verify(stop);
      if (frame) {
        // Without a visible row closing the composer, input past its end could not be seen,
        // so neither another write nor a submit may proceed.
        if (lastRow + 1 >= frame.height) throw changedComposer();
        const now = await observe(stop);
        if (!now || !sameComposer(frame, now, firstRow, lastRow)) throw changedComposer();
      } else if (await visible(stop) !== screen) throw changedComposer();
    } catch (error) {
      if (!stop?.aborted) closed = true;
      throw error;
    }
    stop?.throwIfAborted();
  }

  async function replace(next: string, stop?: AbortSignal) {
    await guard(stop);
    if (next === owned) return;
    const previous = graphemes(owned), following = graphemes(next);
    let keep = 0;
    while (keep < previous.length && previous[keep] === following[keep]) keep++;
    const remove = previous.length - keep;
    const insert = following.slice(keep).join("");
    // A combining mark on the left edge could make one Backspace consume
    // pre-existing input. Confirm the boundary using the original text.
    if (next && (graphemes(prefix + next).length !== graphemes(prefix).length + following.length
        || graphemes(next + suffix).length !== following.length + graphemes(suffix).length)) {
      throw changedComposer();
    }
    // guard() confirmed that the row closing the composer is visible; its echo check needs it.
    const closing = frame?.rows[lastRow + 1];
    if (closing === undefined) {
      closed = true;
      throw changedComposer();
    }
    const payload = "\x7f".repeat(remove) + (insert ? "\x1b[200~" + insert + "\x1b[201~" : "");
    // When a write may have reached the PTY, seal the editor until an echo
    // confirms its new span. Never replay a failed write, including on cancel.
    closed = true;
    const output = await call(route, ["pane", "send-text", target.paneId, payload]);
    if (output.trim()) responseResult(output);
    const deadline = Date.now() + 1800;
    do {
      const now = await observe();
      const start = now && insertedAtCursor(now, prefix, next);
      const end = now && suffixEndRow(now, suffix, closing);
      if (now && start !== undefined && end !== undefined) {
        frame = now;
        firstRow = start;
        lastRow = end;
        owned = next;
        closed = false;
        return;
      }
      await delay(35);
    } while (Date.now() < deadline);
    throw changedComposer();
  }

  return {
    context,
    update(text, stop) {
      return exclusive(async () => {
        if (frame) await replace(text.trim() ? prepareHerdrText(text).text : "", stop);
      });
    },
    commit(text, mode, stop) {
      return exclusive(async () => {
        const prepared = prepareHerdrText(text, mode);
        if (frame && mode === "draft") await replace(prepared.text, stop);
        else {
          if (owned) await replace("", stop);
          await guard(stop);
          closed = true;
          const command = mode === "submit" ? ["agent", "prompt"] : ["pane", "send-text"];
          const output = await call(route, [...command, target.paneId, prepared.text]);
          if (output.trim()) responseResult(output);
        }
        closed = true;
      });
    },
    cancel(stop) {
      if (closed) return Promise.resolve();
      return exclusive(async () => {
        if (owned) await replace("", stop);
        closed = true;
      });
    },
  };
}
