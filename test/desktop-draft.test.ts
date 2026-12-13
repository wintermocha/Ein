import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync,
  symlinkSync, unlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ReceiverState } from "../src/state";

const cli = join(import.meta.dir, "../src/cli.ts");
const privateText = "--worktree\n비공개 입력 $()";
const revision = "a".repeat(40);
const memory = { id: "retry", description: "요약", body: privateText, revision: "new" };
let home: string;
let folder: string;
let bin: string;
let saved: string;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "ein-desktop-draft-")));
  folder = join(home, "project");
  bin = join(home, "ein", "bin");
  saved = join(home, "saved");
  mkdirSync(folder);
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "sniffer"), `#!${process.execPath}
const [action, sub, ...args] = process.argv.slice(2);
const { HOME, PROJECT, DIRECTORY, FAIL } = process.env;
if (action === "delegate") {
  console.log(JSON.stringify({ projectId: PROJECT ?? "example", workingDirectory: DIRECTORY ?? process.cwd() }));
} else if (action === "memory" && sub === "read") {
  process.stdout.write(await Bun.file(HOME + "/current").text());
} else if (action === "memory" && sub === "save") {
  const input = await Bun.stdin.text();
  if (FAIL) { console.error(input); process.exit(2); }
  await Bun.write(HOME + "/saved", JSON.stringify({ input, args }));
  console.log("{}");
} else process.exit(1);
`, { mode: 0o700 });
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

function run(args: string[], cwd = folder, env: NodeJS.ProcessEnv = {}) {
  const child = Bun.spawnSync([process.execPath, "--no-env-file", cli, ...args], {
    cwd, timeout: 5_000, killSignal: "SIGKILL",
    env: { PATH: bin, HOME: home, EIN_HOME: join(home, "ein"), EIN_CONFIG: join(home, "config.json"),
      EIN_SNIFFER_EXPECT_PROJECT: "example", EIN_TASK_TIMEOUT_MS: "540000", ...env },
  });
  return { code: child.exitCode, out: child.stdout.toString(), err: child.stderr.toString() };
}

function prepare(value?: unknown) {
  const result = run(["desktop", "draft", "prepare"]);
  expect(result.code).toBe(0);
  const draft: { id: string; path: string } = JSON.parse(result.out);
  if (value !== undefined) writeFileSync(draft.path, JSON.stringify(value));
  return draft;
}

function save(id: string, cwd = folder, env?: NodeJS.ProcessEnv) {
  return run(["desktop", "draft", "save", id], cwd, env);
}

function rejected(result: ReturnType<typeof run>) {
  expect(result.code).toBe(1);
  expect(result.out).toBe("");
  expect(result.err).toContain("요청을 완료하지 못했습니다");
  expect(result.err).not.toContain("비공개 입력");
}

test("초안은 비공개 빈 파일로 준비하고, 기억 원문은 한 번만 stdin으로 보낸다", () => {
  const draft = prepare();
  expect(statSync(dirname(draft.path)).mode & 0o777).toBe(0o700);
  expect(statSync(draft.path).mode & 0o777).toBe(0o600);
  expect(readFileSync(draft.path, "utf8")).toBe("");
  writeFileSync(draft.path, JSON.stringify(memory));
  expect(save(draft.id)).toEqual({ code: 0, out: "", err: "" });
  expect(existsSync(draft.path)).toBe(false);
  const capture = JSON.parse(readFileSync(saved, "utf8"));
  expect(capture.args).toEqual(["--input", "-", "--if-revision", "new", "--request-id", draft.id]);
  expect(capture.input).toContain(privateText);
  expect(JSON.parse(capture.input.split("\n")[1])).toEqual({
    schema_version: 1, scope_id: "project:example", id: memory.id, description: memory.description,
  });
  rejected(save(draft.id));
});

test("기억 수정은 원본 버전과 소유권을 확인하고 기존 메타데이터를 보존한다", () => {
  const source = { ...memory, scope_id: "project:example", revision, tags: ["tag"], path: "hidden", content_hash: "digest" };
  for (const override of [{ revision: "b".repeat(40) }, { by: "human" }, { scope_id: "global" }]) {
    writeFileSync(join(home, "current"), JSON.stringify({ ...source, ...override }));
    rejected(save(prepare({ ...memory, revision }).id));
    expect(existsSync(saved)).toBe(false);
  }
  writeFileSync(join(home, "current"), JSON.stringify(source));
  expect(save(prepare({ ...memory, revision, description: "변경" }).id).code).toBe(0);
  const capture = JSON.parse(readFileSync(saved, "utf8"));
  expect(JSON.parse(capture.input.split("\n")[1])).toEqual({
    id: "retry", scope_id: "project:example", tags: ["tag"], description: "변경",
  });
  rejected(save(prepare(memory).id, folder, { FAIL: "1", EIN_DEBUG: "1" }));
});

test("프로젝트와 실행 폴더를 다시 검증하며 사라진 폴더의 초안은 홈에서 취소할 수 있다", () => {
  rejected(run(["desktop", "draft", "prepare"], folder, { PROJECT: "other" }));
  const draft = prepare(memory);
  rejected(save(draft.id, home));
  rejected(save(draft.id, folder, { EIN_SNIFFER_EXPECT_PROJECT: "other" }));
  rejected(save(draft.id, folder, { PROJECT: "other" }));
  expect(existsSync(draft.path)).toBe(false);
  rejected(save(prepare(memory).id, folder, { DIRECTORY: home }));
  expect(existsSync(saved)).toBe(false);
  const abandoned = prepare(memory);
  rmSync(folder, { recursive: true });
  unlinkSync(join(bin, "sniffer"));
  const cancel = ["desktop", "draft", "cancel", abandoned.id];
  run(cancel, home, { EIN_SNIFFER_EXPECT_PROJECT: "other" });
  expect(existsSync(abandoned.path)).toBe(true);
  expect(run(cancel, home).code).toBe(0);
  expect(existsSync(abandoned.path)).toBe(false);
  expect(run(cancel, home).code).toBe(0);
});

test("만료한 초안을 실행하지 않고 정리하며 다른 파일과 링크는 건드리지 않는다", () => {
  const expired = prepare(memory);
  const old = new Date(Date.now() - 16 * 60_000);
  utimesSync(expired.path, old, old);
  rejected(save(expired.id));
  const abandoned = prepare(memory);
  const fresh = prepare(memory);
  const other = join(dirname(fresh.path), "other");
  writeFileSync(other, JSON.stringify(memory));
  utimesSync(other, old, old);
  utimesSync(abandoned.path, old, old);
  const unsafe = prepare();
  expect(existsSync(abandoned.path)).toBe(false);
  expect(existsSync(fresh.path)).toBe(true);
  unlinkSync(unsafe.path);
  symlinkSync(other, unsafe.path);
  rejected(save(unsafe.id));
  unlinkSync(unsafe.path);
  linkSync(other, unsafe.path);
  rejected(save(unsafe.id));
  expect(existsSync(other)).toBe(true);
  expect(existsSync(saved)).toBe(false);
});

test("선택한 Codex 워커에만 stdin으로 작업을 보내고 진단 출력은 노출하지 않는다", () => {
  const args = ["task", "--runner", "codex", "--model", "test-model", "--effort", "high", "--", privateText];
  rejected(save(prepare({ args }).id));
  expect(run(["orchestration", "enable", "codex"]).code).toBe(0);
  writeFileSync(join(bin, "codex"), `#!${process.execPath}
if (process.argv.includes("mcp")) { console.log("[]"); process.exit(0); }
const input = await Bun.stdin.text();
console.error(input);
if (process.argv.includes(input) || input !== ${JSON.stringify(privateText)} ||
    !process.argv.includes("test-model") || !process.argv.includes('model_reasoning_effort="high"') ||
    process.env.EIN_TASK_TIMEOUT_MS !== "540000") process.exit(2);
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "완료" } }));
console.log(JSON.stringify({ type: "turn.completed" }));
`, { mode: 0o700 });
  expect(save(prepare({ args }).id)).toEqual({ code: 0, out: "완료\n", err: "" });
});

function scheduleFixture() {
  const config = { team: "TTEST", appId: "AEIN", botUser: "UBOT", ownerUser: "UOWNER", ownerDm: "DOWNER",
    watchChannels: ["CROOM"], stateFile: "state.sqlite", projects: { example: { path: folder }, other: { path: home } } };
  const file = join(home, "config.json");
  writeFileSync(file, JSON.stringify(config));
  const state = new ReceiverState(join(home, config.stateFile), config.team, config.botUser, "orchestrate");
  return { config, file, state };
}

test("예약 생성은 선택한 Slack 프로젝트에만 허용하며 모든 시각 옵션에서 원문을 숨긴다", () => {
  const { config, file, state } = scheduleFixture();
  try {
    const create = (flag: string, value: string, project = "example") => save(prepare({
      args: ["schedule", "create", "--project", project, flag, value, "--", privateText],
    }).id);
    rejected(create("--in", "1m", "other"));
    for (const [flag, value] of Object.entries({ "--in": "1m", "--every": "2h", "--at": "2099-01-01T09:00", "--cron": "0 9 * * 1" })) {
      const result = create(flag, value);
      expect(result.code).toBe(0);
      expect(result.out).toContain("예약 #");
      expect(result.out).not.toContain("비공개 입력");
      expect(result.err).toBe("");
    }
    config.projects.example.path = home;
    writeFileSync(file, JSON.stringify(config));
    rejected(create("--in", "1m"));
    expect(state.jobs.schedules.list().map(entry => entry.project)).toEqual(Array(4).fill("example"));
  } finally {
    state.close();
  }
});

test("즉시 실행과 취소는 실제 예약의 프로젝트와 현재 Slack 폴더가 모두 일치해야 한다", () => {
  const { config, file, state } = scheduleFixture();
  try {
    const schedules = state.jobs.schedules;
    const now = Date.now();
    const create = (project: string) => schedules.create({ project, prompt: privateText,
      cadence: { kind: "interval", everyMs: 60_000 }, firstAt: now + 60_000 }, now);
    const local = create("example");
    const other = create("other");
    const submit = (action: string, id: number) => save(prepare({ args: ["schedule", action, String(id)] }).id);
    for (const action of ["run", "cancel"]) rejected(submit(action, other));
    rejected(save(prepare({ args: ["schedule", "run"] }).id));
    rejected(save(prepare({ args: ["schedule", "run", String(local)] }).id, folder, { PROJECT: "other" }));
    config.projects.example.path = home;
    writeFileSync(file, JSON.stringify(config));
    for (const action of ["run", "cancel"]) rejected(submit(action, local));
    expect(state.jobs.ready()).toHaveLength(0);
    expect(schedules.list().map(row => row.status)).toEqual(["active", "active"]);
    config.projects.example.path = folder;
    writeFileSync(file, JSON.stringify(config));
    const result = submit("run", local);
    expect(result.code).toBe(0);
    expect(result.out).not.toContain(privateText);
    expect(state.jobs.ready().map(job => job.project)).toEqual(["example"]);
    expect(submit("cancel", local).code).toBe(0);
    expect(schedules.list()).toMatchObject([
      { id: other, status: "active", lastId: null },
      { id: local, status: "cancelled", lastId: local + "@1" },
    ]);
  } finally {
    state.close();
  }
});

test("임의 CLI 명령과 다른 옵션, 잘못된 JSON을 거부하고 오류에 원문을 남기지 않는다", () => {
  for (const args of [
    ["update", "--", privateText],
    ["schedule", "run", "--", privateText],
    ["task", "--runner=codex", "--", privateText],
    ["task", "--runner", "codex", "--extra", "value", "--", privateText],
  ]) rejected(save(prepare({ args }).id));
  const malformed = prepare();
  writeFileSync(malformed.path, privateText);
  rejected(save(malformed.id));
  expect(existsSync(malformed.path)).toBe(false);
});
