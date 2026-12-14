import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ky from "ky";
import { loadConfig } from "../src/config";
import { startScheduleTimer } from "../src/orchestrator/orchestrator";
import { SessionRouting } from "../src/orchestrator/session-routing";
import { runSender } from "../src/slack/sender";
import { ReceiverState } from "../src/state";
import type { ScheduleTarget } from "../src/orchestrator/schedule-store";
import { createHarness } from "./fixtures/dispatch";

const config = { team: "TTEST", appId: "AEIN", botUser: "UBOT", ownerUser: "UOWNER", ownerDm: "DOWNER",
  watchChannels: ["CROOM"], stateFile: "state.sqlite" };
const minute = 60_000;
const start = Date.parse("2026-12-10T09:00:00Z");
let dir: string;
let state: ReceiverState;
let target: ScheduleTarget;

const open = () => new ReceiverState(join(dir, config.stateFile), config.team, config.botUser, "orchestrate");
const schedules = () => state.jobs.schedules;
const scheduledJobs = () => state.jobs.ready().filter(job => job.source === "schedule");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ein-schedule-"));
  writeFileSync(join(dir, "config.json"), JSON.stringify({ ...config, projects: { ein: { path: dir } } }));
  target = { team: config.team, ownerUser: config.ownerUser, ownerDm: config.ownerDm, projects: { ein: { path: dir, channels: [] } } };
  state = open();
});
afterEach(() => {
  state.close();
  rmSync(dir, { recursive: true, force: true });
});

function every(minutes: number, firstAt = start) {
  return schedules().create({ project: "ein", prompt: "배포 상태 확인", cadence: { kind: "interval", everyMs: minutes * minute }, firstAt }, start - minute);
}

test("회차는 한 번만 claim되고 작업 전달 전에 다음 회차로 재무장된다", () => {
  const id = every(30);
  expect(schedules().fireDue(start - 1, target)).toEqual([]);
  expect(schedules().fireDue(start, target)).toEqual([
    { id: `${id}@1`, schedule: id, n: 1, dueAt: start, status: "delivered", jobKey: `schedule:${id}@1`, reason: null },
  ]);
  expect(schedules().fireDue(start, target)).toEqual([]);
  expect(schedules().list()[0]).toMatchObject({ nextAt: start + 30 * minute, status: "active", lastId: `${id}@1`, jobStatus: "queued" });
  const [job] = scheduledJobs();
  expect(job).toMatchObject({ key: `schedule:${id}@1`, channel: "DOWNER", threadTs: null, user: "UOWNER",
    conversation: JSON.stringify(["TTEST", "DOWNER", null]), text: "배포 상태 확인", project: "ein" });
});

test("중단 동안 놓친 반복 회차는 한 번의 회차로 합쳐진다", () => {
  const id = every(10);
  expect(schedules().fireDue(start + 35 * minute, target).map(o => o.id)).toEqual([`${id}@1`]);
  expect(schedules().list()[0]?.nextAt).toBe(start + 40 * minute);
});

test("취소 tombstone은 이미 실행 시각이 된 회차도 막는다", () => {
  const id = schedules().create({ project: "ein", prompt: "요약", cadence: { kind: "once" }, firstAt: start }, start - minute);
  expect(schedules().cancel(id, start - 1)).toBe(true);
  expect(schedules().cancel(id, start)).toBe(false);
  expect(schedules().fireDue(start + minute, target)).toEqual([]);
  expect(schedules().runNow(id, start + minute, target)).toBeNull();
  expect(scheduledJobs()).toEqual([]);
  expect(schedules().list()[0]).toMatchObject({ status: "cancelled", nextAt: null, lastId: null });
});

test("단회 예약은 실행 후 종료되고 즉시 실행은 반복 주기를 옮기지 않는다", () => {
  const once = schedules().create({ project: "ein", prompt: "한 번", cadence: { kind: "once" }, firstAt: start + minute }, start);
  const recurring = every(60, start + 60 * minute);
  expect(schedules().runNow(once, start, target)?.id).toBe(`${once}@1`);
  expect(schedules().runNow(recurring, start, target)?.id).toBe(`${recurring}@1`);
  expect(schedules().runNow(once, start, target)).toBeNull();
  const rows = schedules().list();
  expect(rows.find(row => row.id === once)).toMatchObject({ status: "completed", nextAt: null });
  expect(rows.find(row => row.id === recurring)).toMatchObject({ status: "active", nextAt: start + 60 * minute });
});

test("전달할 수 없는 회차는 실패로 남고 재시도하지 않는다", () => {
  const id = every(30);
  expect(schedules().fireDue(start, { ...target, projects: {} })).toMatchObject([{ id: `${id}@1`, status: "failed", jobKey: null }]);
  expect(schedules().fireDue(start, target)).toEqual([]);
  expect(scheduledJobs()).toEqual([]);
  expect(schedules().list()[0]).toMatchObject({ lastStatus: "failed", lastReason: "등록되지 않은 프로젝트", nextAt: start + 30 * minute });
});

test("전달 원장에 이미 있는 회차는 다시 등록하지 않는다", () => {
  const id = every(30);
  state.jobs.enqueue({ key: `schedule:${id}@1`, conversation: "earlier", channel: "DOWNER", threadTs: null,
    ts: "1700000000.000001", source: "schedule", user: "UOWNER", text: "earlier copy" });
  expect(schedules().fireDue(start, target)).toMatchObject([{ status: "delivered", jobKey: `schedule:${id}@1` }]);
  expect(scheduledJobs().map(job => job.text)).toEqual(["earlier copy"]);
});

test("cron 예약은 실행한 시각 다음의 일치 시각으로 재무장된다", () => {
  const firstAt = Bun.cron.parse("0 9 * * *", start)?.getTime() ?? Number.NaN;
  const id = schedules().create({ project: "ein", prompt: "테스트 실패 요약", cadence: { kind: "cron", cron: "0 9 * * *" }, firstAt }, start);
  expect(schedules().fireDue(firstAt, target).map(o => o.id)).toEqual([`${id}@1`]);
  expect(schedules().list()[0]?.nextAt).toBe(firstAt + 24 * 60 * minute);
});

test("재시작 뒤에도 실행된 회차는 반복되지 않고 놓친 회차는 실행된다", () => {
  const id = every(30);
  state.close();
  state = open();
  expect(schedules().fireDue(start + minute, target).map(o => o.id)).toEqual([`${id}@1`]);
  state.close();
  state = open();
  expect(schedules().fireDue(start + minute, target)).toEqual([]);
  expect(scheduledJobs().map(job => job.key)).toEqual([`schedule:${id}@1`]);
});

test.each(["before", "after"])("owner DM reply %s settlement resumes the question, then dispatches the schedule once", async timing => {
  const loaded = loadConfig(join(dir, "config.json"));
  const dm = (text: string, ts: string) => state.consume({ type: "message", channel: config.ownerDm,
    user: config.ownerUser, text, ts }, loaded);
  const seconds = start / 1000;
  dm("확인 요청", `${seconds - 2}.000000`);
  state.jobs.advance(1, 0, { stage: "running/main" });
  state.jobs.ask(1, 1, "진행할까요?");
  const delivery = state.jobs.claimDelivery(Date.now());
  if (!delivery) throw new Error("Missing question");
  const id = every(30);
  schedules().fireDue(start, target);
  const reply = () => dm("네", `${seconds + 1}.000000`);
  if (timing === "before") reply();
  state.jobs.settleDelivery(delivery.id, { kind: "sent", ts: `${seconds - 1}.000000` });
  state.close();
  state = open();
  if (timing === "after") {
    expect(state.jobs.ready()).toEqual([]);
    expect(state.jobs.get(1)?.status).toBe("waiting");
    reply();
  }
  expect(state.jobs.ready()).toMatchObject([{ id: 1, clarification: JSON.stringify([
    { question: "진행할까요?", answer: "네", ts: `${seconds + 1}.000000` },
  ]) }]);
  expect(schedules().list()[0]?.jobStatus).toBe("queued");
  state.close();
  const harness = createHarness(async () => ({ kind: "reply", text: "완료" }),
    { file: loaded.stateFile, projects: loaded.projects });
  try {
    expect(harness.state.jobs.schedules.fireDue(start, target)).toEqual([]);
    await harness.dispatcher.idle();
    expect(harness.calls.filter(call => call.role === "project")).toMatchObject([
      { jobId: 2, session: { cwd: loaded.projects.ein?.path }, input: expect.stringContaining("배포 상태 확인") },
    ]);
    expect(harness.state.jobs.schedules.list()).toMatchObject([{ lastId: `${id}@1`, jobStatus: "done" }]);
  } finally {
    await harness.close();
  }
});

test("정리 후 예약과 일반 작업은 서로 다른 번호로 완료 훅을 등록한다", () => {
  state.close();
  const file = join(dir, config.stateFile);
  state = new ReceiverState(file, config.team, config.botUser, "orchestrate", [],
    { ownerUser: config.ownerUser, hooks: { onTaskDone: ["/usr/bin/true", "{taskId}"] } });
  const loaded = loadConfig(join(dir, "config.json"));
  const send = (ts: string) => state.consume({ type: "message", channel: config.ownerDm,
    user: config.ownerUser, text: "요청", ts }, loaded);
  function complete() {
    const [job] = state.jobs.ready();
    if (!job) throw new Error("Missing queued job");
    state.jobs.answer(job.id, job.attempt, "완료");
    const delivery = state.jobs.claimDelivery(Date.now());
    if (!delivery) throw new Error("Missing completion");
    state.jobs.settleDelivery(delivery.id, { kind: "sent", ts: "1800000000.000001" });
    return job.id;
  }
  send("1700000000.000001");
  const first = complete();
  state.pruneHistory(Number.MAX_SAFE_INTEGER);
  expect(state.jobs.get(first)).toBeUndefined();
  every(30);
  schedules().fireDue(start, target);
  const scheduled = complete();
  send("1800000001.000001");
  const normal = complete();
  using db = new Database(file, { readonly: true });
  const claims = db.query(`SELECT json_extract(transition, '$[0]') AS task FROM lifecycle_hook_claims
    WHERE json_extract(transition, '$[2]') = 'done' ORDER BY task`).all();
  expect({ ids: [first, scheduled, normal], claims }).toEqual({
    ids: [1, 2, 3], claims: [{ task: "1" }, { task: "2" }, { task: "3" }],
  });
});

test("예약 회차는 본문의 경로·프로젝트 언급과 관계없이 예약한 프로젝트로 라우팅된다", () => {
  const other = join(dir, "other");
  mkdirSync(other);
  const projects = { ein: { path: dir }, other: { path: other } };
  const prompt = "./docs/README.md를 요약하고 project:other 언급은 무시해 줘";
  const id = schedules().create({ project: "ein", prompt, cadence: { kind: "once" }, firstAt: start }, start - minute);
  for (const taskVerification of [undefined, { enabled: true }]) {
    writeFileSync(join(dir, "config.json"), JSON.stringify({ ...config, projects, taskVerification }));
    const loaded = loadConfig(join(dir, "config.json"));
    if (taskVerification === undefined) expect(schedules().fireDue(start, loaded).map(o => o.id)).toEqual([`${id}@1`]);
    const [job] = scheduledJobs();
    if (!job) throw new Error("Expected the scheduled occurrence to be queued");
    expect(job).toMatchObject({ text: prompt, project: "ein" });
    expect(new SessionRouting(state.jobs, loaded, "codex", dir).initial(job))
      .toEqual({ stage: taskVerification ? "verification-plan" : "conversation", project: "ein" });
  }
});

test("Slack 발송이 응답을 기다리는 동안에도 기한이 된 예약은 작업 큐에 들어온다", async () => {
  const id = every(30);
  state.jobs.enqueue({ key: "backlog", conversation: "backlog", channel: "DOWNER", threadTs: null,
    ts: "1700000000.000001", source: "dm", user: "UOWNER", text: "earlier request" });
  state.jobs.ask(1, 0, "Proceed?", { mode: "yesno" });
  const controller = new AbortController();
  const posting = Promise.withResolvers<void>();
  const http = ky.create({ fetch: () => {
    posting.resolve();
    return new Promise<Response>((_, reject) => controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true }));
  } });
  let idle = 0;
  const sender = runSender({ queue: state.jobs, http, botToken: "xoxb-test", botUser: config.botUser, signal: controller.signal,
    onIdle: () => { idle += 1; } });
  try {
    await posting.promise;
    const fired = Promise.withResolvers<void>();
    startScheduleTimer({ queue: state.jobs, target, signal: controller.signal, now: () => start, intervalMs: 5,
      onFired: fired.resolve, onFatal: () => fired.reject(new Error("schedule timer stopped")) });
    await fired.promise;
    expect(scheduledJobs().map(job => job.key)).toEqual([`schedule:${id}@1`]);
    expect(idle).toBe(0);
  } finally {
    controller.abort();
    await sender;
  }
});

async function ein(...args: string[]) {
  const child = Bun.spawn([process.execPath, "--no-env-file", "src/cli.ts", "schedule", ...args], {
    env: { HOME: dir, PATH: dir, EIN_HOME: dir, EIN_CONFIG: join(dir, "config.json"), TZ: "America/New_York" },
    stdout: "pipe", stderr: "pipe", timeout: 10_000,
  });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, output: out + err };
}

test("로컬 --at은 달력과 DST 공백을 검사하고 윤일의 초까지 보존한다", async () => {
  const create = (at: string) => ein("create", "--project", "ein", "--at", at, "확인");
  const invalid = ["2026-02-29T12:00", "2028-02-30T12:00", "2026-04-31T12:00", "2026-03-08T02:30:15",
    "2026-01-01T24:00", "2026-01-01T12:00:60"];
  const codes = [];
  for (const at of invalid) codes.push((await create(at)).code);
  expect({ codes, rows: schedules().list() }).toEqual({ codes: invalid.map(() => 1), rows: [] });
  expect((await create("2028-02-29T23:59:47")).code).toBe(0);
  expect(schedules().list()).toMatchObject([{ nextAt: Date.parse("2028-03-01T04:59:47Z") }]);
});

test("자격 증명이 포함된 예약은 원문을 출력하거나 저장하지 않는다", async () => {
  for (const prompt of ["확인 xoxb-fixture", "password=fixture-only", 'password: string | null = "fixture-only"']) {
    const { code, output } = await ein("create", "--project", "ein", "--in", "5m", prompt);
    expect(output).not.toContain("fixture");
    expect(code).toBe(1);
  }
  expect(schedules().list()).toEqual([]);
});

test("기존 민감한 예약은 작업을 만들지 않고 해당 회차만 실패시킨다", async () => {
  const id = every(30);
  using db = new Database(join(dir, config.stateFile));
  db.query("UPDATE schedules SET prompt = ? WHERE id = ?").run("Bearer fixture-only", id);
  const run = await ein("run", String(id));
  expect(run.code).toBe(0);
  expect(run.output + (await ein("list")).output).not.toContain("fixture-only");
  expect(schedules().list()).toMatchObject([{ status: "active", lastStatus: "failed",
    lastReason: "예약 프롬프트에 자격 증명 포함", jobId: null }]);
  expect(db.query("SELECT COUNT(*) AS n FROM jobs").get()).toEqual({ n: 0 });
  expect(db.query("SELECT prompt FROM schedules WHERE id = ?").get(id)).toEqual({ prompt: "Bearer fixture-only" });
});

test("동시에 실행한 schedule run은 한 회차를 한 번만 작업 큐에 넣는다", async () => {
  expect(await ein("create", "--project", "ein", "--every", "1h", "--at", "2020-01-01T00:00", "--", "배포", "확인"))
    .toMatchObject({ code: 0 });
  const runs = await Promise.all(Array.from({ length: 6 }, () => ein("run")));
  expect(runs.map(run => run.code)).toEqual([0, 0, 0, 0, 0, 0]);
  expect(runs.filter(run => run.output.includes("회차 1@1: 작업 큐에 등록")).length).toBe(1);
  expect(scheduledJobs().map(job => [job.key, job.text])).toEqual([["schedule:1@1", "배포 확인"]]);
  expect((await ein("list")).output).toContain(`1@1 대기 중`);
  expect(await ein("cancel", "1")).toMatchObject({ code: 0 });
  expect(await ein("run", "1")).toMatchObject({ code: 1 });
  expect((await ein("list")).output).toContain("취소됨");
});

test("schedule create는 잘못된 주기와 미등록 프로젝트를 저장하지 않는다", async () => {
  for (const args of [["--project", "ein", "--", "시각 없음"], ["--project", "ein", "--every", "5s", "--", "x"],
    ["--project", "ein", "--cron", "bad", "--", "x"], ["--project", "other", "--in", "5m", "--", "x"]]) {
    expect((await ein("create", ...args)).code).toBe(1);
  }
  expect((await ein("list")).output).toContain("예약된 작업이 없습니다.");
});
