import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadVoiceConfig } from "../examples/herdr-voice/config";
import { transcribe } from "../examples/herdr-voice/stt";

const fixtureKey = "EIN_VOICE_INTEGRATION_TEST_KEY";
const wav = Buffer.from("UklGRiYAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQIAAAABAA==", "base64");
let directory: string;
let audio: string;
let previousKey: string | undefined;
beforeEach(() => {
  previousKey = process.env[fixtureKey];
  process.env[fixtureKey] = "fixture-key";
  directory = mkdtempSync(join(tmpdir(), "ein-stt-"));
  audio = join(directory, "recording with $& spaces.wav");
  writeFileSync(audio, wav);
});
afterEach(() => {
  if (previousKey === undefined) delete process.env[fixtureKey];
  else process.env[fixtureKey] = previousKey;
  rmSync(directory, { recursive: true, force: true });
});

function captureRequest(response: object) {
  const { promise: received, resolve: receive } = Promise.withResolvers<Request>();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    receive(new Request(request.url, {
      method: request.method, headers: request.headers, body: await request.arrayBuffer(),
    }));
    return Response.json(response);
  } });
  return { server, received };
}

test("a custom transcriber reads the literal audio path and returns stdout only", async () => {
  const argv = [process.execPath, "-e", `
    console.error("private diagnostics");
    console.log(Buffer.from(await Bun.file(process.argv[1]).arrayBuffer()).toString("base64"));
  `, "{audio}"];
  expect(await transcribe(audio, { kind: "command", argv })).toBe(wav.toString("base64"));
});

test("the installed binary/args configuration expands embedded audio paths literally and exactly once per token", async () => {
  const configFile = join(directory, "voice.json");
  writeFileSync(configFile, JSON.stringify({ stt: {
    kind: "command", binary: process.execPath,
    args: ["-e", "console.log(JSON.stringify(process.argv.slice(1)))", "--", "--file={audio}", "{audio}|{audio}"],
  }, cleanup: { kind: "none" } }));
  const config = await loadVoiceConfig(configFile);
  expect(JSON.parse(await transcribe(audio, config.stt))).toEqual(["--file=" + audio, audio + "|" + audio]);
});

test("an existing Ein OpenAI profile without a language retains Korean; a v0.2 profile keeps its language list", async () => {
  const configFile = join(directory, "voice.json");
  writeFileSync(configFile, JSON.stringify({ stt: { kind: "openai", model: "gpt-4o-mini-transcribe" } }));
  expect((await loadVoiceConfig(configFile, "ein-file")).stt).toEqual({
    kind: "openai", model: "gpt-4o-mini-transcribe", language: "ko",
  });
  writeFileSync(configFile, JSON.stringify({ stt: { kind: "openai", languages: ["ko", "en"] } }));
  expect((await loadVoiceConfig(configFile, "ein-default")).stt).toEqual({ kind: "openai", languages: ["ko", "en"] });
});

test.each([
  { model: "gpt-4o-mini-transcribe", language: "ko", expectedLanguage: "language", expectedHints: "prompt" },
  { model: "gpt-4o-mini-transcribe", language: "auto", expectedLanguage: null, expectedHints: "prompt" },
  { model: "gpt-transcribe", language: "ko", expectedLanguage: "languages[]", expectedHints: "keywords[]" },
] as const)("$model serializes the WAV and its $language hint on the wire", async setting => {
  const { server, received } = captureRequest({ text: " 첫째 " });
  try {
    const { model, language, expectedLanguage, expectedHints } = setting;
    const result = await transcribe(audio, {
      kind: "openai", model, language, apiKeyEnv: fixtureKey, baseUrl: server.url.href,
    }, { hints: ["Herdr"] });
    expect(result).toBe("첫째");
    const request = await received;
    expect(request.method).toBe("POST");
    expect(request.headers.get("authorization")).toBe("Bearer fixture-key");
    expect(new URL(request.url).pathname).toBe("/audio/transcriptions");
    expect(await request.clone().text()).toContain("Content-Type: audio/wav\r\n");
    const body = await request.formData();
    const file = body.get("file");
    if (!(file instanceof File)) throw Error("Expected an audio file");
    expect(Buffer.from(await file.arrayBuffer())).toEqual(wav);
    expect(body.get("model")).toBe(model);
    expect(body.getAll("language")).toEqual(expectedLanguage === "language" ? [language] : []);
    expect(body.getAll("languages[]")).toEqual(expectedLanguage === "languages[]" ? [language] : []);
    expect(body.getAll("keywords[]")).toEqual(expectedHints === "keywords[]" ? ["Herdr"] : []);
    expect(body.get("prompt")).toBe(expectedHints === "prompt" ? "Herdr" : null);
  } finally {
    await server.stop(true);
  }
});

test("Gemini passes the configured expected language alongside the recording and returns visible text", async () => {
  const { server, received } = captureRequest({ candidates: [{ finishReason: "STOP", content: { parts: [
    { thought: true, text: "private thought" }, { text: "음성" }, { text: " 결과" },
  ] } }] });
  try {
    const result = await transcribe(audio, {
      kind: "gemini", model: "test-model", language: "ko", apiKeyEnv: fixtureKey, baseUrl: server.url.href,
    }, { hints: ["Herdr"] });
    const request = await received;
    expect(new URL(request.url).pathname).toBe("/models/test-model:generateContent");
    expect(request.headers.get("x-goog-api-key")).toBe("fixture-key");
    expect(await request.json()).toMatchObject({ contents: [{ role: "user", parts: [
      { text: expect.stringMatching(/\bko\b/) }, { inlineData: { mimeType: "audio/wav", data: wav.toString("base64") } },
    ] }] });
    expect(result).toBe("음성 결과");
  } finally {
    await server.stop(true);
  }
});
