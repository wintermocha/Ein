import { basename, dirname, isAbsolute, join } from "node:path";
import { agentEinCommand, standalone } from "../src/cli-invocation";
import { PublicSetupError } from "../src/config";
import { snifferEnvironment } from "../src/memory/sniffer";
import { snifferJSON } from "../src/setup/folders";

export function projectTerminal() {
  if (!process.stdin.isTTY || !process.stdout.isTTY || !process.execve || !process.env.EIN_SNIFFER_EXPECT_PROJECT) {
    throw new PublicSetupError("Ein 패널에서 프로젝트 터미널을 여세요.");
  }
  snifferJSON(["delegate"]);
  const shell = process.env.SHELL || "/bin/sh";
  if (!isAbsolute(shell)) throw new PublicSetupError("로그인 셸 경로를 확인하세요.");
  const { EIN_HOME, EIN_CONFIG } = snifferEnvironment();
  const bin = standalone ? dirname(process.execPath) : join(EIN_HOME, "bin");
  const PATH = [bin, process.env.PATH].filter(Boolean).join(":");
  const command = standalone ? "ein" : agentEinCommand({ EIN_HOME, EIN_CONFIG });
  console.log(`현재 프로젝트의 전체 명령을 확인하려면 다음 명령을 실행하세요.\n${command} --help`);
  return process.execve(shell, [basename(shell), "-i"], { ...process.env, EIN_HOME, EIN_CONFIG, PATH });
}
