#!/usr/bin/env bun
import { constants } from "node:fs";
import { access, chmod, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { cleanupTranscript, resolveCleanupConfig } from "./cleanup";
import { expandPath, loadVoiceConfig, useEinModel, type VoiceConfig } from "./config";
import { captureHerdrTarget, createHerdrPaneEditor, deliverHerdrText, pickHerdrTarget, prepareHerdrText, type HerdrPaneEditor } from "./herdr";
import { recordWithLiveTranscription } from "./live-transcription";
import { projectVocabulary, reviewTerm } from "./terms";
import { recordAudio } from "./record";
import { createPrompt } from "./prompt";
import { transcribe, type SttConfig } from "./stt";

const HELP = `Ein Cue · Herdr TUI 음성 입력 샘플

  bun src/cue/voice.ts demo
  bun src/cue/voice.ts doctor --config voice.local.json
  bun src/cue/voice.ts record --config voice.local.json [--max-seconds 120]
  bun src/cue/voice.ts file --config voice.local.json --audio recording.wav
  bun src/cue/voice.ts text --config voice.local.json --text-file transcript.txt

선택 인자:
  --target PANE_ID        시작 시 고정한 interactive agent pane으로 전달
  --pick                  현재 세션에서 받을 에이전트를 번호로 선택
  --plugin-target         Herdr popup을 연 시점의 focused_pane_id를 고정
  --active-pane           Herdr 단축키를 누른 pane에서 받아쓰기
  --delivery METHOD       pane-send-text (F8 녹음 기본) 또는 agent-prompt (일반 전달 기본)
  --review                전달할 문장을 팝업에서 검토·수정
  --submit                이전 옵션 호환: --delivery agent-prompt와 같음
  --max-seconds N          녹음 최대 길이 1~120초; Enter로 조기 종료
  --seconds N             이전 옵션 호환: --max-seconds N과 같음
  --ein-config PATH       메인 세션 모델로 명시적 변경 (기본은 메모리 모델 프로필)
  --write-draft PATH      표시한 초안을 새 파일에 저장 (기존 파일 덮어쓰기 금지)
  --help                  도움말

F8과 플러그인 녹음은 정리된 문장을 입력창에 남깁니다. 일반 --target과 --pick은 기본으로 제출합니다.
demo는 준비된 예시이며 녹음·모델·Herdr를 호출하지 않습니다.
`;

export function validateTranscript(text: string): string {
  if (!text.trim()) throw new Error("전사 결과가 비어 있습니다. 전송하지 않았습니다.");
  if (Buffer.byteLength(text, "utf8") > 64 * 1024) throw new Error("초안이 64 KiB 제한을 넘었습니다.");
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(text)) {
    throw new Error("초안에 터미널 제어 문자가 들어 있어 표시와 전송을 중단했습니다.");
  }
  return text.replace(/\r\n?/g, "\n").trim();
}

export function pluginTarget(context: string | undefined): string {
  if (!context || context.length > 64 * 1024) throw new Error("Herdr plugin 호출 정보가 없습니다. 일반 터미널에서는 --target PANE_ID를 사용하세요.");
  let data: unknown;
  try { data = JSON.parse(context); } catch { throw new Error("Herdr plugin 호출 정보가 올바른 JSON이 아닙니다."); }
  const pane = data && typeof data === "object" && !Array.isArray(data)
    ? (data as Record<string, unknown>).focused_pane_id : undefined;
  if (typeof pane !== "string" || !/^[A-Za-z0-9][A-Za-z0-9:_.-]{0,255}$/.test(pane)) {
    throw new Error("popup을 연 원래 pane을 확인할 수 없습니다. 대상을 선택하고 다시 여세요.");
  }
  return pane;
}

async function checkDependencies(config: VoiceConfig, mode: "doctor" | "record", desktop: boolean): Promise<void> {
  const failures: string[] = [];
  function report(ok: boolean, message: string) {
    if (mode === "doctor") console.log(`${ok ? "✓" : "✗"} ${message}`);
    if (!ok) failures.push(message);
  }
  const commands: [string, string][] = [["녹음", config.recording.binary]];
  if (config.stt.kind === "whisper") {
    commands.push(["로컬 STT", config.stt.binary ?? "whisper-cli"]);
    let readable = false;
    try {
      const model = await stat(config.stt.modelPath);
      await access(config.stt.modelPath, constants.R_OK);
      readable = model.isFile() && model.size > 0;
    } catch { /* Report the configured field without exposing its path. */ }
    report(readable, readable ? "Whisper 모델 파일 확인" : "Whisper modelPath에 읽을 수 있는 비어 있지 않은 모델 파일을 지정하세요.");
  } else if (config.stt.kind === "command") commands.push(["STT command", config.stt.argv[0]!]);
  else {
    const variable = config.stt.apiKeyEnv ?? (config.stt.kind === "openai" ? "OPENAI_API_KEY" : "GEMINI_API_KEY");
    const set = Boolean(process.env[variable]?.trim());
    report(set, `${config.stt.kind} API 키 환경변수 ${variable} ${set ? "설정됨" : "설정 필요"}`);
    if (config.stt.model?.startsWith("REPLACE_")) report(false, "사용 가능한 오디오 모델 이름으로 교체하세요.");
  }
  if (config.cleanup.kind === "claude" || config.cleanup.kind === "codex" || config.cleanup.kind === "agy") commands.push(["문장 정리", config.cleanup.binary ?? config.cleanup.kind]);
  if (config.cleanup.kind === "command") commands.push(["문장 정리", config.cleanup.argv[0]!]);
  if (mode === "doctor" && !desktop) commands.push(["Herdr TUI", config.herdr.binary ?? process.env.HERDR_BIN_PATH ?? "herdr"]);
  for (const [name, binary] of commands) {
    report(Boolean(Bun.which(binary)), `${name}: ${binary}`);
  }
  if (mode === "record") {
    if (failures.length) throw new Error("음성 입력 준비 실패\n" + failures.join("\n"));
    return;
  }
  if (failures.length) process.exitCode = 1;
  if (desktop) console.log(`최대 ${config.recording.maxSeconds}초 녹음 · 전사 ${config.stt.kind} · 문장 정리 ${config.cleanup.kind} · 초안 검토 후 직접 복사`);
  else console.log(`녹음 상한: ${config.recording.maxSeconds}초 / 전송: ${config.herdr.delivery} / 검토: ${config.herdr.review ? "켜짐" : "꺼짐"}`);
  if ("model" in config.cleanup) console.log(`정리 프로필: ${config.cleanup.model} / effort=${config.cleanup.effort ?? "모델 기본값"} / tier=${config.cleanup.serviceTier ?? "제품 기본값"}`);
  console.log("이 점검은 실행 파일/설정만 확인합니다. 로그인, 모델 권한, 실제 마이크 동작은 호출하지 않습니다.");
}

async function localPreviewModel(stt: SttConfig): Promise<Extract<SttConfig, { kind: "whisper" }> | undefined> {
  if (stt.kind === "whisper") return stt;
  const modelPath = expandPath("~/models/whisper/ggml-small.bin");
  if (Bun.which("whisper-cli") && await Bun.file(modelPath).exists()) {
    return { kind: "whisper", modelPath, language: "auto" };
  }
}

export type CopyDraft = (draft: string, signal: AbortSignal) => Promise<void>;
export type DesktopPreview = { copyDraft: CopyDraft | undefined };

export async function main(argv = process.argv.slice(2), einInvocation?: string, desktop?: DesktopPreview): Promise<void> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, strict: true, options: {
    config: { type: "string" }, audio: { type: "string" }, "text-file": { type: "string" },
    target: { type: "string" }, submit: { type: "boolean", default: false }, seconds: { type: "string" },
    "max-seconds": { type: "string" }, delivery: { type: "string" }, review: { type: "boolean", default: false },
    "plugin-target": { type: "boolean", default: false }, "active-pane": { type: "boolean" }, pick: { type: "boolean" },
    "ein-config": { type: "string" }, "write-draft": { type: "string" }, help: { type: "boolean", short: "h", default: false },
  } });
  const command = positionals[0];
  const help = einInvocation ? HELP.replace("음성 입력 샘플", "음성 입력").replaceAll("bun src/cue/voice.ts", einInvocation)
    .replaceAll(" --config voice.local.json", " [--config FILE]") +
    "\n--config를 생략하면 ~/.config/ein/voice.json을 읽습니다.\n" +
    `\n${einInvocation} enable  현재 pane용 음성 입력 단축키 설정\n${einInvocation} disable  단축키 해제\n${einInvocation} status  활성화 상태 확인\n` : HELP;
  if (values.help || !command) { console.log(help); return; }
  if (positionals.length !== 1 || !["demo", "doctor", "record", "file", "text"].includes(command)) throw new Error(help);
  if (command === "demo") {
    if (values.target || values.pick || values.submit || values["plugin-target"] || values["active-pane"]) throw new Error("demo는 전송하지 않습니다. 실제 흐름은 text/file/record 명령을 사용하세요.");
    console.log("[Ein Cue 오프라인 데모 · 아래 전사와 정리 결과는 준비된 예시입니다]");
    console.log("전사: 어 아인에서 허더 그 TUI에 음성 입력 넣어줘 아니 일단 샘플만 만들어줘");
    console.log("정리: Ein의 Herdr TUI에 음성 입력을 넣을 수 있게, 일단 샘플만 만들어줘.");
    console.log("흐름: 최대 120초 녹음(Enter로 종료) → 선택한 STT → 같은 제공업체의 가벼운 CLI 모델로 정리 → agent prompt 제출");
    console.log("config에서 pane-send-text 또는 초안 검토를 선택할 수 있습니다.");
    console.log("실제 설정과 실행법은 README.md를 확인하세요.");
    return;
  }
  if (!values.config && !einInvocation) throw new Error("--config voice.local.json을 지정하세요. config.example.json을 복사해 시작할 수 있습니다.");
  if (values.config === "" || values.target === "") throw new Error("설정 경로와 대상은 빈 문자열일 수 없습니다.");
  const source = !einInvocation ? "sample" : values.config === undefined ? "ein-default" : "ein-file";
  const paneRecording = command === "record" && Boolean(values["active-pane"] || values["plugin-target"]);
  let config = await loadVoiceConfig(values.config ?? "~/.config/ein/voice.json", source,
    paneRecording ? "pane-send-text" : "agent-prompt");
  if ([values.target, values.pick, values["plugin-target"], values["active-pane"]].filter(Boolean).length > 1)
    throw new Error("--target, --pick, --plugin-target, --active-pane 중 하나만 사용하세요.");
  let requestedTarget = values.target;
  if (values["plugin-target"]) requestedTarget = pluginTarget(process.env.HERDR_PLUGIN_CONTEXT_JSON);
  if (values["active-pane"]) {
    requestedTarget = process.env.HERDR_ACTIVE_PANE_ID;
    if (!requestedTarget || !/^[A-Za-z0-9][A-Za-z0-9:_.-]{0,255}$/.test(requestedTarget) || !process.env.HERDR_SOCKET_PATH)
      throw new Error("단축키를 누른 Herdr pane을 확인할 수 없습니다. 에이전트 pane에서 음성 입력 단축키를 누르세요.");
  }
  if (values.submit && !requestedTarget && !values.pick) throw new Error("--submit에는 대상 지정이 필요합니다.");
  if (values.submit && values.delivery && values.delivery !== "agent-prompt") throw new Error("--submit과 --delivery pane-send-text는 함께 사용할 수 없습니다.");
  const delivery = values.delivery ?? (values.submit ? "agent-prompt" : config.herdr.delivery);
  if (delivery !== "agent-prompt" && delivery !== "pane-send-text") throw new Error("--delivery는 agent-prompt 또는 pane-send-text여야 합니다.");
  const reviewEnabled = values.review || config.herdr.review;
  if ((values.pick || (command !== "doctor" && reviewEnabled && (requestedTarget || einInvocation))) &&
      (!process.stdin.isTTY || !process.stdout.isTTY)) throw new Error("대상 선택과 검토에는 대화형 터미널이 필요합니다.");
  if (command === "file" && !values.audio) throw new Error("file 명령에는 --audio PATH가 필요합니다.");
  if (command === "text" && !values["text-file"]) throw new Error("text 명령에는 --text-file PATH가 필요합니다.");
  if (values.audio && command !== "file") throw new Error("--audio는 file 명령에서 사용하세요.");
  if (values["text-file"] && command !== "text") throw new Error("--text-file은 text 명령에서 사용하세요.");
  if ((values.seconds || values["max-seconds"]) && command !== "record") throw new Error("--max-seconds/--seconds는 record 명령에서 사용하세요.");
  if (values.seconds !== undefined && values["max-seconds"] !== undefined) throw new Error("--max-seconds와 --seconds 중 하나만 사용하세요.");

  const controller = new AbortController();
  const interrupt = () => controller.abort();
  for (const name of CANCEL_SIGNALS) process.on(name, interrupt);
  let work: string | undefined;
  let paneEditor: HerdrPaneEditor | undefined;
  try {
    const signal = controller.signal;
    // Capture BEFORE recording or provider calls, never use focus at completion.
    const routing = {
      ...(config.herdr.binary ? { executable: config.herdr.binary } : {}),
      ...(!values["active-pane"] && !values["plugin-target"] && config.herdr.session ? { session: config.herdr.session } : {}), signal,
    };
    const target = values.pick ? await pickHerdrTarget(routing) :
      requestedTarget ? await captureHerdrTarget({ ...routing, target: requestedTarget }) : undefined;
    // A standalone Desktop draft has no agent whose provider the user chose.
    if (config.inferCleanup && !desktop) {
      if (target?.agent === "opencode") throw new Error("OpenCode의 정리 제공업체를 cleanup.kind로 지정하세요.");
      config.cleanup = resolveCleanupConfig({ kind: target?.agent ?? "claude" });
    }
    if (values["ein-config"]) config = await useEinModel(config, values["ein-config"]);
    if (target && ["claude", "codex", "agy"].includes(target.agent) &&
        ["claude", "codex", "agy"].includes(config.cleanup.kind) && config.cleanup.kind !== target.agent) {
      throw new Error(`대상 pane은 ${target.agent}입니다. 같은 제공업체로 정리하려면 cleanup.kind를 ${target.agent}로 선택하세요.`);
    }
    if (command === "doctor" || command === "record") await checkDependencies(config, command, Boolean(desktop));
    if (command === "doctor") return;
    const { project, hints } = await projectVocabulary(target ? target.cwd : process.cwd(), config.hints, reviewEnabled, signal);
    if (paneRecording && target) paneEditor = await createHerdrPaneEditor(target, signal);
    const pipedPreview = Boolean(einInvocation && !target && !process.stdout.isTTY);
    const status = pipedPreview ? console.error : console.log;
    if (target) status(`고정 대상: ${target.paneId} (${target.agent}) / ${delivery}${reviewEnabled ? " / 검토" : ""}`);
    let transcript: string;
    if (command === "text") {
      const file = Bun.file(expandPath(values["text-file"]!));
      if (file.size > 64 * 1024) throw new Error("입력 텍스트가 64 KiB 제한을 넘었습니다.");
      transcript = await file.text();
    } else {
      let audio: string;
      if (command === "record") {
        const limit = values["max-seconds"] ?? values.seconds;
        const maxSeconds = limit === undefined ? config.recording.maxSeconds : Number(limit);
        work = await mkdtemp(join(tmpdir(), "ein-voice-record-"));
        await chmod(work, 0o700);
        audio = join(work, "voice.wav");
        status(`녹음 중: 최대 ${maxSeconds}초. Ctrl+C는 작업 전체 취소입니다.`);
        const stop = new AbortController();
        const recordingPrompt = process.stdin.isTTY ? createPrompt(process.stdin, pipedPreview ? process.stderr : process.stdout, signal, interrupt) : undefined;
        let recordingActive = true;
        const stopped = recordingPrompt?.question("Enter를 누르면 녹음을 마치고 처리합니다. > ").then(
          () => stop.abort(),
          () => { if (recordingActive) controller.abort(); },
        );
        try {
          const recorder = { binary: config.recording.binary, signal, stopSignal: stop.signal };
          const editor = paneEditor;
          const previewModel = editor && await localPreviewModel(config.stt);
          if (editor && previewModel) {
            await recordWithLiveTranscription(audio, maxSeconds, recorder, previewModel,
              { hints, timeoutMs: config.timeoutMs, signal }, async partial => {
                const text = validateTranscript(partial);
                showLivePreview("듣는 중 · Enter로 마치기 · Ctrl+C로 취소", text);
                await editor.update(text, signal);
              });
          } else await recordAudio(audio, maxSeconds, recorder);
        } finally {
          recordingActive = false;
          recordingPrompt?.close();
          await stopped;
        }
      } else audio = expandPath(values.audio!);
      status(`전사 중: ${config.stt.kind}`);
      transcript = await transcribe(audio, config.stt, { hints, timeoutMs: config.timeoutMs, signal });
    }
    transcript = validateTranscript(transcript);
    status(`문장 정리: ${config.cleanup.kind}${"model" in config.cleanup && config.cleanup.model ? ` / ${config.cleanup.model}` : ""}`);
    if (paneEditor) {
      showLivePreview("문장 정리 중", transcript);
      await paneEditor.update(transcript, signal);
    }
    let draft = validateTranscript(await cleanupTranscript(transcript, config.cleanup, {
      hints, timeoutMs: config.timeoutMs, signal, ...(paneEditor?.context ? { paneContext: paneEditor.context } : {}),
    }));
    const mode = delivery === "agent-prompt" ? "submit" : "draft";
    const show = () => {
      const prepared = target ? prepareHerdrText(draft, mode) : { text: draft, normalized: false };
      draft = prepared.text;
      if (pipedPreview) return;
      if (paneEditor && process.stdout.isTTY) {
        showLivePreview("정리된 문장", draft);
        return;
      }
      console.log("\n── 전사 원문 ──\n" + transcript);
      console.log(`\n── ${target ? "전송할 초안" : "초안 미리보기"} ──\n` + draft);
      if (prepared.normalized) console.log("(안전한 pane 입력을 위해 줄바꿈·탭 등을 정규화했습니다.)");
      if (target) console.log(`\n고정 대상: ${target.paneId} (${target.agent}) / ${mode === "submit" ? "제출 후 실행" : "한 줄 삽입, Enter는 직접 입력"}`);
    };
    if (reviewEnabled && paneEditor) await paneEditor.update(draft, signal);
    show();
    const finish = async () => {
      signal.throwIfAborted();
      if (values["write-draft"]) await saveDraft(values["write-draft"], draft);
      if (!target) {
        if (pipedPreview) console.log(draft);
        else if (desktop) console.log("\n미리보기를 마쳤습니다.");
        else console.log("\n미리보기 완료. pane 삽입은 --target PANE_ID를 지정해 실행하세요.");
        return;
      }
      if (paneEditor) {
        await paneEditor.commit(draft, mode, signal);
        paneEditor = undefined;
      } else await deliverHerdrText(target, draft, mode, signal);
      console.log(mode === "submit" ? "지정 pane에 프롬프트를 넣고 제출했습니다." : "지정 pane에 초안을 삽입했습니다. 해당 pane에서 Enter를 누르면 제출됩니다.");
    };
    if (!reviewEnabled || (!target && !einInvocation)) { await finish(); return; }
    const review = createPrompt(process.stdin, process.stdout, signal, interrupt);
    const copyDraft = desktop?.copyDraft;
    const primary = !target ? (copyDraft ? "c 클립보드에 복사" : "s 미리보기 확정") : mode === "submit" ? "s 제출·실행" : "p 초안 삽입";
    try {
      while (true) {
        const action = (await review.question(`\n[${primary}] [e 수정]${project ? " [t 프로젝트 용어 저장]" : ""} [q 취소] > `)).trim().toLowerCase();
        if (action === "q" || !action) { console.log("취소했습니다."); return; }
        if (action === "t" && project) {
          await reviewTerm(review, project, draft);
          continue;
        }
        if (action === "e") {
          console.log("새 초안을 입력하고 마지막 줄에 . 하나를 입력하세요. 빈 입력은 기존 초안을 유지합니다.");
          const lines: string[] = [];
          while (true) {
            const line = await review.question("");
            if (line === ".") break;
            lines.push(line);
            if (Buffer.byteLength(lines.join("\n"), "utf8") > 64 * 1024) throw new Error("초안이 64 KiB 제한을 넘었습니다.");
          }
          if (lines.join("\n").trim()) {
            draft = validateTranscript(lines.join("\n"));
            if (paneEditor) await paneEditor.update(draft, signal);
          }
          show();
          continue;
        }
        if (!target && copyDraft) {
          if (action !== "c") { console.log("표시된 선택지를 입력하세요."); continue; }
          try {
            await copyDraft(draft, signal);
          } catch {
            signal.throwIfAborted();
            console.log("복사할 수 없습니다. 다시 시도하거나 초안을 직접 선택해 복사하세요.");
            continue;
          }
          console.log("초안을 복사했습니다. 원하는 입력창에서 붙여넣으세요.");
          return;
        }
        if (action !== (!target || mode === "submit" ? "s" : "p")) { console.log("표시된 선택지를 입력하세요."); continue; }
        await finish();
        return;
      }
    } finally { review.close(); }
  } catch (error) {
    if (controller.signal.aborted) throw new DOMException("음성 입력을 취소했습니다.", "AbortError");
    throw error;
  } finally {
    try { await paneEditor?.cancel(); }
    finally {
      for (const name of CANCEL_SIGNALS) process.off(name, interrupt);
      if (work) await rm(work, { recursive: true, force: true });
    }
  }
}

// SIGHUP: the popup or terminal was closed, so clean up like a cancel.
const CANCEL_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

function showLivePreview(label: string, text: string): void {
  if (process.stdout.isTTY) process.stdout.write(`\x1b[2J\x1b[HEin Cue · ${label}\n\n${text}\n`);
}

async function saveDraft(path: string, draft: string): Promise<void> {
  try { await writeFile(expandPath(path), draft + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" }); }
  catch { throw new Error("초안 파일을 만들 수 없습니다. 기존 파일은 덮어쓰지 않습니다."); }
  console.error("초안 파일을 저장했습니다.");
}

if (import.meta.main) {
  main().catch(error => {
    const message = error instanceof Error ? error.message : "작업을 완료하지 못했습니다.";
    console.error("오류: " + message);
    process.exitCode = error instanceof Error && error.name === "AbortError" ? 130 : 1;
  });
}
