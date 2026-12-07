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
});
const checksComplete = (s: z.infer<typeof fields>) =>
  s.checks.length + s.criteria.length > 0 && (!s.memoryQuery || s.criteria.length > 0);
export const projectTask = fields.omit({ project: true }).extend({
  mode: z.enum(["read", "write"]).default("read"), checks: z.array(fileCheck).max(20).default([]),
}).refine(checksComplete);
export const taskSpec = fields.extend(taskBudgetFields).refine(s => checksComplete(s) && (!s.memoryQuery || s.project !== undefined));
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
