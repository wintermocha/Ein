import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import { resolveCleanupConfig, type CleanupConfig } from "./cleanup";
import type { SttConfig } from "./stt";

export interface VoiceConfig {
  stt: SttConfig;
  cleanup: CleanupConfig;
  hints: string[];
  timeoutMs: number;
  recording: { binary: string; maxSeconds: number };
  herdr: { binary?: string; session?: string; delivery: "agent-prompt" | "pane-send-text"; review: boolean };
}

function object(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${name}: JSON 객체가 필요합니다.`);
  return value as Record<string, unknown>;
}
function keys(value: Record<string, unknown>, allowed: string[], name: string) {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new Error(`${name}.${key}: 알 수 없는 설정입니다.`);
}
function string(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim() || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error(`${name}: 제어 문자가 없는 문자열이 필요합니다.`);
  }
  return value;
}
function strings(value: unknown, name: string): string[] {
  if (!Array.isArray(value) || value.length > 100) throw new Error(`${name}: 최대 100개 문자열 배열이 필요합니다.`);
  return value.map((item, index) => string(item, `${name}[${index}]`));
}
function argv(value: unknown, name: string): string[] {
  if (!Array.isArray(value) || !value.length || value.length > 100) throw new Error(`${name}: 실행 파일을 포함한 최대 100개 인자가 필요합니다.`);
  string(value[0], `${name}[0]`);
  return value.map((item, index) => {
    if (typeof item !== "string" || /[\x00-\x1f\x7f]/.test(item)) throw new Error(`${name}[${index}]: 제어 문자가 없는 문자열이 필요합니다.`);
    return item;
  });
}
function optional(value: Record<string, unknown>, key: string): Record<string, string> {
  return value[key] === undefined ? {} : { [key]: string(value[key], key) };
}
export function expandPath(path: string, relativeTo = process.cwd()): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return resolve(homedir(), path.slice(2));
  return isAbsolute(path) ? path : resolve(relativeTo, path);
}
function executable(path: string, base: string): string {
  return path.includes("/") || path.includes("\\") ? expandPath(path, base) : path;
}

export async function loadVoiceConfig(path: string): Promise<VoiceConfig> {
  const absolute = expandPath(path);
  const base = dirname(absolute);
  let parsed: unknown;
  try { parsed = JSON.parse(await readFile(absolute, "utf8")); }
  catch { throw new Error("음성 설정 파일을 읽을 수 없습니다. 경로와 JSON 형식을 확인하세요."); }
  const data = object(parsed, "config");
  keys(data, ["stt", "cleanup", "hints", "timeoutMs", "recording", "herdr"], "config");
  const stt = object(data.stt, "stt");
  let sttConfig: SttConfig;
  switch (stt.kind) {
    case "whisper":
      keys(stt, ["kind", "modelPath", "binary", "language"], "stt");
      sttConfig = { kind: "whisper", modelPath: expandPath(string(stt.modelPath, "stt.modelPath"), base),
        ...optional(stt, "language"), ...(stt.binary === undefined ? {} : { binary: executable(string(stt.binary, "stt.binary"), base) }) };
      break;
    case "openai":
      keys(stt, ["kind", "model", "apiKeyEnv", "baseUrl", "languages"], "stt");
      sttConfig = { kind: "openai", ...optional(stt, "model"), ...optional(stt, "apiKeyEnv"), ...optional(stt, "baseUrl"),
        ...(stt.languages === undefined ? {} : { languages: strings(stt.languages, "stt.languages") }) };
      break;
    case "gemini":
      keys(stt, ["kind", "model", "apiKeyEnv", "baseUrl"], "stt");
      sttConfig = { kind: "gemini", model: string(stt.model, "stt.model"), ...optional(stt, "apiKeyEnv"), ...optional(stt, "baseUrl") };
      break;
    case "command": {
      keys(stt, ["kind", "argv"], "stt");
      const args = argv(stt.argv, "stt.argv");
      args[0] = executable(args[0]!, base);
      sttConfig = { kind: "command", argv: args };
      break;
    }
    default: throw new Error("stt.kind: whisper, openai, gemini, command 중 하나를 지정하세요.");
  }
  const cleanup = object(data.cleanup ?? { kind: "none" }, "cleanup");
  let cleanupConfig: CleanupConfig;
  switch (cleanup.kind) {
    case "none": keys(cleanup, ["kind"], "cleanup"); cleanupConfig = { kind: "none" }; break;
    case "claude":
    case "codex":
    case "agy": {
      keys(cleanup, ["kind", "model", "effort", "serviceTier", "binary"], "cleanup");
      const binary = cleanup.binary === undefined ? {} : { binary: executable(string(cleanup.binary, "cleanup.binary"), base) };
      cleanupConfig = { kind: cleanup.kind, ...optional(cleanup, "model"), ...optional(cleanup, "effort"), ...optional(cleanup, "serviceTier"), ...binary };
      break;
    }
    case "command": {
      keys(cleanup, ["kind", "argv", "output"], "cleanup");
      const args = argv(cleanup.argv, "cleanup.argv");
      args[0] = executable(args[0]!, base);
      if (cleanup.output !== undefined && (typeof cleanup.output !== "string" || !["text", "gemini-json"].includes(cleanup.output))) {
        throw new Error("cleanup.output: text 또는 gemini-json을 지정하세요.");
      }
      cleanupConfig = { kind: "command", argv: args, ...(cleanup.output ? { output: cleanup.output as "text" | "gemini-json" } : {}) };
      break;
    }
    default: throw new Error("cleanup.kind: none, claude, codex, agy, command 중 하나를 지정하세요.");
  }
  const recording = object(data.recording ?? {}, "recording");
  keys(recording, ["binary", "maxSeconds", "seconds"], "recording");
  if (recording.seconds !== undefined && recording.maxSeconds !== undefined) throw new Error("recording.maxSeconds와 이전 seconds 중 하나만 지정하세요.");
  const maxSeconds = recording.maxSeconds ?? recording.seconds ?? 120;
  if (typeof maxSeconds !== "number" || !Number.isInteger(maxSeconds) || maxSeconds < 1 || maxSeconds > 120) throw new Error("recording.maxSeconds: 1~120 정수여야 합니다.");
  const timeoutMs = data.timeoutMs ?? 120_000;
  if (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 600_000) throw new Error("timeoutMs: 1000~600000 정수여야 합니다.");
  const herdr = object(data.herdr ?? {}, "herdr");
  keys(herdr, ["binary", "session", "delivery", "review"], "herdr");
  const delivery = herdr.delivery ?? "agent-prompt";
  if (delivery !== "agent-prompt" && delivery !== "pane-send-text") throw new Error("herdr.delivery: agent-prompt 또는 pane-send-text를 지정하세요.");
  const review = herdr.review ?? false;
  if (typeof review !== "boolean") throw new Error("herdr.review: true 또는 false를 지정하세요.");
  const hints = strings(data.hints ?? [], "hints");
  if (hints.length > 64 || hints.some(hint => hint.length > 128 || /[<>]/.test(hint)) || hints.join(" ").length > 2048) {
    throw new Error("hints: 64개 이하, 용어당 128자 이하, 합계 2048자 이하로 지정하고 < > 문자는 제외하세요.");
  }
  return {
    stt: sttConfig, cleanup: resolveCleanupConfig(cleanupConfig), hints, timeoutMs,
    recording: { maxSeconds, binary: executable(string(recording.binary ?? "rec", "recording.binary"), base) },
    herdr: { delivery, review, ...optional(herdr, "session"), ...(herdr.binary === undefined ? {} : { binary: executable(string(herdr.binary, "herdr.binary"), base) }) },
  };
}

/** Import only the selected host's launch model; no Slack tokens or Sniffer calls. */
export async function useEinModel(config: VoiceConfig, path: string): Promise<VoiceConfig> {
  if (config.cleanup.kind !== "claude" && config.cleanup.kind !== "codex" && config.cleanup.kind !== "agy") {
    throw new Error("--ein-config는 cleanup.kind가 claude, codex 또는 agy일 때 사용하세요.");
  }
  let parsed: unknown;
  try { parsed = JSON.parse(await readFile(expandPath(path), "utf8")); }
  catch { throw new Error("Ein 설정 파일의 경로와 JSON 형식을 확인하세요."); }
  const models = object(object(parsed, "Ein config").models, "Ein models");
  const model = string(models[config.cleanup.kind], `Ein models.${config.cleanup.kind}`);
  return { ...config, cleanup: { ...config.cleanup, model } };
}
