import { expect, test } from "bun:test";
import { taskSpec } from "../src/task-spec";

test("require verifiable criteria and confine file checks and memory queries to the assigned project", () => {
  const goal = "Summarize the files";
  for (const path of ["../private.txt", "/tmp/outside", ".git/config", "a/../b", "a\\b"]) {
    expect(taskSpec.safeParse({ goal, checks: [{ path }] }).success).toBe(false);
  }
  expect(taskSpec.safeParse({ goal }).success).toBe(false);
  expect(taskSpec.safeParse({ goal, memoryQuery: "deploy", criteria: ["Name the choice"] }).success).toBe(false);
  expect(taskSpec.safeParse({ goal, checks: [{ path: "docs/결정.md", contains: "배포" }] }).success).toBe(true);
});
