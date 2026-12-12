import { expect, test } from "bun:test";
import { panelHarness } from "./fixtures/desktop";

const project = { id: "ein", root: "/tmp/ein" };
const row = { id: "cost", scope_id: "project:ein", revision: "d".repeat(40), description: "금액 표시", body: "원 단위로 표시한다." };
const reply = (data: object) => ({ code: 0, stdout: JSON.stringify(data), stderr: "" });
const list = (...memories: object[]) => reply({ memories, project_id: "ein" });

function setup(props: Parameters<typeof panelHarness>[2] = {}) {
  const h = panelHarness("memory", "memory", { command: async () => list(row), ...props });
  h.mod.initMemory(h.view, h.cx);
  h.mod.refreshMemory(h.view, h.cx);
  return h;
}

test("memory submits a query explicitly, reads from the scoped snapshot and keeps shared memories read-only", async () => {
  const calls: unknown[] = [];
  const shared = { ...row, id: "shared", scope_id: "global", body: "공유 기록" };
  const h = setup({ command: async (args, target) => {
    calls.push([args, target]);
    return args[1] === "search" ? reply({ project_id: "ein", hits: [{ memory: shared }] }) : list(row);
  } });
  await h.idle();
  expect(h.text()).toContain(row.description);
  expect(h.text()).not.toContain(row.body);
  h.input("memory-query", "비용");
  expect(calls).toEqual([[["memory", "list", "--project", "ein"], project]]);
  h.input("memory-query", "공유 기록", "submit");
  await h.idle();
  expect(calls[1]).toEqual([["memory", "search", "--project", "ein", "--query", "공유 기록", "--limit", "100"], project]);
  h.click("memory-row-shared");
  expect(h.text()).toContain(shared.body);
  expect(h.buttons()).not.toContain("memory-edit");
  h.click("memory-back");
  h.click("memory-clear");
  await h.idle();
  expect(h.buttons()).toContain("memory-row-cost");
});

test("missing or stale project responses never reveal memory content and a root change clears the draft", async () => {
  const delayed = Promise.withResolvers<ReturnType<typeof reply>>();
  const h = setup({ command: async (_, target) => target?.root === project.root ? delayed.promise : list() });
  h.view.project = { ...project, root: "/tmp/new" };
  h.mod.refreshMemory(h.view, h.cx);
  delayed.resolve(list(row));
  await h.idle();
  expect(h.text()).not.toContain(row.description);
  h.click("memory-new");
  h.input("memory-body", "첫 폴더의 초안");
  h.view.project = { id: "elsewhere", root: "/tmp/elsewhere" };
  h.view.command = async () => list(row);
  h.mod.refreshMemory(h.view, h.cx);
  await h.idle();
  expect(h.text()).not.toContain(row.description);
  expect(h.text()).toContain("불러오지 못했습니다");
  h.click("memory-new");
  expect(h.view.memoryState.body.value()).toBe("");
  h.view.project = null;
  h.mod.refreshMemory(h.view, h.cx);
  expect(h.text()).toContain("프로젝트를 선택");
});

test("a later search wins and malformed results never surface raw content", async () => {
  const delayed = Promise.withResolvers<ReturnType<typeof reply>>();
  const h = setup({ command: async args => args[1] === "list" ? delayed.promise : reply({ project_id: "ein", hits: [] }) });
  h.input("memory-query", "없는 항목");
  h.click("memory-search");
  delayed.resolve(list(row));
  await h.idle();
  expect(h.text()).toContain("검색 결과가 없습니다");
  expect(h.text()).not.toContain(row.description);
  h.view.command = async () => list({ ...row, scope_id: "project:other" });
  h.click("memory-clear");
  await h.idle();
  expect(h.text()).not.toContain(row.description);
  expect(h.text()).toContain("불러오지 못했습니다");
  h.view.command = async () => ({ code: 1, stdout: "", stderr: "secret-error" });
  h.click("memory-search");
  await h.idle();
  expect(h.text()).not.toContain("secret-error");
});

test("editing retains the original revision and keeps the draft on failed save or tab switches", async () => {
  const saves: unknown[] = [];
  const h = setup({ saveMemory: async (target, draft) => { saves.push([target, draft]); return false; } });
  await h.idle();
  h.click("memory-row-cost");
  h.click("memory-edit");
  expect(h.view.memoryState.body.value()).toBe(row.body);
  expect(h.buttons()).not.toContain("memory-id");
  h.input("memory-body", "수정 본문");
  for (const page of ["home", "memory"]) {
    h.view.page = page;
    h.mod.refreshMemory(h.view, h.cx);
  }
  h.click("memory-save");
  await h.idle();
  expect(saves).toEqual([[project, { id: row.id, revision: row.revision, description: row.description, body: "수정 본문" }]]);
  expect(h.text()).toContain("저장을 확인하지 못했습니다");
  expect(h.view.memoryState.body.value()).toBe("수정 본문");
  h.click("memory-cancel");
  expect(h.text()).toContain(row.body);
});

test("new memory requires valid fields and saves once, then reloads", async () => {
  const saved = Promise.withResolvers<boolean>();
  const saves: unknown[] = [];
  const h = setup({ saveMemory: async (target, draft) => { saves.push([target, draft]); return saved.promise; } });
  await h.idle();
  h.click("memory-new");
  h.input("memory-id", "../escape");
  h.input("memory-description", "설명");
  h.input("memory-body", "줄 1\n줄 2");
  h.click("memory-save");
  expect(saves).toEqual([]);
  h.input("memory-id", "new-one");
  h.click("memory-save");
  expect(h.buttons()).not.toContain("memory-save");
  saved.resolve(true);
  await h.idle();
  expect(saves).toEqual([[project, { id: "new-one", revision: "new", description: "설명", body: "줄 1\n줄 2" }]]);
  expect(h.text()).toContain("기억을 저장했습니다");
  expect(h.text()).toContain(row.description);
});

test("protected memories and incomplete revisions cannot be edited", async () => {
  const h = setup({ command: async () => list(
    { ...row, id: "human", by: "human" },
    { ...row, id: "waiting", status: "needs-human" },
    { ...row, id: "locked", read_only: "true" },
    { ...row, id: "missing", revision: "" },
  ) });
  await h.idle();
  for (const id of ["human", "waiting", "locked", "missing"]) {
    h.click("memory-row-" + id);
    expect(h.buttons()).not.toContain("memory-edit");
    expect(h.text()).toContain("읽기 전용");
    h.click("memory-back");
  }
});

test("finishing a save in a previous folder cannot report success in the new folder", async () => {
  const pending = Promise.withResolvers<boolean>();
  const h = setup({ saveMemory: async () => pending.promise });
  await h.idle();
  h.click("memory-row-cost");
  h.click("memory-edit");
  h.click("memory-save");
  h.view.project = { ...project, root: "/tmp/second" };
  h.mod.refreshMemory(h.view, h.cx);
  pending.resolve(true);
  await h.idle();
  expect(h.text()).not.toContain("기억을 저장했습니다");
  expect(h.buttons()).toContain("memory-new");
});
