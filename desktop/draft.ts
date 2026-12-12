import { createHash, randomUUID } from "node:crypto";
import {
  constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync,
  rmSync, statSync, unlinkSync, writeFileSync, type Stats,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { PublicSetupError } from "../src/config";
import { snifferEnvironment } from "../src/memory/sniffer";
import { ensurePrivateDirectory } from "../src/private-directory";
import { snifferJSON } from "../src/setup/folders";

const slug = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
const memory = z.strictObject({
  id: slug, description: z.string().trim().min(1), body: z.string().refine(text => !!text.trim()),
  revision: z.union([z.literal("new"), z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)]),
});
const payload = z.union([memory, z.strictObject({ args: z.array(z.string()).max(10) })]);
const lifetime = 15 * 60_000;

function owned(info: Stats | undefined) {
  return info?.isFile() && info.uid === process.getuid?.() && info.nlink === 1;
}

// Remove abandoned files on the next prepare. Cancellation can also run from home
// after the original folder disappears, without reading the draft or calling Sniffer.
function discard(dir: string, cancel?: { project: string; id: string }) {
  for (const name of readdirSync(dir)) {
    const [id, project, digest, extra] = name.split(".");
    if (extra !== undefined || !z.uuid().safeParse(id).success || !slug.safeParse(project).success ||
        !digest || !/^[a-f0-9]{64}$/.test(digest)) continue;
    if (cancel && (cancel.id !== id || cancel.project !== project)) continue;
    const path = join(dir, name);
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (info && owned(info) && (cancel || Date.now() - info.mtimeMs >= lifetime)) rmSync(path, { force: true });
  }
}

function consume(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!owned(info)) throw new Error();
    // Only the process that unlinks this name may dispatch the request.
    unlinkSync(path);
    if (info.size > 600_000 || Date.now() - info.mtimeMs >= lifetime) throw new Error();
    return payload.parse(JSON.parse(readFileSync(fd, "utf8")));
  } finally {
    closeSync(fd);
  }
}

function saveMemory(project: string, id: string, edit: z.infer<typeof memory>) {
  const scope = "project:" + project;
  let metadata: Record<string, unknown> = { schema_version: 1, id: edit.id, scope_id: scope };
  if (edit.revision !== "new") {
    const current = z.record(z.string(), z.unknown()).parse(snifferJSON(["memory", "read", "--id", edit.id]));
    if (current.id !== edit.id || current.scope_id !== scope || current.revision !== edit.revision ||
        current.read_only || current.by === "human" || current.status ||
        (!current.by && String(current.key ?? "").startsWith("agreement:"))) throw new Error();
    // Retain aliases, provenance, expiry and other frontmatter, excluding snapshot-only fields.
    const { path, revision, body, content_hash, ...frontmatter } = current;
    metadata = frontmatter;
  }
  const header = JSON.stringify({ ...metadata, description: edit.description });
  snifferJSON(["memory", "save", "--input", "-", "--if-revision", edit.revision, "--request-id", id],
    process.cwd(), "---\n" + header + "\n---\n" + edit.body + "\n");
}

// Accept only the panel's fixed argument layouts. The CLI handlers validate each
// option's semantics, including runner, model, effort and calendar expressions.
async function dispatch(args: string[], project: string, cwd: string) {
  const withPrompt = args.at(-2) === "--" && !!args.at(-1)?.trim();
  if (args[0] === "task") {
    if (!withPrompt) throw new Error();
    let i = args[1] === "--worktree" ? 2 : 1;
    if (args[i] !== "--runner") throw new Error();
    i += 2;
    if (args[i] === "--model") {
      if ((args[i + 1]?.length ?? 0) > 256) throw new Error();
      i += 2;
    }
    if (args[i] === "--effort") i += 2;
    if (i !== args.length - 2) throw new Error();
    const { workerTask } = await import("../src/orchestrator/worker-task");
    return workerTask(args.slice(1), { showStderr: false });
  }
  const [command, action, flag, target, timing, value] = args;
  if (command !== "schedule") throw new Error();
  if (action === "create") {
    if (!withPrompt || args.length !== 8 || flag !== "--project" || target !== project ||
        !timing || !["--in", "--every", "--at", "--cron"].includes(timing) || !value || value.length > 256 ||
        /[\x00-\x1f]/.test(value) || (timing === "--at" && !(Date.parse(value) > Date.now())) ||
        (timing === "--cron" && value.trim().split(/\s+/).length !== 5)) throw new Error();
  } else if ((action !== "run" && action !== "cancel") || args.length !== 3) {
    throw new Error();
  }
  const { scheduleCommand } = await import("../src/orchestrator/schedule");
  scheduleCommand(snifferEnvironment().EIN_CONFIG, args.slice(1), { project, cwd });
}

// Herdr's exec API has no stdin. Bind a one-use private file to the selected
// project and folder, never putting user text in process argv or diagnostics.
export async function desktopDraft(args: string[]) {
  try {
    const project = slug.parse(process.env.EIN_SNIFFER_EXPECT_PROJECT);
    const { EIN_HOME, EIN_CONFIG } = snifferEnvironment();
    const dir = ensurePrivateDirectory(join(EIN_HOME, "desktop-drafts"));
    const [action, key] = args;
    if (action === "cancel" && args.length === 2) return discard(dir, { project, id: z.uuid().parse(key) });
    const prepare = action === "prepare" && args.length === 1;
    if (!prepare && (action !== "save" || args.length !== 2)) throw new Error();
    const id = prepare ? randomUUID() : z.uuid().parse(key);
    const cwd = realpathSync(process.cwd());
    const { dev, ino } = statSync(cwd, { bigint: true });
    const digest = createHash("sha256").update([EIN_CONFIG, cwd, dev, ino].join("\0")).digest("hex");
    const path = join(dir, [id, project, digest].join("."));
    const edit = prepare ? undefined : consume(path);
    z.object({ projectId: z.literal(project), workingDirectory: z.literal(cwd) }).parse(snifferJSON(["delegate"]));
    if (!edit) {
      discard(dir);
      writeFileSync(path, "", { mode: 0o600, flag: "wx" });
      console.log(JSON.stringify({ id, path }));
    } else if ("args" in edit) {
      await dispatch(edit.args, project, cwd);
    } else {
      saveMemory(project, id, edit);
    }
  } catch {
    throw new PublicSetupError("요청을 완료하지 못했습니다. 프로젝트 연결과 입력 내용, 실행 결과를 확인하세요.");
  }
}
