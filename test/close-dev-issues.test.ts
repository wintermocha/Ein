import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

const Workflow = z.object({
  jobs: z.object({
    "close-linked-issues": z.object({ steps: z.array(z.object({ name: z.string(), run: z.string() })) }),
  }),
});
const workflow = Workflow.parse(Bun.YAML.parse(readFileSync(join(import.meta.dir, "../.github/workflows/close-dev-issues.yml"), "utf8")));
const step = workflow.jobs["close-linked-issues"].steps.find((candidate) => candidate.name === "Close issues linked to merged PR");
if (step === undefined) throw new Error("close-dev-issues.yml has no issue-closing step");
const script = step.run;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ein-close-dev-issues-"));
  writeFileSync(join(dir, "gh"), `#!/bin/sh
case "$1 $2" in
  "api graphql") cat "$FAKE_PR" ;;
  "issue close") echo "$3" >> "$FAKE_CLOSED" ;;
  *) echo '{"state":"open"}' ;;
esac
`, { mode: 0o755 });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function closedIssues(body: string): number[] {
  const pr = { body, closingIssuesReferences: { nodes: [] } };
  writeFileSync(join(dir, "pr.json"), JSON.stringify({ data: { repository: { pullRequest: pr } } }));
  const result = Bun.spawnSync(["bash", "-c", script], {
    env: {
      ...process.env, PATH: `${dir}:${process.env.PATH}`, GH_TOKEN: "test", GH_REPO: "wintermocha/Ein", PR_NUMBER: "7",
      FAKE_PR: join(dir, "pr.json"), FAKE_CLOSED: join(dir, "closed"),
    },
    stdin: "ignore",
  });
  expect({ code: result.exitCode, stderr: result.stderr.toString() }).toMatchObject({ code: 0 });
  const closed = join(dir, "closed");
  return existsSync(closed) ? readFileSync(closed, "utf8").split("\n").filter(Boolean).map(Number) : [];
}

test.each([
  ["standalone declaration", "Closes #12", [12]],
  ["declaration list item", "## 관련 이슈\n- Fixes #13", [13]],
  ["declaration followed by prose", "Closes #96. 관련 이슈 #50.", [96]],
  ["chained declarations", "Closes #20, resolves #21", [20, 21]],
  ["repository-qualified declarations", "Closes wintermocha/Ein#22\nFixes https://github.com/wintermocha/Ein/issues/23", [22, 23]],
  ["quoted declaration", "> Closes #14", []],
  ["keyword inside a sentence", "이전 PR 본문의 closes #15 문구를 설명합니다.", []],
  ["indented code block", "예시:\n\n    Closes #25", []],
  ["fenced example", "```\nCloses #16\n```", []],
  ["inline code example", "예: `Closes #17`", []],
  ["HTML comment", "<!-- Closes #18 -->", []],
  ["reference only", "Refs #19", []],
  ["another repository", "Closes other/repo#24", []],
  ["inline code before a keyword", "`prefix` Closes #17", []],
  ["comment before a keyword", "<!-- note --> Closes #18", []],
  ["unclosed fence", "```\nCloses #16", []],
  ["longer outer fence", "````md\n```\nCloses #16\n```\n````", []],
  ["comment opener inside a fence", "```\n<!--\n```\n-->\n```\nCloses #34\n```", []],
  ["fence opened in a list item", "- ```\n  Closes #16\n  ```", []],
  ["declaration after a multi-line comment", "<!--\nCloses #18\n-->\nCloses #12", [12]],
  ["code span across lines", "예: `첫 줄\nCloses #31\n끝 줄`", []],
  ["ordered item inside a code span", "예: `첫 줄\n2. Closes #31\n끝 줄`", []],
  ["backtick before a blank line", "열린 ` 백틱\n\nCloses #12 `x`", [12]],
  ["backtick in an earlier list item", "- 열린 ` 백틱\n- Closes #12 `x`", [12]],
  ["backtick in a heading", "# 열린 ` 백틱\nCloses #12 `x`", [12]],
  ["quote continued past a backtick", "> 열린 `x\n> 둘째 줄\nCloses #31 `", []],
  ["ordered item after a quote", "> 열린 ` 백틱\n2. Closes #12 `x`", [12]],
  ["ordered item indented under an item", "- 열린 `x\n  2. Closes #31 `", []],
  ["next ordered item after a backtick", "1. 열린 ` 백틱\n2. Closes #12 `x`", [12]],
  ["quote continued without a marker", "> 인용 문단\nCloses #32", []],
  ["quote in a list item continued without a marker", "- > 인용 문단\nCloses #32", []],
  ["declaration after a quote and a blank line", "> 인용 문단\n\nCloses #12", [12]],
])("dev merge closes only standalone declarations: %s", (_case, body, expected) => {
  expect(closedIssues(body)).toEqual(expected);
});
