import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { z } from "zod";
import { countViolations, rules } from "./lint-ratchet-rules";
import type { Counts, Rule } from "./lint-ratchet-rules";

const root = join(import.meta.dir, "..");
const baselinePath = "scripts/lint-ratchet-baseline.json";
const sourcePath = /^(?:src|test)\/.+\.[cm]?[jt]sx?$/u;
const baselineSchema = z.record(z.string().regex(sourcePath), z.partialRecord(z.enum(rules), z.int().positive()));
type Baseline = Readonly<Record<string, Counts>>;
type Difference = {
  readonly kind: "increase" | "decrease" | "raisedBaseline";
  readonly file: string;
  readonly rule: Rule;
  readonly count: number;
  readonly limit: number;
};

export function compareBaselines(observed: Baseline, checkedIn: Baseline, previous: Baseline): readonly Difference[] {
  const differences: Difference[] = [];
  const files = [...new Set([...Object.keys(observed), ...Object.keys(checkedIn)])].sort();
  for (const file of files) {
    for (const rule of rules) {
      const count = observed[file]?.[rule] ?? 0;
      const limit = checkedIn[file]?.[rule] ?? 0;
      const oldLimit = previous[file]?.[rule] ?? 0;
      if (count !== limit) differences.push({ kind: count > limit ? "increase" : "decrease", file, rule, count, limit });
      if (limit > oldLimit) differences.push({ kind: "raisedBaseline", file, rule, count: limit, limit: oldLimit });
    }
  }
  return differences;
}

function git(args: readonly string[]): string {
  return execFileSync("git", args, {
    cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000,
  });
}

async function main(args: readonly string[]): Promise<number> {
  const [mode, ref] = args;
  const printOnly = mode === "--print" && args.length === 1;
  if (!printOnly && args.length !== 0 && !(mode === "--base" && args.length === 2 && ref)) {
    console.error("사용법: bun run lint:ratchet [--base <기준 커밋> | --print]");
    return 1;
  }

  const files = [...new Set(git(["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "src", "test"])
    .split("\0").filter(file => sourcePath.test(file)))].sort();
  const observed: Record<string, Counts> = {};
  for (const path of files) {
    const file = Bun.file(join(root, path));
    if (!(await file.exists())) continue; // A tracked file can be deleted before staging.
    const counts = countViolations(path, await file.text());
    if (Object.keys(counts).length > 0) observed[path] = counts;
  }
  if (printOnly) {
    console.log(JSON.stringify(observed, null, 2));
    return 0;
  }

  const checkedIn = baselineSchema.parse(await Bun.file(join(root, baselinePath)).json());
  // Locally, compare with the fork point so baselines lowered on dev later do not fail an unrebased branch.
  const sha = ref === undefined ? git(["merge-base", "HEAD", "origin/dev"]).trim()
    : git(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).trim();
  // Only the first rollout to a branch has no previous baseline.
  const hasBaseline = git(["ls-tree", "--name-only", sha, "--", baselinePath]).trim() === baselinePath;
  const previous = hasBaseline ? baselineSchema.parse(JSON.parse(git(["show", `${sha}:${baselinePath}`]))) : checkedIn;
  const differences = compareBaselines(observed, checkedIn, previous);
  const descriptions = {
    increase: "새 위반을 제거하세요",
    decrease: "줄어든 건수를 기준선에 반영하세요 (0건 항목은 삭제)",
    raisedBaseline: "이전 기준선의 건수를 올릴 수 없습니다",
  } as const;
  for (const { kind, file, rule, count, limit } of differences) {
    console.error(`${file}: ${rule} (${count}건 / 기준 ${limit}건): ${descriptions[kind]}`);
  }
  return differences.length > 0 ? 1 : 0;
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error("린트 래칫 검증에 실패했습니다:", error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
