import { main } from "../examples/herdr-voice/voice";
import { einCommand } from "./cli-invocation";
import { SetupError } from "./config";
import { checkShortcutActivation, configureVoice } from "./voice-activation";
import { addVoiceHomebrewPath } from "./voice-dependencies";

export async function voiceCommand(args: string[]) {
  try {
    addVoiceHomebrewPath();
    const [action] = args;
    if (action === "setup" || action === "enable" || action === "disable" || action === "status") {
      if (args.length > 1) throw new SetupError(`사용법: ${einCommand} voice ${action}`);
      await configureVoice(action);
      return;
    }
    if (action === "record" && args.includes("--active-pane")) await checkShortcutActivation();
    await main(args, einCommand + " voice");
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      console.error(error.message);
      process.exitCode = 130;
      return;
    }
    throw new SetupError(error instanceof Error ? error.message : "음성 입력을 완료할 수 없습니다.");
  }
}
