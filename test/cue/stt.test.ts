import { afterEach, describe, expect, test } from "bun:test";
import { access, chmod, mkdtemp, mkdir, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MAX_AUDIO_BYTES, MAX_GEMINI_AUDIO_BYTES, transcribe } from "../../src/cue/stt";

const directories: string[] = [];
const servers: { stop(force?: boolean): unknown }[] = [];
const KEY_NAME = "EIN_VOICE_TEST_STT_API_KEY";
const TEST_SECRET = "test-only-api-key-must-not-appear-in-errors";
const previousKey = process.env[KEY_NAME];

afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop(true);
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
  if (previousKey === undefined) delete process.env[KEY_NAME];
  else process.env[KEY_NAME] = previousKey;
});

function wave(): Buffer {
  const bytes = Buffer.alloc(46);
  bytes.write("RIFF", 0); bytes.writeUInt32LE(38, 4); bytes.write("WAVE", 8);
  bytes.write("fmt ", 12); bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(16_000, 24); bytes.writeUInt32LE(32_000, 28);
  bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36); bytes.writeUInt32LE(2, 40);
  return bytes;
}

async function fixture(): Promise<{ directory: string; audio: string }> {
  const directory = await mkdtemp(join(tmpdir(), "ein-voice-stt-"));
  directories.push(directory);
  const audio = join(directory, "한국어 voice.wav");
  await writeFile(audio, wave());
  return { directory, audio };
}

function server(fetchHandler: (request: Request) => Response | Promise<Response>): string {
  const instance = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: fetchHandler });
  servers.push(instance);
  process.env[KEY_NAME] = TEST_SECRET;
  return String(instance.url).replace(/\/$/, "");
}

async function script(directory: string, source: string): Promise<string> {
  const path = join(directory, "fake-transcriber.js");
  await writeFile(path, `#!${process.execPath}\n${source}\n`);
  await chmod(path, 0o700);
  return path;
}

describe("OpenAI file transcription", () => {
  test("uploads the audio with gpt-transcribe keyword and multilingual array fields", async () => {
    const { audio } = await fixture();
    let captured: { url: string; authorization: string | null; form: FormData } | undefined;
    const baseUrl = server(async (request) => {
      captured = { url: request.url, authorization: request.headers.get("authorization"), form: await request.formData() };
      return Response.json({ text: "  Sniffer는 read-only로 유지해줘.\n", languages: [{ code: "ko" }] });
    });
    const result = await transcribe(audio, { kind: "openai", apiKeyEnv: KEY_NAME, baseUrl: `${baseUrl}/v1` }, { hints: ["Ein", "Sniffer", "Ein"] });
    expect(result).toBe("Sniffer는 read-only로 유지해줘.");
    expect(captured?.url).toBe(`${baseUrl}/v1/audio/transcriptions`);
    expect(captured?.authorization).toBe(`Bearer ${TEST_SECRET}`);
    const form = captured!.form;
    expect(form.get("model")).toBe("gpt-transcribe");
    expect(form.get("response_format")).toBe("json");
    expect(form.getAll("languages[]")).toEqual(["ko", "en"]);
    expect(form.has("language")).toBe(false);
    expect(form.getAll("keywords[]")).toEqual(["Ein", "Sniffer"]);
    const uploaded = form.get("file") as File;
    expect(uploaded.name).toBe("한국어 voice.wav");
    // Bun's multipart parser normalizes WAV to audio/x-wav.
    expect(["audio/wav", "audio/x-wav"]).toContain(uploaded.type);
    expect(new Uint8Array(await uploaded.arrayBuffer())).toEqual(new Uint8Array(wave()));
  });

  test("uses explicit language hints and snapshot model without changing providers", async () => {
    const { audio } = await fixture();
    let form: FormData | undefined;
    const baseUrl = server(async (request) => { form = await request.formData(); return Response.json({ text: "Hello" }); });
    await transcribe(audio, { kind: "openai", model: "gpt-transcribe-2026-11-01", languages: ["en"], apiKeyEnv: KEY_NAME, baseUrl });
    expect(form?.get("model")).toBe("gpt-transcribe-2026-11-01");
    expect(form?.getAll("languages[]")).toEqual(["en"]);
    expect(form?.getAll("keywords[]")).toEqual([]);
  });

  test("HTTP and malformed JSON failures do not expose response bodies or keys", async () => {
    const { audio } = await fixture();
    let requests = 0;
    const baseUrl = server(() => {
      requests++;
      return requests === 1 ? new Response(TEST_SECRET, { status: 401 }) : new Response(`malformed ${TEST_SECRET}`);
    });
    await expect(transcribe(audio, { kind: "openai", apiKeyEnv: KEY_NAME, baseUrl })).rejects.toThrow("HTTP 401");
    await expect(transcribe(audio, { kind: "openai", apiKeyEnv: KEY_NAME, baseUrl })).rejects.toThrow("invalid JSON");
    expect(requests).toBe(2);
  });

  test("rejects empty or unexpected transcript objects", async () => {
    const { audio } = await fixture();
    const baseUrl = server(() => Response.json({ text: { nested: TEST_SECRET } }));
    await expect(transcribe(audio, { kind: "openai", apiKeyEnv: KEY_NAME, baseUrl })).rejects.toThrow("no text");
  });

  test("does not follow a redirect or forward a credential to the next endpoint", async () => {
    const { audio } = await fixture();
    let requests = 0;
    const baseUrl = server((request) => { requests++; return Response.redirect(new URL("/redirected", request.url), 307); });
    await expect(transcribe(audio, { kind: "openai", apiKeyEnv: KEY_NAME, baseUrl })).rejects.toThrow("Transcription failed");
    expect(requests).toBe(1);
  });
});

describe("Gemini audio transcription", () => {
  test("sends inline audio to the selected model and excludes thought parts", async () => {
    const { audio } = await fixture();
    let captured: { url: string; key: string | null; body: any } | undefined;
    const baseUrl = server(async (request) => {
      captured = { url: request.url, key: request.headers.get("x-goog-api-key"), body: await request.json() };
      return Response.json({ candidates: [{ finishReason: "STOP", content: { parts: [
        { text: "internal reasoning", thought: true }, { text: "Ein과 " }, { text: "Sniffer" },
      ] } }] });
    });
    const result = await transcribe(audio, { kind: "gemini", model: "models/chosen-audio-model", apiKeyEnv: KEY_NAME, baseUrl: `${baseUrl}/v1beta` }, { hints: ["Ein", "Sniffer"] });
    expect(result).toBe("Ein과 Sniffer");
    expect(captured?.url).toBe(`${baseUrl}/v1beta/models/chosen-audio-model:generateContent`);
    expect(captured?.key).toBe(TEST_SECRET);
    expect(new URL(captured!.url).search).toBe("");
    expect(captured?.body.contents[0].parts[1].inlineData).toEqual({ mimeType: "audio/wav", data: wave().toString("base64") });
    expect(captured?.body.contents[0].parts[0].text).toContain('["Ein","Sniffer"]');
    expect(captured?.body.systemInstruction.parts[0].text).toContain("Do not translate");
  });

  test("rejects incomplete or blocked output instead of sending a partial prompt", async () => {
    const { audio } = await fixture();
    const baseUrl = server(() => Response.json({ candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [{ text: "partial" }] } }] }));
    await expect(transcribe(audio, { kind: "gemini", model: "chosen-model", apiKeyEnv: KEY_NAME, baseUrl })).rejects.toThrow("complete transcription");
  });

  test("requires an explicit valid model", async () => {
    const { audio } = await fixture();
    await expect(transcribe(audio, { kind: "gemini", model: "" })).rejects.toThrow("Gemini model");
    await expect(transcribe(audio, { kind: "gemini", model: "../other?key=secret" })).rejects.toThrow("Gemini model");
  });
});

describe("local transcription adapters", () => {
  test("whisper-cli receives the WAV/model/language and quiet output flags as literal arguments", async () => {
    const { directory, audio } = await fixture();
    const binary = await script(directory, 'console.log(JSON.stringify({ args: process.argv.slice(2), delegation: process.env.EIN_SNIFFER_DELEGATION }));');
    const modelPath = join(directory, "model name.bin");
    await writeFile(modelPath, "fake model; no inference needed");
    const text = await transcribe(audio, { kind: "whisper", binary, modelPath }, { hints: ["Sniffer", "C#"] });
    const result = JSON.parse(text);
    expect(result.args).toEqual(["-m", resolve(modelPath), "-f", resolve(audio), "-l", "ko", "-np", "-nt", "--prompt", "Sniffer, C#"]);
    expect(result.delegation).toBe("none");
  });

  test("command substitutes only the standalone token and never evaluates shell syntax", async () => {
    const { directory, audio } = await fixture();
    const file = await script(directory, 'console.log(JSON.stringify({ args: process.argv.slice(2), hints: JSON.parse(process.env.EIN_VOICE_HINTS_JSON), delegation: process.env.EIN_SNIFFER_DELEGATION }));');
    const marker = join(directory, "should-not-exist");
    const literal = `$(touch ${marker})`;
    const result = JSON.parse(await transcribe(audio, { kind: "command", argv: [process.execPath, file, "{audio}", literal] }, { hints: ["Ein"] }));
    expect(result.args).toEqual([resolve(audio), literal]);
    expect(result.hints).toEqual(["Ein"]);
    expect(result.delegation).toBe("none");
    await expect(access(marker)).rejects.toThrow();
  });

  test("command appends the audio path when no placeholder is supplied", async () => {
    const { directory, audio } = await fixture();
    const file = await script(directory, "console.log(process.argv[2]);");
    expect(await transcribe(audio, { kind: "command", argv: [process.execPath, file] })).toBe(resolve(audio));
    await expect(transcribe(audio, { kind: "command", argv: [process.execPath, "--file={audio}"] })).rejects.toThrow("standalone");
    await expect(transcribe(audio, { kind: "command", argv: ["{audio}"] })).rejects.toThrow("executable");
  });

  test("command failures do not include stderr secrets", async () => {
    const { directory, audio } = await fixture();
    process.env[KEY_NAME] = TEST_SECRET;
    const file = await script(directory, `process.stderr.write(process.env.${KEY_NAME}); process.exit(7);`);
    const error = await transcribe(audio, { kind: "command", argv: [process.execPath, file] }).catch((value: unknown) => value);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toContain(TEST_SECRET);
    expect((error as Error).message).toContain("Transcription failed");
  });
});

describe("input and request boundaries", () => {
  test("rejects missing, empty, invalid WAV, unsupported, and directory inputs", async () => {
    const { directory, audio } = await fixture();
    const config = { kind: "openai" as const, apiKeyEnv: KEY_NAME };
    await expect(transcribe(join(directory, "absent.wav"), config)).rejects.toThrow("Transcription failed");
    await writeFile(audio, "");
    await expect(transcribe(audio, config)).rejects.toThrow("empty");
    await writeFile(audio, "not a wav".repeat(10));
    await expect(transcribe(audio, config)).rejects.toThrow("Invalid WAV");
    await expect(transcribe(join(directory, "input.exe"), config)).rejects.toThrow("extension");
    const nested = join(directory, "folder.wav");
    await mkdir(nested);
    await expect(transcribe(nested, config)).rejects.toThrow("regular file");
  });

  test("enforces upload budgets before allocating or sending audio", async () => {
    const { audio } = await fixture();
    const handle = await open(audio, "r+");
    try { await handle.truncate(MAX_AUDIO_BYTES + 1); } finally { await handle.close(); }
    await expect(transcribe(audio, { kind: "openai" })).rejects.toThrow(`${MAX_AUDIO_BYTES}-byte limit`);
    const second = await open(audio, "r+");
    try { await second.truncate(MAX_GEMINI_AUDIO_BYTES + 1); } finally { await second.close(); }
    await expect(transcribe(audio, { kind: "gemini", model: "chosen-model" })).rejects.toThrow(`${MAX_GEMINI_AUDIO_BYTES}-byte limit`);
  });

  test("requires environment keys and refuses credential-bearing or external base URLs", async () => {
    const { audio } = await fixture();
    delete process.env[KEY_NAME];
    await expect(transcribe(audio, { kind: "openai", apiKeyEnv: KEY_NAME })).rejects.toThrow(`Set ${KEY_NAME}`);
    await expect(transcribe(audio, { kind: "openai", apiKeyEnv: KEY_NAME, baseUrl: "https://other.invalid/v1" })).rejects.toThrow("official endpoint");
    await expect(transcribe(audio, { kind: "openai", apiKeyEnv: KEY_NAME, baseUrl: `http://user:${TEST_SECRET}@127.0.0.1:1234` })).rejects.toThrow("official endpoint");
    await expect(transcribe(audio, { kind: "openai", apiKeyEnv: KEY_NAME, baseUrl: `http://127.0.0.1:1234/?key=${TEST_SECRET}` })).rejects.toThrow("official endpoint");
  });

  test("rejects invalid vocabulary and legacy models without calling an API", async () => {
    const { audio } = await fixture();
    await expect(transcribe(audio, { kind: "openai" }, { hints: ["one\ntwo"] })).rejects.toThrow("single-line");
    await expect(transcribe(audio, { kind: "openai" }, { hints: ["<command>"] })).rejects.toThrow("single-line");
    await expect(transcribe(audio, { kind: "openai", model: "whisper-1" })).rejects.toThrow("gpt-transcribe");
    await expect(transcribe(audio, { kind: "openai", languages: [] })).rejects.toThrow("language codes");
  });

  test("cancels a pending API request at its deadline", async () => {
    const { audio } = await fixture();
    const baseUrl = server(async () => {
      // lint-ratchet: delay-fixture -- Keep the mock response pending past the request deadline.
      await Bun.sleep(100);
      return Response.json({ text: "late" });
    });
    await expect(transcribe(audio, { kind: "openai", apiKeyEnv: KEY_NAME, baseUrl }, { timeoutMs: 20 })).rejects.toThrow("timed out");
  });

  test("honors pre-aborted and in-flight signals without exposing their reason", async () => {
    const { audio } = await fixture();
    const baseUrl = server(async () => {
      // lint-ratchet: delay-fixture -- Keep the mock response pending until the signal aborts.
      await Bun.sleep(100);
      return Response.json({ text: "late" });
    });
    const controller = new AbortController();
    const result = transcribe(audio, { kind: "openai", apiKeyEnv: KEY_NAME, baseUrl }, { signal: controller.signal });
    const timer = setTimeout(() => controller.abort(TEST_SECRET), 20);
    try { await expect(result).rejects.toThrow("cancelled"); } finally { clearTimeout(timer); }
    await expect(transcribe(audio, { kind: "openai", apiKeyEnv: KEY_NAME, baseUrl }, { signal: controller.signal })).rejects.toThrow("cancelled");
  });
});
