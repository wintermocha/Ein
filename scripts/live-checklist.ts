import { readFileSync } from "node:fs";
import { mainHost, runnerSchema } from "../src/config";

const providers = [...new Set<string>([...mainHost.options, ...runnerSchema.options])];
const usage = "사용법: bun scripts/live-checklist.ts " + providers.join("|") + " [all|cli|desktop]";
type Surface = "all" | "cli" | "desktop";

function cells(line: string) {
  return line.trim().split("|").slice(1, -1).map(value => value.trim());
}

export function liveChecklist(markdown: string, provider: string, surface: Surface = "all"): string {
  if (!providers.includes(provider)) throw new Error(usage);
  const records = new Set<string>();
  for (const [, id] of markdown.matchAll(/^- \*\*(R\d+)\*\* /gm)) {
    if (!id || records.has(id)) throw new Error("실행 기록 번호가 중복됐습니다. " + id);
    records.add(id);
  }
  const seen = new Set<string>();
  const output = [
    "# Ein 실사용 검증 · " + provider + " · " + surface, "",
    "날짜 / 커밋 / OS / Herdr / CLI 버전 / 모델 / 실행 경로", "",
    "준비와 판정은 [공통 테스트 목록](docs/live-verification.md)을 따르세요. 결과와 근거는 같은 ID에 기록하세요.",
  ];

  let header: string[] = [];
  let section = "";
  let emitted = 0;
  for (const line of markdown.split(/\r?\n/)) {
    if (!line.startsWith("|")) {
      header = [];
      if (line.startsWith("## ")) section = line;
      continue;
    }
    const row = cells(line);
    const [id, route, action, expected] = row;
    if (id === "ID") {
      const columns = row[4] === "결과" ? ["결과"] : providers;
      if (row.slice(0, 4).join("/") !== "ID/경로/실행 방법/통과 기준"
        || row.slice(4).sort().join("/") !== [...columns].sort().join("/")) {
        throw new Error("검증 표의 필요한 결과 열을 확인하세요. " + columns.join(", "));
      }
      header = row;
      continue;
    }
    if (!header.length && !/^[A-Z]+-?\d+$/.test(id ?? "")) continue;
    if (row.length === header.length && row.every(cell => /^:?-{3,}:?$/.test(cell))) continue;
    if (!id || !/^[A-Z]+-?\d+$/.test(id) || seen.has(id) || (route !== "CLI" && route !== "Desktop")
      || !action || !expected || row.length !== header.length) {
      throw new Error("검증 ID 중복 또는 경로·필수 항목 오류 " + (id || "(ID 없음)"));
    }
    seen.add(id);
    for (const status of row.slice(4)) {
      if (status === "미실행" || /^(실패 #\d+|(?:보류|제외) .+)$/.test(status)) continue;
      const ref = /^(?:통과|일부 통과|관찰) (R\d+)$/.exec(status)?.[1];
      if (!ref || !records.has(ref)) throw new Error(id + "의 판정과 실행 기록을 확인하세요. " + status);
    }
    if (surface !== "all" && surface !== route.toLowerCase()) continue;
    if (section) {
      output.push("", section, "");
      section = "";
    }
    const result = row[header[4] === "결과" ? 4 : header.indexOf(provider)]!;
    const mark = result.startsWith("제외 ") ? "(" + result + ")" : "[ ]";
    const pending = /^(실패|보류|일부 통과|관찰) /.test(result) ? " (이전 " + result.replace(" R", " · R") + ")" : "";
    const label = surface === "all" ? " · " + route : "";
    output.push("- " + mark + " **" + id + "** " + action + " → " + expected + pending + label);
    emitted++;
  }
  if (!emitted) throw new Error("검증 항목을 찾지 못했습니다. " + surface);
  return output.join("\n").replaceAll("](../", "](");
}

export function printChecklist(desktopOnly = false) {
  const [provider, surface = desktopOnly ? "desktop" : "all", ...rest] = process.argv.slice(2);
  const help = desktopOnly ? "사용법: bun scripts/desktop-checklist.ts " + providers.join("|") : usage;
  if (provider === "--help") {
    console.log(help);
  } else if (!provider || !providers.includes(provider) || rest.length || (desktopOnly && process.argv.length > 3)
    || (surface !== "all" && surface !== "cli" && surface !== "desktop")) {
    console.error(help);
    process.exitCode = 1;
  } else {
    const doc = readFileSync(new URL("../docs/live-verification.md", import.meta.url), "utf8");
    console.log(liveChecklist(doc, provider, surface));
  }
}

if (import.meta.main) printChecklist();
