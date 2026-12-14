import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync,
  readFileSync, renameSync, rmSync, writeFileSync, type Stats,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { SetupError, slackTokenProblem } from "../config";
import { einCommand } from "../cli-invocation";
import { ensurePrivateDirectory } from "../private-directory";

const appId = z.string().regex(/^A[A-Z0-9]+$/);
const userId = z.string().regex(/^[UW][A-Z0-9]+$/);
const owner = z.strictObject({
  team: z.string().regex(/^T[A-Z0-9]+$/), botUser: userId, ownerUser: userId,
  ownerDm: z.string().regex(/^D[A-Z0-9]+$/),
});
const progress = z.strictObject({
  taskVerification: z.boolean().optional(),
  appId: appId.optional(), owner: owner.optional(), appTokenHash: z.string().regex(/^[a-f0-9]{64}$/i).optional(),
  reply: z.strictObject({
    id: z.uuid(), createdAt: z.number().int().nonnegative(), cursor: z.string().min(1).optional(),
    sent: z.boolean().optional(), retryAt: z.number().int().nonnegative().optional(),
    readAfter: z.number().int().nonnegative().optional(),
  }).optional(),
});
const installation = owner.extend({ appId });
export type SetupProgress = z.infer<typeof progress>;
type TokenKind = "app" | "bot";
const tokenName = { app: "앱 토큰", bot: "봇 토큰" } as const;
const tokenEnv = { app: "EIN_APP_TOKEN", bot: "EIN_BOT_TOKEN" } as const;

function fsCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function checkPrivateFile(info: Stats, sharedRead = false): void {
  if (!info.isFile() || (info.mode & (sharedRead ? 0o033 : 0o077)) !== 0 || info.uid !== process.getuid?.() || info.nlink > 1) {
    throw new SetupError(sharedRead ? "설정 파일은 본인이 소유하고 다른 사용자가 수정할 수 없는 일반 파일이어야 합니다."
      : "Setup data requires a private regular file owned by the current user.");
  }
}

function checkedToken(kind: TokenKind, value: string, hint = ""): string {
  const token = value.trim();
  const problem = slackTokenProblem(kind, token);
  if (problem) throw new SetupError(`${tokenName[kind]} 형식이 올바르지 않습니다: ${problem}.${hint}`);
  return token;
}

export class SetupStore {
  private readonly path: string;
  private readonly directory: string;

  constructor(configPath: string) {
    this.path = configPath === "~" ? homedir()
      : configPath.startsWith("~/") ? join(homedir(), configPath.slice(2)) : resolve(configPath);
    this.directory = this.path + ".setup";
  }

  configExists(): boolean {
    return lstatSync(this.path, { throwIfNoEntry: false }) !== undefined;
  }

  private prepare(): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    ensurePrivateDirectory(this.directory);
  }

  private readPrivate(name: string): string | undefined {
    const dir = lstatSync(this.directory, { throwIfNoEntry: false });
    if (!dir) return undefined;
    if (!dir.isDirectory() || (dir.mode & 0o077) !== 0 || dir.uid !== process.getuid?.()) {
      throw new SetupError("Setup data requires a private directory owned by the current user.");
    }
    let fd: number;
    try {
      fd = openSync(join(this.directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if (fsCode(error, "ENOENT")) return undefined;
      throw new SetupError("Cannot open private setup file.");
    }
    try {
      checkPrivateFile(fstatSync(fd));
      return readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  }

  private publish(path: string, contents: string, createOnly = false): void {
    this.prepare();
    const temp = join(this.directory, randomUUID());
    const fd = openSync(temp, "wx", 0o600);
    try {
      try {
        writeFileSync(fd, contents);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      if (createOnly) {
        try {
          linkSync(temp, path);
        } catch (error) {
          if (fsCode(error, "EEXIST")) throw new SetupError("Configuration already exists.");
          throw error;
        }
      } else {
        const current = lstatSync(path, { throwIfNoEntry: false });
        if (current) checkPrivateFile(current, path === this.path);
        renameSync(temp, path);
      }
    } finally {
      rmSync(temp, { force: true });
    }
  }

  updateConfig(previous: string, contents: string): void {
    const release = this.lock();
    try {
      if (readFileSync(this.path, "utf8") !== previous) {
        throw new SetupError("검토하는 동안 설정이 바뀌었습니다. 다시 실행해 새 설정을 확인하세요.");
      }
      this.publish(this.path, contents);
    } finally {
      release();
    }
  }

  read(): SetupProgress {
    const raw = this.readPrivate("progress.json");
    if (raw === undefined) return {};
    try {
      return progress.parse(JSON.parse(raw));
    } catch {
      throw new SetupError("Invalid setup progress.");
    }
  }

  save(value: SetupProgress): void {
    const parsed = progress.safeParse(value);
    if (!parsed.success) throw new SetupError("Invalid setup progress.");
    this.publish(join(this.directory, "progress.json"), JSON.stringify(parsed.data));
  }

  memoryReviewed(home: string): boolean {
    return this.readPrivate("memory-onboarding") === home;
  }

  finishMemoryReview(home: string): void {
    this.publish(join(this.directory, "memory-onboarding"), home);
  }

  getToken(kind: TokenKind): string | undefined {
    return this.token(kind, false);
  }

  /** Like getToken, but a malformed saved token counts as missing so setup asks for it again. */
  usableToken(kind: TokenKind): string | undefined {
    return this.token(kind, true);
  }

  private token(kind: TokenKind, skipMalformedSaved: boolean): string | undefined {
    const env = process.env[tokenEnv[kind]]?.trim();
    if (env) return checkedToken(kind, env, ` ${tokenEnv[kind]} 값을 확인하세요.`);
    const raw = this.readPrivate(kind + "-token");
    if (raw === undefined || (skipMalformedSaved && slackTokenProblem(kind, raw.trim()))) return undefined;
    return checkedToken(kind, raw, ` ${einCommand} setup --tokens로 다시 입력하세요.`);
  }

  putToken(kind: TokenKind, value: string): void {
    this.publish(join(this.directory, kind + "-token"), checkedToken(kind, value) + "\n");
  }

  finish(value: z.infer<typeof installation>): string {
    const parsed = installation.safeParse(value);
    if (!parsed.success) throw new SetupError("Invalid Slack installation identifiers.");
    const herdrWorkspace = `Ein-${parsed.data.appId}`;
    this.publish(this.path, JSON.stringify({
      ...parsed.data, herdrWorkspace, watchChannels: [],
      taskVerification: { enabled: this.read().taskVerification ?? false },
      appTokenFile: join(this.directory, "app-token"), botTokenFile: join(this.directory, "bot-token"),
    }, null, 2) + "\n", true);
    rmSync(join(this.directory, "progress.json"), { force: true });
    return herdrWorkspace;
  }

  lock(): () => void {
    this.prepare();
    const path = join(this.directory, "lock.sqlite");
    const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      checkPrivateFile(fstatSync(fd));
    } finally {
      closeSync(fd);
    }
    const db = new Database(path);
    try {
      db.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE");
    } catch (error) {
      db.close();
      if (fsCode(error, "SQLITE_BUSY")) throw new SetupError("Another setup command is running.");
      throw error;
    }
    return () => db.close();
  }
}
