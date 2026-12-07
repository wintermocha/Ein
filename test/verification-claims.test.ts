import { expect, test } from "bun:test";
import type { CheckEvidence } from "../src/orchestrator/task-checks";
import { unsupportedClaims } from "../src/orchestrator/verification-claims";

function result(command: string[], exitCode = 0): CheckEvidence {
  return { command, exitCode, matched: exitCode === 0, stdout: "", stderr: "" };
}
const subjects = (reply:string, worker: string[] = [], evidence: CheckEvidence[] = []) =>
  unsupportedClaims(reply, worker, evidence).map(message => message.split(" ")[0]);

test("a success claim needs evidence for that particular kind of work", () => {
  expect(subjects("All tests passed with no failures.")).toEqual(["테스트"]);
  expect(subjects("테스트는 통과했습니다.", ["bun test failed; git status exit 0"])).toEqual(["테스트"]);
  expect(subjects("Tests and build passed.", [], [result(["bun","test"])])).toEqual(["빌드"]);
  expect(subjects("테스트는 통과했고 빌드는 미실행입니다.", [], [result(["echo","test"])])).toEqual(["테스트"]);
  expect(subjects("타입 검사 완료", [], [result(["bun","run","typecheck"])] )).toEqual([]);
  expect(subjects("Build succeeded.", ["`npm run build` exit code 0"])).toEqual([]);
  expect(subjects("Build succeeded.", ["npm run build", "Tests passed"])).toEqual(["빌드"]);
  expect(subjects("Build succeeded.", ["npm run build exited 1"])).toEqual(["빌드"]);
  expect(subjects("Build succeeded.", ["npm run build exited 0"], [result(["npm","run","build"],1)])).toEqual(["빌드"]);
});

test("deferred, failed or negative statements don't mask adjacent positive claims", () => {
  expect(subjects("Tests passed, build not run.")).toEqual(["테스트"]);
  expect(subjects("빌드는 보류했고 타입검사는 완료했습니다.")).toEqual(["타입검사"]);
  expect(subjects("테스트는 아직 실행하지 않았습니다. Build didn't pass.")).toEqual([]);
  expect(subjects("테스트 통과 여부는 미확인입니다.")).toEqual([]);
  expect(subjects("작업을 완료했습니다.")).toEqual([]);
});
