import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SetupError } from "../src/config";
import { checkStt, sttSchema, transcribe } from "../src/voice-stt";

const signal = new AbortController().signal;
let dir: string;
let audio: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ein-stt-"));
  audio = join(dir, "recording with $& spaces.wav");
  writeFileSync(audio, "fixture audio");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("a custom transcriber reads the literal audio path and returns stdout only", async () => {
  const stt = sttSchema.parse({ kind: "command", binary: process.execPath, args: [
    "-e", 'console.error("private diagnostics"); console.log(await Bun.file(process.argv[1]).text())', "{audio}",
  ] });
  checkStt(stt);
  expect(await transcribe(stt, audio, [], signal)).toBe("fixture audio");
  expect(sttSchema.safeParse({ kind: "command", binary: "cat", args: [] }).success).toBe(false);
});

test("Whisper requires a readable model and requests only transcript text with Korean and project vocabulary", async () => {
  const binary = join(dir, "whisper-cli");
  writeFileSync(binary, `#!/bin/sh
while [ "$#" -gt 0 ]; do
  case "$1" in
    --no-timestamps) timestamps=off;;
    --no-prints) prints=off;;
    --model) shift; [ -f "$1" ] || exit 2;;
    --language) shift; language="$1";;
    --prompt) shift; prompt="$1";;
    --file) shift; [ -f "$1" ] || exit 2;;
  esac
  shift
done
[ "$timestamps,$prints,$language,$prompt" = "off,off,ko,Ein, Herdr" ] || exit 2
echo "stderr diagnostics" >&2
echo "받아쓰기 결과"
`);
  chmodSync(binary, 0o700);
  const modelPath = join(dir, "model.bin");
  const stt = sttSchema.parse({ kind: "whisper", binary, modelPath });
  expect(() => checkStt(stt)).toThrow(SetupError);
  writeFileSync(modelPath, "model fixture");
  checkStt(stt);
  expect(await transcribe(stt, audio, ["Ein", "Herdr"], signal)).toBe("받아쓰기 결과");
});

test.each([
  { kind: "openai", model: "gpt-4o-mini-transcribe", languageField: "language" },
  { kind: "openai", model: "gpt-transcribe", languageField: "languages[]" },
  { kind: "gemini", model: "fixture-model" },
] as const)("$kind ($model) sends a WAV and returns its transcript", async provider => {
  const { kind, model } = provider;
  const variable = kind === "openai" ? "OPENAI_API_KEY" : "GEMINI_API_KEY";
  const previous = process.env[variable];
  const stt = sttSchema.parse({ kind, model });
  const requests: Request[] = [];
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  if (!descriptor) throw Error("Missing fetch");
  Object.defineProperty(globalThis, "fetch", { ...descriptor, value: async (request: Request) => {
    requests.push(new Request(request));
    if (requests.length > 1) return new Response("private recording and API key", { status: 401 });
    return Response.json(kind === "openai" ? { text: "  첫째  ", usage: { seconds: 3 } } : { candidates: [
      { finishReason: "STOP", content: { parts: [{ thought: true, text: "private thought" }, { text: "음성" }, { text: " 결과" }] } },
    ] });
  } });
  try {
    delete process.env[variable];
    expect(() => checkStt(stt)).toThrow(variable);
    await expect(transcribe(stt, audio, [], signal)).rejects.toThrow(variable);
    process.env[variable] = "fixture-key";
    checkStt(stt);
    const result = await transcribe(stt, audio, ["Herdr"], signal);
    const [request] = requests;
    if (!request) throw Error("Missing provider request");
    expect(request.method).toBe("POST");
    expect(request.redirect).toBe("error");
    if (kind === "openai") {
      expect(request.url).toBe("https://api.openai.com/v1/audio/transcriptions");
      expect(request.headers.get("authorization")).toBe("Bearer fixture-key");
      expect(await request.clone().text()).toContain("Content-Type: audio/wav");
      const body = await request.formData();
      const file = body.get("file");
      if (!(file instanceof File)) throw Error("Expected WAV file");
      expect([file.name, await file.text()]).toEqual(["recording.wav", "fixture audio"]);
      expect([body.get("model"), body.get(provider.languageField), body.get("prompt")]).toEqual([model, "ko", "Herdr"]);
      expect(body.has(provider.languageField === "language" ? "languages[]" : "language")).toBe(false);
      expect(result).toBe("첫째");
    } else {
      expect(request.url).toBe("https://generativelanguage.googleapis.com/v1beta/models/fixture-model:generateContent");
      expect(request.headers.get("x-goog-api-key")).toBe("fixture-key");
      expect(await request.json()).toMatchObject({ contents: [{ role: "user", parts: [
        { text: expect.stringContaining("Herdr") },
        { inlineData: { mimeType: "audio/wav", data: Buffer.from("fixture audio").toString("base64") } },
      ] }] });
      expect(result).toBe("음성 결과");
    }
    await expect(transcribe(stt, audio, [], signal)).rejects.toThrow(`${kind} 음성 전사에 실패했습니다 (HTTP 401).`);
    await expect(transcribe(stt, audio, [], AbortSignal.abort())).rejects.toThrow(SetupError);
    truncateSync(audio, 26_000_000);
    await expect(transcribe(stt, audio, [], signal)).rejects.toThrow("크기 제한");
    expect(requests).toHaveLength(2);
  } finally {
    Object.defineProperty(globalThis, "fetch", descriptor);
    if (previous === undefined) delete process.env[variable];
    else process.env[variable] = previous;
  }
});
