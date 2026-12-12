import { einCommand } from "../src/cli-invocation";
import { PublicSetupError } from "../src/config";
import { cueCommand } from "../src/cue/command";
import { setupVoiceDependencies } from "../src/cue/dependencies";
import { runCommand } from "../src/cue/process";
import type { CopyDraft } from "../src/cue/voice";

// hc send submits with Enter. The app's paste command follows mutable focus.
const copyOnMac: CopyDraft = async (draft, signal) => {
  await runCommand(["/usr/bin/pbcopy"], {
    input: draft, signal, timeoutMs: 3_000, env: { LC_ALL: "en_US.UTF-8" },
  });
};

export async function desktopCue(args: string[], copyDraft = process.platform === "darwin" ? copyOnMac : undefined) {
  const usage = `사용법: ${einCommand} desktop cue [setup|status]`;
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    console.log(`${usage}
setup은 필요한 경우 Homebrew로 녹음·전사 도구를 설치하고 Whisper 모델(약 488 MB)을 받습니다.
status는 마이크를 열지 않고 준비 상태를 점검합니다.
인자 없이 시작하면 Enter로 녹음을 마치고 e로 초안을 수정합니다.
macOS에서는 c를 눌러 클립보드에 복사할 수 있습니다. 다른 터미널에 자동 전송하지 않습니다.
기본값은 로컬 Whisper 전사입니다. ~/.config/ein/voice.json에서 지정한 경우에만 문장을 정리합니다.`);
    return;
  }
  if (args.length === 1 && (args[0] === "setup" || args[0] === "status")) {
    if (args[0] === "setup") {
      try {
        await setupVoiceDependencies(`${einCommand} desktop cue setup`);
      } catch (error) {
        if (!(error instanceof Error && error.name === "AbortError")) throw error;
        console.error("음성 입력 준비를 취소했습니다.");
        process.exitCode = 130;
        return;
      }
    }
    return cueCommand(["doctor"], { copyDraft });
  }
  if (args.length) throw new PublicSetupError(usage);
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new PublicSetupError("Ein Cue를 대화형 터미널에서 실행하세요.");
  console.log(copyDraft ? "초안을 확인한 뒤 c로 복사해 원하는 입력창에 붙여넣으세요." : "초안을 확인한 뒤 직접 선택해 복사하세요.");
  await cueCommand(["record", "--review"], { copyDraft });
}
