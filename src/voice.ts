import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs, stripVTControlCharacters } from "node:util";
import { z } from "zod";
import { einCommand } from "./cli-invocation";
import { SetupError } from "./config";
import { askSetup, hasSetupTerminal } from "./setup-prompt";
import { checkCleanup, cleanTranscript, cleanupSchema } from "./voice-cleanup";
import { chooseVoicePane, deliverVoice, getVoicePane } from "./voice-pane";
import { checkBinary, voicePath } from "./voice-process";
import { recordVoice } from "./voice-record";
import { checkStt, sttSchema, transcribe } from "./voice-stt";

const help = `Ein 음성 입력
  ${einCommand} voice doctor [--config FILE] [--target PANE_ID]
  ${einCommand} voice record [--config FILE] [--target PANE_ID | --pick] [--review]

Enter로 녹음을 마치고 Ctrl+C로 취소합니다. 기본 녹음 한도는 120초입니다.
대상을 생략하면 결과를 터미널에 출력합니다. --pick은 Herdr 팝업에서 대상을 고를 때 사용합니다.
기본 설정 파일은 ~/.config/ein/voice.json입니다.`;

const duration = z.number().int().min(1).max(120);
const voiceConfig = z.strictObject({
  recording: z.strictObject({
    binary: z.string().trim().min(1).default("rec"), maxSeconds: duration.optional(), seconds: duration.optional(),
  }).prefault({}),
  stt: sttSchema,
  cleanup: cleanupSchema.optional(),
  herdr: z.strictObject({
    delivery: z.enum(["agent-prompt", "pane-send-text"]).default("agent-prompt"), review: z.boolean().default(false),
  }).prefault({}),
  hints: z.array(z.string().trim().min(1).max(200)).max(100).default(["Ein", "아인", "Herdr", "Sniffer"]),
  timeoutMs: z.number().int().min(1).max(2_147_483_647).default(120_000),
});

async function loadVoiceConfig(file: string | undefined) {
  let data: unknown = {};
  try { data = JSON.parse(await readFile(voicePath(file ?? "~/.config/ein/voice.json"), "utf8")); }
  catch (error) {
    if (file !== undefined || !(error instanceof Error && "code" in error && error.code === "ENOENT"))
      throw new SetupError("음성 설정 JSON 파일을 읽을 수 없습니다. --config 경로와 내용을 확인하세요.");
  }
  const result = voiceConfig.safeParse(data);
  if (!result.success) throw new SetupError(`음성 설정 오류 (${result.error.issues[0]?.path.join(".") || "voice.json"}).`);
  return result.data;
}

function plainText(text: string): string {
  const value = stripVTControlCharacters(text).replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/gu, "").trim();
  if (!value || Buffer.byteLength(value) > 64 * 1024) throw new SetupError("전송할 문장이 비어 있거나 너무 깁니다.");
  return value;
}

async function reviewDraft(directory: string, transcript: string, draft: string, signal: AbortSignal, action: string) {
  console.error(`전사 원문\n${transcript}`);
  for (;;) {
    console.error(`\n정리된 문장\n${draft}\n`);
    const choice = await askSetup(`[s] ${action}  [e] vi로 수정  [q/Enter] 취소:`, signal);
    if (choice === "s") return draft;
    if (!choice || choice === "q") return;
    if (choice !== "e") continue;
    const path = join(directory, "draft.txt");
    await writeFile(path, draft + "\n", { mode: 0o600 });
    signal.throwIfAborted();
    const editor = Bun.spawn(["vi", "-n", "-i", "NONE", "-u", "NONE", "--", path], {
      stdin: "inherit", stdout: "inherit", stderr: "inherit", signal,
    });
    const code = await editor.exited;
    signal.throwIfAborted();
    if (code !== 0) throw new SetupError("편집기를 종료해 전송을 취소했습니다.");
    draft = plainText(await readFile(path, "utf8"));
  }
}

async function voice(args: string[], signal: AbortSignal) {
  const [command, ...flags] = args;
  if (!command || args.includes("--help") || args.includes("-h")) { console.log(help); return; }
  if (command !== "record" && command !== "doctor") throw new SetupError(help);
  let options;
  try {
    options = parseArgs({ args: flags, options: {
      config: { type: "string" }, target: { type: "string" }, pick: { type: "boolean" }, review: { type: "boolean" },
    }, strict: true }).values;
  } catch { throw new SetupError(help); }
  if ((options.pick && options.target !== undefined) || options.target === "" ||
      (command === "doctor" && (options.pick || options.review))) throw new SetupError(help);
  const config = await loadVoiceConfig(options.config);
  const review = options.review || config.herdr.review;
  if ((options.pick || (review && command === "record")) && !hasSetupTerminal())
    throw new SetupError("대상 선택과 초안 검토에는 대화형 터미널이 필요합니다.");
  const pane = options.pick ? await chooseVoicePane(signal) : options.target ? await getVoicePane(options.target, signal) : undefined;
  if (!config.cleanup && pane?.agent === "opencode") throw new SetupError("OpenCode의 정리 제공업체를 cleanup.kind로 지정하세요.");
  const cleanup = config.cleanup ?? cleanupSchema.parse({ kind: pane?.agent ?? "claude" });
  const checks = [() => checkBinary(config.recording.binary), () => checkStt(config.stt), () => checkCleanup(cleanup)];
  if (command === "doctor" || pane) checks.push(() => checkBinary("herdr"));
  const failures: string[] = [];
  for (const check of checks) {
    try { check(); }
    catch (error) {
      if (!(error instanceof SetupError)) throw error;
      failures.push(error.message);
    }
  }
  if (failures.length) throw new SetupError(failures.join("\n"));
  if (command === "doctor") {
    console.log(`음성 입력 준비 완료 (전사 ${config.stt.kind}, 정리 ${cleanup.kind}, 전달 ${config.herdr.delivery}).`);
    return;
  }
  const directory = await mkdtemp(join(tmpdir(), "ein-voice-"));
  const stageSignal = () => AbortSignal.any([signal, AbortSignal.timeout(config.timeoutMs)]);
  try {
    const audio = join(directory, "recording.wav");
    const { binary, maxSeconds, seconds } = config.recording;
    await recordVoice(binary, audio, maxSeconds ?? seconds ?? 120, signal);
    signal.throwIfAborted();
    console.error(`전사 중 (${config.stt.kind})…`);
    const transcript = plainText(await transcribe(config.stt, audio, config.hints, stageSignal()));
    signal.throwIfAborted();
    if (cleanup.kind !== "none") console.error(`문장 정리 중 (${cleanup.kind})…`);
    let draft: string | undefined = plainText(await cleanTranscript(cleanup, transcript, config.hints, stageSignal()));
    const action = !pane ? "미리보기" : config.herdr.delivery === "agent-prompt" ? `${pane.pane_id}에 제출` : `${pane.pane_id}에 삽입`;
    if (review) draft = await reviewDraft(directory, transcript, draft, signal, action);
    signal.throwIfAborted();
    if (!draft) return;
    if (!pane) { console.log(draft); return; }
    await deliverVoice(pane, draft, config.herdr.delivery, signal);
    console.error(`${action}했습니다.`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function voiceCommand(args: string[]) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try { await voice(args, controller.signal); }
  catch (error) {
    if (controller.signal.aborted || (error instanceof Error && error.name === "AbortError")) {
      console.error("음성 입력을 취소했습니다.");
      process.exitCode = 130;
    } else if (error instanceof Error && error.name === "TimeoutError") {
      throw new SetupError("음성 입력 처리 시간이 초과되었습니다.");
    } else throw error;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}
