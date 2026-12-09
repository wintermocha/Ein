import { expect, test } from "bun:test";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { taskSpec, taskSpecTooLarge } from "../src/orchestrator/task-spec";
import { inspectChecks } from "../src/orchestrator/task-checks";

test("attached delegation enforces the same UTF-8 budget as the turn file contract", () => {
  const longest = "가".repeat(4000);
  expect(taskSpec.safeParse({ project: "web", goal: longest, criteria: Array(4).fill(longest) }).success).toBe(true);
  expect(taskSpec.safeParse({ project: "web", goal: longest, criteria: Array(5).fill(longest) }).error?.issues
    .map(issue => issue.message)).toEqual([taskSpecTooLarge]);
});

test("require verifiable criteria and confine file checks and memory queries to the assigned project", () => {
  const goal = "Summarize the files";
  for (const path of ["../private.txt", "/tmp/outside", ".git/config", "a/../b", "a\\b"]) {
    expect(taskSpec.safeParse({ goal, checks: [{ path }] }).success).toBe(false);
  }
  expect(taskSpec.safeParse({ goal }).success).toBe(false);
  expect(taskSpec.safeParse({ goal, memoryQuery: "deploy", criteria: ["Name the choice"] }).success).toBe(false);
  expect(taskSpec.safeParse({ goal, checks: [{ path: "docs/결정.md", contains: "배포" }] }).success).toBe(true);
});

test("a workspace alias supports regular artifacts but a linked artifact cannot supply evidence", async () => {
  const root = await mkdtemp(join(tmpdir(), "ein-check-"));
  try {
    await writeFile(join(root, "valid"), "verified");
    await symlink(root, join(root, "alias"));
    await symlink(join(root, "valid"), join(root, "linked"));
    const checks = await inspectChecks(join(root, "alias"), [{ path: "valid", contains: "verified" }]);
    expect(checks[0]?.matched).toBe(true);
    await expect(inspectChecks(root, [{ path: "linked" }])).rejects.toThrow("심볼릭 링크");
  } finally { await rm(root, { recursive: true, force: true }); }
});
