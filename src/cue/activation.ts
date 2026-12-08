import { randomUUID } from "node:crypto";
import { closeSync, openSync, readSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { cueInvocation } from "../cli-invocation";
import { SetupError } from "../config";
import { withWorkspaceLock } from "../herdr/herdr-workspace-lock";
import { snifferEnvironment } from "../memory/sniffer";
import { prepareVoiceDependencies } from "./dependencies";
import { checkVoiceShortcut, setVoiceShortcut, voiceShortcutEnabled } from "./shortcut";

type Decision = "enabled" | "disabled";
type Action = "setup" | "enable" | "disable" | "status";

function decisionPath() { return join(snifferEnvironment().EIN_HOME, "voice", "activation"); }

async function readDecision(path: string): Promise<Decision | undefined> {
  let data: string;
  try { data = (await readFile(path, "utf8")).trim(); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
  if (data === "enabled" || data === "disabled") return data;
  throw new SetupError(`Ein Cue 설정을 읽을 수 없습니다. ${path} 파일을 확인하세요.`);
}

async function saveDecision(path: string, value: Decision) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = path + "." + randomUUID();
  try {
    await writeFile(temp, value + "\n", { flag: "wx", mode: 0o600 });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

function showDecision(decision?: Decision) {
  if (decision === "enabled") console.log(`Ein Cue가 켜져 있습니다. Herdr 입력창에서 F8을 누르고 말하세요. Enter로 녹음을 마치면 정리된 문장이 나타납니다. 끄려면 ${cueInvocation} disable 명령을 실행하세요.`);
  else console.log((decision === "disabled" ? "Ein Cue가 꺼져 있습니다." : "Herdr 음성 입력 도구 Ein Cue가 포함되어 있습니다.") +
    ` 켜려면 ${cueInvocation} enable 명령을 실행하세요.`);
}

// F8 can outlive an interrupted enable, so only a saved approval opens the microphone.
export async function checkShortcutActivation() {
  if (await readDecision(decisionPath()) !== "enabled")
    throw new SetupError(`Ein Cue 단축키가 켜져 있지 않습니다. 켜려면 ${cueInvocation} enable 명령을 실행하세요.`);
}

// The public installer can arrive on stdin through curl | sh.
function askDecision(): Decision | undefined {
  if (!process.stdout.isTTY || !process.stderr.isTTY || process.env.CI) return undefined;
  let tty: number;
  try { tty = openSync("/dev/tty", "r"); }
  catch (error) {
    if (error instanceof Error && "code" in error && ["ENXIO", "ENODEV", "ENOENT"].includes(String(error.code))) return undefined;
    throw error;
  }
  try {
    const bytes = Buffer.alloc(1024);
    for (;;) {
      process.stderr.write("Herdr 음성 입력 도구 Ein Cue를 켤까요? 기본 설정이면 SoX·whisper.cpp와 다국어 모델(약 488 MB)을 준비하고 F8 단축키를 등록합니다. [y/N] ");
      const count = readSync(tty, bytes, 0, bytes.length, null);
      if (!count) return undefined;
      const reply = bytes.toString("utf8", 0, count).trim().toLowerCase();
      if (["y", "yes", "예", "네"].includes(reply)) return "enabled";
      if (["", "n", "no", "아니오", "아니요"].includes(reply)) return "disabled";
      process.stderr.write("y 또는 n을 입력하세요.\n");
    }
  } finally { closeSync(tty); }
}

export async function configureVoice(action: Action) {
  const path = decisionPath();
  if (action === "status") { showDecision(await readDecision(path)); return; }
  await withWorkspaceLock("voice-activation:" + path, new AbortController().signal, async () => {
    const previous = await readDecision(path);
    if (action === "setup" && previous) {
      // Reconcile F8 with the saved decision, removing one left by an interrupted change.
      await setVoiceShortcut(previous === "enabled");
      showDecision(previous);
      return;
    }
    const decision = action === "setup" ? askDecision() : action === "enable" ? "enabled" : "disabled";
    if (decision === undefined) { showDecision(); return; }
    if (decision === "enabled") {
      checkVoiceShortcut();
      const controller = new AbortController();
      const cancel = () => controller.abort();
      process.on("SIGINT", cancel);
      process.on("SIGTERM", cancel);
      try {
        await prepareVoiceDependencies(controller.signal);
        controller.signal.throwIfAborted();
      } catch (error) {
        if (controller.signal.aborted) throw new DOMException("음성 입력 준비를 취소했습니다.", "AbortError");
        throw error;
      } finally {
        process.off("SIGINT", cancel);
        process.off("SIGTERM", cancel);
      }
    }
    const shortcutBefore = voiceShortcutEnabled();
    await setVoiceShortcut(decision === "enabled");
    try {
      await saveDecision(path, decision);
    } catch (error) {
      // Keep F8 consistent with the decision that is still saved.
      try { await setVoiceShortcut(shortcutBefore); }
      catch {
        throw new SetupError(`Ein Cue 설정을 저장하지 못했고 F8 단축키도 이전 상태로 되돌리지 못했습니다. ${path} 쓰기 권한을 확인한 뒤 ${cueInvocation} ${decision === "enabled" ? "enable" : "disable"}을 다시 실행하세요.`);
      }
      throw error;
    }
    showDecision(decision);
  });
}
