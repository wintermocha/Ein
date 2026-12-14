import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { SetupError } from "../config";
import { redactCredentials } from "../redaction";

const line = z.string().trim().min(1).max(4000);
const path = z.string().min(1).max(512).refine(value =>
  !/[\x00-\x1f\\:]/u.test(value) && value.split("/").every(part =>
    part !== "" && part !== "." && part !== ".." && part.toLowerCase() !== ".git"));
const jsonPath = z.string().max(512).regex(/^\$(?:\.[\p{L}_$][\p{L}\p{N}_$-]*|\[(?:0|[1-9][0-9]*)\])*$/u);
const fileFields = z.strictObject({
  path, contains: line.optional(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/iu).transform(value => value.toLowerCase()).optional(),
  jsonPath: jsonPath.optional(), equals: z.json().optional(),
});
export const fileCheck = fileFields.refine(check => (check.jsonPath === undefined) === (check.equals === undefined), {
  message: "jsonPath and equals must be supplied together",
});
export type FileCheck = z.infer<typeof fileCheck>;

const argument = z.string().max(4000).refine(arg => !arg.includes("\0") && redactCredentials(arg) === arg);
const argv = z.array(argument).min(1).max(64).refine(args =>
  !!args[0]?.trim() && Buffer.byteLength(JSON.stringify(args)) <= 8192);
export const commandCheck = z.strictObject({
  command: argv, reason: line.optional(),
  stdoutMatches: z.string().min(1).max(512).refine(value => !/[\r\n\0]/u.test(value) && redactCredentials(value) === value).optional(),
});
export type CommandCheck = z.infer<typeof commandCheck>;

/** A required check must never drive Ein or Sniffer, whatever path the executable is given by. */
export const invokesEinCli = (check: CommandCheck) => ["ein", "sniffer"].includes(basename(check.command[0] ?? ""));

const fileEvidence = fileFields.extend({ matched: z.boolean(), hash: z.string() });
export const commandEvidence = z.strictObject({
  command: argv, stdoutMatches: z.string().optional(), matched: z.boolean(), exitCode: z.number().int().nullable(),
  stdout: z.string(), stderr: z.string(), failure: z.string().optional(),
});
export const checkEvidence = z.union([fileEvidence, commandEvidence]);
export type CheckEvidence = z.infer<typeof checkEvidence>;
export type CommandEvidence = z.infer<typeof commandEvidence>;

function jsonMatches(bytes: Buffer, path: string, expected: FileCheck["equals"]): boolean {
  let value: unknown;
  try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError) return false;
    throw error;
  }
  for (const match of path.matchAll(/\.([\p{L}_$][\p{L}\p{N}_$-]*)|\[([0-9]+)\]/gu)) {
    const key = match[1] ?? match[2];
    if (!key || value === null || typeof value !== "object" || Array.isArray(value) !== (match[2] !== undefined) ||
        !Object.hasOwn(value, key)) return false;
    value = Reflect.get(value, key);
  }
  return isDeepStrictEqual(value, expected);
}

const fileLimit = 2 * 1024 * 1024;
export async function inspectChecks(cwd: string, checks: readonly FileCheck[]): Promise<z.infer<typeof fileEvidence>[]> {
  const root = await realpath(cwd);
  const evidence = [];
  for (const check of checks) {
    const file = join(root, check.path);
    let matched = false, hash = "";
    try {
      if (await realpath(file) !== file) throw new SetupError("심볼릭 링크는 자동 검사할 수 없습니다.");
      const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size > fileLimit) throw new SetupError("자동 검사는 2 MiB 이하의 일반 파일을 지원합니다.");
        const chunks: Buffer[] = [];
        for await (const bytes of handle.createReadStream({ start: 0, end: fileLimit, autoClose: false })) chunks.push(bytes);
        const bytes = Buffer.concat(chunks);
        if (bytes.length > fileLimit) throw new SetupError("자동 검사는 2 MiB 이하의 일반 파일을 지원합니다.");
        hash = createHash("sha256").update(bytes).digest("hex");
        matched = (check.sha256 === undefined || hash === check.sha256) &&
          (check.contains === undefined || bytes.includes(Buffer.from(check.contains))) &&
          (check.jsonPath === undefined || jsonMatches(bytes, check.jsonPath, check.equals));
      } finally { await handle.close(); }
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    evidence.push({ ...check, matched, hash });
  }
  return evidence;
}

export { runCommandCheck } from "./task-command-check";
