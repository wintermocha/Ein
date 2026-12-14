import { accessSync, closeSync, constants, fstatSync, openSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import defaultModels from "../sniffer/internal/config/session-models.json";
import { taskBudgetFields } from "./orchestrator/task-budget";
import { einCommand } from "./cli-invocation";

export class SetupError extends Error {
  override readonly name = "SetupError";
}

// Messages from these boundaries contain only fixed text or schema-validated identifiers.
export class PublicSetupError extends SetupError {}
export class TokenFileError extends PublicSetupError {}

const channelId = z.string().regex(/^[CDG][A-Z0-9]+$/);
export const watchChannelId = z.string().regex(/^[CG][A-Z0-9]+$/);
const userId = z.string().regex(/^[UW][A-Z0-9]+$/);
export const runnerSchema = z.enum(["omo", "claude", "codex"]);
export const modelId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/@+\[\]-]*$/u);
export const sessionModels = z.strictObject({
  claude: modelId.optional(), codex: modelId.optional(), agy: modelId.optional(), omo: modelId.optional(),
});
export const projectId = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/).refine(id => id !== "constructor");
const projectSchema = z.strictObject({
  path: z.string().min(1),
  channels: z.array(watchChannelId).optional(),
});
// Zod records omit these keys. Reject them so a configured project cannot silently disappear.
const projectsSchema = z.unknown().refine(value => value !== null && typeof value === "object"
  && !Object.hasOwn(value, "__proto__") && !Object.hasOwn(value, "constructor"))
  .pipe(z.record(projectId, projectSchema));
export type Runner = z.infer<typeof runnerSchema>;
export { runnerSchema as slackRunner };
export type Project = { path: string; channels: string[] };
export const mainHost = z.enum(["codex", "claude", "omo", "agy"]);
export const mainSession = z.strictObject({ runner: mainHost, model: modelId.optional() });
export type MainSession = z.infer<typeof mainSession>;
const voiceString = z.string().trim().min(1).regex(/^[^\x00-\x1f\x7f]+$/u);
const whisperLanguage = z.string().regex(/^(?:auto|[a-z]{2,3})$/);
export const taskWorktreesSchema = z.strictObject({
  dependencyDirs: z.array(z.string().regex(/^[\w.@-]+(?:\/[\w.@-]+)*$/u)
    .refine(path => !path.split("/").some(part => [".", "..", ".git"].includes(part.toLowerCase())))).optional(),
  fallbackCopy: z.boolean().optional(),
  graceDays: z.number().int().min(0).max(36500).optional(),
});
export const slackVoiceSchema = z.strictObject({
  enabled: z.boolean(),
  voiceConfig: voiceString.optional(),
  modelPath: voiceString.optional(),
  binary: voiceString.optional(),
  language: whisperLanguage.optional(),
  maxBytes: z.number().int().min(1024).max(25_000_000).optional(),
  maxSeconds: z.number().int().min(1).max(600).optional(),
  timeoutMs: z.number().int().min(1000).max(600_000).optional(),
});

const hookArg = z.string().regex(/^[^\0]*$/u);
const hookArgv = z.tuple([
  hookArg.refine(value => value.trim().length > 0 && !/\{(?:taskId|project|status|text)\}/u.test(value)),
]).rest(hookArg);
const lifecycleHooks = z.strictObject({
  onTaskDone: hookArgv.optional(),
  onTaskReport: hookArgv.optional(),
  onSessionLost: hookArgv.optional(),
  onTaskHeld: hookArgv.optional(),
});

const configSchema = z.strictObject({
  team: z.string().regex(/^T[A-Z0-9]+$/),
  appId: z.string().regex(/^A[A-Z0-9]+$/),
  botUser: userId,
  ownerUser: userId,
  ownerDm: z.string().regex(/^D[A-Z0-9]+$/).optional(),
  watchChannels: z.array(watchChannelId),
  blockedUsers: z.array(userId).optional(),
  otherUserReplyRate: z.record(channelId, z.number().min(0).max(1)).optional(),
  botTokenFile: z.string().min(1).optional(),
  appTokenFile: z.string().min(1).optional(),
  stateFile: z.string().min(1).optional(),
  retentionDays: z.number().int().positive().optional(),
  herdrWorkspace: z.string().trim().min(1).regex(/^[^\x00-\x1f\x7f]+$/u).optional(),
  runner: runnerSchema.optional(),
  models: sessionModels.optional(),
  taskVerification: z.strictObject({
    ...taskBudgetFields, enabled: z.boolean(), verifierModel: modelId.optional(), verifierRunner: runnerSchema.optional(),
  }).partial({ maxMinutes: true, maxTokens: true }).optional(),
  taskWorktrees: taskWorktreesSchema.optional(),
  slackVoice: slackVoiceSchema.optional(),
  hooks: lifecycleHooks.optional(),
  projects: projectsSchema.optional(),
});

export type Config = ReturnType<typeof loadConfig>;

export function sessionModel(host: Runner | "agy", models?: Config["models"]): string | undefined {
  return models?.[host] ?? (host === "omo" ? undefined : defaultModels[host]);
}

export function selectVerifier(config: Config, main: MainSession): { runner: Runner; model: string | undefined } {
  const policy = config.taskVerification;
  // Before runner selection was supported, an explicit verifierModel always named a Codex model.
  const runner = policy?.verifierRunner ?? (policy?.verifierModel ? "codex" : main.runner);
  if (runner === "agy") throw new PublicSetupError("Antigravity 메인 세션에는 taskVerification.verifierRunner를 codex, claude 또는 omo로 지정하세요.");
  const model = policy?.verifierModel ?? (runner === main.runner ? main.model : undefined) ?? sessionModel(runner, config.models);
  return { runner, model };
}

export const defaultStateFile = "~/.local/state/ein/inbound.sqlite";

export function pathFrom(base: string, path: string): string {
  if (path === "~") return homedir();
  return path.startsWith("~/") ? join(homedir(), path.slice(2)) : resolve(base, path);
}

function readConfig(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      throw new PublicSetupError(`설정 파일이 없습니다. ${einCommand} setup으로 Slack을 연결하세요.`, { cause: error });
    }
    throw new PublicSetupError("설정 파일을 읽을 수 없습니다. 파일 권한을 확인하세요.", { cause: error });
  }
}

export function configSnapshot(file: string) {
  const path = pathFrom(process.cwd(), file);
  const contents = readConfig(path);
  let json: unknown;
  try {
    json = JSON.parse(contents);
  } catch (cause) {
    throw new PublicSetupError("설정 파일의 JSON 문법을 확인하세요.", { cause });
  }
  const parsed = configSchema.safeParse(json);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path[0];
    const message = typeof field === "string" && Object.hasOwn(configSchema.shape, field)
      ? `설정 파일의 ${field} 항목을 확인하세요.` : "설정 파일의 항목 이름과 필수 항목을 확인하세요.";
    throw new PublicSetupError(message, { cause: parsed.error });
  }
  const config = parsed.data;
  const relative = (value: string) => pathFrom(dirname(path), value);
  const projects: Record<string, Project> = Object.create(null);
  const channels = new Set<string>();
  for (const [id, project] of Object.entries(config.projects ?? {})) {
    for (const channel of project.channels ?? []) {
      if (channels.has(channel)) throw new PublicSetupError("projects.channels에 같은 채널을 여러 번 지정할 수 없습니다.");
      channels.add(channel);
    }
    projects[id] = { channels: project.channels ?? [], path: relative(project.path) };
  }
  const slackVoice = config.slackVoice && {
    ...config.slackVoice,
    ...(config.slackVoice.voiceConfig && { voiceConfig: relative(config.slackVoice.voiceConfig) }),
    ...(config.slackVoice.modelPath && { modelPath: relative(config.slackVoice.modelPath) }),
    ...(config.slackVoice.binary && (config.slackVoice.binary.includes("/") || config.slackVoice.binary.includes("\\"))
      ? { binary: relative(config.slackVoice.binary) } : {}),
  };
  const resolved = { ...config, projects, blockedUsers: config.blockedUsers ?? [],
    otherUserReplyRate: config.otherUserReplyRate ?? {}, stateFile: relative(config.stateFile ?? defaultStateFile),
    ...(slackVoice && { slackVoice }),
    ...(config.botTokenFile && { botTokenFile: relative(config.botTokenFile) }),
    ...(config.appTokenFile && { appTokenFile: relative(config.appTokenFile) }) };
  return { contents, config, resolved };
}

export function loadConfig(file: string) {
  return configSnapshot(file).resolved;
}

export function requireOrchestration(config: Config): Runner {
  if (!config.runner) throw new PublicSetupError("오케스트레이션을 실행하려면 runner를 omo, claude 또는 codex로 설정하세요.");
  const directoryError = "projects.path에 접근 가능한 폴더를 지정하세요.";
  for (const project of Object.values(config.projects)) {
    try {
      accessSync(project.path, constants.X_OK);
      if (statSync(project.path).isDirectory()) continue;
    } catch (cause) {
      throw new PublicSetupError(directoryError, { cause });
    }
    throw new PublicSetupError(directoryError);
  }
  for (const executable of [config.runner, "herdr"]) {
    if (!Bun.which(executable)) throw new PublicSetupError(`PATH에서 ${executable} 실행 파일을 찾을 수 없습니다.`);
  }
  return config.runner;
}

/** Why a value cannot be a Slack token of this kind, phrased without echoing any part of it. */
export function slackTokenProblem(kind: "app" | "bot", value: string): string | undefined {
  const prefix = kind === "app" ? "xapp-" : "xoxb-";
  if (!value.startsWith(prefix)) return `${prefix}로 시작해야 합니다`;
  if (/\s/.test(value)) return "공백이나 줄바꿈이 들어 있습니다";
  // Hidden input has no echo, so a zero-width space or IME character would otherwise surface later as a request failure.
  if (/[^\x21-\x7e]/.test(value)) return "보이지 않는 문자나 ASCII가 아닌 문자가 들어 있습니다";
  // Slack token segments never contain another token prefix, so one usually means a second paste.
  if (/x(?:app|ox[a-z])-/.test(value.slice(prefix.length))) return "중간에 토큰 접두사가 다시 나옵니다. 두 번 붙여넣었는지 확인하세요";
  return undefined;
}

/** The Slack app an app-level token belongs to, when the token carries it. */
export function appTokenAppId(appToken: string): string | undefined {
  return /^xapp-1-(A[A-Z0-9]+)-/.exec(appToken)?.[1];
}

export function token(kind: "app" | "bot", file?: string): string {
  const env = kind === "app" ? "EIN_APP_TOKEN" : "EIN_BOT_TOKEN";
  let value = process.env[env]?.trim();
  if (!value && file) value = readTokenFile(kind, file).trim();
  if (!value || slackTokenProblem(kind, value)) {
    throw new PublicSetupError(`${env} 또는 ${kind}TokenFile에 유효한 Slack 토큰을 지정하세요.`);
  }
  return value;
}

// Check the descriptor that is read: a swapped symlink, shared copy or FIFO never
// reaches the receiver, and opening never blocks on a pipe without a writer.
function readTokenFile(kind: "app" | "bot", file: string): string {
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid?.() || info.nlink !== 1 || (info.mode & 0o077) !== 0) {
      throw new TokenFileError(`${kind}TokenFile은 본인이 소유한 일반 파일이어야 하며 chmod 600으로 권한을 제한해야 합니다.`);
    }
    return readFileSync(fd, "utf8");
  } catch (cause) {
    if (cause instanceof TokenFileError) throw cause;
    throw new TokenFileError(`${kind}TokenFile을 읽을 수 없습니다. 파일 경로와 권한을 확인하세요.`, { cause });
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function credentials(config: Config) {
  return { appToken: token("app", config.appTokenFile), botToken: token("bot", config.botTokenFile) };
}
