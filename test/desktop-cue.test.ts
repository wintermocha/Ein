import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const desktop = join(import.meta.dir, "../desktop/cue.ts");

test.each(["edit", "cancel", "retry"])("Desktop Cue %s never targets an inherited Herdr pane", async action => {
  const root = mkdtempSync(join(tmpdir(), "ein-desktop-cue-"));
  try {
    const config = join(root, ".config", "ein");
    mkdirSync(config, { recursive: true });
    const recorder = join(root, "rec");
    const called = join(root, "called-herdr");
    const herdr = join(root, "herdr");
    writeFileSync(join(root, "claude"), `#!${process.execPath}\nprocess.exit(42);`, { mode: 0o700 });
    writeFileSync(herdr, `#!${process.execPath}\nawait Bun.write(${JSON.stringify(called)}, "called");`, { mode: 0o700 });
    writeFileSync(recorder, `#!${process.execPath}
      const path = process.argv[process.argv.indexOf("trim") - 1];
      await Bun.write(path, Buffer.from("UklGRiYAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQIAAAABAA==", "base64"));
    `, { mode: 0o700 });
    writeFileSync(join(config, "voice.json"), JSON.stringify({
      recording: { binary: recorder },
      stt: { kind: "command", argv: [process.execPath, "-e", 'console.log("검토할 초안")'] },
      herdr: { binary: herdr, delivery: "agent-prompt" },
    }));

    const copied = join(root, "copied");
    const invoke = `import { desktopCue } from ${JSON.stringify(desktop)};
      import { appendFileSync } from "node:fs";
      let attempt = 0;
      await desktopCue([], async draft => {
        if (${action === "retry"} && !attempt++) throw Error("clipboard failure");
        appendFileSync(${JSON.stringify(copied)}, JSON.stringify(draft) + "\\n");
      });`;
    const decoder = new TextDecoder();
    let output = "";
    let answered = false;
    await using terminal = new Bun.Terminal({
      data(term, chunk) {
        output += decoder.decode(chunk, { stream: true });
        if (!answered && output.includes("c 클립보드에 복사")) {
          answered = true;
          term.write(action === "cancel" ? "q\r" : action === "retry" ? "c\rc\r" : "e\r수정한 초안\r.\rc\r");
        }
      },
    });
    const child = Bun.spawn([process.execPath, "--no-env-file", "-e", invoke], {
      cwd: root, terminal, timeout: 6_000, killSignal: "SIGKILL",
      env: {
        HOME: root, PATH: root + ":/usr/bin:/bin", EIN_HOME: join(root, ".ein"), EIN_CONFIG: join(config, "config.json"),
        HC_TERMINAL_ID: "t7", HERDR_ACTIVE_PANE_ID: "w1:p2", HERDR_SOCKET_PATH: join(root, "test.sock"),
      },
    });
    expect(await child.exited).toBe(0);
    expect(answered).toBe(true);
    expect(output).toContain("검토할 초안");
    expect(output).toContain("문장 정리: none");
    expect(existsSync(called)).toBe(false);
    if (action === "cancel") expect(existsSync(copied)).toBe(false);
    else expect(readFileSync(copied, "utf8").trim()).toBe(JSON.stringify(action === "retry" ? "검토할 초안" : "수정한 초안"));
    if (action === "retry") {
      expect(output).toContain("복사할 수 없습니다");
      expect(output).not.toContain("clipboard failure");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 9_000);

test("Desktop Cue setup and status check local tools without changing TUI shortcuts or opening the microphone", () => {
  const root = mkdtempSync(join(tmpdir(), "ein-desktop-setup-"));
  try {
    const home = join(root, ".ein");
    const config = join(root, ".config", "ein");
    mkdirSync(config, { recursive: true });
    const marker = join(root, "unexpected");
    for (const name of ["rec", "whisper-cli", "herdr", "brew", "curl", "claude"]) {
      writeFileSync(join(root, name), `#!${process.execPath}\nawait Bun.write(${JSON.stringify(marker)}, "called"); process.exit(1);`, { mode: 0o700 });
    }
    const model = join(root, "local-model");
    const voice = join(config, "voice.json");
    writeFileSync(voice, JSON.stringify({ stt: { kind: "whisper", modelPath: model } }));
    const shortcut = join(root, "herdr.toml");
    writeFileSync(shortcut, "# custom keybindings\n");
    const run = (...args: string[]) => Bun.spawnSync([process.execPath, "--no-env-file",
      join(import.meta.dir, "../src/cli.ts"), "desktop", "cue", ...args], {
      cwd: root, timeout: 6_000, killSignal: "SIGKILL",
      env: { HOME: root, PATH: root, EIN_HOME: home, EIN_CONFIG: join(config, "config.json"), HERDR_CONFIG_PATH: shortcut },
    });
    expect(run("--help").stdout.toString()).toContain("desktop cue [setup|status]");
    expect(run("--target", "w1:p2").exitCode).toBe(1);
    expect(run().stderr.toString()).toContain("대화형 터미널");
    expect(run("status").exitCode).toBe(1);
    writeFileSync(model, "fixture");
    for (const action of ["setup", "status"]) {
      const checked = run(action);
      expect(checked.exitCode, checked.stderr.toString()).toBe(0);
      expect(checked.stdout.toString()).toContain("전사 whisper · 문장 정리 none");
      expect(checked.stdout.toString()).not.toContain("Herdr TUI");
    }
    expect(readFileSync(shortcut, "utf8")).toBe("# custom keybindings\n");
    expect(existsSync(join(home, "voice", "activation"))).toBe(false);
    expect(existsSync(marker)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 10_000);
