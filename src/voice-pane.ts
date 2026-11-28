import { basename } from "node:path";
import { z } from "zod";
import { SetupError } from "./config";
import { askSetup } from "./setup-prompt";
import { runVoiceProcess } from "./voice-process";

const paneId = z.string().regex(/^w[1-9]\d*:p[1-9]\d*$/);
const agentInfo = z.object({
  pane_id: paneId, terminal_id: z.string().min(1), name: z.string().nullish(), agent: z.string().nullable(),
  agent_session: z.object({ agent: z.string(), kind: z.string(), value: z.string() }).nullish(),
  interactive_ready: z.boolean().optional(), launch_pending: z.boolean().optional(), agent_status: z.string(),
});
type Agent = z.output<typeof agentInfo>;
type VoicePane = Agent & { readonly foreground: number };
const supported = new Set(["codex", "claude", "agy", "opencode"]);
const processInfo = z.object({ result: z.object({ process_info: z.object({
  pane_id: paneId, foreground_process_group_id: z.number().int().positive(),
  foreground_processes: z.array(z.object({ name: z.string(), argv0: z.string().nullish(), argv: z.array(z.string()).optional() })),
}) }) });

async function herdr(args: string[], signal: AbortSignal) {
  const data = await runVoiceProcess(["herdr", ...args], AbortSignal.any([signal, AbortSignal.timeout(10_000)]));
  try { const result: unknown = JSON.parse(data); return result; }
  catch { throw new SetupError("Herdr 응답을 읽을 수 없습니다. Herdr 버전과 세션을 확인하세요."); }
}

function sameAgent(a: Agent, b: Agent) {
  return a.pane_id === b.pane_id && a.terminal_id === b.terminal_id && a.agent === b.agent && a.name === b.name &&
    JSON.stringify(a.agent_session) === JSON.stringify(b.agent_session);
}

export async function chooseVoicePane(signal: AbortSignal): Promise<VoicePane> {
  const list = z.object({ result: z.object({ agents: z.array(agentInfo) }) }).safeParse(await herdr(["agent", "list"], signal));
  if (!list.success) throw new SetupError("Herdr에서 에이전트 목록을 읽을 수 없습니다.");
  const choices = list.data.result.agents.filter(item => item.agent && supported.has(item.agent));
  if (!choices.length) throw new SetupError("이 Herdr 세션에 음성 입력을 받을 에이전트가 없습니다.");
  for (const [i, pane] of choices.entries()) console.error(`${i + 1}. ${pane.pane_id}  ${pane.agent}  ${pane.name ?? ""}`);
  const choice = await askSetup("받을 에이전트 번호 (Enter로 취소):", signal);
  const pane = /^\d+$/.test(choice) && choices[Number(choice) - 1];
  if (!pane) throw new SetupError("대상 선택을 취소했습니다.");
  const current = await getVoicePane(pane.pane_id, signal);
  if (!sameAgent(pane, current)) throw new SetupError("선택하는 동안 대상 에이전트가 바뀌었습니다.");
  return current;
}

export async function getVoicePane(id: string, signal: AbortSignal): Promise<VoicePane> {
  if (!paneId.safeParse(id).success) throw new SetupError("Herdr pane ID를 지정하세요 (예: w1:p2).");
  const result = z.object({ result: z.object({ agent: agentInfo }) }).safeParse(await herdr(["agent", "get", id], signal));
  if (!result.success) throw new SetupError("Herdr에서 대상 에이전트 정보를 읽을 수 없습니다.");
  const pane = result.data.result.agent;
  if (pane.pane_id !== id || !pane.agent || !supported.has(pane.agent))
    throw new SetupError("Claude, Codex, Antigravity 또는 OpenCode의 대화형 pane을 선택하세요.");
  if (pane.agent_status === "blocked" || pane.launch_pending || pane.interactive_ready === false)
    throw new SetupError("대상 에이전트가 입력을 받을 준비가 되지 않았습니다.");
  // Hook-reported agent labels can outlive the foreground process, including after it returns to a shell.
  const processes = processInfo.safeParse(await herdr(["pane", "process-info", "--pane", id], signal));
  const info = processes.data?.result.process_info;
  const matches = (path: string) => {
    const name = basename(path);
    return name === pane.agent || name === pane.agent + ".js" || (pane.agent === "codex" && /^codex-(aarch64|x86_64)-/.test(name));
  };
  if (!info || info.pane_id !== id || !info.foreground_processes.some(proc =>
    matches(proc.name) || (proc.argv0 && matches(proc.argv0)) ||
    (["node", "bun"].includes(basename(proc.name)) && proc.argv?.[1] && matches(proc.argv[1]))))
    throw new SetupError("대상 pane의 전경에서 에이전트를 찾을 수 없습니다.");
  return { ...pane, foreground: info.foreground_process_group_id };
}

export async function deliverVoice(pane: VoicePane, draft: string, mode: "agent-prompt" | "pane-send-text", signal: AbortSignal) {
  const current = await getVoicePane(pane.pane_id, signal);
  if (!sameAgent(pane, current) || current.foreground !== pane.foreground)
    throw new SetupError("녹음 중 대상 에이전트가 바뀌어 전송을 중단했습니다.");
  const insert = mode === "pane-send-text";
  const text = insert ? draft.replace(/\s*[\r\n\t\u2028\u2029]+\s*/gu, " ") : draft;
  const target = !insert && pane.name ? pane.name : pane.pane_id;
  await runVoiceProcess(["herdr", ...(insert ? ["pane", "send-text"] : ["agent", "prompt"]), target,
    text.startsWith("-") ? " " + text : text], AbortSignal.any([signal, AbortSignal.timeout(10_000)]));
}
