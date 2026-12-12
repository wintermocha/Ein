import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let home: string;
let bin: string;
let config: string;
let model: string;
const pinned = {
  url: "https://example.invalid/model.bin", bytes: 3,
  sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
};
function tool(name: string, body: string) {
  writeFileSync(join(bin, name), `#!${process.execPath}\n${body}`, { mode: 0o700 });
}
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ein-voice-install-"));
  bin = join(home, "bin");
  config = join(home, ".config", "ein", "voice.json");
  model = join(home, "models", "whisper", "ggml-small.bin");
  mkdirSync(bin);
  mkdirSync(join(home, ".config", "ein"), { recursive: true });
  // Both names are shadowed even in failure scenarios so no personal installation can run.
  tool("brew", "process.exit(49)");
  tool("curl", "process.exit(49)");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function run(source: string) {
  const child = Bun.spawnSync([process.execPath, "--no-env-file", "-e", `
    import { addVoiceHomebrewPath, prepareVoiceDependencies, installWhisperModel } from "./src/cue/dependencies";
    const pinned = ${JSON.stringify(pinned)};
    try { ${source} } catch (error) { console.error(error.name, error.message); process.exitCode = 1; }
  `], { env: { HOME: home, PATH: bin, FIXTURE_BIN: bin, MODEL: model }, timeout: 8000, killSignal: "SIGKILL" });
  return { code: child.exitCode, error: child.stderr.toString(), output: child.stdout.toString() };
}
function fakeDownload(data: string) {
  tool("curl", `import { appendFileSync, writeFileSync } from "node:fs";
    const output = process.argv[process.argv.indexOf("--output") + 1];
    appendFileSync(process.env.HOME + "/requests", JSON.stringify(process.argv.slice(2)) + "\\n");
    writeFileSync(output, ${JSON.stringify(data)});`);
}

test("opt-in installs missing defaults, verifies the pinned download and leaves settings untouched", () => {
  tool("brew", `import { writeFileSync } from "node:fs";
    writeFileSync(process.env.HOME + "/formulas", JSON.stringify(process.argv.slice(2)));
    for (const name of ["rec", "whisper-cli"]) writeFileSync(process.env.FIXTURE_BIN + "/" + name, "#!/bin/sh\\nexit 0\\n", {mode:0o700});`);
  fakeDownload("bad");
  const result = run(`
    // Only expose the fixture's executables, independent of the host's existing Homebrew packages.
    const which = Bun.which.bind(Bun);
    Bun.which = name => which(name, {PATH: process.env.FIXTURE_BIN});
    await prepareVoiceDependencies();
  `);
  expect(JSON.parse(readFileSync(join(home, "formulas"), "utf8"))).toEqual(["install", "sox", "whisper.cpp"]);
  expect(readFileSync(join(home, "requests"), "utf8")).toContain("/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-small.bin");
  expect(result.code).toBe(1);
  expect(result.error).toContain("SHA-256");
  expect(existsSync(config)).toBe(false);
  expect(readdirSync(join(home, "models", "whisper"))).toEqual([]);
});

test("concurrent verified downloads publish one complete model and subsequent setup uses the cached file", () => {
  fakeDownload("abc");
  const code = "await installWhisperModel(process.env.MODEL, pinned)";
  const result = run("await Promise.all([installWhisperModel(process.env.MODEL, pinned), installWhisperModel(process.env.MODEL, pinned)])");
  expect(result.code).toBe(0);
  const requests = readFileSync(join(home, "requests"), "utf8");
  expect(readFileSync(model, "utf8")).toBe("abc");
  expect(readdirSync(join(home, "models", "whisper"))).toEqual(["ggml-small.bin"]);
  expect(run(code).code).toBe(0);
  expect(readFileSync(join(home, "requests"), "utf8")).toBe(requests);
});

test("a same-length checksum mismatch is rejected without replacing a user's existing file", () => {
  fakeDownload("cab");
  const code = "await installWhisperModel(process.env.MODEL, pinned)";
  expect(run(code).error).toContain("SHA-256");
  expect(readdirSync(join(home, "models", "whisper"))).toEqual([]);
  const requests = readFileSync(join(home, "requests"), "utf8");
  writeFileSync(model, "cab");
  expect(run(code).error).toContain("SHA-256");
  expect(readFileSync(model, "utf8")).toBe("cab");
  expect(readFileSync(join(home, "requests"), "utf8")).toBe(requests);
});

const modelDirectory = () => join(home, "models", "whisper");
const resumeFile = () => join(modelDirectory(), ".ein-whisper-" + pinned.sha256.slice(0, 12) + ".partial");
// Records argv and the bytes already present in --output, then appends to them like a resumed curl.
function resumingCurl(append: string, exitCode = 0) {
  tool("curl", `import { appendFileSync, existsSync, readFileSync } from "node:fs";
    const output = process.argv[process.argv.indexOf("--output") + 1];
    const before = existsSync(output) ? readFileSync(output, "utf8") : "";
    appendFileSync(process.env.HOME + "/requests", JSON.stringify({ argv: process.argv.slice(2), before }) + "\\n");
    appendFileSync(output, ${JSON.stringify(append)});
    process.exit(${exitCode});`);
}
const requests = () => readFileSync(join(home, "requests"), "utf8").trim().split("\n").map(line => JSON.parse(line) as { argv: string[]; before: string });

test("the model download detects stalls and resumes instead of using a fixed time limit", () => {
  resumingCurl("abc");
  expect(run("await installWhisperModel(process.env.MODEL, pinned)").code).toBe(0);
  const { argv } = requests()[0]!;
  expect(argv).toContain("--speed-limit");
  expect(argv).toContain("--speed-time");
  expect(argv.slice(argv.indexOf("--continue-at"), argv.indexOf("--continue-at") + 2)).toEqual(["--continue-at", "-"]);
  expect(argv).not.toContain("--max-time");
  expect(argv).not.toContain("--retry-max-time");
});

test("a download left partial by an earlier run is resumed and then installed", () => {
  mkdirSync(modelDirectory(), { recursive: true });
  writeFileSync(resumeFile(), "ab");
  resumingCurl("c");
  const result = run("await installWhisperModel(process.env.MODEL, pinned)");
  expect(result.code).toBe(0);
  expect(requests().map(request => request.before)).toEqual(["ab"]);
  expect(requests()[0]!.argv).toContain("--continue-at");
  expect(readFileSync(model, "utf8")).toBe("abc");
  expect(readdirSync(modelDirectory())).toEqual(["ggml-small.bin"]);
});

test("a stalled download reports how to resume, keeps its bytes and installs nothing", () => {
  resumingCurl("ab", 28);
  const result = run("await installWhisperModel(process.env.MODEL, pinned)");
  expect(result.code).toBe(1);
  expect(result.error).toContain("진행되지 않아");
  expect(result.error).toContain("ein cue enable");
  expect(existsSync(model)).toBe(false);
  expect(readdirSync(modelDirectory())).toEqual([resumeFile().split("/").pop()!]);
  expect(readFileSync(resumeFile(), "utf8")).toBe("ab");
  // The next run continues from the kept bytes.
  resumingCurl("c");
  expect(run("await installWhisperModel(process.env.MODEL, pinned)").code).toBe(0);
  expect(requests().at(-1)!.before).toBe("ab");
  expect(readFileSync(model, "utf8")).toBe("abc");
});

// Refuses to resume a non-empty file like a server without byte-range support; otherwise appends.
function rangeRefusingCurl() {
  tool("curl", `import { appendFileSync, existsSync, readFileSync } from "node:fs";
    const output = process.argv[process.argv.indexOf("--output") + 1];
    const before = existsSync(output) ? readFileSync(output, "utf8") : "";
    appendFileSync(process.env.HOME + "/requests", JSON.stringify({ argv: process.argv.slice(2), before }) + "\\n");
    if (before !== "" && process.argv.includes("--continue-at")) process.exit(33);
    appendFileSync(output, "abc");`);
}

test("a server that refuses to resume a partial makes the download start over once and still be verified", () => {
  mkdirSync(modelDirectory(), { recursive: true });
  writeFileSync(resumeFile(), "ab");
  rangeRefusingCurl();
  const result = run("await installWhisperModel(process.env.MODEL, pinned)");
  expect(result.code).toBe(0);
  expect(requests().map(request => request.before)).toEqual(["ab", ""]);
  expect(readFileSync(model, "utf8")).toBe("abc");
  expect(readdirSync(modelDirectory())).toEqual(["ggml-small.bin"]);
});

test("a range error on a fresh download is reported without a second attempt", () => {
  tool("curl", `import { appendFileSync } from "node:fs";
    appendFileSync(process.env.HOME + "/requests", JSON.stringify({ argv: process.argv.slice(2), before: "" }) + "\\n");
    process.exit(33);`);
  const result = run("await installWhisperModel(process.env.MODEL, pinned)");
  expect(result.code).toBe(1);
  expect(result.error).toContain("33");
  expect(requests()).toHaveLength(1);
  expect(existsSync(model)).toBe(false);
  expect(readdirSync(modelDirectory())).toEqual([]);
});

test("a resumed partial that is too large or fails the checksum is removed so the next run starts clean", () => {
  mkdirSync(modelDirectory(), { recursive: true });
  writeFileSync(resumeFile(), "abcd");
  resumingCurl("abc");
  expect(run("await installWhisperModel(process.env.MODEL, pinned)").code).toBe(0);
  expect(requests()[0]!.before).toBe("");
  rmSync(model);

  writeFileSync(resumeFile(), "ab");
  resumingCurl("x");
  const result = run("await installWhisperModel(process.env.MODEL, pinned)");
  expect(result.error).toContain("SHA-256");
  expect(requests().at(-1)!.before).toBe("ab");
  expect(readdirSync(modelDirectory())).toEqual([]);
});

test("a model placed at the destination during download is preserved", () => {
  tool("curl", `import { writeFileSync } from "node:fs";
    writeFileSync(process.env.MODEL, "user model");
    writeFileSync(process.argv[process.argv.indexOf("--output") + 1], "abc");`);
  const result = run("await installWhisperModel(process.env.MODEL, pinned)");
  expect(result.code).toBe(1);
  expect(readFileSync(model, "utf8")).toBe("user model");
  expect(readdirSync(join(home, "models", "whisper"))).toEqual(["ggml-small.bin"]);
});

test("cancelling the download reaps a resistant child and removes its partial model", () => {
  tool("curl", `import { renameSync, writeFileSync } from "node:fs";
    process.on("SIGTERM", () => {});
    writeFileSync(process.argv[process.argv.indexOf("--output") + 1], "a");
    const readyFile = process.env.HOME + "/ready";
    const readyTmp = readyFile + ".tmp." + process.pid;
    writeFileSync(readyTmp, String(process.pid));
    renameSync(readyTmp, readyFile);
    setInterval(() => {}, 1000);`);
  const result = run(`
    const controller = new AbortController();
    const download = installWhisperModel(process.env.MODEL, pinned, controller.signal);
    while (!await Bun.file(process.env.HOME + "/ready").exists()) await Bun.sleep(5);
    controller.abort();
    await download;
  `);
  expect(result.error).toContain("AbortError");
  const pid = Number(readFileSync(join(home, "ready"), "utf8").trim());
  expect(Number.isInteger(pid) && pid > 0).toBe(true);
  expect(() => process.kill(pid, 0)).toThrow();
  expect(readdirSync(join(home, "models", "whisper"))).toEqual([]);
});

test("a missing custom Whisper model is reported before any tool is installed", () => {
  const path = join(home, "custom-model.bin");
  writeFileSync(config, JSON.stringify({ stt: { kind: "whisper", binary: process.execPath, modelPath: path } }));
  const result = run("await prepareVoiceDependencies()");
  expect(result.code).toBe(1);
  expect(result.error).toContain(path);
  expect(existsSync(join(home, "models"))).toBe(false);
});

test.each(["openai", "command", "whisper"] as const)("configured %s preserves custom tools, model and cleanup settings", kind => {
  const customModel = join(home, "private-model.bin");
  writeFileSync(customModel, "existing model");
  tool("user-rec", "process.exit(0)");
  tool("user-stt", "process.exit(0)");
  const stt = kind === "openai" ? { kind } : kind === "command" ? { kind, argv: ["user-stt"] }
    : { kind, binary: "user-stt", modelPath: customModel };
  const settings = JSON.stringify({ recording: { binary: "user-rec" }, stt, cleanup: {kind: "codex"} });
  writeFileSync(config, settings);
  expect(run("await prepareVoiceDependencies()").code).toBe(0);
  expect(readFileSync(config, "utf8")).toBe(settings);
  expect(readFileSync(customModel, "utf8")).toBe("existing model");
  expect(existsSync(model)).toBe(false);
});

test("Homebrew paths preserve configured executable precedence on repeat calls", () => {
  tool("whisper-cli", "");
  const result = run("addVoiceHomebrewPath(); const first = process.env.PATH; addVoiceHomebrewPath(); console.log(JSON.stringify([first, process.env.PATH, Bun.which('whisper-cli')]))");
  expect(result.code).toBe(0);
  const [first, second, binary] = JSON.parse(result.output);
  expect(first).toBe(second);
  expect(first.split(":")[0]).toBe(bin);
  if (process.platform === "darwin" && existsSync("/opt/homebrew/bin")) expect(first.split(":")).toContain("/opt/homebrew/bin");
  expect(binary).toBe(join(bin, "whisper-cli"));
});
