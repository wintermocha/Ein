import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { projectTask, taskSpecTooLarge } from "../src/orchestrator/task-spec";
import type { TurnRequest } from "../src/orchestrator/turn-contract";
import { readTurnResult, removeFinishedTurns, turnFiles, TurnLimitError } from "../src/orchestrator/turn-files";

const request: TurnRequest = {
  jobId: 7, attempt: 1, session: { id: "session", runner: "omo", cwd: "/repo/web" }, role: "main", memoryScope: null,
  input: "", projects: ["web"], canAssign: true, canEscalate: false, verification: "delegate",
};
// Each emoji is 2 UTF-16 units and 4 UTF-8 bytes, and 12 bytes once escaped as a \u surrogate pair.
const longest = "😀".repeat(2000);
const escapeNonAscii = (value: unknown) =>
  JSON.stringify(value).replace(/[\u0080-\uffff]/gu, char => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"));
let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ein-turn-files-"));
  file = join(dir, "result.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const assign = (criteria: number) => ({ jobId: 7, attempt: 1,
  result: { kind: "assign", project: "web", task: { goal: longest, criteria: Array(criteria).fill(longest) } } });

test("an assign at the shared byte budget is read even when every multi-byte character is \\u-escaped", () => {
  const largest = assign(7);
  expect(projectTask.safeParse(largest.result.task).success).toBe(true);
  writeFileSync(file, escapeNonAscii(largest));
  expect(readTurnResult(file, request)).toMatchObject({ kind: "assign", project: "web", task: { criteria: Array(7).fill(longest) } });
});

test("an assign over the shared byte budget is held with the limit named", () => {
  const oversized = assign(8);
  expect(projectTask.safeParse(oversized.result.task).error?.issues.map(issue => issue.message)).toEqual([taskSpecTooLarge]);
  writeFileSync(file, escapeNonAscii(oversized));
  expect(() => readTurnResult(file, request)).toThrow(new TurnLimitError(taskSpecTooLarge));
});

function listFiles(root: string): string[] {
  return readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter(entry => statSync(join(root, entry)).isFile()).sort();
}

/** A reserved, acknowledged and answered attempt with every optional side file. */
function finishedTurn(root: string, jobId: number, sessionId: string) {
  const files = turnFiles(root, { ...request, jobId, session: { ...request.session, id: sessionId } });
  const { claim } = files.reserve(60_000);
  files.acknowledge(claim.nonce);
  files.blockedNotice("blocked", 60_000);
  const result = join(files.resultDir, `${claim.nonce}.json`);
  for (const path of [result, result + ".input", result + ".thread.json"]) writeFileSync(path, "{}", { mode: 0o600 });
  return { result, files: listFiles(root) };
}

test("removing finished turns deletes their claim, receipt, result, input and transcript but keeps other attempts", () => {
  const root = join(dir, "turns");
  const live = finishedTurn(root, 8, "session");
  finishedTurn(root, 7, "session");
  finishedTurn(root, 9, "other session");
  const unreadable = join(root, "claims", `${"0".repeat(64)}-7-2.json`);
  writeFileSync(unreadable, "not json", { mode: 0o600 });

  removeFinishedTurns(root, jobId => jobId !== 8);

  expect(listFiles(root)).toEqual([...live.files, relative(root, unreadable)].sort());
});

test("removing finished turns never deletes through a result directory replaced by a symlink", () => {
  const root = join(dir, "turns");
  const { result } = finishedTurn(root, 7, "session");
  const outside = join(dir, "outside");
  renameSync(dirname(result), outside);
  symlinkSync(outside, dirname(result));

  expect(() => removeFinishedTurns(root, () => true)).toThrow();
  expect(readdirSync(outside).length).toBe(3);
  expect(listFiles(join(root, "claims")).length).toBe(3);
});

test("a result file over the read limit is rejected before parsing with the limit named", () => {
  writeFileSync(file, JSON.stringify({ jobId: 7, attempt: 1, result: { kind: "reply", text: "done" } }) + " ".repeat(256 * 1024));
  expect(() => readTurnResult(file, request)).toThrow(new TurnLimitError("The turn result file exceeds 256 KiB."));
});
