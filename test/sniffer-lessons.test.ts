import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordLesson } from "../src/memory/sniffer";
import { installLessonRecorder, isolateLessonEnvironment } from "./fixtures/lesson-recorder";

const source = { session: "session-1", message: "message-1", task: "task-1" };
let directory: string;
let restore: () => void;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "ein-record-lesson-"));
  restore = isolateLessonEnvironment(directory);
});
afterEach(() => {
  restore();
  rmSync(directory, { recursive: true, force: true });
});

test("recordLesson redacts credentials in every reason field at the Sniffer boundary", async () => {
  const output = installLessonRecorder(directory);
  await recordLesson("web", {
    kind: "rework", source, reasons: [{
      path: "logs/xoxb-fake/file", command: ["check", "Bearer fixture-command"],
      criterion: "Avoid xapp-fake", feedback: "Remove Bearer fixture-feedback",
    }],
  });
  const [project, payload] = (await Bun.file(output).text()).split("\n");
  expect(project).toBe("web");
  expect(JSON.parse(payload ?? "")).toEqual({ kind: "rework", source, reasons: [{
    path: "logs/[REDACTED]/file", command: ["check", "Bearer [REDACTED]"],
    criterion: "Avoid [REDACTED]", feedback: "Remove Bearer [REDACTED]",
  }] });
});

test.each(["missing", "nonzero exit"] as const)("recordLesson fails open on %s", async (failure) => {
  const output = failure === "nonzero exit" ? installLessonRecorder(directory, 1) : undefined;
  await recordLesson("web", { kind: "correction", source, reasons: [{ feedback: "Use the stable layout" }] });
  if (output) expect(await Bun.file(output).exists()).toBe(true);
});
