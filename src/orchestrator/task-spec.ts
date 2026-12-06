import { z } from "zod";
import { taskBudgetFields } from "./task-budget";

const line = z.string().trim().min(1).max(4000);
const path = z.string().min(1).max(512).refine(value =>
  !/[\x00-\x1f\\:]/u.test(value) && value.split("/").every(part =>
    part !== "" && part !== "." && part !== ".." && part.toLowerCase() !== ".git"));
const check = z.strictObject({ path, contains: line.optional() });
const fields = z.strictObject({
  goal: line,
  project: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/u).optional(),
  memoryQuery: line.optional(),
  mode: z.enum(["read", "write"]).default("read"),
  checks: z.array(check).max(20).default([]),
  criteria: z.array(line).max(20).default([]),
});
const checksComplete = (s: z.infer<typeof fields>) =>
  s.checks.length + s.criteria.length > 0 && (!s.memoryQuery || s.criteria.length > 0);
export const projectTask = fields.omit({ project: true }).refine(checksComplete);
export const taskSpec = fields.extend(taskBudgetFields).refine(s => checksComplete(s) && (!s.memoryQuery || s.project !== undefined));
export type TaskSpec = z.infer<typeof taskSpec>;

export const submission = z.strictObject({
  reply: z.string().trim().min(1).max(40_000),
  evidence: z.array(line).max(20),
});

export const verdict = z.strictObject({
  decision: z.enum(["pass", "rework", "escalate"]),
  findings: z.array(z.strictObject({ criterion: z.number().int().nonnegative(), met: z.boolean(), evidence: line })).max(20),
  feedback: z.string().trim().max(4000),
});
