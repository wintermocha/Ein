#!/usr/bin/env bun
import { access, chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { cleanupTranscript } from "./cleanup";
import { expandPath, loadVoiceConfig, useEinModel, type VoiceConfig } from "./config";
import { captureHerdrTarget, deliverHerdrText, prepareHerdrText } from "./herdr";
import { recordAudio } from "./record";
import { createPrompt } from "./prompt";
import { transcribe } from "./stt";

const HELP = `Ein · Herdr TUI 음성 입력 샘플

  bun voice.ts demo
  bun voice.ts doctor --config voice.local.json
  bun voice.ts record --config voice.local.json [--max-seconds 120]
  bun voice.ts file --config voice.local.json --audio recording.wav
  bun voice.ts text --config voice.local.json --text-file transcript.txt

선택 인자:
  --target PANE_ID        시작 시 고정한 interactive agent pane으로 전달
  --plugin-target         Herdr popup을 연 시점의 focused_pane_id를 고정
  --delivery METHOD       agent-prompt (기본) 또는 pane-send-text
  --review                전송 전 검토·수정 창 표시 (기본은 바로 전송)
  --submit                이전 옵션 호환: --delivery agent-prompt와 같음
  --max-seconds N          녹음 최대 길이 1~120초; Enter로 조기 종료
  --seconds N             이전 옵션 호환: --max-seconds N과 같음
  --ein-config PATH       메인 세션 모델로 명시적 변경 (기본은 메모리 모델 프로필)
  --write-draft PATH      표시한 초안을 새 파일에 저장 (기존 파일 덮어쓰기 금지)
  --help                  도움말

대상을 지정하면 기본은 agent prompt로 바로 제출합니다. 대상이 없으면 미리보기입니다.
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

async function doctor(config: VoiceConfig): Promise<void> {
  const commands: [string, string][] = [["녹음", config.recording.binary]];
  if (config.stt.kind === "whisper") {
    commands.push(["로컬 STT", config.stt.binary ?? "whisper-cli"]);
    try { await access(config.stt.modelPath); console.log("✓ Whisper 모델 파일 확인"); }
    catch { console.log("✗ Whisper modelPath에 모델 파일이 없습니다."); process.exitCode = 1; }
  } else if (config.stt.kind === "command") commands.push(["STT command", config.stt.argv[0]!]);
  else {
    const variable = config.stt.apiKeyEnv ?? (config.stt.kind === "openai" ? "OPENAI_API_KEY" : "GEMINI_API_KEY");
    const set = Boolean(process.env[variable]?.trim());
    console.log(`${set ? "✓" : "✗"} ${config.stt.kind} API 키 환경변수 ${set ? "설정됨" : "설정 필요"}`);
    if (!set) process.exitCode = 1;
    if (config.stt.model?.startsWith("REPLACE_")) { console.log("✗ 사용 가능한 오디오 모델 이름으로 교체하세요."); process.exitCode = 1; }
  }
  if (config.cleanup.kind === "claude" || config.cleanup.kind === "codex" || config.cleanup.kind === "agy") commands.push(["문장 정리", config.cleanup.binary ?? config.cleanup.kind]);
  if (config.cleanup.kind === "command") commands.push(["문장 정리", config.cleanup.argv[0]!]);
  commands.push(["Herdr TUI", config.herdr.binary ?? process.env.HERDR_BIN_PATH ?? "herdr"]);
  for (const [name, binary] of commands) {
    const found = Boolean(Bun.which(binary));
    console.log(`${found ? "✓" : "✗"} ${name}: ${binary}`);
    if (!found) process.exitCode = 1;
  }
  console.log(`녹음 상한: ${config.recording.maxSeconds}초 / 전송: ${config.herdr.delivery} / 검토: ${config.herdr.review ? "켜짐" : "꺼짐"}`);
  if ("model" in config.cleanup) console.log(`정리 프로필: ${config.cleanup.model} / effort=${config.cleanup.effort ?? "모델 기본값"} / tier=${config.cleanup.serviceTier ?? "제품 기본값"}`);
  console.log("이 점검은 실행 파일/설정만 확인합니다. 로그인, 모델 권한, 실제 마이크 동작은 호출하지 않습니다.");
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, strict: true, options: {
    config: { type: "string" }, audio: { type: "string" }, "text-file": { type: "string" },
    target: { type: "string" }, submit: { type: "boolean", default: false }, seconds: { type: "string" },
    "max-seconds": { type: "string" }, delivery: { type: "string" }, review: { type: "boolean", default: false },
    "plugin-target": { type: "boolean", default: false },
    "ein-config": { type: "string" }, "write-draft": { type: "string" }, help: { type: "boolean", default: false },
  } });
  const command = positionals[0];
  if (values.help || !command) { console.log(HELP); return; }
  if (positionals.length !== 1 || !["demo", "doctor", "record", "file", "text"].includes(command)) throw new Error(HELP);
  if (command === "demo") {
    if (values.target || values.submit || values["plugin-target"]) throw new Error("demo는 전송하지 않습니다. 실제 흐름은 text/file/record 명령을 사용하세요.");
    console.log("[오프라인 데모 · 아래 전사와 정리 결과는 준비된 예시입니다]");
    console.log("전사: 어 아인에서 허더 그 TUI에 음성 입력 넣어줘 아니 일단 샘플만 만들어줘");
    console.log("정리: Ein의 Herdr TUI에 음성 입력을 넣을 수 있게, 일단 샘플만 만들어줘.");
    console.log("흐름: 최대 120초 녹음(Enter로 종료) → 선택한 STT → 같은 제공업체의 가벼운 CLI 모델로 정리 → agent prompt 제출");
    console.log("config에서 pane-send-text 또는 초안 검토를 선택할 수 있습니다.");
    console.log("실제 설정과 실행법은 README.md를 확인하세요.");
    return;
  }
  if (!values.config) throw new Error("--config voice.local.json을 지정하세요. config.example.json을 복사해 시작할 수 있습니다.");
  let config = await loadVoiceConfig(values.config);
  if (values["ein-config"]) config = await useEinModel(config, values["ein-config"]);
  if (command === "doctor") { await doctor(config); return; }
  if (values.target && values["plugin-target"]) throw new Error("--target과 --plugin-target 중 하나만 사용하세요.");
  const requestedTarget = values["plugin-target"] ? pluginTarget(process.env.HERDR_PLUGIN_CONTEXT_JSON) : values.target;
  if (values.submit && !requestedTarget) throw new Error("--submit에는 명시적인 --target 또는 --plugin-target이 필요합니다.");
  if (values.submit && values.delivery && values.delivery !== "agent-prompt") throw new Error("--submit과 --delivery pane-send-text는 함께 사용할 수 없습니다.");
  const delivery = values.delivery ?? (values.submit ? "agent-prompt" : config.herdr.delivery);
  if (delivery !== "agent-prompt" && delivery !== "pane-send-text") throw new Error("--delivery는 agent-prompt 또는 pane-send-text여야 합니다.");
  const reviewEnabled = values.review || config.herdr.review;
  if (requestedTarget && reviewEnabled && (!process.stdin.isTTY || !process.stdout.isTTY)) throw new Error("검토 모드에서는 대화형 터미널이 필요합니다. herdr.review 설정을 확인하세요.");
  if (command === "file" && !values.audio) throw new Error("file 명령에는 --audio PATH가 필요합니다.");
  if (command === "text" && !values["text-file"]) throw new Error("text 명령에는 --text-file PATH가 필요합니다.");
  if (values.audio && command !== "file") throw new Error("--audio는 file 명령에서 사용하세요.");
  if (values["text-file"] && command !== "text") throw new Error("--text-file은 text 명령에서 사용하세요.");
  if ((values.seconds || values["max-seconds"]) && command !== "record") throw new Error("--max-seconds/--seconds는 record 명령에서 사용하세요.");
  if (values.seconds !== undefined && values["max-seconds"] !== undefined) throw new Error("--max-seconds와 --seconds 중 하나만 사용하세요.");

  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  let work: string | undefined;
  try {
    const signal = controller.signal;
    // Capture BEFORE recording or provider calls, never use focus at completion.
    const target = requestedTarget ? await captureHerdrTarget({
      target: requestedTarget,
      ...(config.herdr.binary ? { executable: config.herdr.binary } : {}),
      ...(config.herdr.session ? { session: config.herdr.session } : {}), signal,
    }) : undefined;
    if (target && ["claude", "codex", "agy"].includes(target.agent) &&
        ["claude", "codex", "agy"].includes(config.cleanup.kind) && config.cleanup.kind !== target.agent) {
      throw new Error(`대상 pane은 ${target.agent}입니다. 같은 제공업체로 정리하려면 cleanup.kind를 ${target.agent}로 선택하세요.`);
    }
    if (target) console.log(`고정 대상: ${target.paneId} (${target.agent}) / ${delivery}${reviewEnabled ? " / 검토 후 전송" : " / 정리 후 바로 전송"}`);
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
        console.log(`녹음 중: 최대 ${maxSeconds}초. Ctrl+C는 작업 전체 취소입니다.`);
        const stop = new AbortController();
        const recordingPrompt = process.stdin.isTTY ? createPrompt(process.stdin, process.stdout, signal) : undefined;
        let recordingActive = true;
        const stopped = recordingPrompt?.question("Enter를 누르면 녹음을 마치고 처리합니다. > ").then(
          () => stop.abort(),
          () => { if (recordingActive) controller.abort(); },
        );
        try {
          await recordAudio(audio, maxSeconds, { binary: config.recording.binary, signal, stopSignal: stop.signal });
        } finally {
          recordingActive = false;
          recordingPrompt?.close();
          await stopped;
        }
      } else audio = expandPath(values.audio!);
      console.log(`전사 중: ${config.stt.kind}`);
      transcript = await transcribe(audio, config.stt, { hints: config.hints, timeoutMs: config.timeoutMs, signal });
    }
    transcript = validateTranscript(transcript);
    console.log(`문장 정리: ${config.cleanup.kind}${"model" in config.cleanup && config.cleanup.model ? ` / ${config.cleanup.model}` : ""}`);
    let draft = validateTranscript(await cleanupTranscript(transcript, config.cleanup, { hints: config.hints, timeoutMs: config.timeoutMs, signal }));
    const mode = delivery === "agent-prompt" ? "submit" : "draft";
    const show = () => {
      const prepared = target ? prepareHerdrText(draft, mode) : { text: draft, normalized: false };
      draft = prepared.text;
      console.log("\n── 전사 원문 ──\n" + transcript);
      console.log(`\n── ${target ? "전송할 초안" : "초안 미리보기"} ──\n` + draft);
      if (prepared.normalized) console.log("(안전한 pane 입력을 위해 줄바꿈·탭 등을 정규화했습니다.)");
      if (target) console.log(`\n고정 대상: ${target.paneId} (${target.agent}) / ${mode === "submit" ? "제출 후 실행" : "한 줄 삽입, Enter는 직접 입력"}`);
    };
    show();
    if (!target) {
      if (values["write-draft"]) await saveDraft(values["write-draft"], draft);
      console.log("\n미리보기 완료. pane 삽입은 --target PANE_ID를 지정해 실행하세요.");
      return;
    }
    const send = async () => {
      if (values["write-draft"]) await saveDraft(values["write-draft"], draft);
      await deliverHerdrText(target, draft, mode, signal);
      console.log(mode === "submit" ? "지정 pane에 프롬프트를 넣고 제출했습니다." : "지정 pane에 초안을 삽입했습니다. 해당 pane에서 Enter를 누르면 제출됩니다.");
    };
    if (!reviewEnabled) { await send(); return; }
    const review = createPrompt(process.stdin, process.stdout, signal);
    try {
      while (true) {
        const action = (await review.question(`\n[${mode === "submit" ? "s 제출·실행" : "p 초안 삽입"}] [e 수정] [q 취소] > `)).trim().toLowerCase();
        if (action === "q" || !action) { console.log("취소했습니다."); return; }
        if (action === "e") {
          console.log("새 초안을 입력하고 마지막 줄에 . 하나를 입력하세요. 빈 입력은 기존 초안을 유지합니다.");
          const lines: string[] = [];
          while (true) {
            const line = await review.question("");
            if (line === ".") break;
            lines.push(line);
            if (Buffer.byteLength(lines.join("\n"), "utf8") > 64 * 1024) throw new Error("초안이 64 KiB 제한을 넘었습니다.");
          }
          if (lines.join("\n").trim()) draft = validateTranscript(lines.join("\n"));
          show();
          continue;
        }
        if (action !== (mode === "submit" ? "s" : "p")) { console.log("표시된 선택지를 입력하세요."); continue; }
        await send();
        return;
      }
    } finally { review.close(); }
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    if (work) await rm(work, { recursive: true, force: true });
  }
}

async function saveDraft(path: string, draft: string): Promise<void> {
  try { await writeFile(expandPath(path), draft + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" }); }
  catch { throw new Error("초안 파일을 만들 수 없습니다. 기존 파일은 덮어쓰지 않습니다."); }
  console.log("초안 파일을 저장했습니다.");
}

if (import.meta.main) {
  main().catch(error => {
    const message = error instanceof Error ? error.message : "작업을 완료하지 못했습니다.";
    console.error("오류: " + message);
    process.exitCode = 1;
  });
}
