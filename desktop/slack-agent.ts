import { agentEinCommand } from "../src/cli-invocation";
import { PublicSetupError } from "../src/config";
import { runSniffer, snifferEnvironment } from "../src/memory/sniffer";

// Pull through Ein's authenticated local inbox. Never paste Slack text into a
// foreground terminal, which may have returned to the shell.
export function startSlackAgent(args: string[]) {
  const [name] = args;
  if (args.length !== 1 || !name || !/^[\w.-]{1,128}$/.test(name) || !process.env.EIN_SNIFFER_EXPECT_PROJECT) {
    throw new PublicSetupError("Ein 패널에서 프로젝트와 Slack 세션을 선택하세요.");
  }
  const command = agentEinCommand(snifferEnvironment());
  const prompt = [
    "이 폴더에 연결된 Ein 수신기에서 Slack 요청을 기다리세요.",
    "다음 명령을 실행하고 수신기의 안내에 따라 작업한 뒤 같은 명령으로 다음 요청을 기다리세요.",
    "연결에 실패하면 재시도하지 말고 알려주세요. Slack으로 직접 보내지 말고 Ein의 회신 명령을 사용하세요.",
    command + " slack next --session " + name,
  ].join("\n");
  return runSniffer(["run", "codex", "--", prompt]);
}
