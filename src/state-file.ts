import { Database } from "bun:sqlite";
import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export class StateError extends Error {
  override readonly name = "StateError";
}

export function hasPrivateStateFile(path: string): boolean {
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file) return false;
  if (!file.isFile() || (file.mode & 0o077) !== 0) {
    throw new StateError("State must be a private regular file (chmod 600).");
  }
  return true;
}

export function prepareStateFile(path: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(path, "", { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST" && hasPrivateStateFile(path))) throw error;
  }
}

// Keep receiver ownership across commits while the state database admits WAL readers.
// SQLite releases this separate file's lock even if the receiver is killed.
export function lockReceiver(path: string): Database {
  const lockPath = path + ".receiver-lock";
  prepareStateFile(lockPath);
  const lock = new Database(lockPath);
  try {
    lock.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE");
    return lock;
  } catch (error) {
    lock.close();
    throw error;
  }
}

export function checkReceiverIdentity(db: Database, team: string, botUser: string): void {
  const match = db.query("SELECT 1 FROM receiver WHERE id = 1 AND team = ? AND botUser = ?").get(team, botUser);
  if (!match) throw new StateError("This state file belongs to another Slack workspace or bot.");
}
