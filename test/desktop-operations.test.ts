import { expect, test } from "bun:test";
import { panelHarness } from "./fixtures/desktop";

const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
const setup = (page: string, output: (args: string[]) => ReturnType<typeof ok> | Promise<ReturnType<typeof ok>>) => {
  const requests: { args: string[]; root: string | undefined; timeout: number | undefined }[] = [];
  const h = panelHarness("operations", page, {
    async command(args, project, timeout) {
      requests.push({ args, root: project?.root, timeout });
      return output(args);
    },
  });
  const refresh = () => h.mod.refreshOperations(h.view, h.cx);
  h.mod.initOperations(h.view, h.cx);
  refresh();
  return { ...h, refresh, requests };
};

test("Slack settings are offline and opening a named receiver requires a valid session and confirmation", async () => {
  let service = "서비스가 설치되어 있지 않습니다.";
  const h = setup("slack", args => args[0] === "service" ? ok(service) : ok());
  await h.idle();
  expect(h.requests.map(r => r.args)).toEqual([["service", "status"], ["check"], ["schedule", "list"]]);
  expect(h.text()).toContain("오프라인 검사");
  h.input("op-session", "wrong name");
  h.click("op-receiver");
  expect(h.buttons()).not.toContain("op-confirm");
  h.input("op-session", "code_1");
  expect(h.text()).toContain("ein slack next --session code_1");
  h.click("op-receiver");
  h.click("op-back");
  expect(h.launches).toHaveLength(0);
  h.click("op-receiver");
  h.click("op-confirm");
  expect(h.launches[0]).toMatchObject({ project: h.view.project, args: ["slack", "connect", "--session", "code_1"] });
  h.click("op-connect");
  expect(h.launches[1]?.args).toEqual(["project", "connect", "--id", "ein"]);
  h.click("op-workspace");
  expect(h.requests.some(r => r.args[1] === "workspace")).toBe(false);
  h.click("op-confirm");
  await h.idle();
  expect(h.requests.some(r => r.args.join(" ") === "desktop workspace" && r.root === undefined)).toBe(true);
  h.click("op-orchestrate");
  h.click("op-confirm");
  expect(h.launches[2]).toMatchObject({ project: null, args: ["orchestrate"] });
  service = "state = running\nprivate-environment";
  h.refresh();
  await h.idle();
  h.click("op-receiver");
  h.click("op-orchestrate");
  expect(h.buttons()).not.toContain("op-confirm");
  expect(h.text()).not.toContain("private-environment");
});

test("a failed service check cannot start a duplicate receiver", async () => {
  const h = setup("slack", args => args[0] === "service" ? { ...ok(), code: 1 } : ok());
  await h.idle();
  expect(h.text()).toContain("서비스 상태를 확인하지 못했습니다");
  for (const id of ["op-receiver", "op-wait", "op-orchestrate"]) {
    h.click(id);
    expect(h.buttons()).not.toContain("op-confirm");
  }
  expect(h.launches).toHaveLength(0);
});

test("schedules are project-specific, validated and opt-in, with prompts kept as one argument", async () => {
  const h = setup("slack", args => args[0] === "schedule" && args[1] === "list"
    ? ok("1\tein\t1회\t2026-07-10\t활성\tprivate\n2\tother\t1회\t-\t활성\tprivate\n3\tein\t1회\t-\t종료\tprivate")
    : ok());
  await h.idle();
  expect(h.text()).not.toContain("private");
  expect(h.buttons()).toContain("op-cancel-1");
  expect(h.buttons()).not.toContain("op-cancel-2");
  expect(h.buttons()).not.toContain("op-cancel-3");
  h.input("op-prompt", "--test 한글 ' && exit");
  h.input("op-delay", "30");
  h.click("op-schedule");
  expect(h.buttons()).not.toContain("op-confirm");
  h.input("op-delay", "30m");
  h.click("op-when-every");
  h.click("op-schedule");
  expect(h.text()).toContain("소유자 DM");
  expect(h.requests.some(r => r.args[1] === "create")).toBe(false);
  h.click("op-confirm");
  await h.idle();
  expect(h.requests.find(r => r.args[1] === "create")?.args).toEqual([
    "schedule", "create", "--project", "ein", "--every", "30m", "--", "--test 한글 ' && exit",
  ]);
  h.click("op-cancel-1");
  h.click("op-confirm");
  await h.idle();
  expect(h.requests.find(r => r.args[1] === "cancel")?.args).toEqual(["schedule", "cancel", "1"]);
});

test("delegating keeps an in-flight lock across navigation and discards the old root's reply and inputs", async () => {
  const request = Promise.withResolvers<ReturnType<typeof ok>>();
  const h = setup("tasks", args => {
    if (args[0] === "task") return request.promise;
    if (args[0] === "jobs") return ok("10\tein\t완료\n17\tother\tprivate");
    return ok("enabled codex\nprivate command");
  });
  await h.idle();
  expect(h.text()).toContain("#10");
  expect(h.text()).not.toContain("private");
  h.input("op-task", "--effort ultra");
  h.click("op-location");
  h.click("op-delegate");
  h.click("op-confirm");
  h.view.page = "tools";
  h.refresh();
  h.view.page = "tasks";
  h.refresh();
  expect(h.view.ops.busy).toBe(true);
  h.click("op-claude");
  expect(h.requests.some(r => r.args[1] === "enable")).toBe(false);
  h.view.project = { id: "ein", root: "/tmp/other-root" };
  h.refresh();
  expect(h.view.ops.inputs.task.value()).toBe("");
  expect(h.view.ops.busy).toBe(true);
  request.resolve(ok("private reply"));
  await h.idle();
  expect(h.view.ops.busy).toBe(false);
  expect(h.text()).not.toContain("private");
  expect(h.requests.filter(r => r.args[0] === "task")).toEqual([{
    root: "/tmp/ein", timeout: 600000, args: ["task", "--worktree", "--runner", "codex", "--", "--effort ultra"],
  }]);
});

test("worker settings and Slack task controls are scoped to the selected root and redact failures", async () => {
  const h = setup("tasks", args => {
    if (args[0] === "slack") return { code: 1, stdout: "private out", stderr: "private failure" };
    return ok("disabled");
  });
  await h.idle();
  for (const runner of ["codex", "claude", "omo"]) {
    h.click("op-" + runner);
    await h.idle();
    expect(h.requests.some(r => r.args.join(" ") === "orchestration enable " + runner && r.root === "/tmp/ein")).toBe(true);
  }
  h.input("op-taskId", "bad-id");
  h.click("op-task-pause");
  expect(h.buttons()).not.toContain("op-confirm");
  const id = "11111111-2222-4333-a444-555555555555";
  h.input("op-taskId", id);
  h.click("op-task-pause");
  h.click("op-confirm");
  await h.idle();
  expect(h.requests.find(r => r.args[0] === "slack")?.args).toEqual(["slack", "task", "pause", id]);
  expect(h.text()).not.toContain("private");
  expect(h.text()).toContain("작업 ID를 확인");
});

test("Cue setup and service changes are explicit even without a project, checks cause no side effects", async () => {
  const h = setup("tools", () => ok("서비스가 설치되어 있지 않습니다."));
  h.view.project = null;
  h.refresh();
  await h.idle();
  expect(h.launches).toHaveLength(0);
  expect(h.requests.every(r => r.args.at(-1) === "status")).toBe(true);
  h.click("op-cue-setup");
  expect(h.text()).toContain("488 MB");
  h.click("op-confirm");
  h.click("op-cue");
  expect(h.launches.map(l => l.args)).toEqual([["desktop", "cue", "setup"], ["desktop", "cue"]]);
  h.click("op-service-install");
  h.click("op-confirm");
  await h.idle();
  expect(h.requests.some(r => r.args.join(" ") === "service install" && r.root === undefined)).toBe(true);
});

test("diagnostics and waiting in Codex require a click and confirmation, logs stay in the terminal", async () => {
  const h = setup("tools", args => {
    if (args[0] === "service") return ok("서비스가 설치되어 있지 않습니다.");
    if (args[0] === "doctor") return {
      code: 1, stdout: "[통과] 설치 확인\n[실패] 봇 확인\nprivate", stderr: "private diagnostics",
    };
    return ok();
  });
  await h.idle();
  h.click("op-doctor");
  expect(h.requests.some(r => r.args[0] === "doctor")).toBe(false);
  h.click("op-confirm");
  await h.idle();
  expect(h.text()).toContain("[실패] 봇 확인");
  expect(h.text()).not.toContain("private");
  h.click("op-logs");
  expect(h.launches[0]?.args).toEqual(["service", "logs"]);
  h.view.page = "slack";
  h.refresh();
  await h.idle();
  const sessions: string[] = [];
  h.view.startSlackAgent = (name: string) => sessions.push(name);
  h.click("op-wait");
  expect(sessions).toEqual([]);
  h.click("op-confirm");
  expect(sessions).toEqual(["ein-ein"]);
});

test("details never cross projects even if the job number is reused after loading the list", async () => {
  let project = "other";
  const h = setup("tasks", args => {
    if (args[0] !== "jobs") return ok("disabled");
    return ok(args[1] === "show" ? "작업 #7 · 완료\n프로젝트: " + project + "\n실행 단계: finished\nprivate" : "7\tein\t완료");
  });
  await h.idle();
  h.click("op-job-7");
  await h.idle();
  expect(h.text()).not.toContain("finished");
  project = "ein";
  h.click("op-job-7");
  await h.idle();
  expect(h.text()).toContain("finished");
  expect(h.text()).not.toContain("private");
});

test("an incompatible Slack ID blocks registration and scheduling but leaves named sessions available", async () => {
  const h = setup("slack", () => ok());
  for (const id of ["4-demo", "constructor"]) {
    h.view.project = { id, root: "/tmp/" + id };
    h.refresh();
    await h.idle();
    h.click("op-connect");
    expect(h.launches).toHaveLength(0);
    expect(h.buttons()).not.toContain("op-schedule");
    expect(h.buttons()).toContain("op-receiver");
    expect(h.text()).toContain("영문 소문자");
  }
});

test("scheduled time and cron values stay separate and invalid formats never reach confirmation", async () => {
  const h = setup("slack", () => ok());
  await h.idle();
  for (const [mode, value] of [["at", "2099-01-01T09:00"], ["cron", "0 9 * * 1-5"]] as const) {
    h.input("op-prompt", "report");
    h.click("op-when-" + mode);
    h.input("op-" + mode, "bad");
    h.click("op-schedule");
    expect(h.buttons()).not.toContain("op-confirm");
    h.input("op-" + mode, value);
    h.click("op-schedule");
    h.click("op-confirm");
    await h.idle();
    expect(h.requests.filter(r => r.args[1] === "create").at(-1)?.args).toEqual([
      "schedule", "create", "--project", "ein", "--" + mode, value, "--", "report",
    ]);
  }
});

test("advanced model and Codex effort flags are validated and the project terminal opens explicitly", async () => {
  const h = setup("tasks", () => ok("enabled codex"));
  await h.idle();
  h.input("op-task", "report");
  h.click("op-options");
  h.input("op-model", "gpt-6.2-astra");
  h.input("op-effort", "wrong");
  h.click("op-delegate");
  expect(h.buttons()).not.toContain("op-confirm");
  h.input("op-effort", "high");
  h.click("op-delegate");
  h.click("op-confirm");
  await h.idle();
  expect(h.requests.find(r => r.args[0] === "task")?.args).toEqual([
    "task", "--runner", "codex", "--model", "gpt-6.2-astra", "--effort", "high", "--", "report",
  ]);
  let opened = 0;
  h.view.openTerminal = () => { opened++; };
  h.view.page = "tools";
  h.refresh();
  h.click("op-terminal");
  expect(opened).toBe(1);
});
