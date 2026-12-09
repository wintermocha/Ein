import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dir, "../scripts/bundle-links.ts");
const commit = "0123456789abcdef0123456789abcdef01234567";
const released = `https://github.com/wintermocha/Ein/blob/${commit}/`;
let bundle: string;

beforeEach(() => {
  bundle = mkdtempSync(join(tmpdir(), "ein-bundle-links-"));
  mkdirSync(join(bundle, "docs"));
  writeFileSync(join(bundle, "docs", "voice.md"), "# Voice\n");
});
afterEach(() => rmSync(bundle, { recursive: true, force: true }));

function run(mode: "rewrite" | "check") {
  const result = Bun.spawnSync([process.execPath, script, mode, bundle, commit], { stdout: "pipe", stderr: "pipe" });
  return { code: result.exitCode, stderr: result.stderr.toString() };
}

test("rewrite relinks HTML attributes in every quoting style to shipped files or the released source", () => {
  const page = join(bundle, "docs", "page.html");
  writeFileSync(page, [
    `<a href='../src/cli.ts'>cli</a>`,
    `<a HREF = "../test/cli.test.ts">test</a>`,
    `<a href=../src/state.ts>state</a>`,
    `<a href = 'voice.md#voice'>voice</a>`,
  ].join("\n"));
  expect(run("rewrite").code).toBe(0);
  expect(readFileSync(page, "utf8")).toBe([
    `<a href='${released}src/cli.ts'>cli</a>`,
    `<a HREF = "${released}test/cli.test.ts">test</a>`,
    `<a href=${released}src/state.ts>state</a>`,
    `<a href = 'voice.md#voice'>voice</a>`,
  ].join("\n"));
  expect(run("check").code).toBe(0);
});

test("rewrite rejects a link that resolves to the folder above the repository", () => {
  writeFileSync(join(bundle, "docs", "page.html"), `<a href="../..">up</a>`);
  const result = run("rewrite");
  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain("docs/page.html: broken link ../..");
});

test("check accepts HTML anchors declared in every quoting style", () => {
  writeFileSync(join(bundle, "docs", "target.html"), `<h2 id='single'>a</h2><h2 ID = "spaced">b</h2><a name=bare></a>`);
  writeFileSync(join(bundle, "docs", "page.html"),
    `<a href="target.html#single">1</a> <a href="target.html#spaced">2</a> <a href="target.html#bare">3</a>`);
  const result = run("check");
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
});

test.each([
  [`<img src='missing.png'>`, "docs/page.html: missing missing.png"],
  [`<a href = "voice.md#absent">voice</a>`, "docs/page.html: missing anchor voice.md#absent"],
  [`<a href=../src/cli.ts>cli</a>`, "docs/page.html: missing ../src/cli.ts"],
  [`<a href="../..">up</a>`, "docs/page.html: missing ../.."],
])("check rejects a broken HTML link written as %s", (html, problem) => {
  writeFileSync(join(bundle, "docs", "page.html"), html);
  const result = run("check");
  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain(problem);
});
