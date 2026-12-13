import { createHash } from "node:crypto";
import { accessSync, constants, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { einArgv, einCommand } from "../src/cli-invocation";
import { PublicSetupError } from "../src/config";
import { snifferEnvironment } from "../src/memory/sniffer";
import manifest from "./mods/ein/mod.json" with { type: "text" };
import source from "./mods/ein/main.js" with { type: "text" };
import operations from "./mods/ein/operations.js" with { type: "text" };
import memory from "./mods/ein/memory.js" with { type: "text" };

const usage = `사용법: ${einCommand} desktop install|update|status|uninstall
        ${einCommand} desktop cue [setup|status]`;
const openPanel = "Herdr Desktop의 명령 팔레트에서 ‘Ein 열기’를 선택하세요.";
const names = ["operations.js", "memory.js", "main.js", "mod.json"] as const;
const stamp = ".ein-sha256";
const conflict = "Ein 패널 폴더에 직접 수정한 파일이나 다른 파일이 있습니다. mods/ein 폴더를 따로 보관한 뒤 다시 설치하세요.";

function assets() {
  const { EIN_HOME, EIN_CONFIG } = snifferEnvironment();
  const argv = einArgv();
  const metadata: unknown = manifest; // Bun loads raw text, TypeScript infers parsed JSON.
  if (!argv[0] || !isAbsolute(argv[0]) || typeof metadata !== "string" || source.split("__EIN_ARGV__").length !== 2) {
    throw new PublicSetupError("Ein 패널의 실행 명령을 만들 수 없습니다. Ein 설치를 확인하세요.");
  }
  accessSync("/usr/bin/env", constants.X_OK);
  accessSync(argv[0], constants.X_OK);
  const command = ["/usr/bin/env", "EIN_HOME=" + EIN_HOME, "EIN_CONFIG=" + EIN_CONFIG, ...argv];
  // A callback keeps special replacement patterns in paths (e.g. $&) literal.
  return {
    "operations.js": operations, "memory.js": memory,
    "main.js": source.replace("__EIN_ARGV__", () => JSON.stringify(command)), "mod.json": metadata,
  };
}

function digest(read: (name: typeof names[number]) => string | Buffer) {
  const hash = createHash("sha256");
  for (const name of names) hash.update(createHash("sha256").update(read(name)).digest());
  return hash.digest("hex") + "\n";
}

function isDirectory(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info && !info.isDirectory()) throw new PublicSetupError("Herdr Desktop 설치 경로에 파일이나 심볼릭 링크가 있습니다. 폴더를 확인하세요.");
  return Boolean(info);
}

function installed(path: string) {
  if (!isDirectory(path)) return;
  const entries = [...names, stamp].map(name => lstatSync(join(path, name), { throwIfNoEntry: false }));
  if (!entries.some(Boolean)) return;
  if (!entries.every(entry => entry?.isFile())) throw new PublicSetupError(conflict);
  const sum = digest(name => readFileSync(join(path, name)));
  if (readFileSync(join(path, stamp), "utf8") !== sum) throw new PublicSetupError(conflict);
  return sum;
}

function replace(home: string, target: string, previous: string | undefined, files?: ReturnType<typeof assets>) {
  // Stage outside Herdr's watched folder. Touch only managed files, leaving generated editor files intact.
  const stage = join(home, ".ein-install");
  if (isDirectory(stage)) {
    throw new PublicSetupError("다른 설치가 진행 중이거나 중단되었습니다. Herdr Desktop 설정 폴더의 .ein-install을 확인하세요.");
  }
  mkdirSync(stage, { mode: 0o700 });
  const changed: string[] = [];
  try {
    if (files) {
      for (const [name, content] of Object.entries({ ...files, [stamp]: digest(name => files[name]) })) {
        writeFileSync(join(stage, name), content, { mode: 0o600, flag: "wx" });
      }
    }
    if (!isDirectory(target)) mkdirSync(target, { mode: 0o700 });
    if (installed(target) !== previous) throw new PublicSetupError(conflict);
    for (const name of [...names, stamp]) {
      const path = join(target, name);
      if (previous) linkSync(path, join(stage, name + ".previous"));
      if (!files) unlinkSync(path);
      else if (previous) renameSync(join(stage, name), path);
      else linkSync(join(stage, name), path);
      changed.push(name);
    }
    changed.length = 0;
    if (!files && readdirSync(target).length === 0) rmdirSync(target);
  } catch (error) {
    for (const name of changed.reverse()) {
      if (previous) renameSync(join(stage, name + ".previous"), join(target, name));
      else unlinkSync(join(target, name));
    }
    changed.length = 0;
    throw error;
  } finally {
    // Keep backups if rollback failed.
    if (!changed.length) rmSync(stage, { recursive: true });
  }
}

export function managePanel(args: readonly string[]) {
  const [action] = args;
  if (!args.length || (args.length === 1 && (action === "--help" || action === "-h"))) {
    console.log(usage);
    return;
  }
  if (args.length !== 1 || !action || !["install", "status", "uninstall", "update"].includes(action)) {
    throw new PublicSetupError(usage);
  }

  const home = resolve(process.env.HERDR_APP_HOME || join(homedir(), ".config", "herdr-app"));
  const mods = join(home, "mods");
  const target = join(mods, "ein");
  const previous = isDirectory(home) && isDirectory(mods) ? installed(target) : undefined;
  if (!previous && action !== "install") {
    const missing = `Ein 패널이 설치되어 있지 않습니다. ${einCommand} desktop install로 설치하세요.`;
    if (action === "update") throw new PublicSetupError(missing);
    console.log(missing);
    return;
  }
  if (action === "uninstall") {
    replace(home, target, previous);
    console.log("Ein 패널을 제거했습니다. 프로젝트와 기억은 그대로 유지됩니다.");
    return;
  }

  const files = assets();
  if (previous === digest(name => files[name])) {
    console.log("현재 Ein과 일치하는 패널이 설치되어 있습니다. " + openPanel);
    return;
  }
  if (previous && action !== "update") {
    const outdated = `설치된 패널의 버전이나 실행 경로가 다릅니다. ${einCommand} desktop update로 갱신하세요.`;
    if (action === "install") throw new PublicSetupError(outdated);
    console.log(outdated);
    return;
  }
  mkdirSync(mods, { mode: 0o700, recursive: true });
  replace(home, target, previous, files);
  console.log((previous ? "Ein 패널을 업데이트했습니다. " : "Ein 패널을 설치했습니다. ") + openPanel);
}
