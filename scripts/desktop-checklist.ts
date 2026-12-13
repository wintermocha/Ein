import { readFileSync } from "node:fs";
import { mainHost, runnerSchema } from "../src/config";

const providers = [...new Set<string>([...mainHost.options, ...runnerSchema.options])];
const usage = "사용법: bun scripts/desktop-checklist.ts " + providers.join("|");

export function desktopChecklist(markdown: string, provider: string): string {
  if (!providers.includes(provider)) throw new Error(usage);

  const records = new Set<string>();
  for (const [, id] of markdown.matchAll(/^- \*\*(R\d+)\*\* /gm)) {
    if (!id || records.has(id)) throw new Error("실행 기록 번호가 중복됐습니다. " + id);
    records.add(id);
  }
  const seen = new Set<string>();
  const output = [
    "# Ein Desktop 검증 · " + provider, "",
    "날짜 / 커밋 / OS / Herdr / CLI 버전 / 모델 / 실행 경로", "",
    "준비 절차와 판정은 [공통 테스트 목록](desktop/VALIDATION.md)을 따르세요. 결과와 근거는 같은 ID에 기록하세요.",
  ];

  // Only the two case tables are executable. Keep skipped cases visible on every sheet.
  const tables = markdown.trim().split(/\r?\n\s*\r?\n/).filter(block => block.startsWith("|"));
  if (tables.length !== 2) throw new Error("공통 검증과 제공자별 검증 표를 확인하세요.");
  for (const [index, block] of tables.entries()) {
    const [header, divider, ...rows] = block.split(/\r?\n/).map(line => line.split("|").slice(1, -1).map(cell => cell.trim()));
    const columns = index === 0 ? ["결과"] : providers;
    if (!header || header.slice(0, 3).join("/") !== "ID/실행 방법/통과 기준"
      || header.slice(3).sort().join("/") !== [...columns].sort().join("/")
      || divider?.length !== header.length || !divider.every(cell => /^:?-{3,}:?$/.test(cell)) || !rows.length) {
      throw new Error("검증 표의 열을 확인하세요. 필요한 결과 열은 " + columns.join(", ") + "입니다.");
    }
    const resultColumn = header.indexOf(index === 0 ? "결과" : provider);
    output.push("", index === 0 ? "## 공통 검증" : "## 제공자별 검증", "");
    for (const row of rows) {
      const [id, action, expected] = row;
      if (!id || !/^[A-Z]+-\d+$/.test(id) || seen.has(id) || !action || !expected || row.length !== header.length) {
        throw new Error("검증 ID 중복 또는 필수 항목 누락 " + (id || "(ID 없음)"));
      }
      seen.add(id);
      for (const status of row.slice(3)) {
        if (status === "미실행" || /^(실패 #\d+|(?:보류|제외) .+)$/.test(status)) continue;
        if (status.startsWith("통과 ") && records.has(status.slice(3))) continue;
        throw new Error(id + "의 판정과 실행 기록을 확인하세요. " + status);
      }
      const result = row[resultColumn]!;
      const mark = result.startsWith("제외 ") ? "(" + result + ")" : "[ ]";
      const pending = /^(실패|보류) /.test(result) ? " (이전 " + result + ")" : "";
      output.push("- " + mark + " **" + id + "** " + action + " → " + expected + pending);
    }
  }
  return output.join("\n").replaceAll("](../", "](");
}

if (import.meta.main) {
  const [provider, ...rest] = process.argv.slice(2);
  if (!provider || rest.length || !providers.includes(provider)) {
    console.error(usage);
    process.exitCode = 1;
  } else {
    const doc = readFileSync(new URL("../desktop/VALIDATION.md", import.meta.url), "utf8");
    console.log(desktopChecklist(doc, provider));
  }
}
