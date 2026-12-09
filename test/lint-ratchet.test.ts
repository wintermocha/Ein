import { expect, test } from "bun:test";
import { countViolations } from "../scripts/lint-ratchet-rules";
import { compareBaselines } from "../scripts/lint-ratchet";

const file = "test/example.test.ts";

test("같은 파일·규칙의 건수가 늘면 실패하고 새 파일의 기준은 0건이다", () => {
  const other = "test/new.test.ts";
  const baseline = { [file]: { fixedWait: 1 } };
  expect(compareBaselines({ [file]: { fixedWait: 2 }, [other]: { moduleMock: 1 } }, baseline, baseline)).toEqual([
    { kind: "increase", file, rule: "fixedWait", count: 2, limit: 1 },
    { kind: "increase", file: other, rule: "moduleMock", count: 1, limit: 0 },
  ]);
});

test("파일 삭제나 마지막 위반 제거 뒤에는 기준선을 함께 낮춰야 한다", () => {
  const baseline = { [file]: { fixedWait: 1 } };
  expect(compareBaselines({}, baseline, baseline)).toEqual([
    { kind: "decrease", file, rule: "fixedWait", count: 0, limit: 1 },
  ]);
  expect(compareBaselines({}, {}, baseline)).toEqual([]);
});

test("현재 코드와 건수가 같아도 기준선을 올리면 실패한다", () => {
  const baseline = { [file]: { disableComment: 1 } };
  expect(compareBaselines(baseline, baseline, { [file]: { fixedWait: 1 } })).toEqual([
    { kind: "raisedBaseline", file, rule: "disableComment", count: 1, limit: 0 },
  ]);
});

test("문자열·정규식은 무시하고 파일 앞, 줄 끝, 블록 및 EOF의 비활성화 주석을 집계한다", () => {
  expect(countViolations(file, `// @ts-nocheck
    const message = "// eslint-disable";
    const template = \`/* biome-ignore-all */\`;
    const pattern = /https?:\\/\\//;
    await Bun["sleep"](350); // eslint-disable-line no-await-in-loop
    /** oxlint-disable-next-line no-debugger */
    debugger;
    /*
     * @ts-expect-error
     * lint-ratchet: ignore fixedWait
     */
    run();
    // biome-ignore-all lint: temporary
  `)).toEqual({ fixedWait: 1, disableComment: 6 });
});

test("소스 구문에서 실패 은폐와 모듈 모킹을 별도로 집계한다", () => {
  expect(countViolations("src/example.ts", `
    mock
      ["module"]("./dependency", factory);
    try { await run(); } catch (error) { if (isFlaky(error)) return; throw error; }
    await run().catch(() => undefined);
    await run().catch(error => { throw error; });
    test.skip("unconditional", run);
    test.skipIf(process.platform === "win32")("platform-dependent", run);
    test("retried", run, { retry: 2 });
  `)).toEqual({ hiddenFailure: 4, moduleMock: 1 });
});

test("타이머로만 완료되는 Promise는 기다림으로 집계하되 취소 타이머는 제외한다", () => {
  expect(countViolations(file, `
    await new Promise(resolve => setTimeout(resolve, 350));
    setTimeout(() => controller.abort(), 20);
  `)).toEqual({ fixedWait: 1 });
});

test.each([
  ["상태와 데드라인", "while (!existsSync(ready) && Date.now() < deadline) await Bun.sleep(20);", {}],
  ["상태와 반복 상한", "for (let i = 0; i < 50 && !existsSync(ready); i++) await Bun.sleep(20);", {}],
  ["상태만 있음", "while (!existsSync(ready)) await Bun.sleep(20);", { fixedWait: 1 }],
  ["상한만 있음", "while (Date.now() < deadline) await Bun.sleep(20);", { fixedWait: 1 }],
  ["폴링 간격이 김", "while (!ready() && Date.now() < deadline) await Bun.sleep(350);", { fixedWait: 1 }],
  ["반복 상한과 상태 break", "for (let i = 0; i < 50; i++) { if (ready()) break; await Bun.sleep(20); }", {}],
  ["시계 비교만 두 번", "while (Date.now() < deadline && performance.now() < cap) await Bun.sleep(20);", { fixedWait: 1 }],
  ["반복 상한과 시계 break", "for (let i = 0; i < 50; i++) { if (Date.now() >= deadline) break; await Bun.sleep(20); }", { fixedWait: 1 }],
  ["시간 제한 신호로 취소 확인", `const deadline = AbortSignal.timeout(4000);
    while (!existsSync(ready)) { deadline.throwIfAborted(); await Bun.sleep(20); }`, {}],
  ["시간 제한이 포함된 신호 조합", `const deadline = AbortSignal.any([signal, AbortSignal.timeout(4000)]);
    while (!existsSync(ready)) { deadline.throwIfAborted(); await Bun.sleep(20); }`, {}],
  ["시간 제한 없는 AbortController", `const controller = new AbortController();
    while (!existsSync(ready)) { controller.signal.throwIfAborted(); await Bun.sleep(20); }`, { fixedWait: 1 }],
  ["시간 제한 없는 신호 조합", `const deadline = AbortSignal.any([signal, other]);
    while (!existsSync(ready)) { deadline.throwIfAborted(); await Bun.sleep(20); }`, { fixedWait: 1 }],
  ["호출자가 넘긴 신호", `async function poll(signal: AbortSignal) {
    while (!existsSync(ready)) { signal.throwIfAborted(); await Bun.sleep(20); }
  }`, { fixedWait: 1 }],
])("준비 폴링은 짧은 대기와 상태·상한을 함께 요구한다: %s", (_label, code, counts) => {
  expect(countViolations(file, code)).toEqual(counts);
});

const failOpen = "// lint-ratchet: fail-open -- Auxiliary read path must not interrupt the main task.";
const tryCatch = (comment: string) => `try { await run(); } catch (error) {\n${comment}\nreturn undefined;\n}`;

test.each([
  ["src try/catch의 첫 줄 주석", "src/example.ts", tryCatch(failOpen), {}],
  ["src .catch 바로 위 주석", "src/example.ts", `${failOpen}\nawait run().catch(() => undefined);`, {}],
  ["test 파일은 계속 집계", "test/example.test.ts", tryCatch(failOpen), { hiddenFailure: 1 }],
  ["근거 없는 주석", "src/example.ts", tryCatch("// lint-ratchet: fail-open --"), { hiddenFailure: 1 }],
  ["두 줄 떨어진 주석", "src/example.ts", `${failOpen}\n\nawait run().catch(() => undefined);`, { hiddenFailure: 1 }],
])("fail-open 예외는 src 구문과 근거 주석이 모두 필요하다: %s", (_label, path, code, counts) => {
  expect(countViolations(path, code)).toEqual(counts);
});

const reason = "// lint-ratchet: delay-fixture -- Keep the fixture pending until cancellation.";

test.each([
  ["타임아웃 응답", `server(async () => {\n${reason}\nawait Bun.sleep(100);\nreturn new Response();\n});`, {}],
  ["응답에 근거 없음", "server(async () => { await Bun.sleep(100); return new Response(); });", { fixedWait: 1 }],
  ["모의 자식 프로세스", `run({\n${reason}\nargv: [process.execPath, "-e", "await Bun.sleep(30_000)"],\n});`, {}],
  ["자식 지연에 근거 없음", `run({ argv: [process.execPath, "-e", "await Bun.sleep(30_000)"] });`, { fixedWait: 1 }],
  ["일반 대기에 주석 추가", `${reason}\nawait Bun.sleep(350);`, { fixedWait: 1 }],
])("지연 예외는 근거와 픽스처 구문이 모두 필요하다: %s", (_label, code, counts) => {
  expect(countViolations(file, code)).toEqual(counts);
});
