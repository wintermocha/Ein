import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { agentEinCommand } from "../cli-invocation";
import { SetupError } from "../config";
import { withWorkspaceLock } from "../herdr/herdr-workspace-lock";
import { snifferEnvironment } from "../memory/sniffer";

const digest = (data: string) => createHash("sha256").update(data).digest("hex");

function configPath(): string {
  const path = resolve(process.env.HERDR_CONFIG_PATH || join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "herdr", "config.toml"));
  try { return realpathSync(path); }
  catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new SetupError("Herdr 설정 심볼릭 링크의 대상 파일을 찾을 수 없습니다.");
    return path;
  }
}

function readConfig(path: string): string | undefined {
  try { return readFileSync(path, "utf8"); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

function binding(): string {
  const command = "exec " + agentEinCommand(snifferEnvironment()) + " cue record --active-pane";
  const body = `[[keys.command]]\nkey = "f8"\ntype = "popup"\ncommand = ${JSON.stringify(command)}\ndescription = "Ein Cue"\n`;
  return `\n# Ein Cue F8 / ${digest(body)}\n${body}# End Ein Cue F8\n`;
}

function updateBinding(content: string, enabled: boolean): string {
  let pending = enabled ? binding() : "";
  // Replace the first intact current or legacy block in place and remove any owned duplicates.
  const updated = content.replace(/\n# Ein (Cue|voice) F8 \/ ([0-9a-f]{64})\n(\[\[keys\.command\]\]\n(?:[^\n]*\n){4})# End Ein \1 F8\n/g,
    (whole: string, _label: string, hash: string, body: string) => {
      if (digest(body) !== hash) return whole;
      const replacement = pending;
      pending = "";
      return replacement;
    });
  return updated + pending;
}

function herdrBinary() {
  return Bun.which(process.env.HERDR_BIN_PATH || "herdr");
}

function validate(binary: string | null, content: string): void {
  if (!binary) throw new SetupError("F8 단축키를 등록하려면 Herdr CLI를 설치하고 PATH를 확인하세요.");
  const temp = mkdtempSync(join(tmpdir(), "ein-voice-key-"));
  try {
    const candidate = join(temp, "config.toml");
    writeFileSync(candidate, content, { mode: 0o600 });
    const check = spawnSync(binary, ["config", "check"], { env: { ...process.env, HERDR_CONFIG_PATH: candidate },
      encoding: "utf8", timeout: 5_000, maxBuffer: 256 * 1024 });
    if (check.status !== 0) throw new SetupError(/\bf0?8\b/i.test(check.stdout ?? "") ?
      "Herdr F8 단축키가 이미 사용 중입니다. Herdr 설정에서 충돌을 해소한 뒤 다시 실행하세요." :
      "F8 단축키를 추가할 수 없습니다. herdr config check로 기존 Herdr 설정을 확인하세요.");
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

export function checkVoiceShortcut(): void {
  validate(herdrBinary(), updateBinding(readConfig(configPath()) ?? "", true));
}

function replaceConfig(path: string, from: string | undefined, to: string | undefined) {
  if (readConfig(path) !== from) throw new SetupError("Herdr 설정이 동시에 변경되었습니다. 다시 실행하세요.");
  if (to === undefined) { rmSync(path); return; }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const mode = statSync(path, { throwIfNoEntry: false })?.mode ?? 0o600;
  const temp = path + "." + randomUUID();
  try {
    writeFileSync(temp, to, { flag: "wx", mode: 0o600 });
    chmodSync(temp, mode & 0o777);
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
}

const options = { encoding: "utf8", timeout: 5_000, maxBuffer: 256 * 1024 } as const;
const serverState = z.object({ running: z.boolean() });
const sessionList = z.object({ sessions: z.array(serverState.extend({ name: z.string(), default: z.boolean() })) });

function activeServers(binary: string): string[][] {
  // A custom config or socket targets a specific server. Ordinary installs share config across named sessions.
  const scoped = Boolean(process.env.HERDR_SOCKET_PATH || process.env.HERDR_CONFIG_PATH || process.env.HERDR_SESSION);
  const result = spawnSync(binary, scoped ? ["status", "server", "--json"] : ["session", "list", "--json"], options);
  if (result.status === 0) {
    try {
      const data: unknown = JSON.parse(result.stdout);
      if (scoped) return serverState.parse(data).running ? [[]] : [];
      return sessionList.parse(data).sessions.filter(s => s.running).map(s => s.default ? [] : ["--session", s.name]);
    } catch { /* Malformed output is reported the same way as a failed status command. */ }
  }
  throw new SetupError("Herdr 서버 상태를 확인할 수 없습니다. herdr status server로 확인하세요.");
}

function reload(binary: string, target: string[]): void {
  if (spawnSync(binary, [...target, "server", "reload-config"], options).status !== 0)
    throw new SetupError("실행 중인 Herdr에 F8 설정을 적용하지 못했습니다. 서버 상태를 확인하고 다시 실행하세요.");
}

// Writes the config and reloads every running server, undoing both if any reload fails.
function applyConfig(binary: string | null, path: string, before: string | undefined, after: string | undefined): void {
  const targets = binary ? activeServers(binary) : [];
  if (before !== after) replaceConfig(path, before, after);
  const applied: string[][] = [];
  try {
    if (binary) for (const target of targets) {
      reload(binary, target);
      applied.push(target);
    }
  }
  catch (error) {
    if (before !== after) {
      replaceConfig(path, after, before);
      if (binary) for (const target of applied) reload(binary, target);
    }
    throw error;
  }
}

export type VoiceShortcutChange = { path: string; before: string | undefined; after: string };

/** Returns the config it replaced so a caller can put it back exactly; undefined when nothing changed. */
export async function setVoiceShortcut(enabled: boolean): Promise<VoiceShortcutChange | undefined> {
  const path = configPath();
  if (!enabled) {
    const current = readConfig(path) ?? "";
    if (current === updateBinding(current, false)) return undefined;
  }
  return withWorkspaceLock("voice-shortcut:" + path, new AbortController().signal, async () => {
    const before = readConfig(path);
    const after = updateBinding(before ?? "", enabled);
    if (!enabled && after === (before ?? "")) return undefined;
    const binary = herdrBinary();
    if (enabled) validate(binary, after);
    applyConfig(binary, path, before, after);
    return before === after ? undefined : { path, before, after };
  });
}

/** Restores the exact config a change replaced, including a file that did not exist. */
export async function revertVoiceShortcut(change: VoiceShortcutChange): Promise<void> {
  await withWorkspaceLock("voice-shortcut:" + change.path, new AbortController().signal, async () =>
    applyConfig(herdrBinary(), change.path, change.after, change.before));
}
