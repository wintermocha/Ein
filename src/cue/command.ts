import { main, type DesktopPreview } from "./voice";
import { cueInvocation } from "../cli-invocation";
import { SetupError } from "../config";
import { checkShortcutActivation, configureVoice } from "./activation";
import { addVoiceHomebrewPath } from "./dependencies";

export async function cueCommand(args: string[], desktop?: DesktopPreview) {
  try {
    addVoiceHomebrewPath();
    const [action] = args;
    if (action === "setup" || action === "enable" || action === "disable" || action === "status") {
      if (args.length > 1) throw new SetupError(`사용법: ${cueInvocation} ${action}`);
      await configureVoice(action);
      return;
    }
    if (action === "record" && args.includes("--active-pane")) await checkShortcutActivation();
    await main(args, cueInvocation, desktop);
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      console.error(error.message);
      process.exitCode = 130;
      return;
    }
    if (error instanceof SetupError) throw error;
    throw new SetupError(error instanceof Error ? error.message : "음성 입력을 완료할 수 없습니다.", { cause: error });
  }
}
