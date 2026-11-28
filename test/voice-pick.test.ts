import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const selected = {
  pane_id: "w2:p3", terminal_id: "term-3", agent: "codex", agent_status: "idle", name: "ein-dev_2",
  agent_session: { source: "hook", agent: "codex", kind: "thread_id", value: "thread-original" },
};
function listing() {
  return [
    { ...selected, pane_id: "w2:p1", name: "busy-agent", agent_status: "working" },
    { ...selected, pane_id: "w2:p2", terminal_id: "term-2", name: null, title: "개발 작업 / 문서", agent_session: null },
    selected,
  ];
}

type Session = {
  until(text: string): Promise<string>;
  send(text: string): void;
  exit: Promise<number>;
  agents: string;
  deliveries: string;
};

async function runPicker(check: (session: Session) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "ein-voice-pick-"));
  const config = join(dir, "voice.json");
  const agents = join(dir, "agents.json");
  const deliveries = join(dir, "deliveries.jsonl");
  const binary = join(dir, "herdr");
  const transcript = join(dir, "transcript.txt");
  writeFileSync(agents, JSON.stringify(listing()));
  writeFileSync(transcript, "수정 전 초안");
  writeFileSync(config, JSON.stringify({ stt: { kind: "command", argv: ["unused"] }, cleanup: { kind: "none" }, herdr: { binary } }));
  writeFileSync(binary, `#!${process.execPath}
import { appendFileSync, readFileSync } from "node:fs";
const [group, command, target, text] = process.argv.slice(2);
const agents = JSON.parse(readFileSync(${JSON.stringify(agents)}, "utf8"));
const reply = result => console.log(JSON.stringify({result}));
if (group === "agent" && command === "list") reply({agents});
else if (group === "agent" && command === "get") reply({agent: agents.find(p => p.pane_id === target)});
else if (group === "pane" && command === "process-info" && target === "--pane") {
  reply({process_info:{pane_id:text, shell_pid:100, foreground_process_group_id:200,
    foreground_processes:[{pid:200, name:"codex", argv0:"codex", argv:["codex"]}]}});
} else if (group === "agent" && command === "prompt") {
  appendFileSync(${JSON.stringify(deliveries)}, JSON.stringify({target,text}) + "\\n");
  reply({});
} else process.exit(2);
`, { mode: 0o700 });

  let output = "";
  let offset = 0;
  const decoder = new TextDecoder();
  await using terminal = new Bun.Terminal({ data(_term, data) { output += decoder.decode(data, { stream: true }); } });
  const child = Bun.spawn([process.execPath, "--no-env-file", "src/cli.ts", "voice", "text",
    "--config", config, "--text-file", transcript, "--pick", "--review"], { terminal, timeout: 10000, killSignal: "SIGKILL" });
  async function until(text: string) {
    const deadline = Date.now() + 4000;
    while (!output.includes(text, offset) && child.exitCode === null && Date.now() < deadline) await Bun.sleep(10);
    const shown = output.slice(offset);
    expect(shown).toContain(text);
    offset = output.indexOf(text, offset) + text.length;
    return shown;
  }
  try {
    await check({ until, send: text => terminal.write(text), exit: child.exited, agents, deliveries });
  } finally {
    child.kill();
    await child.exited;
    rmSync(dir, { recursive: true, force: true });
  }
}

test("voice text --pick --review sends only the edited multiline draft to the chosen pane", async () => {
  await runPicker(async ({ until, send, exit, deliveries }) => {
    const menu = await until("받을 에이전트 번호");
    expect(menu).toContain("w2:p2");
    expect(menu).toContain(selected.name);
    expect(menu).not.toContain("busy-agent");
    send("2\r");
    expect(await until("q 취소")).toContain("수정 전 초안");
    send("e\r");
    await until("마지막 줄");
    send("첫 번째 수정\r두 번째 수정\r.\r");
    const review = await until("q 취소");
    expect(review.replaceAll("\r\n", "\n")).toContain("첫 번째 수정\n두 번째 수정");
    expect(existsSync(deliveries)).toBe(false);
    send("s\r");
    expect(await exit).toBe(0);
    expect(readFileSync(deliveries, "utf8").trim().split("\n").map(line => JSON.parse(line))).toEqual([
      { target: selected.pane_id, text: "첫 번째 수정\n두 번째 수정" },
    ]);
  });
}, 12000);

test("voice text --pick stops if the selected pane changes native session while the menu is open", async () => {
  await runPicker(async ({ until, send, exit, agents, deliveries }) => {
    await until("받을 에이전트 번호");
    const replacement = { ...selected, agent_session: { ...selected.agent_session, value: "replacement-thread" } };
    writeFileSync(agents, JSON.stringify(listing().map(pane => pane.pane_id === selected.pane_id ? replacement : pane)));
    send("2\r");
    await until("선택하는 동안 대상 에이전트가 바뀌었습니다");
    expect(await exit).toBe(1);
    expect(existsSync(deliveries)).toBe(false);
  });
}, 12000);
