import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { desktopChecklist } from "../scripts/desktop-checklist";
import { mainHost, runnerSchema } from "../src/config";

const doc = readFileSync(new URL("../desktop/VALIDATION.md", import.meta.url), "utf8");

test("모든 데스크톱 제공자의 실행표는 공통 문서의 전체 ID를 같은 순서로 유지한다", () => {
  const ids = [...doc.matchAll(/^\|\s*([A-Z]+-\d+)\s*\|/gm)].map(match => match[1]);
  expect(ids.length).toBeGreaterThan(0);
  for (const provider of new Set([...mainHost.options, ...runnerSchema.options])) {
    const sheet = desktopChecklist(doc, provider);
    expect([...sheet.matchAll(/\*\*([A-Z]+-\d+)\*\*/g)].map(match => match[1])).toEqual(ids);
    expect(sheet).not.toContain("[x]");
    expect(sheet).not.toContain("통과 R");
  }
});

test("새 회귀 항목의 누락·중복과 근거 없는 판정을 거부하고 이전 실패와 제외 사유를 구분한다", () => {
  const lines = doc.split(/\r?\n/);
  const header = lines.findIndex(line => line.startsWith("| ID ") && line.includes(" codex "));
  const statuses: Record<string, string> = { codex: "실패 #123", claude: "제외 기능", omo: "보류 권한" };
  const cells = lines[header]!.split("|").slice(4, -1).map(name => statuses[name.trim()] ?? "미실행");
  const row = "| QA-99 | 재현 | 한 번만 실행 | " + cells.join(" | ") + " |";
  const insert = (value: string) => lines.toSpliced(header + 2, 0, value).join("\n");
  expect(desktopChecklist(insert(row), "codex")).toContain("[ ] **QA-99** 재현 → 한 번만 실행 (이전 실패 #123)");
  expect(desktopChecklist(insert(row), "claude")).toContain("(제외 기능) **QA-99**");
  expect(() => desktopChecklist(insert(row + "\n" + row), "agy")).toThrow("중복");
  for (const value of ["", "제외", "통과 R999999"]) {
    expect(() => desktopChecklist(insert(row.replace("보류 권한", value)), "codex")).toThrow("QA-99");
  }
  expect(() => desktopChecklist(insert(row.replace(" 보류 권한 |", "")), "omo")).toThrow("QA-99");
  expect(() => desktopChecklist(doc.replace(" codex |", ""), "agy")).toThrow("필요한 결과 열");
  expect(() => desktopChecklist(doc, "unknown")).toThrow("사용법");
});
