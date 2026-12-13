import { createHash, randomUUID } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { link, mkdir, open, rename, rm, stat } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { expandPath, loadVoiceConfig } from "./config";
import { CommandExitError, childEnvironment, runCommand } from "./process";
import { SetupError } from "../config";

type PinnedModel = { readonly url: string; readonly sha256: string; readonly bytes: number };
const multilingualSmall: PinnedModel = {
  url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-small.bin",
  sha256: "1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b",
  bytes: 487_601_967,
};

export function addVoiceHomebrewPath(): void {
  if (process.platform !== "darwin") return;
  const paths = process.env.PATH?.split(delimiter) ?? [];
  const defaults = process.arch === "arm64" ? ["/opt/homebrew/bin", "/usr/local/bin"] : ["/usr/local/bin", "/opt/homebrew/bin"];
  for (const directory of defaults) {
    if (!paths.includes(directory) && existsSync(directory)) paths.push(directory);
  }
  process.env.PATH = paths.join(delimiter);
}

async function hasModel(path: string, signal?: AbortSignal, pinned?: PinnedModel): Promise<boolean> {
  signal?.throwIfAborted();
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch(error => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw new SetupError(`Whisper 모델을 읽을 수 없습니다: ${path}`, { cause: error });
  });
  if (!file) return false;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size === 0) throw new SetupError(`Whisper 모델에 읽을 수 있는 데이터가 없습니다: ${path}`);
    if (!pinned) return true;
    if (info.size === pinned.bytes) {
      const hash = createHash("sha256");
      for await (const bytes of file.createReadStream({ autoClose: false })) {
        signal?.throwIfAborted();
        hash.update(bytes);
      }
      signal?.throwIfAborted();
      if (hash.digest("hex") === pinned.sha256) return true;
    }
    throw new SetupError(`공식 Whisper small 모델의 SHA-256과 일치하지 않습니다: ${path}`);
  } finally {
    await file.close();
  }
}

// curl exits with 28 when --speed-limit/--speed-time (or --connect-timeout) trips.
const CURL_TIMEOUT_EXIT = 28;
// curl exits with 33 when the server refuses to resume from the existing byte offset.
const CURL_RANGE_ERROR_EXIT = 33;
// Abort only when the transfer stays below 1 KiB/s for a minute; slow but moving links keep going.
const STALL_SPEED_BYTES_PER_SECOND = "1024";
const STALL_SECONDS = "60";
// Safety net for a hung process, not a transfer deadline: stalls are caught by curl itself.
const DOWNLOAD_SAFETY_NET_MS = 24 * 60 * 60_000;

export async function installWhisperModel(path: string, model: PinnedModel, signal?: AbortSignal, retryCommand = "ein cue enable"): Promise<void> {
  if (await hasModel(path, signal, model)) return;
  const directory = dirname(path);
  await mkdir(directory, { recursive: true });
  // A failed transfer parks its bytes under a stable name so the next run resumes them. Each run
  // claims that file by an atomic rename and downloads into its own file, so runs never share a partial.
  const resumeFile = join(directory, `.ein-whisper-${model.sha256.slice(0, 12)}.partial`);
  const partial = join(directory, `.ein-whisper-${randomUUID()}.download`);
  let resumable = false;
  try {
    await rename(resumeFile, partial).catch(error => {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    });
    const existing = await stat(partial).then(info => info.size, () => 0);
    if (existing > model.bytes) await rm(partial, { force: true });
    if (existing !== model.bytes) {
      console.error(`Whisper 모델을 다운로드합니다 (${Math.ceil(model.bytes / 1_000_000)} MB).`);
      const curl = Bun.which("curl") ?? Bun.which("/usr/bin/curl");
      if (!curl) throw new SetupError("Whisper 모델을 다운로드하려면 curl이 필요합니다.");
      const transfer = () => runCommand([curl, "--disable", "--fail", "--silent", "--show-error", "--location",
        "--proto", "=https", "--proto-redir", "=https", "--connect-timeout", "20",
        "--speed-limit", STALL_SPEED_BYTES_PER_SECOND, "--speed-time", STALL_SECONDS,
        "--retry", "2", "--max-filesize", String(model.bytes), "--continue-at", "-", "--output", partial, model.url],
        { timeoutMs: DOWNLOAD_SAFETY_NET_MS, ...(signal ? { signal } : {}) });
      await transfer()
        .catch(error => {
          signal?.throwIfAborted();
          if (existing > 0 && error instanceof CommandExitError && error.exitCode === CURL_RANGE_ERROR_EXIT) {
            // The kept bytes can never be resumed here, so discard them and start over once.
            return rm(partial, { force: true }).then(transfer);
          }
          throw error;
        })
        .catch(error => {
          signal?.throwIfAborted();
          resumable = true;
          if (error instanceof CommandExitError && error.exitCode === CURL_TIMEOUT_EXIT) {
            throw new SetupError(`Whisper 모델 다운로드가 진행되지 않아 중단했습니다. 받은 부분은 보관했으니 \`${retryCommand}\`을 다시 실행하면 이어서 받습니다.`, { cause: error });
          }
          throw error;
        });
    }
    if (!await hasModel(partial, signal, model)) throw new SetupError("Whisper 모델 다운로드 결과가 없습니다.");
    signal?.throwIfAborted();
    try {
      await link(partial, path);
    } catch (error) {
      // Concurrent activations can finish the same download without replacing each other's file.
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST") || !await hasModel(path, signal, model)) throw error;
    }
  } finally {
    // Keep only a partial that a failed transfer can resume; verified, corrupt or cancelled files go away.
    // Only a transfer that made progress is worth keeping.
    if (resumable && await stat(partial).then(info => info.size > 0, () => false)) await rename(partial, resumeFile).catch(() => rm(partial, { force: true }));
    else await rm(partial, { force: true });
    signal?.throwIfAborted();
  }
}

export async function prepareVoiceDependencies(signal?: AbortSignal, retryCommand?: string): Promise<void> {
  signal?.throwIfAborted();
  const config = await loadVoiceConfig("~/.config/ein/voice.json", "ein-default");
  signal?.throwIfAborted();
  addVoiceHomebrewPath();
  const packages = new Map<string, string>();
  function requireExecutable(binary: string, formula?: string) {
    if (Bun.which(binary)) return;
    if (!formula) throw new SetupError(`음성 설정에서 지정한 실행 파일을 찾을 수 없습니다: ${binary}`);
    packages.set(binary, formula);
  }
  requireExecutable(config.recording.binary, config.recording.binary === "rec" ? "sox" : undefined);
  let defaultModel: string | undefined;
  if (config.stt.kind === "command") {
    requireExecutable(config.stt.argv[0] ?? "");
  } else if (config.stt.kind === "whisper") {
    const binary = config.stt.binary ?? "whisper-cli";
    requireExecutable(binary, binary === "whisper-cli" ? "whisper.cpp" : undefined);
    const path = config.stt.modelPath;
    if (path === expandPath("~/models/whisper/ggml-small.bin")) defaultModel = path;
    else if (!await hasModel(path, signal)) throw new SetupError(`음성 설정에서 지정한 Whisper 모델 파일이 없습니다: ${path}`);
  }
  if (packages.size) {
    const formulas = [...packages.values()];
    const brew = Bun.which("brew");
    if (!brew) throw new SetupError(`Homebrew를 찾을 수 없습니다. Homebrew 설치 후 다시 실행하거나 직접 설치하세요: ${formulas.join(", ")}`);
    console.error(`Homebrew로 음성 도구를 설치합니다: ${formulas.join(", ")}`);
    await runCommand([brew, "install", ...formulas], { timeoutMs: 30 * 60_000, ...(signal ? { signal } : {}),
      env: { ...childEnvironment(), HOMEBREW_NO_AUTO_UPDATE: "1", HOMEBREW_NO_INSTALL_CLEANUP: "1" } })
      .catch(cause => {
        signal?.throwIfAborted();
        throw new SetupError(`Homebrew 설치에 실패했습니다. 터미널에서 brew install ${formulas.join(" ")} 명령으로 확인하세요.`, { cause });
      });
    for (const binary of packages.keys()) {
      if (!Bun.which(binary)) throw new SetupError(`Homebrew 설치 후 ${binary}를 찾을 수 없습니다. Homebrew의 bin 경로를 PATH에 추가하세요.`);
    }
  }
  if (defaultModel) await installWhisperModel(defaultModel, multilingualSmall, signal, retryCommand);
  signal?.throwIfAborted();
}

export async function setupVoiceDependencies(retryCommand?: string): Promise<void> {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  process.on("SIGHUP", cancel);
  try {
    await prepareVoiceDependencies(controller.signal, retryCommand);
    controller.signal.throwIfAborted();
  } catch (error) {
    if (controller.signal.aborted) throw new DOMException("음성 입력 준비를 취소했습니다.", "AbortError");
    throw error;
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
    process.off("SIGHUP", cancel);
  }
}
