import { main } from "../examples/herdr-voice/voice";
import { einCommand } from "./cli-invocation";
import { SetupError } from "./config";

export async function voiceCommand(args: string[]) {
  try {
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
