import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const releases = "https://github.com/wintermocha/Ein/releases";
const previous = "main-9-aaaaaaa";
const latest = "main-10-bbbbbbb";
const oldBinary = "#!/bin/sh\necho old\n";
const newBinary = "#!/bin/sh\necho new\n";
let dir: string;
let home: string;
let binary: string;
let marker: string;
let checkout: string;
const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const publicPem = keys.publicKey.export({ format: "pem", type: "spki" });
const readme = readFileSync("README.md", "utf8");
const firstInstall = readme.split("### 공개 키를 별도로 확인하는 수동 설치\n")[1]?.match(/```sh\n([\s\S]*?)\n```/)?.[1];
if (!firstInstall) throw new Error("Missing README install command");

beforeAll(() => {
  checkout = mkdtempSync(join(tmpdir(), "ein-test-pin-"));
  cpSync("src", join(checkout, "src"), { recursive: true });
  for (const name of ["docs", "sniffer", "node_modules"]) symlinkSync(resolve(name), join(checkout, name));
  writeFileSync(join(checkout, "src/release-public-key.txt"), publicPem);
});
afterAll(() => rmSync(checkout, { recursive: true, force: true }));

function signInstaller() {
  writeFileSync(join(dir, "install-release.sh.sig"),
    sign("sha256", readFileSync(join(dir, "install-release.sh")), keys.privateKey));
}

const bundle = "ein-darwin-arm64";
function renderRelease(contents: string) {
  writeFileSync(join(dir, bundle, "ein"), contents);
  const archive = bundle + ".tar.gz";
  const tar = Bun.spawnSync(["tar", "-czf", archive, bundle], { cwd: dir });
  expect(tar.exitCode, tar.stderr.toString()).toBe(0);
  const checksum = createHash("sha256").update(readFileSync(join(dir, archive))).digest("hex");
  const installer = readFileSync("scripts/install-release.sh", "utf8")
    .replace("set -eu", 'set -eu\n: > "$FIXTURES/executed"')
    .replace("@RELEASE_TAG@", latest).replace("@SHA256_ARM64@", checksum);
  writeFileSync(join(dir, "install-release.sh"), installer);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ein-update-"));
  home = join(dir, "custom Ein home");
  binary = join(home, "bin", "ein");
  marker = join(home, "release-tag");
  mkdirSync(join(home, "bin"), { recursive: true });
  writeFileSync(binary, oldBinary, { mode: 0o755 });
  writeFileSync(marker, previous + "\n");
  writeFileSync(join(dir, "redirect"), releases + "/tag/" + latest);
  mkdirSync(join(dir, ".config/ein"), { recursive: true });
  writeFileSync(join(dir, ".config/ein/release-public-key.pem"), publicPem);
  writeFileSync(join(dir, "uname"), '#!/bin/sh\ncase "$1" in -s) echo Darwin;; -m) echo arm64;; *) exit 1;; esac\n', { mode: 0o755 });
  mkdirSync(join(dir, bundle));
  writeFileSync(join(dir, bundle, "install.sh"), `#!/bin/sh
set -eu
if [ -n "\${EIN_UPDATE_TO:-}" ]; then
  test "$EIN_UPDATE_TO" = "${latest}"
  if [ -f "$EIN_HOME/release-tag" ]; then
    test "$EIN_UPDATE_FROM" = "$(cat "$EIN_HOME/release-tag")"
  else
    test "$EIN_UPDATE_FROM" = unversioned
  fi
fi
mkdir -p "$EIN_HOME/bin"
cp "$(dirname "$0")/ein" "$EIN_HOME/bin/ein"
printf '%s\\n' '${latest}' > "$EIN_HOME/release-tag"
`);
  renderRelease(newBinary);
  signInstaller();
  writeFileSync(join(dir, "curl"), `#!/bin/sh
set -eu
output=
format=
while [ "$#" -gt 0 ]; do
  case "$1" in
    --output|-o) shift; output=$1 ;;
    --write-out|-w) shift; format=$1 ;;
    https://*) url=$1 ;;
  esac
  shift
done
case "$url" in
  '${releases}/latest')
    test -f "$FIXTURES/redirect" || exit 7
    if [ "$format" = '%{redirect_url}' ]; then cat "$FIXTURES/redirect"; fi ;;
  *) printf '%s\\n' "$url" >> "$FIXTURES/downloads"
     asset=\${url##*/}
     case "$url" in
       '${releases}/download/${latest}/${bundle}.tar.gz') cp "$FIXTURES/$asset" "$output"; exit ;;
       '${releases}/download/${latest}/'install-release.sh*|'${releases}/latest/download/'install-release.sh*) ;;
       *) exit 7 ;;
     esac
     if [ -n "$output" ]; then cp "$FIXTURES/$asset" "$output"; else cat "$FIXTURES/$asset"; fi ;;
esac
`, { mode: 0o755 });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function update(command = [process.execPath, join(checkout, "src/cli.ts"), "update"]) {
  return Bun.spawnSync(command, {
    env: {
      ...process.env, HOME: dir, EIN_HOME: home, EIN_CONFIG: join(home, "config.json"),
      PATH: dir + ":" + process.env.PATH, TMPDIR: dir, FIXTURES: dir,
    },
    stdout: "pipe", stderr: "pipe",
  });
}

test.each([previous, "source", "unversioned"])("updates %s to the latest release once", installed => {
  if (installed === "unversioned") rmSync(marker);
  else writeFileSync(marker, installed + "\n");
  const config = join(home, "config.json");
  writeFileSync(config, '{"owner":"example"}\n');

  const first = update();
  expect(first.exitCode, first.stderr.toString()).toBe(0);
  expect(readFileSync(binary, "utf8")).toBe(newBinary);
  expect(readFileSync(marker, "utf8")).toBe(latest + "\n");
  expect(readFileSync(config, "utf8")).toBe('{"owner":"example"}\n');

  const second = update();
  expect(second.exitCode, second.stderr.toString()).toBe(0);
  const asset = releases + "/download/" + latest + "/install-release.sh";
  expect(readFileSync(join(dir, "downloads"), "utf8").trimEnd().split("\n").sort()).toEqual([
    `${releases}/download/${latest}/${bundle}.tar.gz`, asset, asset + ".sig",
  ]);
});

test("keeps the installed version when GitHub points to an older release", async () => {
  writeFileSync(marker, "main-11-ccccccc\n");

  const result = update();
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(readFileSync(binary, "utf8")).toBe(oldBinary);
  expect(readFileSync(marker, "utf8")).toBe("main-11-ccccccc\n");
  expect(await Bun.file(join(dir, "downloads")).exists()).toBe(false);
});

test.each(["failed lookup", "malformed tag", "missing installer", "rejected update"])("preserves the installation after a %s", async failure => {
  if (failure === "failed lookup") rmSync(join(dir, "redirect"));
  if (failure === "malformed tag") writeFileSync(join(dir, "redirect"), releases + "/tag/main-bad");
  if (failure === "missing installer") rmSync(join(dir, "install-release.sh"));
  if (failure === "rejected update") {
    writeFileSync(join(dir, "install-release.sh"), 'test "$#" = 0\n');
    signInstaller();
  }

  const result = update();
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr.toString().trim()).not.toBe("");
  expect(readFileSync(binary, "utf8")).toBe(oldBinary);
  expect(readFileSync(marker, "utf8")).toBe(previous + "\n");
  expect(await Bun.file(join(dir, "downloads")).exists()).toBe(failure === "missing installer" || failure === "rejected update");
});

test("README installs the signed package on a fresh Mac", () => {
  rmSync(home, { recursive: true });
  const result = update(["/bin/sh", "-c", firstInstall]);
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(readFileSync(binary, "utf8")).toBe(newBinary);
  expect(readFileSync(marker, "utf8")).toBe(latest + "\n");
});

for (const entry of ["README", "ein update"]) {
  test.each(["installer swap", "installer and package swap", "missing signature", "wrong signature"])(
    `${entry} rejects %s before execution and preserves the installation`, failure => {
      const installer = join(dir, "install-release.sh");
      if (failure === "installer swap") writeFileSync(installer, readFileSync(installer, "utf8") + "\n# replacement\n");
      if (failure === "installer and package swap") renderRelease("different package\n");
      if (failure === "missing signature") rmSync(installer + ".sig");
      if (failure === "wrong signature") writeFileSync(installer + ".sig", sign("sha256", Buffer.from("other"), keys.privateKey));

      const result = entry === "README" ? update(["/bin/sh", "-c", firstInstall]) : update();
      expect(existsSync(join(dir, "executed"))).toBe(false);
      expect(result.exitCode).not.toBe(0);
      expect(readFileSync(binary, "utf8")).toBe(oldBinary);
      expect(readFileSync(marker, "utf8")).toBe(previous + "\n");
    });
}

test("refuses to update before downloading while the release public key is unconfigured", async () => {
  const unpinned = mkdtempSync(join(tmpdir(), "ein-test-unpinned-"));
  try {
    cpSync("src", join(unpinned, "src"), { recursive: true });
    for (const name of ["docs", "sniffer", "node_modules"]) symlinkSync(resolve(name), join(unpinned, name));
    writeFileSync(join(unpinned, "src/release-public-key.txt"), "UNCONFIGURED_EIN_RELEASE_PUBLIC_KEY\n");
    const result = update([process.execPath, join(unpinned, "src/cli.ts"), "update"]);
    expect(result.exitCode).not.toBe(0);
  } finally {
    rmSync(unpinned, { recursive: true, force: true });
  }
  expect(existsSync(join(dir, "downloads"))).toBe(false);
  expect(existsSync(join(dir, "executed"))).toBe(false);
  expect(readFileSync(binary, "utf8")).toBe(oldBinary);
  expect(readFileSync(marker, "utf8")).toBe(previous + "\n");
});

test("requires an existing installation before downloading an update", async () => {
  rmSync(binary);
  rmSync(marker);

  expect(update().exitCode).not.toBe(0);
  expect(await Bun.file(binary).exists()).toBe(false);
  expect(await Bun.file(join(dir, "downloads")).exists()).toBe(false);
});
