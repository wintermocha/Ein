import { z } from "zod";
import { taskBudgetFields } from "./task-budget";
import { commandCheck, fileCheck } from "./task-checks";

const line = z.string().trim().min(1).max(4000);
const fields = z.strictObject({
  goal: line,
  project: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/u).optional(),
  memoryQuery: line.optional(),
  mode: z.enum(["read", "write"]).optional(),
  checks: z.array(z.union([fileCheck, commandCheck])).max(20).default([]),
  criteria: z.array(line).max(20).default([]),
  scope: z.array(line).min(1).max(20).optional(),
  outOfScope: z.array(line).min(1).max(20).optional(),
  undecided: z.array(line).min(1).max(20).optional(),
  stopWhen: line.optional(),
});
const checksComplete = (s: z.infer<typeof fields>) =>
  s.checks.length + s.criteria.length > 0 && (!s.memoryQuery || s.criteria.length > 0);
// Only the verifier judges scope and undecided items, and it runs only for criteria.
const boundsReviewed = (s: z.infer<typeof fields>) => !(s.scope || s.outOfScope || s.undecided) || s.criteria.length > 0;
const boundsNeedCriteria = { path: ["criteria"], message: "scope, outOfScope and undecided require at least one criterion." };
// One UTF-8 budget for the whole specification keeps every valid assign inside the 256 KiB turn file,
// even when the writer escapes each non-ASCII character as \uXXXX (at most three times its UTF-8 size).
export const TASK_SPEC_MAX_BYTES = 64 * 1024;
export const taskSpecTooLarge = `The task specification exceeds ${TASK_SPEC_MAX_BYTES / 1024} KiB of UTF-8 JSON.`;
const withinBudget = (spec: object) => Buffer.byteLength(JSON.stringify(spec)) <= TASK_SPEC_MAX_BYTES;
export const projectTask = fields.omit({ project: true }).extend({
  mode: z.enum(["read", "write"]).default("read"), checks: z.array(fileCheck).max(20).default([]),
}).refine(checksComplete).refine(boundsReviewed, boundsNeedCriteria).refine(withinBudget, { message: taskSpecTooLarge });
/** Rows already accepted keep the contract they were stored under, so the budget cannot strand them in the queue. */
const acceptedTaskSpec = fields.extend(taskBudgetFields).refine(s => checksComplete(s) && (!s.memoryQuery || s.project !== undefined))
  .refine(boundsReviewed, boundsNeedCriteria);
// Only storage can mark a read as explicit; legacy rows stored the task fields directly.
export const storedTaskRecord = z.union([
  acceptedTaskSpec, z.strictObject({ explicitRead: acceptedTaskSpec.refine(spec => spec.mode === "read") }),
]);
export const storedTaskSpec = storedTaskRecord.transform(row => "explicitRead" in row ? row.explicitRead : row);
export const taskSpec = acceptedTaskSpec.refine(withinBudget, { message: taskSpecTooLarge });
export type TaskSpec = z.infer<typeof taskSpec>;

export const submission = z.strictObject({
  reply: z.string().trim().min(1).max(40_000),
  evidence: z.array(line).max(20),
  commands: z.array(commandCheck).max(20).default([]),
});

export const verdict = z.strictObject({
  decision: z.enum(["pass", "rework", "escalate"]),
  findings: z.array(z.strictObject({ criterion: z.number().int().nonnegative(), met: z.boolean(), evidence: line })).max(20),
  feedback: z.string().trim().max(4000),
});
