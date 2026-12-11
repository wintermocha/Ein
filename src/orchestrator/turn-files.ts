import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readdirSync, readSync, renameSync, rmSync, unlinkSync,
  utimesSync, writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { SetupError } from "../config";
import { ensurePrivateDirectory } from "../private-directory";
import type { SessionHealth } from "../herdr/runners";
import { taskSpecTooLarge } from "./task-spec";
import { turnResultSchema, unavailableDecision, type TurnRequest, type TurnResult } from "./turn-contract";

export class TurnError extends Error {
  override readonly name = "TurnError";
}

export class SessionLostError extends TurnError {
  constructor() { super("The reserved session disappeared before publishing its result. Check the original work before retrying."); }
}

/** A result over a published size limit. Its message is fixed text that names the limit. */
export class TurnLimitError extends TurnError {}

export const TURN_RESULT_MAX_BYTES = 256 * 1024;
const positiveId = z.number().int().positive();
const resultEnvelope = z.strictObject({ jobId: positiveId, attempt: positiveId, result: turnResultSchema });
const claimSchema = z.strictObject({
  nonce: z.uuid(), deadline: positiveId, requestHash: z.string().regex(/^[0-9a-f]{64}$/),
  threadThrough: z.string().regex(/^\d+\.\d{1,6}$/).optional(),
});
type Claim = z.infer<typeof claimSchema>;

function hasCode(error: unknown, code: string) {
  return error instanceof Error && "code" in error && error.code === code;
}

/** Never follow a link, block on a pipe or allocate based on an untrusted file size. */
function readJson(path: string, limit: number, tooLarge?: string): unknown {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return undefined;
    throw new TurnError("Cannot open a private turn file.");
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > limit) {
      throw stat.isFile() && stat.size > limit && tooLarge ? new TurnLimitError(tooLarge) : new TurnError("Invalid turn file type or size.");
    }
    const bytes = Buffer.alloc(stat.size + 1);
    const size = readSync(fd, bytes, 0, bytes.length, 0);
    if (size !== stat.size) throw new TurnError("Turn file changed while reading.");
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)));
  } catch (error) {
    if (error instanceof TurnError) throw error;
    throw new TurnError("Cannot read a complete turn file.");
  } finally {
    closeSync(fd);
  }
}

function syncDirectory(path: string): void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function turnFiles(root: string, request: TurnRequest) {
  if (!positiveId.safeParse(request.jobId).success || !positiveId.safeParse(request.attempt).success) {
    throw new TurnError("Invalid turn identifier.");
  }
  const base = ensurePrivateDirectory(resolve(root));
  const claims = ensurePrivateDirectory(join(base, "claims"));
  const results = ensurePrivateDirectory(join(base, "results"));
  const key = createHash("sha256").update(request.session.id).digest("hex");
  const resultDir = ensurePrivateDirectory(join(results, key));
  const initial = lstatSync(resultDir, { bigint: true });
  const verifyDirectory = () => {
    const current = lstatSync(resultDir, { bigint: true });
    if (!current.isDirectory() || current.dev !== initial.dev || current.ino !== initial.ino ||
      current.uid !== initial.uid || (current.mode & 0o077n) !== 0n) {
      throw new TurnError("The session result directory changed.");
    }
  };
  const path = join(claims, `${key}-${request.jobId}-${request.attempt}.json`);
  function hashInput(input: string): string {
    return createHash("sha256").update(JSON.stringify([
      request.session.id, request.jobId, request.attempt, request.role, input,
      request.canAssign, request.canEscalate, initial.dev.toString(), initial.ino.toString(),
      ...(request.verification ? [request.verification, request.projects] : []),
    ])).digest("hex");
  }
  const requestHash = hashInput(request.input);
  function existing(): Claim | undefined {
    const json = readJson(path, 1024);
    if (json === undefined) return;
    const parsed = claimSchema.safeParse(json);
    if (!parsed.success) throw new TurnError("Invalid turn reservation.");
    const claim = parsed.data;
    if (claim.requestHash !== requestHash &&
        (claim.threadThrough !== undefined || !request.legacyInput || claim.requestHash !== hashInput(request.legacyInput()))) {
      throw new TurnError("Invalid turn reservation.");
    }
    return claim;
  }
  function reserve(timeoutMs: number, threadThrough?: string) {
    const claim: Claim = { nonce: randomUUID(), deadline: Date.now() + timeoutMs, requestHash, threadThrough };
    let fd: number;
    try {
      fd = openSync(path, "wx", 0o600);
    } catch (error) {
      if (!hasCode(error, "EEXIST")) throw error;
      const previous = existing();
      if (!previous) throw new TurnError("Turn reservation disappeared.");
      return { claimed: false, claim: previous };
    }
    try {
      writeFileSync(fd, JSON.stringify(claim));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    for (const directory of [claims, results, base, dirname(base)]) syncDirectory(directory);
    return { claimed: true, claim };
  }
  // Keep the first blocked observation and the notification receipt across service restarts.
  // The marker's mtime records the first observation on the caller's clock.
  function blockedNotice(status: Exclude<SessionHealth, "gone">, thresholdMs: number, now: number): boolean {
    const pending = path + ".blocked";
    const notified = path + ".notified";
    if (status !== "blocked") {
      rmSync(pending, { force: true });
      if (status === "present") rmSync(notified, { force: true });
      return false;
    }
    if (lstatSync(notified, { throwIfNoEntry: false })) return false;
    const first = lstatSync(pending, { throwIfNoEntry: false });
    if (!first) {
      try {
        writeFileSync(pending, "", { flag: "wx", mode: 0o600 });
        utimesSync(pending, now / 1000, now / 1000);
      } catch (error) { if (!hasCode(error, "EEXIST")) throw error; }
      return false;
    }
    if (now - first.mtimeMs < thresholdMs) return false;
    try { renameSync(pending, notified); }
    catch (error) {
      if (hasCode(error, "ENOENT")) return false;
      throw error;
    }
    return true;
  }
  // A crash anywhere between reservation and receipt is indistinguishable from a partial write.
  const receipt = (nonce: string) => `${path}.${nonce}.ack`;
  const acknowledged = (nonce: string) => lstatSync(receipt(nonce), { throwIfNoEntry: false })?.isFile() === true;
  function acknowledge(nonce: string) {
    writeFileSync(receipt(nonce), "", { flag: "wx", mode: 0o600, flush: true });
    syncDirectory(claims);
  }
  return { resultDir, existing, reserve, verifyDirectory, blockedNotice, acknowledged, acknowledge };
}

const claimName = /^([0-9a-f]{64})-([1-9]\d*)-([1-9]\d*)\.json$/u;

function unlinkIfPresent(path: string): void {
  // unlink never follows a final symlink; a directory in its place fails instead of being removed.
  try { unlinkSync(path); }
  catch (error) { if (!hasCode(error, "ENOENT")) throw error; }
}

/**
 * `running`: the attempt may still run or resume. `finished`: it can never run again, but its worker may
 * still write late files. `pruned`: retention removed the job, so nothing can refer to the attempt anymore.
 */
export type TurnLifetime = "running" | "finished" | "pruned";

/**
 * Delete the receipt, result, input and transcript of every attempt that can no longer run. Its claim stays
 * as a tombstone until the job is pruned: restart recovery still sees the reservation and never prompts the
 * attempt again, and every later sweep removes a result its worker publishes late.
 * Returns how many attempts were skipped because their claim or result directory could not be trusted.
 */
export function removeFinishedTurns(root: string, lifetime: (jobId: number, attempt: number) => TurnLifetime): number {
  const base = ensurePrivateDirectory(resolve(root));
  const claims = ensurePrivateDirectory(join(base, "claims"));
  const results = ensurePrivateDirectory(join(base, "results"));
  let skipped = 0;
  for (const name of readdirSync(claims)) {
    const match = claimName.exec(name);
    const state = match ? lifetime(Number(match[2]), Number(match[3])) : "running";
    if (!match || state === "running") continue;
    const path = join(claims, name);
    let json: unknown;
    try { json = readJson(path, 1024); }
    catch (error) {
      // lint-ratchet: fail-open -- an unreadable reservation is kept for the operator and reported by the caller
      if (!(error instanceof TurnError)) throw error;
    }
    const parsed = claimSchema.safeParse(json);
    if (!parsed.success) {
      skipped++;
      continue;
    }
    const { nonce } = parsed.data;
    try {
      const resultDir = join(results, match[1]!);
      if (lstatSync(resultDir, { throwIfNoEntry: false })) {
        ensurePrivateDirectory(resultDir);
        const resultFile = join(resultDir, `${nonce}.json`);
        for (const file of [resultFile, resultFile + ".input", resultFile + ".thread.json"]) unlinkIfPresent(file);
      }
      for (const file of [`${path}.${nonce}.ack`, path + ".blocked", path + ".notified"]) unlinkIfPresent(file);
      if (state === "pruned") unlinkIfPresent(path);
    } catch (error) {
      // lint-ratchet: fail-open -- a replaced directory or an undeletable file keeps this attempt's claim; the rest are still cleaned
      if (!(error instanceof SetupError || (error instanceof Error && typeof (error as { code?: unknown }).code === "string"))) throw error;
      skipped++;
    }
  }
  return skipped;
}

export function readTurnResult(path: string, request: TurnRequest): TurnResult | undefined {
  const raw = readJson(path, TURN_RESULT_MAX_BYTES, `The turn result file exceeds ${TURN_RESULT_MAX_BYTES / 1024} KiB.`);
  if (raw === undefined) return;
  const parsed = resultEnvelope.safeParse(raw);
  if (!parsed.success && parsed.error.issues.some(issue => issue.message === taskSpecTooLarge)) throw new TurnLimitError(taskSpecTooLarge);
  if (!parsed.success || parsed.data.jobId !== request.jobId || parsed.data.attempt !== request.attempt) {
    throw new TurnError("Unexpected turn result or attempt.");
  }
  const { result } = parsed.data;
  const reason = unavailableDecision(request, result);
  if (reason) throw new TurnError(reason);
  return result;
}
