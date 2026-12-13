import { expect, spyOn, test } from "bun:test";
import { panelHarness } from "./fixtures/desktop";

const root = "/tmp/Ein user’s 'demo' $HOME; $(false)";
const project = { id: "demo", root };
const command = ["/usr/bin/env", "EIN_HOME=/tmp/ein-home", "EIN_CONFIG=/tmp/ein.json", "/bin/ein"];
const data = (value: unknown) => ({ stdout: JSON.stringify(value), stderr: "", code: 0 });

function setup(api: Record<string, unknown> = {}) {
  const actions: { name: string; args: any }[] = [];
  const calls: { file: string; args: string[]; options: { cwd: string; timeout: number } }[] = [];
  const host = panelHarness("main", "home", {}, {
    argv: command,
    herdr: {
      run: (name: string, args: unknown) => actions.push({ name, args }),
      async exec(file: string, args: string[], options: { cwd: string; timeout: number }) {
        calls.push({ file, args, options });
        return data([{ id: "other", roots: ["/tmp"] }, { id: project.id, roots: [root, "/another"] }]);
      },
      focused: () => ({ cwd: root + "/subdir" }),
      spaces: () => [{ id: "local", folder: root, machine: null, active: true }],
      ...api,
    },
    "./memory.js": panelHarness("memory", "memory").mod,
    "./operations.js": panelHarness("operations", "tools").mod,
  });
  const view = new host.mod.default();
  view.init({}, host.cx);
  host.render = () => view.render(host.cx);
  return { ...host, view, calls, actions };
}

test("checking a mod has no side effects and the first project can be added via the native folder dialog", async () => {
  const check = setup({ checking: () => true });
  await check.idle();
  expect(check.calls).toHaveLength(0);
  expect(check.actions).toHaveLength(0);
  let registered = false;
  const h = setup({ pickFolder: async () => root, async exec(_file: string, args: string[]) {
    if (args.at(-1) === "list") return data(registered ? [{ id: "demo", roots: [root] }] : null);
    expect(args.slice(-6)).toEqual(["project", "add", "--id", "demo", "--path", root]);
    registered = true;
    return data({ project_id: "demo", root });
  } });
  await h.idle();
  h.click("first-add");
  await h.idle();
  h.input("slug", "Demo", "submit");
  expect(registered).toBe(false);
  h.input("slug", "demo", "submit");
  await h.idle();
  expect(h.view.project).toEqual(project);
  expect(h.text()).toContain("Codex");
});

test("launch is local, project-bound and literal, with a separate choice for every registered root", async () => {
  const h = setup();
  await h.idle();
  expect(h.view.project).toEqual(project);
  for (const key of ["codex", "claude", "agy"]) {
    h.click("start-" + key);
    expect(h.actions.at(-1)).toMatchObject({ name: "tab.new", args: {
      space: "local", folder: root,
      argv: [command[0], "EIN_SNIFFER_EXPECT_PROJECT=demo", ...command.slice(1), "run", key],
    } });
  }
  h.click("switch");
  h.click("root-2");
  h.click("cue");
  expect(h.actions.at(-1)).toMatchObject({ name: "space.new", args: {
    machine: "", folder: "/another", argv: [command[0], "EIN_SNIFFER_EXPECT_PROJECT=demo", ...command.slice(1), "desktop", "cue"],
  } });
  h.view.startSlackAgent("!bad");
  expect(h.actions).toHaveLength(4);
  h.view.startSlackAgent("name-1");
  expect(h.actions.at(-1)?.args.argv.slice(-3)).toEqual(["desktop", "slack-agent", "name-1"]);
  h.view.openTerminal();
  expect(h.actions.at(-1)?.args.argv.slice(-2)).toEqual(["desktop", "terminal"]);
});

test("a Cue shortcut broadcast opens one terminal across panel copies and a later press works", async () => {
  const h = setup();
  const second = new h.mod.default();
  second.init({}, h.cx);
  await h.idle();
  const clock = spyOn(Date, "now").mockReturnValue(1000);
  try {
    h.broadcast("cue");
    await h.idle();
    expect(h.actions).toHaveLength(1);
    expect(h.actions[0]).toMatchObject({ name: "tab.new", args: { name: "Ein Cue", folder: root } });
    expect(h.actions[0]?.args.argv.slice(-2)).toEqual(["desktop", "cue"]);

    clock.mockReturnValue(1499);
    h.broadcast("cue");
    await h.idle();
    expect(h.actions).toHaveLength(1);

    clock.mockReturnValue(1500);
    h.view.loading = true;
    second.select({ id: "demo", root: "/another" }, h.cx);
    h.broadcast("cue");
    await h.idle();
    expect(h.actions).toHaveLength(2);
    expect(h.actions[1]?.args.folder).toBe("/another");

    h.view.loading = false;
    h.click("cue");
    expect(h.actions).toHaveLength(3);
    expect(h.actions[2]?.args.folder).toBe(root);
  } finally {
    clock.mockRestore();
  }
});

test("never launch on a remote space and never silently redirect a vanished selection", async () => {
  let roots = [root, "/new"];
  const h = setup({
    spaces: () => [{ id: "remote", folder: root, machine: "prod", active: true }],
    exec: async () => data([{ id: project.id, roots }]),
  });
  await h.idle();
  h.click("start-codex");
  expect(h.actions[0]).toMatchObject({ name: "space.new", args: { machine: "", folder: root } });
  roots = ["/new"];
  h.click("reload");
  h.view.start("codex");
  await h.idle();
  expect(h.actions).toHaveLength(1);
  expect(h.text()).toContain("다시 선택");
  expect(h.buttons()).not.toContain("start-codex");
  h.click("root-0");
  h.click("start-codex");
  expect(h.actions.at(-1)?.args.folder).toBe("/new");
});

test("history from a previous project, CLI errors and untrusted paths cannot become visible or actionable", async () => {
  const history = Promise.withResolvers<ReturnType<typeof data>>();
  let valid = true;
  const h = setup({ exec: async (_file: string, args: string[]) => args.includes("history") ? history.promise :
    data([{ id: "demo", roots: valid ? [root, "/another"] : ["relative-private-string"] }]) });
  await h.idle();
  h.input("history", "question", "submit");
  h.click("switch");
  h.click("root-1");
  history.resolve(data("private response"));
  await h.idle();
  expect(h.text()).not.toContain("private response");
  valid = false;
  h.click("reload");
  await h.idle();
  expect(h.text()).toContain("불러오지 못했습니다");
  expect(h.text()).not.toContain("relative-private-string");
  expect(h.buttons()).not.toContain("start-codex");
  valid = true;
  h.click("reload");
  await h.idle();
  expect(h.view.project).toBeNull();
  expect(h.buttons()).not.toContain("start-codex");
  h.click("root-1");
  expect(h.view.project.root).toBe("/another");
});

test("private edits, tasks and schedules use the one-use relay, with cancellation even on lost cwd", async () => {
  const payloads: unknown[] = [];
  const calls: [string[], { cwd: string; timeout: number }][] = [];
  const h = setup({
    async exec(_file: string, args: string[], opts: { cwd: string; timeout: number }) {
      calls.push([args, opts]);
      if (args.at(-1) === "list") return data([{ id: project.id, roots: [root] }]);
      if (args.at(-1) === "prepare") return data({ path: "/private/file", id: "one" });
      if (args.includes("save") && payloads.length === 3) throw new Error("no cwd");
      return data("success");
    },
    async writeTextFile(path: string, value: string, expected: string) {
      expect([path, expected]).toEqual(["/private/file", ""]);
      payloads.push(JSON.parse(value));
    },
  });
  await h.idle();
  const edit = { id: "key", revision: "new", body: "private contents", description: "text" };
  expect(await h.view.saveMemory(project, edit)).toBe(true);
  const task = ["task", "--runner", "codex", "--", "private instruction"];
  await h.view.command(task, project, 600000);
  expect(calls.at(-1)?.[0]).toContain("EIN_TASK_TIMEOUT_MS=540000");
  expect(calls.at(-1)?.[1]).toEqual({ cwd: root, timeout: 600000 });
  const schedule = ["schedule", "create", "--project", "demo", "--in", "2h", "--", "private prompt"];
  await expect(h.view.command(schedule, project)).rejects.toThrow("no cwd");
  expect(payloads).toEqual([edit, { args: task }, { args: schedule }]);
  expect(JSON.stringify(calls)).not.toContain("private");
  expect(calls.at(-1)?.[0].slice(-2)).toEqual(["cancel", "one"]);
  expect(calls.at(-1)?.[1].cwd).toBe("/tmp/home");
  for (const action of ["run", "cancel"]) {
    const args = ["schedule", action, "9"];
    await h.view.command(args, project);
    expect(payloads.at(-1)).toEqual({ args });
    expect(calls.at(-1)?.[0].slice(-2)).toEqual(["save", "one"]);
  }
});
