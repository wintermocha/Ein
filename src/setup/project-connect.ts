import { basename } from "node:path";
import { parseArgs } from "node:util";
import { einCommand } from "../cli-invocation";
import { configSnapshot, projectId, slackRunner, SetupError, watchChannelId } from "../config";
import { directory } from "./folders";
import { validateProjectRoots } from "./project-validation";
import { askSetup, hasSetupTerminal } from "./prompt";
import { SetupStore } from "./store";

const command = einCommand + " project connect";
const usage = `${command} [--id ID] [--runner codex|claude|omo] [--channel CHANNEL_ID] [--yes]
현재 폴더를 Slack 작업 프로젝트로 연결합니다. runner는 모든 Slack 프로젝트에 적용됩니다.
--channel로 전용 채널 ID를 추가합니다. 생략하면 기존 채널을 유지합니다.
--yes는 질문 없이 저장합니다. 기존 실행기가 없으면 --runner로 지정하세요.`;

function options(args: string[]) {
  try {
    return parseArgs({ args, options: {
      id: { type: "string" }, runner: { type: "string" }, channel: { type: "string" },
      yes: { type: "boolean" }, help: { type: "boolean", short: "h" },
    } }).values;
  } catch (error) {
    if (error instanceof TypeError) throw new SetupError(usage);
    throw error;
  }
}

export async function projectConnect(file: string, args: string[], signal: AbortSignal): Promise<void> {
  const flags = options(args);
  if (flags.help) { console.log(usage); return; }
  if (process.env.EIN_SNIFFER_ROLE || process.env.EIN_SNIFFER_DELEGATION || process.env.EIN_SNIFFER_EXPECT_PROJECT) {
    throw new SetupError(`공유 Slack 설정은 위임 세션 밖에서 변경하세요. 작업 폴더의 새 터미널에서 ${command}를 실행하세요.`);
  }
  const snapshot = configSnapshot(file);
  if (!flags.yes && !hasSetupTerminal()) throw new SetupError(`직접 사용하는 터미널에서 ${command}를 실행하거나 --yes를 지정하세요.`);
  const ask = async (question: string) => {
    try {
      return await askSetup(question, signal);
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw new SetupError("프로젝트 연결을 취소했습니다.");
      throw error;
    }
  };
  const path = directory(process.cwd());
  if (!path) throw new SetupError("현재 폴더는 프로젝트에 사용할 수 없습니다. 작업 폴더에서 실행하세요.");
  const projects = Object.entries(snapshot.resolved.projects);
  const aliases = projects.filter(([, project]) => directory(project.path) === path).map(([id]) => id);
  if (aliases.length > 1) throw new SetupError(`현재 폴더에 여러 프로젝트가 등록되어 있습니다: ${aliases.join(", ")}`);
  const suggested = aliases[0] ?? basename(path).toLowerCase();
  console.log(`작업 폴더: ${path}`);
  const id = flags.id ?? ((!flags.yes && await ask(`프로젝트 ID [${suggested}]`)) || suggested);
  if (!projectId.safeParse(id).success) throw new SetupError("프로젝트 ID는 영문 소문자로 시작하는 1~64자의 소문자·숫자·하이픈·밑줄로 지정하세요. constructor는 예약된 이름입니다.");
  const previous = snapshot.config.projects?.[id];
  if (previous && !aliases.includes(id)) throw new SetupError(`프로젝트 ${id}는 이미 다른 폴더에 연결되어 있습니다.`);
  if (aliases[0] && aliases[0] !== id) throw new SetupError(`현재 폴더는 이미 프로젝트 ${aliases[0]}에 연결되어 있습니다.`);

  const current = snapshot.config.runner;
  const runner = slackRunner.safeParse(flags.runner ?? (flags.yes ? current :
    (await ask(`전체 Slack 프로젝트 실행기 (codex/claude/omo) [${current ?? "codex"}]`) || current || "codex")));
  if (!runner.success) throw new SetupError("--runner에 codex, claude 또는 omo를 지정하세요.");
  const channel = flags.channel ?? (flags.yes ? undefined : (await ask("추가할 전용 Slack 채널 ID [Enter: 추가 없이 계속]") || undefined));
  if (channel !== undefined && !watchChannelId.safeParse(channel).success) throw new SetupError("전용 Slack 채널 ID는 C 또는 G로 시작해야 합니다.");
  const owner = channel && projects.find(([, project]) => project.channels.includes(channel));
  if (owner && owner[0] !== id) throw new SetupError(`채널 ${channel}은 이미 프로젝트 ${owner[0]}에 연결되어 있습니다.`);

  const channels = previous?.channels ?? [];
  const selected = channel && !channels.includes(channel) ? [...channels, channel] : channels;
  console.log(`프로젝트: ${id}\n경로: ${path}\n전체 Slack 프로젝트 실행기: ${runner.data}\n전용 채널: ${selected.join(", ") || "없음 (DM)"}`);
  if (!flags.yes && !["y", "yes", "예"].includes((await ask("이 설정을 저장할까요? [y/N]")).toLowerCase())) {
    console.log("프로젝트 연결을 취소했습니다.");
    return;
  }
  signal.throwIfAborted();
  const config = snapshot.config;
  const watchChannels = channel && !config.watchChannels.includes(channel) ? [...config.watchChannels, channel] : config.watchChannels;
  const candidate = { ...config.projects, [id]: { path, channels: selected } };
  validateProjectRoots(candidate);
  new SetupStore(file).updateConfig(snapshot.contents, JSON.stringify({
    ...config, runner: runner.data, watchChannels, projects: candidate,
  }, null, 2) + "\n");
  if (channel) console.log(`전용 채널 ${channel}에 Ein을 초대하세요.`);
  console.log(`실행 중인 Slack 수신기를 Ctrl-C로 종료한 뒤 ${einCommand} orchestrate를 실행하세요.\nEin에게 보낼 첫 DM:\nproject:${id} 테스트 결과를 확인해 줘`);
}
