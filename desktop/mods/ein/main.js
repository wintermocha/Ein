import { View, div, image } from "gpui-kit";
import { h_flex, v_flex, Input, InputState } from "gpui-base";
import {
  agents, checking, closeOverlay, exec, focused, home, nextCommand, pickFolder, props,
  run, spaces, theme, writeTextFile,
} from "herdr";
import { initMemory, memory, refreshMemory } from "./memory.js";
import { initOperations, operations, refreshOperations } from "./operations.js";

// The installer embeds the absolute argv of this Ein installation, never shell code.
const ein = __EIN_ARGV__;
const pages = { home: "홈", memory: "기억", tasks: "작업", slack: "Slack", tools: "도구" };
const runners = { codex: "Codex", claude: "Claude Code", agy: "Antigravity" };
const states = { idle: "대기", working: "작업 중", blocked: "확인 필요", done: "완료" };
const validId = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const same = (a, b) => a?.id === b?.id && a?.root === b?.root;
const shorter = path => path.startsWith(home() + "/") ? "~" + path.slice(home().length) : path;
const row = () => h_flex().items_center().gap(6);
const column = () => v_flex().w_full().gap(8);
const line = () => div().h(1).w_full().bg(theme().border).flex_shrink_0();

// Herdr shares this module across views and delivers the same shortcut to each
// visible copy without an event ID. Claim the launch before opening a new tab.
let lastCueShortcut = -Infinity;

function argvFor(args, project) {
  const scope = project && !(args[0] === "project" && args[1] === "connect");
  const env = scope ? ["EIN_SNIFFER_EXPECT_PROJECT=" + project.id] : [];
  return [ein[0], ...env, ...ein.slice(1), ...args];
}

function projectsFrom(json) {
  const projects = JSON.parse(json) ?? [];
  return projects.flatMap(({ id, roots }) => {
    if (!validId.test(id) || typeof id !== "string") throw new Error();
    return roots.map(root => {
      if (typeof root !== "string" || !root.startsWith("/") || /[\x00-\x1f]/.test(root)) throw new Error();
      return { id, root };
    });
  });
}

export default class Ein extends View {
  init(options, cx) {
    this.page = Object.hasOwn(pages, options?.page) ? options.page : "home";
    this.projects = [];
    this.project = null;
    this.slug = InputState.new({ placeholder: "프로젝트 ID" });
    this.slug.on("submit", (_, cx) => this.register(cx));
    this.initHistory();
    initMemory(this, cx);
    initOperations(this, cx);
    if (checking()) return;
    this.load(cx);
    cx.spawn(async cx => {
      for (;;) {
        const action = await nextCommand();
        if (Object.hasOwn(pages, action)) this.navigate(action, cx);
        else if (action === "refresh") this.load(cx);
        else if (action === "cue") this.cueShortcut();
        else if (Object.hasOwn(runners, action) && this.project) this.start(action);
      }
    });
  }

  initHistory() {
    this.query?.release();
    this.query = InputState.new({ placeholder: "이전 요청에서 찾기" });
    this.query.on("submit", (_, cx) => this.search(cx));
    this.history = null;
    this.searchJob = null;
  }

  async command(args, project, timeout = 15000) {
    if (args[0] === "task" || (args[0] === "schedule" && args[1] !== "list")) {
      return this.submit(project, { args }, timeout);
    }
    if (project && ["orchestration", "slack"].includes(args[0]) && args[1] !== "status") {
      const verified = await this.command(["delegate"], project);
      if (verified.code !== 0 || JSON.parse(verified.stdout).projectId !== project.id || !same(project, this.project)) throw new Error();
    }
    const [file, ...argv] = argvFor(args, project);
    return exec(file, argv, { cwd: project?.root ?? home(), timeout });
  }

  async saveMemory(project, edit) {
    return (await this.submit(project, edit, 20000)).code === 0;
  }

  // The native host does not expose stdin. Send private text through a one-use
  // file, even for work that may continue after this panel has closed.
  async submit(project, payload, timeout) {
    if (!project || !same(project, this.project)) throw new Error();
    const prepared = await this.command(["desktop", "draft", "prepare"], project);
    if (prepared.code !== 0) throw new Error();
    const { id, path } = JSON.parse(prepared.stdout);
    let saved = false;
    try {
      await writeTextFile(path, JSON.stringify(payload), "");
      if (!same(project, this.project)) throw new Error();
      const [file, ...argv] = argvFor(["desktop", "draft", "save", id], project);
      // Leave time for cleanup before Herdr's ten-minute exec limit.
      if (payload.args?.[0] === "task") argv.unshift("EIN_TASK_TIMEOUT_MS=540000");
      const result = await exec(file, argv, { cwd: project.root, timeout });
      saved = result.code === 0;
      return result;
    } finally {
      if (!saved) {
        // Cancellation still works after the original folder disappears.
        const [file, ...argv] = argvFor(["desktop", "draft", "cancel", id], project);
        await exec(file, argv, { cwd: home(), timeout: 3000 });
      }
    }
  }

  open(argv, name, project) {
    if (this.loading || this.registering || (project && !same(this.project, project))) return;
    // Never inherit a remote machine from the active tab, even for a matching path.
    const folder = project?.root ?? home();
    const local = spaces().filter(space => space.machine === null && space.folder === folder);
    const target = local.find(space => space.active) ?? local[0];
    if (target) run("tab.new", { name, space: target.id, folder, argv });
    else run("space.new", { name: project?.id ?? "Ein", tab: name, folder, machine: "", argv });
    this.dismiss();
  }

  launch(args, name, project) {
    this.open(argvFor(args, project), name, project);
  }

  cueShortcut() {
    if (this.loading || this.registering) return;
    const now = Date.now();
    if (now >= lastCueShortcut && now - lastCueShortcut < 500) {
      this.dismiss();
      return;
    }
    lastCueShortcut = now;
    this.launch(["desktop", "cue"], "Ein Cue", this.project);
  }

  startSlackAgent(name) {
    if (!this.project || !/^[\w.-]{1,128}$/.test(name)) return;
    this.launch(["desktop", "slack-agent", name], "Codex · Slack", this.project);
  }

  openTerminal() {
    if (this.project) this.launch(["desktop", "terminal"], "Ein CLI", this.project);
  }

  openTui() {
    this.open(["herdr", "session", "attach", "ein"], "Ein · Herdr TUI", null);
  }

  start(runner, project = this.project) {
    if (project) this.launch(["run", runner], runners[runner], project);
  }

  dismiss() {
    const overlay = props()?.overlay;
    if (overlay) closeOverlay(overlay);
  }

  load(cx, requested) {
    if (this.loading || this.registering) return;
    this.loading = true;
    this.error = "";
    cx.notify();
    cx.spawn(async cx => {
      try {
        const result = await this.command(["project", "list"], null);
        if (result.code !== 0) throw new Error();
        const list = projectsFrom(result.stdout);
        const focus = focused();
        const cwd = spaces().some(s => s.active && s.machine === null) ? focus?.cwd : null;
        const closest = list.filter(p => cwd === p.root || cwd?.startsWith(p.root + "/"))
          .sort((a, b) => b.root.length - a.root.length)[0];
        this.projects = list;
        const match = list.find(p => same(p, requested ?? this.project));
        if ((requested || this.project) && !match) {
          this.error = "프로젝트 연결이 바뀌었습니다. 작업할 폴더를 다시 선택하세요.";
          this.needsSelection = true;
        }
        const selected = match ?? (this.needsSelection ? null : closest ?? list[0] ?? null);
        this.select(same(selected, this.project) ? this.project : selected, cx);
      } catch {
        if (requested || this.project) this.needsSelection = true;
        this.projects = [];
        this.select(null, cx);
        this.error = "프로젝트를 불러오지 못했습니다. Ein 설치와 Sniffer 설정을 확인한 뒤 새로고침하세요.";
      } finally {
        this.loading = false;
        cx.notify();
      }
    });
  }

  select(project, cx) {
    if (!same(this.project, project)) {
      this.initHistory();
    }
    if (project) {
      this.needsSelection = false;
      this.error = "";
    }
    this.project = project;
    this.expanded = false;
    this.navigate(this.page, cx);
  }

  navigate(page, cx) {
    this.page = page;
    this.expanded = false;
    refreshOperations(this, cx);
    refreshMemory(this, cx);
    cx.notify();
  }

  choose(cx) {
    if (this.picking || this.registering) return;
    this.picking = true;
    cx.spawn(async cx => {
      try {
        const path = await pickFolder({ prompt: "작업 폴더 선택" });
        if (!path) return;
        this.path = path;
        this.slug.set_value(path.split("/").pop().toLowerCase().replace(/[^a-z0-9_-]+/g, "-")
          .replace(/^[-_]+/, "").slice(0, 64));
        this.slug.focus();
      } catch {
        this.error = "작업 폴더를 선택하지 못했습니다.";
      } finally {
        this.picking = false;
        cx.notify();
      }
    });
  }

  register(cx) {
    if (!this.path || this.registering || this.loading) return;
    const id = this.slug.value().trim();
    if (!validId.test(id)) {
      this.error = "ID는 영문 소문자나 숫자로 시작하며 소문자, 숫자, -와 _를 64자까지 쓸 수 있습니다.";
      cx.notify();
      return;
    }
    this.registering = true;
    this.error = "";
    cx.notify();
    cx.spawn(async cx => {
      try {
        const result = await this.command(["project", "add", "--id", id, "--path", this.path], null);
        if (result.code !== 0) throw new Error();
        const { root, project_id } = JSON.parse(result.stdout);
        this.path = null;
        this.registering = false;
        this.load(cx, { id: project_id, root });
      } catch {
        this.error = "등록하지 못했습니다. 폴더 접근 권한과 기존 프로젝트 연결을 확인하세요.";
        this.registering = false;
        cx.notify();
      }
    });
  }

  search(cx) {
    const text = this.query.value().trim();
    const project = this.project;
    if (!project || !text || this.searchJob) return;
    const job = this.searchJob = {};
    this.history = null;
    cx.notify();
    cx.spawn(async cx => {
      let output;
      try {
        const result = await this.command(["history", "search", "--query", text], project, 60000);
        if (result.code !== 0) throw new Error();
        output = result.stdout.trim();
      } catch {
        output = "요청을 검색하지 못했습니다. 프로젝트 연결을 확인하세요.";
      }
      if (this.searchJob !== job) return;
      this.searchJob = null;
      this.history = output;
      cx.notify();
    });
  }

  heading(text) {
    return div().pt(6).font_semibold().text_size(13).text_color(theme().foreground).child(text);
  }

  note(text) {
    return div().w_full().text_size(12.5).text_color(theme().muted).child(text);
  }

  field(state, id) {
    const t = theme();
    return Input.new(state).id(id).h(34).px(10).rounded(7).bg(t.background).border_1()
      .border_color(t.input).text_color(t.foreground).text_size(13);
  }

  button(id, text, action, primary = false, disabled = false) {
    const t = theme();
    primary = primary && !disabled;
    const el = row().id(id).h(30).px(10).rounded(7).justify_center().text_size(12.5).font_medium()
      .border_1().border_color(primary ? t.solid : t.border).bg(primary ? t.solid : t.raised)
      .text_color(primary ? t.solid_foreground : t.foreground).child(text);
    if (disabled) return el.opacity(0.65);
    return el.cursor_pointer().hover(s => primary ? s.opacity(0.87) : s.bg(t.hover))
      .on_click((_, cx) => action(cx));
  }

  projectBar() {
    const t = theme();
    const section = column();
    if (this.path) return section
      .child(this.heading("프로젝트 등록"))
      .child(this.note(shorter(this.path)))
      .child(this.field(this.slug, "slug"))
      .child(this.note("같은 ID를 사용하면 다른 폴더와 프로젝트 기억을 공유합니다."))
      .child(row().child(this.button("register", "등록", cx => this.register(cx), true, this.registering))
        .child(this.button("cancel-add", "취소", cx => { this.path = null; this.error = ""; cx.notify(); }, false, this.registering)));
    if (!this.projects.length) return section
      .child(this.note(this.loading ? "프로젝트를 불러오는 중…" : "작업 폴더를 등록하면 이곳에서 에이전트를 시작하고 기억을 관리할 수 있습니다."))
      .child(this.button("first-add", "작업 폴더 선택", cx => this.choose(cx), true, this.loading));
    section.child(row()
      .child(column().id("switch").flex_1().min_w(0).gap(2).cursor_pointer().rounded(5)
        .hover(s => s.bg(t.hover)).on_click((_, cx) => { this.expanded = !this.expanded; cx.notify(); })
        .child(div().truncate().text_size(15).font_semibold().child((this.project?.id ?? "프로젝트 선택") + (this.expanded ? "  ▴" : "  ▾")))
        .child(div().truncate().text_size(12).text_color(t.muted).child(this.project ? shorter(this.project.root) : "등록된 폴더를 선택하세요")))
      .child(this.button("add", "폴더 추가", cx => this.choose(cx))));
    if (this.expanded || !this.project) {
      section.child(v_flex().id("projects").max_h(172).overflow_y_scrollbar().gap(2)
        .children(this.projects.map((p, i) => column().id("root-" + i).rounded(6).gap(2).px(9).py(6)
          .bg(same(this.project, p) ? t.selected : t.surface).cursor_pointer().hover(s => s.bg(t.hover))
          .on_click((_, cx) => this.select(p, cx)).child(div().truncate().font_medium().child(p.id))
          .child(div().truncate().text_size(12).text_color(t.muted).child(shorter(p.root))))));
    }
    return section;
  }

  homePage() {
    const t = theme();
    const project = this.project;
    if (!project) return column();
    const content = column().child(this.heading("에이전트 시작"));
    for (const [key, label] of Object.entries(runners)) {
      const icon = key === "agy" ? "antigravity" : key;
      content.child(row().id("start-" + key).cursor_pointer().px(11).h(38).rounded(8)
        .bg(t.raised).border_1().border_color(t.border).gap(10).hover(s => s.bg(t.hover))
        .on_click(() => this.start(key, project))
        .child(image("icons/" + icon + ".svg").w(18).h(18).flex_none())
        .child(div().flex_1().font_medium().child(label))
        .child(div().text_color(t.muted).child("시작  ↗")));
    }
    const local = spaces().filter(s => s.machine === null && s.folder === project.root);
    const active = agents().filter(agent => local.some(s => s.id === agent.space));
    if (active.length) {
      content.child(this.heading("열린 에이전트"));
      for (const agent of active) {
        content.child(row().id("session-" + agent.address).py(6).px(8).rounded(6)
          .cursor_pointer().hover(s => s.bg(t.hover)).on_click(() => {
            run("agent.focus", { terminal: agent.address });
            this.dismiss();
          }).child(div().size(7).rounded(4).bg(t[agent.status] ?? t.dim))
          .child(div().flex_1().truncate().child(agent.tab_name || agent.program.name))
          .child(div().text_color(t.muted).child(states[agent.status] ?? "확인 중")));
      }
    }
    content.child(this.heading("이전 작업"))
      .child(row().flex_wrap()
        .child(this.button("handoff", "인수인계", () => this.launch(["handoff"], "인수인계", project)))
        .child(this.button("import", "기억 가져오기", () => this.launch(["setup", "--memory", project.root], "기억 가져오기", null))))
      .child(row().child(div().flex_1().min_w(0).child(this.field(this.query, "history")))
        .child(this.button("history-find", this.searchJob ? "검색 중…" : "요청 검색", cx => this.search(cx), false, !!this.searchJob)));
    if (this.history) content.child(this.note(this.history));
    return content;
  }

  render(cx) {
    const t = theme();
    const overlay = props()?.overlay;
    const root = v_flex().id("ein").size_full().min_h(0).bg(t.surface).text_color(t.foreground).text_size(13);
    if (overlay) root.h(570);
    const header = row().px(16).h(50).flex_shrink_0()
      .child(div().flex_1().font_semibold().text_size(19).child("Ein"))
      .child(this.button("reload", "새로고침", next => this.load(next), false, this.loading))
      .child(this.button("cue", "음성 입력", () => this.launch(["desktop", "cue"], "Ein Cue", this.project)));
    if (overlay) header.child(this.button("close", "닫기", () => this.dismiss()));
    const tabs = row().flex_wrap().gap(4).px(14).pb(10).flex_shrink_0();
    for (const [id, title] of Object.entries(pages)) {
      const active = id === this.page;
      tabs.child(row().id("tab-" + id).px(9).h(28).rounded(6).cursor_pointer()
        .bg(active ? t.selected : t.surface).text_color(active ? t.foreground : t.muted)
        .font_medium().hover(s => s.bg(t.hover)).on_click((_, next) => this.navigate(id, next)).child(title));
    }
    const body = column().id("body-" + this.page).min_h(0).flex_1().overflow_y_scrollbar().px(16).py(14).gap(12);
    if (this.error) body.child(div().text_color(t.blocked).child(this.error));
    body.child(this.projectBar());
    if (!this.path && !this.loading && (this.project || ["slack", "tools"].includes(this.page))) {
      body.child(line());
      body.child(this.page === "home" ? this.homePage() : this.page === "memory" ? memory(this, cx) : operations(this, cx));
    }
    return root.items_center().child(v_flex().size_full().max_w(720).min_h(0)
      .child(header).child(tabs).child(line()).child(body));
  }
}
