import { readFileSync } from "node:fs";
import { join } from "node:path";

type Project = { id: string; root: string };
type Result = { code: number; stdout: string; stderr: string };
type Context = { notify(): void; spawn(task: (cx: Context) => Promise<void>): void };
type Host = {
  page: string;
  project: Project | null;
  command: (args: string[], project: Project | null, timeout?: number) => Promise<Result>;
  launch: (args: string[], title: string, project: Project | null) => void;
  openTui: () => void;
  saveMemory: (project: Project, draft: unknown) => Promise<boolean>;
  [name: string]: any;
};

// GPUI runs outside Bun. Keep only the view tree and event bindings here;
// layout and native APIs are checked separately in Herdr Desktop.
export function panelHarness(name: string, page: string, props: Partial<Host> = {}, modules: Record<string, any> = {}) {
  const pending: Promise<void>[] = [];
  let waitingForCommand = false;
  let command = Promise.withResolvers<string>();
  const cx = {
    notify() {},
    spawn(task: (cx: Context) => Promise<void>) {
      waitingForCommand = false;
      const promise = task(cx);
      if (!waitingForCommand) pending.push(promise);
    },
    focus_handle: () => ({ focus() {} }),
  };
  const input = {
    new({ value = "" } = {}) {
      const events = new Map<string, (e: unknown, cx: Context) => void>();
      return {
        value: () => value, set_value(next: string) { value = next; },
        on(event: string, callback: (e: unknown, cx: Context) => void) { events.set(event, callback); },
        emit(event: string) { events.get(event)?.({}, cx); },
        focus() {}, blur() {}, release() { events.clear(); },
      };
    },
  };
  type Node = { name?: string; state?: ReturnType<typeof input.new>; items: (Node | string)[]; click?: () => void };
  function element(state?: ReturnType<typeof input.new>) {
    const node: Node = { items: [], ...(state && { state }) };
    const builder: any = new Proxy(node, {
      get(target, key) {
        if (key === "id") return (id: string) => { target.name = id; return builder; };
        if (key === "on_click") return (fn: (e: unknown, cx: Context) => void) => {
          target.click = () => fn({}, cx); return builder;
        };
        if (key === "child") return (item: Node | string) => { target.items.push(item); return builder; };
        if (key === "children") return (items: Node[]) => { target.items.push(...items); return builder; };
        if (key === "when") return (condition: boolean, fn: (node: any) => any) => condition ? fn(builder) : builder;
        if (key === "items" || key === "name" || key === "state" || key === "click") return target[key];
        return () => builder;
      },
    });
    return builder;
  }
  const commands: { args: string[]; project: Project | null }[] = [];
  const launches: { args: string[]; title: string; project: Project | null }[] = [];
  const view: Host = {
    page, project: { id: "ein", root: "/tmp/ein" },
    button: (id: string, label: string, action: (cx: Context) => void, _primary: boolean, disabled: boolean) =>
      element().id(id).child(label).on_click(() => { if (!disabled) action(cx); }),
    field: (state: ReturnType<typeof input.new>, id: string) => element(state).id(id),
    heading: (text: string) => element().child(text), note: (text: string) => element().child(text),
    async command(args, project) { commands.push({ args, project }); return { code: 0, stdout: "", stderr: "" }; },
    launch(args, title, project) { launches.push({ args, title, project }); },
    openTui() {}, async saveMemory() { return false; },
    ...props,
  };
  const bindings = {
    ...modules,
    "gpui-kit": { div: element, image: () => element(), View: class {}, ...modules["gpui-kit"] },
    "gpui-base": {
      v_flex: element, h_flex: element, InputState: input, TextareaState: input,
      Input: { new: element }, Textarea: { new: element }, ...modules["gpui-base"],
    },
    herdr: {
      agents: () => [], spaces: () => [], checking: () => false, theme: () => ({}), props: () => ({}),
      home: () => "/tmp/home", focused: () => null,
      nextCommand() { waitingForCommand = true; return command.promise; },
      ...modules.herdr,
    },
  };
  const source = readFileSync(join(import.meta.dir, "../../desktop/mods/ein", name + ".js"), "utf8");
  const exports = new Bun.Transpiler({ loader: "js" }).scan(source).exports;
  const script = source.replace(/import\s*\{([^}]+)\}\s*from\s*(".*?");/g,
    (_, names: string, from: string) => "const {" + names.replace(/\s+as\s+/g, ":") + "} = imports[" + from + "];")
    .replace(/export default class /, "const DefaultView = class ").replace(/export (function|const|class) /g, "$1 ");
  const fields = exports.map(id => id === "default" ? "default: DefaultView" : id);
  const mod = new Function("imports", "__EIN_ARGV__", script + "\nreturn {" + fields.join(",") + "};")(bindings, modules.argv ?? ["/usr/bin/env", "/bin/ein"]);
  function tree() {
    const nodes = new Map<string, Node>();
    const labels: string[] = [];
    function visit(item: Node | string) {
      if (!item) return;
      if (typeof item === "string") { labels.push(item); return; }
      if (item.name) nodes.set(item.name, item);
      for (const child of item.items) visit(child);
    }
    visit(h.render());
    return { nodes, labels };
  }
  function node(id: string) {
    const item = tree().nodes.get(id);
    if (!item) throw new Error("Missing control " + id);
    return item;
  }
  const h = {
    view, mod, cx, commands, launches,
    broadcast(action: string) {
      command.resolve(action);
      command = Promise.withResolvers<string>();
    },
    render: () => mod[name](view, cx),
    text: () => tree().labels.join("\n"),
    buttons: () => [...tree().nodes.keys()],
    click(id: string) {
      const item = node(id);
      if (!item.click) throw new Error("No click handler on " + id);
      item.click();
    },
    input(id: string, value: string, event = "change") {
      const state = node(id).state;
      if (!state) throw new Error("No input on " + id);
      state.set_value(value);
      state.emit(event);
    },
    async idle() { while (pending.length) await Promise.all(pending.splice(0)); },
  };
  return h;
}
