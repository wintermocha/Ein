import { Database } from "bun:sqlite";
import { execFile } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";

const indexRow = z.object({ thread_name: z.string(), id: z.string().uuid() });
const maxIndexBytes = 4 * 1024 * 1024;
const exec = promisify(execFile);

// Read the complete naming index or abstain: searching a suffix could miss an older collision.
function indexedId(path: string, label: string): string | undefined {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || !file.size || file.size > maxIndexBytes) return undefined;
    const bytes = Buffer.alloc(file.size);
    if (readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length || fstatSync(fd).size !== bytes.length) return undefined;

    let id: string | undefined;
    for (const line of bytes.toString("utf8").split("\n")) {
      if (!line.trim()) continue;
      const row = indexRow.parse(JSON.parse(line));
      if (row.thread_name !== label) continue;
      if (id && id !== row.id) return undefined;
      id = row.id;
    }
    return id;
  } finally {
    closeSync(fd);
  }
}

function matchesThread(profile: string, id: string, cwd: string, label?: string) {
  // A migration can leave a readable state_5 beside the active, newer database.
  if (readdirSync(profile).some(name => Number(/^state_(\d+)\.sqlite$/.exec(name)?.[1]) > 5)) return false;
  const path = join(profile, "state_5.sqlite");
  if (!lstatSync(path).isFile()) return false;
  using db = new Database(path, { readonly: true, strict: true });
  db.exec("PRAGMA busy_timeout=0");
  // Codex 0.174 keeps /rename in name for paginated history. Legacy rollouts use title.
  const hasName = label && db.query("SELECT 1 FROM pragma_table_info('threads') WHERE name = 'name'").get();
  const column = !label ? "id" : hasName ? "COALESCE(NULLIF(name, ''), title)" : "title";
  const matches = db.query<{ id: unknown; cwd: unknown }, [string]>(
    "SELECT id, cwd FROM threads WHERE " + column + " = ? COLLATE BINARY LIMIT 2"
  ).all(label ?? id);
  const row = matches[0];
  return matches.length === 1 && row?.id === id && typeof row.cwd === "string" && isAbsolute(row.cwd) &&
    realpathSync(row.cwd) === realpathSync(cwd);
}

/** Local /rename can expose the first UUID before herdr reports it. */
export function findCodexSession(profile: string, label: string, cwd: string): string | undefined {
  try {
    const id = indexedId(join(profile, "session_index.jsonl"), label);
    return id && matchesThread(profile, id, cwd, label) ? id : undefined;
  } catch {
    // Local Codex profile formats are version-specific. No metadata is copied into diagnostics.
    return undefined;
  }
}

async function descriptorPaths(pid: number, signal: AbortSignal) {
  if (process.platform === "darwin") {
    const { stdout } = await exec("/usr/sbin/lsof", ["-nP", "-a", "-p", String(pid), "-F0n"],
      { signal, timeout: 1_500, maxBuffer: 1024 * 1024 });
    return stdout.split("\0").filter(field => field.startsWith("n")).map(field => field.slice(1));
  }
  if (process.platform === "linux") {
    const directory = "/proc/" + pid + "/fd";
    const files = readdirSync(directory);
    if (files.length > 4096) return [];
    const paths: string[] = [];
    for (const file of files) {
      try { paths.push(readlinkSync(join(directory, file))); }
      catch (error) {
        // Descriptors may close between listing and reading /proc.
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      }
    }
    return paths;
  }
  return [];
}

/** A past rename cannot prove which thread is currently active in a pane. */
export async function liveCodexSession(profile: string, id: string, cwd: string, mode: "initial" | "resume", signal: AbortSignal,
  proc: { pid: number; argv?: string[] | null | undefined; cwd?: string | null | undefined }): Promise<string | undefined> {
  // Shared app servers may hold other sessions' writers. Only inspect a dedicated TUI launched by Ein.
  if (proc.argv?.[1] !== "--no-daemon" || !proc.cwd || !isAbsolute(proc.cwd)) return undefined;
  if (mode === "resume" ? proc.argv[2] !== "resume" || proc.argv[3] !== id : proc.argv[2] === "resume") return undefined;
  try {
    if (realpathSync(proc.cwd) !== realpathSync(cwd)) return undefined;
    const locks = realpathSync(join(profile, "thread-writer-locks")) + "/";
    const opened = (await descriptorPaths(proc.pid, signal)).filter(path => path.startsWith(locks) && path.endsWith(".lock"));
    if (opened.length !== 1 || opened[0] !== locks + id + ".lock") return undefined;
    // The initial pane was already matched against both indexes by findCodexSession.
    return mode === "initial" || matchesThread(profile, id, cwd) ? id : undefined;
  } catch {
    signal.throwIfAborted();
    return undefined;
  }
}
