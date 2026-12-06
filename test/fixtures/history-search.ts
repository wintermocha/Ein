import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const cli = process.argv[2] ?? "";
assert.ok(cli, "Pass the installed ein executable");
const root = realpathSync(mkdtempSync(join(tmpdir(), "ein-history-search-")));
const project = join(root, "project");
const workspace = join(project, "src");
const nested = join(project, "vendor");
const other = join(root, "project-copy");
const einHome = join(root, "ein");
const codex = join(root, "profile-a");
const claude = join(root, "profile-b");
const config = join(root, "config.json");
const query = "조립";
const codexPrompt = "조립 도면은 어디에 있어?";
const claudePrompt = "조립 순서를 다시 알려 줄래?";
const env = { HOME: root, PATH: root, EIN_CONFIG: config, EIN_HOME: einHome, CODEX_HOME: codex, CLAUDE_CONFIG_DIR: claude };

function put(file: string, contents: string) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, contents);
}
function transcript(file: string, ...rows: unknown[]) {
  put(file, rows.map(row => JSON.stringify(row)).join("\n"));
}
function search(cwd: string, needle = query) {
  const result = Bun.spawnSync([cli, "history", "search", "--query", needle], { cwd, env, timeout: 10_000 });
  assert.equal(result.exitCode, 0, result.stderr.toString());
  return result.stdout.toString();
}
function snapshot() {
  const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile());
  return Object.fromEntries(files.map(entry => {
    const path = join(entry.parentPath, entry.name);
    return [path, readFileSync(path, "utf8")];
  }));
}

try {
  for (const dir of [workspace, nested, join(other, "sub"), join(einHome, "bin")]) mkdirSync(dir, { recursive: true });
  symlinkSync(join(other, "sub"), join(project, "link"));
  symlinkSync(join(dirname(cli), "sniffer"), join(einHome, "bin/sniffer"));
  put(config, JSON.stringify({
    team: "TTEST", appId: "AEIN", botUser: "UBOT", ownerUser: "UOWNER", watchChannels: [],
    projects: { ein: { path: project }, vendor: { path: nested }, other: { path: other } },
  }));
  put(join(einHome, "memory/store/projects/ein/saved.md"), "조립 장기 기억 내용");
  const userEvent = (message: string) => ({ type: "event_msg", payload: { type: "user_message", message } });
  const session = (cwd: string, id: string) => ({ type: "session_meta", payload: { cwd, id } });
  const claudeTurn = (cwd: string, content: unknown) => ({ type: "user", cwd, message: { role: "user", content } });
  transcript(join(codex, "sessions/2026/12/01/rollout-local.jsonl"),
    session(project, "main"), userEvent(codexPrompt), userEvent("무관한 요청"), userEvent("조립 기밀 요청\napi_key=example-fixture"),
    { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "조립 자동 답변" }] } },
    { type: "turn_context", payload: { cwd: other } }, userEvent("조립 다른 대화 경로"));
  transcript(join(codex, "archived_sessions/unbound.jsonl"), userEvent("조립 프로젝트 미상"));
  transcript(join(codex, "sessions/nested.jsonl"), session(nested, "vendor"), userEvent("조립 하위 프로젝트"));
  transcript(join(codex, "sessions/linked.jsonl"), session(project + "/link/..", "linked"), userEvent("조립 링크 외부 경로"));
  transcript(join(codex, "history.jsonl"), { session_id: "main", text: codexPrompt },
    { session_id: "vendor", text: "조립 하위 색인" }, { session_id: "unresolved", text: "조립 미상 색인" });
  transcript(join(claude, "projects/local/session-local.jsonl"),
    claudeTurn(workspace, [{ type: "text", text: claudePrompt }]),
    claudeTurn(workspace, [{ type: "tool_result", content: "조립 도구 결과" }]),
    claudeTurn(workspace, [{ type: "text", text: "조립 민감 질문" }, { type: "text", text: "password=fixture" }]));
  transcript(join(claude, "projects/other/session-other.jsonl"), claudeTurn(other, "조립 다른 프로젝트"));
  const before = snapshot();
  for (let attempt = 0; attempt < 2; attempt++) {
    const output = search(workspace);
    for (const expected of [codexPrompt, claudePrompt, "rollout-local.jsonl#2", "session-local.jsonl#1"])
      assert.ok(output.includes(expected), expected);
    assert.match(output, /codex/i);
    assert.match(output, /claude/i);
    for (const excluded of ["프로젝트 미상", "하위 프로젝트", "다른 프로젝트", "다른 대화 경로", "하위 색인", "미상 색인",
      "링크 외부 경로", "자동 답변", "도구 결과", "장기 기억 내용", "기밀 요청", "민감 질문", "example-fixture", "password=fixture", "무관한 요청"])
      assert.ok(!output.includes(excluded), excluded);
  }
  const nestedResult = search(nested);
  assert.ok(nestedResult.includes("조립 하위 프로젝트"));
  assert.ok(!nestedResult.includes(codexPrompt));
  const otherResult = search(other);
  assert.ok(otherResult.includes("조립 다른 대화 경로"));
  assert.ok(otherResult.includes("조립 다른 프로젝트"));
  assert.ok(!otherResult.includes(codexPrompt));
  assert.ok(!otherResult.includes(claudePrompt));
  assert.deepEqual(snapshot(), before);
  console.log("Verified project-scoped, read-only Codex and Claude history search.");
} finally {
  rmSync(root, { recursive: true, force: true });
}
