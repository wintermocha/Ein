import { constants } from "node:fs";
import { chmod, mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { KyInstance } from "ky";
import type { Config } from "../config";
import { loadVoiceConfig, expandPath } from "../cue/config";
import { addVoiceHomebrewPath } from "../cue/dependencies";
import { childEnvironment, runCommand } from "../cue/process";
import { transcribe, type SttConfig, type TranscribeOptions } from "../cue/stt";
import { redactCredentials } from "../redaction";
import type { ReceiverState } from "../state";
import type { AudioAttachment } from "./routing";
import { postDelivery } from "./sender-http";

export const DEFAULT_SLACK_VOICE_MAX_BYTES = 25_000_000;
export const DEFAULT_SLACK_VOICE_MAX_SECONDS = 120;
export const DEFAULT_SLACK_VOICE_TIMEOUT_MS = 120_000;
export const MAX_AUDIO_FILES_PER_MESSAGE = 5;

const MAX_REDIRECTS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NON_AUDIO_CONTENT_TYPES = new Set([
  "text/html",
  "text/plain",
  "application/json",
  "application/xml",
  "text/xml",
]);

export class SlackVoiceError extends Error {
  override readonly name = "SlackVoiceError";
}

export type AudioConverter = (input: {
  readonly inputPath: string;
  readonly wavPath: string;
  readonly maxSeconds: number;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
}) => Promise<void>;

export type VoiceFailureNotice = {
  readonly eventKey: string;
  readonly channel: string;
  readonly threadTs: string;
  readonly text: string;
};

export type SlackVoiceDependencies = {
  readonly botToken: string;
  readonly signal: AbortSignal;
  readonly fetch?: typeof globalThis.fetch | undefined;
  readonly http?: KyInstance | undefined;
  readonly transcribe?: ((audioPath: string, config: SttConfig, options?: TranscribeOptions) => Promise<string>) | undefined;
  readonly convertAudio?: AudioConverter | undefined;
  readonly tempRoot?: string | undefined;
  readonly onDelivered?: (() => void) | undefined;
  readonly onFailureNotice?: ((notice: VoiceFailureNotice) => Promise<void> | void) | undefined;
};

type DownloadOptions = {
  readonly botToken: string;
  readonly maxBytes: number;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly fetch?: typeof globalThis.fetch | undefined;
};

type WavInspection = {
  readonly isPcm16kMono: boolean;
  readonly durationSeconds: number;
};

function isSlackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "files.slack.com" || lower === "slack.com" || lower.endsWith(".slack.com");
}

function validateInitialSlackUrl(rawUrl: string): URL {
  if (!rawUrl.trim()) {
    throw new SlackVoiceError("Slack 오디오 파일 다운로드 URL이 비어 있습니다.");
  }
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new SlackVoiceError("Slack 오디오 파일 다운로드 URL 형식이 올바르지 않습니다.");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port !== "" || !isSlackHost(url.hostname)) {
    throw new SlackVoiceError("신뢰할 수 없는 Slack 파일 URL이므로 다운로드를 차단했습니다.");
  }
  return url;
}

function isSlackSigninRedirect(url: URL): boolean {
  if (!isSlackHost(url.hostname)) return false;
  return url.pathname.startsWith("/signin") || url.searchParams.has("redir");
}

function safeAudioExtension(file: AudioAttachment): string {
  const fromName = extname(file.name).toLowerCase().replace(/^\./, "");
  if (/^[a-z0-9]{1,8}$/.test(fromName)) return `.${fromName}`;
  const fromType = file.filetype?.toLowerCase().trim();
  if (fromType && /^[a-z0-9]{1,8}$/.test(fromType)) return `.${fromType}`;
  const mime = file.mimetype?.split(";")[0]?.trim().toLowerCase();
  switch (mime) {
    case "audio/wav":
    case "audio/x-wav":
      return ".wav";
    case "audio/mpeg":
      return ".mp3";
    case "audio/mp4":
    case "audio/x-m4a":
      return ".m4a";
    case "audio/ogg":
      return ".ogg";
    case "audio/webm":
      return ".webm";
    case "audio/flac":
      return ".flac";
    default:
      return ".bin";
  }
}

export async function downloadSlackAudio(
  file: AudioAttachment,
  destPath: string,
  options: DownloadOptions,
): Promise<void> {
  if (file.size !== undefined && file.size > options.maxBytes) {
    throw new SlackVoiceError(`오디오 파일 크기가 ${options.maxBytes}바이트 제한을 초과했습니다.`);
  }
  const initialUrl = validateInitialSlackUrl(file.url);
  const fetchFn = options.fetch ?? globalThis.fetch;
  const timeoutSignal = AbortSignal.timeout(options.timeoutMs);
  const requestSignal = AbortSignal.any([options.signal, timeoutSignal]);

  let currentUrl = initialUrl;
  let redirects = 0;
  let rateLimitRetries = 0;
  let response: Response;

  while (true) {
    const sendAuth = currentUrl.protocol === "https:" && currentUrl.hostname.toLowerCase() === "files.slack.com";
    const headers: Record<string, string> = {};
    if (sendAuth) headers["Authorization"] = `Bearer ${options.botToken}`;

    try {
      response = await fetchFn(currentUrl.toString(), {
        method: "GET",
        headers,
        redirect: "manual",
        signal: requestSignal,
      });
    } catch (error) {
      if (options.signal.aborted) throw error;
      if (timeoutSignal.aborted) throw new SlackVoiceError("Slack 오디오 다운로드 시간이 초과되었습니다.");
      throw new SlackVoiceError("Slack 오디오 파일을 내려받지 못했습니다.");
    }

    if (REDIRECT_STATUSES.has(response.status)) {
      await response.body?.cancel();
      const location = response.headers.get("location");
      if (!location || redirects >= MAX_REDIRECTS) {
        throw new SlackVoiceError("Slack 오디오 다운로드 리다이렉트를 처리할 수 없습니다.");
      }
      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        throw new SlackVoiceError("Slack 오디오 리다이렉트 URL이 올바르지 않습니다.");
      }
      if (nextUrl.protocol !== "https:" || nextUrl.username || nextUrl.password || nextUrl.port !== "") {
        throw new SlackVoiceError("안전하지 않은 오디오 다운로드 리다이렉트를 차단했습니다.");
      }
      if (isSlackSigninRedirect(nextUrl)) {
        throw new SlackVoiceError("Slack 파일 읽기 권한(files:read)이 없어 오디오를 내려받을 수 없습니다.");
      }
      currentUrl = nextUrl;
      redirects++;
      continue;
    }

    if (response.status === 429) {
      await response.body?.cancel();
      if (rateLimitRetries >= 2) {
        throw new SlackVoiceError("Slack 파일 다운로드 요청 한도를 초과했습니다.");
      }
      const rawRetry = response.headers.get("retry-after");
      const seconds = rawRetry !== null && /^\d+$/.test(rawRetry) ? Math.min(15, Number(rawRetry)) : 1;
      rateLimitRetries++;
      await delay(seconds * 1_000, undefined, { signal: options.signal });
      continue;
    }

    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel();
      throw new SlackVoiceError("Slack 파일 읽기 권한(files:read)이 없어 오디오를 내려받을 수 없습니다.");
    }

    if (!response.ok) {
      await response.body?.cancel();
      throw new SlackVoiceError(`Slack 오디오 파일을 내려받지 못했습니다 (HTTP ${response.status}).`);
    }
    break;
  }

  const contentType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (contentType && NON_AUDIO_CONTENT_TYPES.has(contentType)) {
    await response.body?.cancel();
    throw new SlackVoiceError("Slack 파일 읽기 권한(files:read)이 없어 오디오를 내려받을 수 없습니다.");
  }

  const contentLengthRaw = response.headers.get("content-length");
  if (contentLengthRaw !== null) {
    const declared = Number(contentLengthRaw);
    if (Number.isFinite(declared) && declared > options.maxBytes) {
      await response.body?.cancel();
      throw new SlackVoiceError(`오디오 파일 크기가 ${options.maxBytes}바이트 제한을 초과했습니다.`);
    }
  }

  const reader = response.body?.getReader();
  if (!reader) {
    throw new SlackVoiceError("내려받은 오디오 파일이 비어 있습니다.");
  }

  const handle = await open(destPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  let written = 0;
  try {
    while (true) {
      options.signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      written += value.byteLength;
      if (written > options.maxBytes) {
        await reader.cancel();
        throw new SlackVoiceError(`오디오 파일 크기가 ${options.maxBytes}바이트 제한을 초과했습니다.`);
      }
      let offset = 0;
      while (offset < value.byteLength) {
        const result = await handle.write(value, offset, value.byteLength - offset);
        offset += result.bytesWritten;
      }
    }
    if (written === 0) {
      throw new SlackVoiceError("내려받은 오디오 파일이 비어 있습니다.");
    }
  } finally {
    reader.releaseLock();
    await handle.close();
  }
}

export async function inspectWavDuration(path: string): Promise<WavInspection | null> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size < 44) return null;
    const bytes = Buffer.alloc(info.size);
    let used = 0;
    while (used < info.size) {
      const { bytesRead } = await handle.read(bytes, used, Math.min(65_536, info.size - used), used);
      if (bytesRead === 0) break;
      used += bytesRead;
    }
    if (used !== info.size) return null;
    if (bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 8, 12) !== "WAVE") {
      return null;
    }
    if (bytes.readUInt32LE(4) + 8 !== used) return null;

    let offset = 12;
    let hasFormat = false;
    let isPcm16kMono = false;
    let byteRate = 0;
    let dataBytes = 0;
    while (offset + 8 <= used) {
      const id = bytes.toString("ascii", offset, offset + 4);
      const size = bytes.readUInt32LE(offset + 4);
      const start = offset + 8;
      if (start + size > used) return null;
      if (id === "fmt ") {
        if (hasFormat || size < 16) return null;
        const audioFormat = bytes.readUInt16LE(start);
        const channels = bytes.readUInt16LE(start + 2);
        const sampleRate = bytes.readUInt32LE(start + 4);
        byteRate = bytes.readUInt32LE(start + 8);
        const blockAlign = bytes.readUInt16LE(start + 12);
        const bitsPerSample = bytes.readUInt16LE(start + 14);
        isPcm16kMono = audioFormat === 1 && channels === 1 && sampleRate === 16_000
          && byteRate === 32_000 && blockAlign === 2 && bitsPerSample === 16;
        hasFormat = true;
      } else if (id === "data") {
        if (!hasFormat) return null;
        dataBytes += size;
      }
      offset = start + size + (size % 2);
    }
    if (offset !== used || !hasFormat || byteRate <= 0) return null;
    return { isPcm16kMono, durationSeconds: dataBytes / byteRate };
  } finally {
    await handle.close();
  }
}

async function prepareWavForWhisper(
  inputPath: string,
  wavPath: string,
  maxSeconds: number,
  timeoutMs: number,
  signal: AbortSignal,
  convertAudio?: AudioConverter,
): Promise<{ readonly path: string; readonly durationSeconds: number }> {
  if (extname(inputPath).toLowerCase() === ".wav") {
    const inspected = await inspectWavDuration(inputPath);
    if (inspected?.isPcm16kMono) {
      if (inspected.durationSeconds <= 0) {
        throw new SlackVoiceError("오디오 파일에 음성 데이터가 없습니다.");
      }
      if (inspected.durationSeconds > maxSeconds) {
        throw new SlackVoiceError(`오디오 길이가 ${maxSeconds}초 제한을 초과했습니다.`);
      }
      return { path: inputPath, durationSeconds: inspected.durationSeconds };
    }
  }

  if (convertAudio) {
    await convertAudio({ inputPath, wavPath, maxSeconds, timeoutMs, signal });
  } else {
    const ffmpeg = Bun.which("ffmpeg");
    if (ffmpeg) {
      await runCommand(
        [
          ffmpeg, "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
          "-i", inputPath, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le",
          "-t", String(maxSeconds + 1), wavPath,
        ],
        { env: childEnvironment(), timeoutMs, signal },
      );
    } else if (process.platform === "darwin") {
      const afconvert = Bun.which("afconvert");
      if (!afconvert) throw new SlackVoiceError("오디오 변환 도구(ffmpeg 또는 afconvert)를 찾을 수 없습니다.");
      await runCommand(
        [afconvert, "-f", "WAVE", "-d", "LEI16@16000", "-c", "1", inputPath, wavPath],
        { env: childEnvironment(), timeoutMs, signal },
      );
    } else {
      throw new SlackVoiceError("오디오 변환 도구(ffmpeg)를 찾을 수 없습니다.");
    }
  }

  const converted = await inspectWavDuration(wavPath);
  if (!converted || !converted.isPcm16kMono || converted.durationSeconds <= 0) {
    throw new SlackVoiceError("오디오를 Whisper 입력용 WAV로 변환하지 못했습니다.");
  }
  if (converted.durationSeconds > maxSeconds) {
    throw new SlackVoiceError(`오디오 길이가 ${maxSeconds}초 제한을 초과했습니다.`);
  }
  return { path: wavPath, durationSeconds: converted.durationSeconds };
}

export async function resolveSlackWhisperConfig(config: Config): Promise<{
  readonly stt: Extract<SttConfig, { kind: "whisper" }>;
  readonly hints: string[];
}> {
  addVoiceHomebrewPath();
  const voiceSetting = config.slackVoice;
  const cue = voiceSetting?.voiceConfig
    ? await loadVoiceConfig(voiceSetting.voiceConfig, "ein-file")
    : await loadVoiceConfig("~/.config/ein/voice.json", "ein-default");
  const modelPath = voiceSetting?.modelPath
    ?? (cue.stt.kind === "whisper" ? cue.stt.modelPath : expandPath("~/models/whisper/ggml-small.bin"));
  const binary = voiceSetting?.binary ?? (cue.stt.kind === "whisper" ? cue.stt.binary : undefined);
  const language = voiceSetting?.language ?? (cue.stt.kind === "whisper" ? cue.stt.language : undefined);
  return {
    stt: {
      kind: "whisper",
      modelPath,
      ...(binary ? { binary } : {}),
      ...(language ? { language } : {}),
    },
    hints: cue.hints,
  };
}

export async function transcribeSlackFiles(
  files: readonly AudioAttachment[],
  config: Config,
  deps: Omit<SlackVoiceDependencies, "botToken" | "onDelivered" | "onFailureNotice"> & { readonly botToken: string },
): Promise<string> {
  if (!files.length) throw new SlackVoiceError("전사할 오디오 첨부 파일이 없습니다.");
  if (files.length > MAX_AUDIO_FILES_PER_MESSAGE) {
    throw new SlackVoiceError(`오디오 첨부 파일은 메시지당 최대 ${MAX_AUDIO_FILES_PER_MESSAGE}개까지 처리할 수 있습니다.`);
  }
  const maxBytes = config.slackVoice?.maxBytes ?? DEFAULT_SLACK_VOICE_MAX_BYTES;
  const maxSeconds = config.slackVoice?.maxSeconds ?? DEFAULT_SLACK_VOICE_MAX_SECONDS;
  const timeoutMs = config.slackVoice?.timeoutMs ?? DEFAULT_SLACK_VOICE_TIMEOUT_MS;

  let declaredDurationMs = 0;
  for (const file of files) {
    if (file.size !== undefined && file.size > maxBytes) {
      throw new SlackVoiceError(`오디오 파일 크기가 ${maxBytes}바이트 제한을 초과했습니다.`);
    }
    if (file.durationMs !== undefined) {
      if (file.durationMs > maxSeconds * 1_000) {
        throw new SlackVoiceError(`오디오 길이가 ${maxSeconds}초 제한을 초과했습니다.`);
      }
      declaredDurationMs += file.durationMs;
      if (declaredDurationMs > maxSeconds * 1_000) {
        throw new SlackVoiceError(`오디오 총 길이가 ${maxSeconds}초 제한을 초과했습니다.`);
      }
    }
  }

  const { stt, hints } = await resolveSlackWhisperConfig(config);
  const dir = await mkdtemp(join(deps.tempRoot ?? tmpdir(), "ein-slack-voice-"));
  await chmod(dir, 0o700);
  const transcribeFn = deps.transcribe ?? transcribe;

  try {
    const lines: string[] = [];
    let totalSeconds = 0;
    for (let i = 0; i < files.length; i++) {
      deps.signal.throwIfAborted();
      const file = files[i]!;
      const ext = safeAudioExtension(file);
      const inputPath = join(dir, `input-${i}${ext}`);
      const wavPath = join(dir, `audio-${i}.wav`);

      await downloadSlackAudio(file, inputPath, {
        botToken: deps.botToken,
        maxBytes,
        timeoutMs,
        signal: deps.signal,
        fetch: deps.fetch,
      });

      const prepared = await prepareWavForWhisper(
        inputPath,
        wavPath,
        maxSeconds,
        timeoutMs,
        deps.signal,
        deps.convertAudio,
      );
      totalSeconds += prepared.durationSeconds;
      if (totalSeconds > maxSeconds) {
        throw new SlackVoiceError(`오디오 총 길이가 ${maxSeconds}초 제한을 초과했습니다.`);
      }

      const rawTranscript = await transcribeFn(prepared.path, stt, {
        hints,
        timeoutMs,
        signal: deps.signal,
      });
      const text = rawTranscript.replace(/\r\n?/g, "\n").trim();
      if (!text) throw new SlackVoiceError("인식된 음성 텍스트가 없습니다.");
      if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) {
        throw new SlackVoiceError("전사 결과에 허용되지 않는 제어 문자가 포함되어 있습니다.");
      }
      lines.push(text);
    }
    return lines.join("\n");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export function formatVoiceFailure(error: unknown): string {
  let detail: string;
  if (error instanceof SlackVoiceError) {
    detail = error.message;
  } else if (error instanceof Error) {
    const msg = error.message;
    if (/timed out|시간이 초과/i.test(msg)) {
      detail = "전사 처리 시간이 초과되었습니다.";
    } else if (/returned no text|비어 있/i.test(msg)) {
      detail = "인식된 음성 텍스트가 없습니다.";
    } else if (/Whisper model must be|모델/i.test(msg)) {
      detail = "로컬 Whisper 모델 파일을 찾을 수 없습니다.";
    } else if (/실행 불가|ENOENT/i.test(msg)) {
      detail = "로컬 Whisper 실행 파일 또는 변환 도구를 찾을 수 없습니다.";
    } else if (/Unsupported audio file extension/i.test(msg)) {
      detail = "지원하지 않는 오디오 파일 형식입니다.";
    } else if (/exceeds the .* limit|too large/i.test(msg)) {
      detail = "오디오 파일 크기 또는 전사 결과 제한을 초과했습니다.";
    } else {
      detail = "로컬 Whisper 전사 처리 중 오류가 발생했습니다.";
    }
  } else {
    detail = "로컬 Whisper 전사 처리 중 오류가 발생했습니다.";
  }

  const singleLine = redactCredentials(detail).replace(/[\r\n\s]+/g, " ").trim();
  const body = singleLine.startsWith("음성 전사에 실패했습니다:")
    ? singleLine
    : `음성 전사에 실패했습니다: ${singleLine}`;
  return body.replace(/[\r\n]+/g, " ").trim();
}

export async function processSlackVoice(
  state: ReceiverState,
  config: Config,
  deps: SlackVoiceDependencies,
): Promise<void> {
  const { signal } = deps;
  while (!signal.aborted) {
    if (!config.slackVoice?.enabled) return;
    const work = state.nextVoice(config.ownerUser);
    if (!work) return;
    try {
      const transcript = await transcribeSlackFiles(work.files, config, deps);
      if (signal.aborted) return;
      const combined = work.caption ? `${work.caption}\n${transcript}` : transcript;
      if (!combined.trim()) {
        throw new SlackVoiceError("인식된 음성 텍스트가 없습니다.");
      }
      if (state.completeVoice(work.id, combined, config)) {
        deps.onDelivered?.();
      }
    } catch (error) {
      if (signal.aborted) return;
      const notice = formatVoiceFailure(error);
      const directNotice = state.failVoice(work.id, notice);
      if (directNotice) {
        if (deps.onFailureNotice) {
          await deps.onFailureNotice(directNotice);
        } else {
          const outcome = await postDelivery(
            { botUser: config.botUser, botToken: deps.botToken, signal, ...(deps.http ? { http: deps.http } : {}) },
            {
              id: "voice-error:" + directNotice.eventKey,
              channel: directNotice.channel,
              threadTs: directNotice.threadTs,
              text: directNotice.text,
              mode: "send",
              createdAt: Date.now(),
            },
          );
          if (outcome.kind === "held") {
            console.error(`Ein: voice failure notice held (${outcome.reason})`);
          }
        }
      } else {
        deps.onDelivered?.();
      }
    }
  }
}
