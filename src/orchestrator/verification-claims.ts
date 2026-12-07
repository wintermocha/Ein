import { basename } from "node:path";
import type { CheckEvidence } from "./task-checks";

const subjects = [
  { name: "테스트", mention: /테스트|\b(?:tests?|test suites?|pytest|vitest|jest)\b/iu,
    tool: /^(?:tests?|pytest|vitest|jest|mocha|ctest)(?:$|[:-])/iu },
  { name: "타입검사", mention: /타입\s*(?:검사|체크)|형\s*검사|\btype[ -]?check(?:ing|s)?\b|\btsc\b/iu,
    tool: /^(?:type[-:]?checks?|tsc|mypy|pyright)(?:$|[:-])/iu },
  { name: "빌드", mention: /빌드|\bbuilds?\b|\bcompilation\b/iu,
    tool: /^(?:build|compile)(?:$|[:-])/iu },
] as const;

const succeeded = /통과|성공|완료|이상\s*없|모두\s*정상|\b(?:pass(?:ed|es)?|succeed(?:ed|s)?|successful(?:ly)?|complet(?:e|ed)|green)\b/iu;
const qualified = /미\s*(?:실행|확인|검증|완료|통과)|보류|예정|실패|않|아직|못\s*(?:했|함|하)|필요|여부|\bno\s+(?:tests?|builds?|type[ -]?checks?)\b|\b(?:not|never|pending|skipped|failed|unverified|todo|if|should|will)\b|n['’]t\b/iu;
const clauses = /[.!?。！？;\n]+|(?:하지만|했지만|했으나|했는데|했으며|했고|않았고|\bbut\b|\bwhereas\b|\bhowever\b)[,\s]*/iu;
const exitStatus = /(?:\b(?:exit(?:ed)?(?:\s+(?:with|code|status))*|status)|종료(?:\s*(?:코드|상태|값))?)\s*[=:]?\s*(-?\d+)\b/giu;
const tools = /(?:^|[\s`$(])((?:[./\w-]+\/)?(?:bunx?|npm|pnpm|yarn|npx|go|cargo|make|python3?|gradlew?|mvnw?|tsc|mypy|pyright|pytest|vitest|jest|ctest))\b([^;`\n]*)/giu;

function target(argv: string[]): string {
  const executable = basename(argv[0] ?? "");
  const arguments_ = argv.slice(1);
  switch (executable) {
    case "npm": case "bun": case "pnpm": case "yarn":
      if (["run", "run-script", "exec", "x"].includes(arguments_[0] ?? "")) arguments_.shift();
      return arguments_.find(arg => !arg.startsWith("-")) ?? "";
    case "python": case "python3": return arguments_[0] === "-m" ? arguments_[1] ?? "" : "";
    case "npx": case "bunx": case "go": case "cargo": case "make": case "gradle": case "gradlew": case "mvn": case "mvnw":
      return arguments_.find(arg => !arg.startsWith("-")) ?? "";
    default: return executable;
  }
}

// This is a hint for the read-only reviewer. A worker's own report never passes a check.
export function unsupportedClaims(reply: string, workerEvidence: string[], evidence: CheckEvidence[]): string[] {
  const assertions = reply.split(clauses).flatMap(sentence => {
    // Keep shared predicates in "tests and build passed", split independently qualified claims.
    const parts = sentence.split(/,\s*|\s+and\s+/iu);
    const result: string[] = [];
    let pending = "";
    for (const part of parts) {
      pending += " " + part;
      if (succeeded.test(part) || qualified.test(part)) { result.push(pending); pending = ""; }
    }
    return [...result, pending];
  });
  return subjects.flatMap(subject => {
    if (!assertions.some(line => subject.mention.test(line) && succeeded.test(line) && !qualified.test(line))) return [];
    const runs = evidence.filter(item => "command" in item && subject.tool.test(target(item.command)));
    if (runs.length && runs.every(item => item.matched)) return [];
    const statuses = workerEvidence.flatMap(line => line.split(/;|\n|&&|\|\|/u)).flatMap(line => {
      const commands = [...line.matchAll(tools)].map(match =>
        target([match[1] ?? "", ...(match[2]?.trim().split(/\s+/u) ?? [])]));
      if (!commands.some(name => subject.tool.test(name))) return [];
      return [...line.matchAll(exitStatus)].map(match => Number(match[1]));
    });
    if (!runs.length && statuses.length && statuses.every(code => code === 0)) return [];
    return [subject.name + " 통과 주장에 대응하는 실행 명령·종료 결과가 없거나 서로 일치하지 않습니다."];
  });
}
