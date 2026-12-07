import { realpath } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import { SetupError, type Config } from "../config";
import { privateInputs } from "./task-files";

// Values from the host are passed with -D; only generated parameter names enter the profile.
function parameters(prefix: string, paths: Set<string>) {
  const args: string[] = [], filters: string[] = [];
  let index = 0;
  for (const path of paths) {
    const name = prefix + index++;
    args.push("-D", name + "=" + path);
    filters.push('(subpath (param "' + name + '"))');
  }
  return { args, filters: filters.join(" ") };
}

export async function commandSandbox(cwd: string, home: string, program: string, config?: Config) {
  if (process.platform !== "darwin") throw new SetupError("격리된 검수 명령 실행에는 macOS가 필요합니다.");
  const path = (process.env.PATH ?? "/usr/bin:/bin").split(delimiter).filter(isAbsolute);
  const executable = Bun.which(program, { cwd, PATH: path.join(delimiter) });
  if (!executable) return;
  const [workspace, temp, binary, secrets] = await Promise.all([
    realpath(cwd), realpath(home), realpath(executable), privateInputs(config),
  ]);
  const toolPaths = new Set<string>();
  for (const dir of path.filter(dir => ["bin", "sbin", "shims"].includes(basename(dir)))) {
    const root = await realpath(dir).catch((error: unknown) => {
      if (error instanceof Error && "code" in error && ["ENOENT", "ENOTDIR"].includes(String(error.code))) return;
      throw error;
    });
    if (root && ["bin", "sbin", "shims"].includes(basename(root))) toolPaths.add(root);
  }
  // Toolchains installed outside system directories load their compiler/runtime from their own prefix.
  for (const runtime of ["bun", "node"]) {
    const binary = Bun.which(runtime, { PATH: path.join(delimiter) });
    if (binary) toolPaths.add(await realpath(binary));
  }
  const go = Bun.which("go", { PATH: path.join(delimiter) });
  if (go) {
    const prefix = dirname(dirname(await realpath(go)));
    for (const name of ["lib", "pkg", "src", "misc", "VERSION"]) toolPaths.add(join(prefix, name));
  }
  const tools = parameters("TOOL", toolPaths), blocked = parameters("PRIVATE", secrets);
  const profile = [
    "(version 1)", "(deny default)", "(allow process-exec process-fork)",
    "(allow signal (target same-sandbox))", "(allow sysctl-read file-read-metadata)",
    '(allow file-read* file-map-executable (literal "/") (subpath "/System/Library") (subpath "/usr/lib")',
    '(subpath "/usr/libexec") (subpath "/usr/share") (subpath "/usr/bin") (subpath "/usr/sbin")',
    '(subpath "/bin") (subpath "/sbin") (subpath "/Library/Developer") (subpath "/Library/Apple")',
    '(subpath "/Applications/Xcode.app/Contents/Developer") (subpath "/opt/homebrew/Cellar") (subpath "/usr/local/Cellar")',
    '(literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom") (literal "/dev/zero")',
    '(literal "/private/etc/hosts") (literal "/private/etc/resolv.conf") (literal "/private/etc/localtime") (subpath "/private/var/db/timezone") (literal (param "PROGRAM"))',
    '(subpath (param "REVIEW")) (subpath (param "TEMP")) ' + tools.filters + ")",
    '(deny file-read-data file-map-executable (require-all (require-any ' + blocked.filters + ')',
    '(require-not (subpath (param "REVIEW"))) (require-not (subpath (param "TEMP")))))',
    '(allow file-write* (subpath (param "REVIEW")) (subpath (param "TEMP")) (literal "/dev/null"))',
    '(deny file-write* (subpath (param "GIT"))) (deny file-link)',
    '(allow network-bind network-inbound (local ip "localhost:*"))',
    '(allow network-outbound (remote ip "localhost:*"))',
  ].join("\n");
  return { executable: "/usr/bin/sandbox-exec", path: path.join(delimiter), args: [
    "-D", "REVIEW=" + workspace, "-D", "TEMP=" + temp, "-D", "GIT=" + join(workspace, ".git"),
    "-D", "PROGRAM=" + binary, ...tools.args, ...blocked.args, "-p", profile, executable,
  ] };
}
