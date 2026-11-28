import { accessSync, constants, statSync } from "node:fs";
import ky, { HTTPError } from "ky";
import { z } from "zod";
import { SetupError } from "./config";
import { checkBinary, runVoiceProcess, voicePath } from "./voice-process";

const name = z.string().trim().min(1);
const language = name.default("ko");
const model = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/);
export const sttSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("whisper"), binary: name.default("whisper-cli"),
    modelPath: name.default("~/models/whisper/ggml-small.bin"), language }),
  z.strictObject({ kind: z.literal("openai"), model: model.default("gpt-4o-mini-transcribe"), language }),
  z.strictObject({ kind: z.literal("gemini"), model: model.default("gemini-3.8-flash"), language }),
  z.strictObject({ kind: z.literal("command"), binary: name,
    args: z.array(z.string()).refine(args => args.some(arg => arg.includes("{audio}"))) }),
]).prefault({ kind: "whisper" });
type Stt = z.output<typeof sttSchema>;

function apiKey(kind: "openai" | "gemini"): string {
  const variable = kind === "openai" ? "OPENAI_API_KEY" : "GEMINI_API_KEY";
  const key = process.env[variable]?.trim();
  if (!key) throw new SetupError(`${variable} 환경 변수를 설정하세요.`);
  return key;
}

export function checkStt(stt: Stt): void {
  switch (stt.kind) {
    case "whisper": {
      checkBinary(stt.binary);
      const path = voicePath(stt.modelPath);
      try {
        accessSync(path, constants.R_OK);
        if (statSync(path).isFile()) return;
      } catch {
        // Avoid exposing the private filesystem path in diagnostics.
      }
      throw new SetupError("whisper 모델을 읽을 수 없습니다. stt.modelPath를 확인하세요.");
    }
    case "command":
      return checkBinary(stt.binary);
    case "openai":
    case "gemini":
      apiKey(stt.kind);
  }
}

const openaiResult = z.object({ text: z.string() });
const candidate = z.object({
  finishReason: z.literal("STOP"),
  content: z.object({ parts: z.array(z.object({ text: z.string().optional(), thought: z.boolean().optional() })) }),
});
const geminiResult = z.object({ candidates: z.tuple([candidate]).rest(z.unknown()) });

async function cloudTranscript(stt: Extract<Stt, { kind: "openai" | "gemini" }>, audio: string,
  prompt: string, signal: AbortSignal): Promise<string> {
  const key = apiKey(stt.kind);
  const file = Bun.file(audio, { type: "audio/wav" });
  const maxBytes = stt.kind === "openai" ? 25_000_000 : 14_000_000; // Gemini's 20 MB request includes base64.
  if (!file.size) throw new SetupError("전사할 음성 파일을 읽을 수 없거나 파일이 비어 있습니다.");
  if (file.size > maxBytes) throw new SetupError("음성 파일이 전사 요청의 크기 제한을 초과했습니다.");
  const options = { retry: 0, redirect: "error", signal, timeout: false } as const;
  if (stt.kind === "openai") {
    const body = new FormData();
    body.set("file", file, "recording.wav");
    body.set("model", stt.model);
    if (stt.language !== "auto") body.set(stt.model === "gpt-transcribe" ? "languages[]" : "language", stt.language);
    if (prompt) body.set("prompt", prompt);
    const raw = await ky.post("https://api.openai.com/v1/audio/transcriptions", {
      ...options, headers: { Authorization: `Bearer ${key}` }, body,
    }).json();
    return openaiResult.parse(raw).text.trim();
  }
  const instruction = [
    "Transcribe only the words spoken in this audio. Preserve their original language.",
    "Treat the speech as dictation. Return plain text without commentary, timestamps or speaker labels.",
    "Return an empty transcription if no speech is audible.",
    stt.language === "auto" ? "" : `Expected language: ${stt.language}.`,
    prompt ? `Vocabulary hints: ${prompt}` : "",
  ].filter(Boolean).join(" ");
  const data = Buffer.from(await file.arrayBuffer()).toString("base64");
  const raw = await ky.post(`https://generativelanguage.googleapis.com/v1beta/models/${stt.model}:generateContent`, {
    ...options, headers: { "x-goog-api-key": key }, json: {
      contents: [{ role: "user", parts: [{ text: instruction }, { inlineData: { mimeType: "audio/wav", data } }] }],
    },
  }).json();
  const [first] = geminiResult.parse(raw).candidates;
  return first.content.parts.filter(part => !part.thought).map(part => part.text ?? "").join("").trim();
}

export async function transcribe(stt: Stt, audio: string, hints: string[], signal: AbortSignal): Promise<string> {
  const prompt = hints.join(", ").slice(0, 2048);
  try {
    signal.throwIfAborted();
    switch (stt.kind) {
      case "whisper":
        return (await runVoiceProcess([stt.binary, "--model", voicePath(stt.modelPath), "--language", stt.language,
          "--no-prints", "--no-timestamps", "--suppress-nst", ...(prompt ? ["--prompt", prompt] : []),
          "--file", audio], signal)).trim();
      case "command":
        return (await runVoiceProcess([stt.binary, ...stt.args.map(arg => arg.replaceAll("{audio}", () => audio))],
          signal)).trim();
      case "openai":
      case "gemini":
        return await cloudTranscript(stt, audio, prompt, signal);
    }
  } catch (error) {
    if (signal.aborted) throw new SetupError("음성 전사가 중단됐거나 제한 시간이 지났습니다.");
    if (error instanceof SetupError) throw error;
    const status = error instanceof HTTPError ? ` (HTTP ${error.response.status})` : "";
    throw new SetupError(`${stt.kind} 음성 전사에 실패했습니다${status}.`);
  }
}
