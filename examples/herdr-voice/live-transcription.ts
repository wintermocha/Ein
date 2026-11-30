import { constants } from "node:fs";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { recordAudio, type RecordOptions } from "./record";
import { transcribe, type SttConfig, type TranscribeOptions } from "./stt";

const PCM_BYTES_PER_SECOND = 32_000;
const HEADER_BYTES = 44;

// SoX writes this PCM header immediately, with placeholder RIFF and data sizes
// until the device closes. Only the bytes already on disk are usable here.
async function snapshotAudio(path: string, previousSize: number, maxSeconds: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    const dataBytes = Math.floor((stat.size - HEADER_BYTES) / 2) * 2;
    if (!stat.isFile() || dataBytes <= previousSize || dataBytes < PCM_BYTES_PER_SECOND ||
        dataBytes > maxSeconds * PCM_BYTES_PER_SECOND) return;
    const wav = Buffer.alloc(HEADER_BYTES + dataBytes);
    const header = await file.read(wav, 0, HEADER_BYTES, 0);
    if (header.bytesRead !== HEADER_BYTES || wav.toString("ascii", 0, 4) !== "RIFF" ||
        wav.toString("ascii", 8, 16) !== "WAVEfmt " || wav.readUInt32LE(16) !== 16 ||
        wav.readUInt16LE(20) !== 1 || wav.readUInt16LE(22) !== 1 ||
        wav.readUInt32LE(24) !== 16_000 || wav.readUInt32LE(28) !== PCM_BYTES_PER_SECOND ||
        wav.readUInt16LE(32) !== 2 || wav.readUInt16LE(34) !== 16 ||
        wav.toString("ascii", 36, 40) !== "data") return;
    const pcm = await file.read(wav, HEADER_BYTES, dataBytes, HEADER_BYTES);
    if (pcm.bytesRead !== dataBytes) return;
    wav.writeUInt32LE(wav.length - 8, 4);
    wav.writeUInt32LE(dataBytes, 40);
    return { wav, dataBytes };
  } finally {
    await file.close();
  }
}

type WhisperConfig = Extract<SttConfig, { kind: "whisper" }>;

async function preview(audio: string, maxSeconds: number, config: WhisperConfig,
  options: TranscribeOptions, signal: AbortSignal, onPartial: (text: string) => Promise<void>) {
  const directory = await mkdtemp(join(dirname(audio), ".preview-"));
  const snapshot = join(directory, "recent.wav");
  let previousSize = 0;
  let previousText = "";
  try {
    while (!signal.aborted) {
      await delay(1_000, undefined, { signal });
      const recent = await snapshotAudio(audio, previousSize, maxSeconds).catch(error => {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      });
      if (!recent || signal.aborted) continue;
      previousSize = recent.dataBytes;
      await writeFile(snapshot, recent.wav, { mode: 0o600, signal });
      // Silence or a partial word may temporarily produce no transcript.
      const text = await transcribe(snapshot, config, { ...options, signal }).catch(() => "");
      if (text && text !== previousText && !signal.aborted) {
        await onPartial(text);
        previousText = text;
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function recordWithLiveTranscription(audio: string, maxSeconds: number,
  recorderOptions: RecordOptions, config: WhisperConfig, options: TranscribeOptions,
  onPartial: (text: string) => Promise<void>): Promise<void> {
  const done = new AbortController();
  const failed = new AbortController();
  const signals = [done.signal, failed.signal];
  if (recorderOptions.stopSignal) signals.push(recorderOptions.stopSignal);
  if (recorderOptions.signal) signals.push(recorderOptions.signal);
  if (options.signal) signals.push(options.signal);
  const signal = AbortSignal.any(signals);
  // A preview is optional. The full recording and final transcription retain
  // their own validation and error reporting.
  const recorderSignal = recorderOptions.signal
    ? AbortSignal.any([failed.signal, recorderOptions.signal]) : failed.signal;
  const pending = preview(audio, maxSeconds, config, options, signal, async text => {
    try { await onPartial(text); }
    catch (error) {
      failed.abort(error);
    }
  }).catch(() => {});
  try {
    await recordAudio(audio, maxSeconds, { ...recorderOptions, signal: recorderSignal });
  } finally {
    done.abort();
    await pending;
    failed.signal.throwIfAborted();
  }
}
