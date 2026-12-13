import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { desktopChecklist } from "../scripts/desktop-checklist";
import { liveChecklist } from "../scripts/live-checklist";
import { mainHost, runnerSchema } from "../src/config";

const doc = readFileSync(new URL("../docs/live-verification.md", import.meta.url), "utf8");
const providers = [...new Set([...mainHost.options, ...runnerSchema.options])];
const ids = (sheet: string) => [...sheet.matchAll(/^- .*?\*\*([A-Z]+-?\d+)\*\*/gm)].map(match => match[1]);

test("통합 전 양쪽 문서의 ID는 원래 경로에서 계속 조회할 수 있다", () => {
  const cli = new Set(ids(liveChecklist(doc, "codex", "cli")));
  const desktop = new Set(ids(desktopChecklist(doc, "codex")));
  for (const [group, end] of Object.entries({ A: 4, B: 4, C: 9, D: 4, E: 7, F: 2 })) {
    for (let n = 1; n <= end; n++) expect(cli).toContain(group + n);
  }
  const original = {
    AUTO: 5, BUILD: 1, APP: 4, MEM: 3, OPS: 3, CUE: 2, SETUP: 2, HOME: 4, RECALL: 2, TASK: 3, DM: 6, TUI: 4,
  };
  for (const [group, end] of Object.entries(original)) {
    for (let n = 1; n <= end; n++) expect(desktop).toContain(group + "-" + String(n).padStart(2, "0"));
  }
});

test("모든 제공자와 실행 경로가 같은 원본에서 빠짐없이 새 실행표를 만든다", () => {
  const cases = [...doc.matchAll(/^\|\s*([A-Z]+-?\d+)\s*\|\s*(CLI|Desktop)\s*\|/gm)];
  for (const provider of providers) {
    const all = liveChecklist(doc, provider, "all");
    expect(ids(all)).toEqual(cases.map(match => match[1]));
    expect(all).not.toContain("[x]");
    expect(all).not.toContain("통과 R");
    for (const surface of ["cli", "desktop"] as const) {
      const expected = cases.filter(match => match[2]?.toLowerCase() === surface).map(match => match[1]);
      expect(expected.length).toBeGreaterThan(0);
      const sheet = liveChecklist(doc, provider, surface);
      expect(ids(sheet)).toEqual(expected);
      if (surface === "desktop") expect(desktopChecklist(doc, provider)).toBe(sheet);
    }
  }
});

test("새 회귀 항목은 모든 제공자 열을 요구하고 경로가 달라도 중복 ID와 잘못된 판정을 거부한다", () => {
  const lines = doc.split(/\r?\n/);
  const header = lines.findIndex(line => line.startsWith("| ID ") && line.includes(" codex "));
  const statuses: Record<string, string> = { codex: "실패 #123", claude: "제외 기능", omo: "보류 권한" };
  const cells = lines[header]!.split("|").slice(5, -1).map(name => statuses[name.trim()] ?? "미실행");
  const row = "| QA-99 | Desktop | 재현 | 한 번만 실행 | " + cells.join(" | ") + " |";
  const insert = (value: string) => lines.toSpliced(header + 2, 0, value).join("\n");
  expect(desktopChecklist(insert(row), "codex")).toContain("[ ] **QA-99** 재현 → 한 번만 실행 (이전 실패 #123)");
  expect(desktopChecklist(insert(row), "claude")).toContain("(제외 기능) **QA-99**");
  expect(() => desktopChecklist(insert(row + "\n" + row.replace("Desktop", "CLI")), "agy")).toThrow("중복");
  for (const value of ["", "제외", "통과 R999999", "일부 통과", "관찰"]) {
    expect(() => liveChecklist(insert(row.replace("보류 권한", value)), "codex", "cli")).toThrow("QA-99");
  }
  expect(() => desktopChecklist(insert(row.replace(" 보류 권한 |", "")), "omo")).toThrow("QA-99");
  expect(() => desktopChecklist(doc.replace(" codex |", ""), "agy")).toThrow("필요한 결과 열");
  expect(() => desktopChecklist(doc, "unknown")).toThrow("사용법");
  expect(() => liveChecklist(insert(row.replace("Desktop", "other")), "agy", "all")).toThrow("QA-99");
});
