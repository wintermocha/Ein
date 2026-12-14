import { Database } from "bun:sqlite";
import { realpathSync } from "node:fs";
import { einCommand } from "../cli-invocation";
import { loadConfig, projectId, SetupError, type Config } from "../config";
import { checkReceiverIdentity, hasPrivateStateFile, StateError } from "../state-file";
import { ScheduleStore, type Occurrence, type ScheduleInput, type ScheduleSummary } from "./schedule-store";

const usage = `사용법: ${einCommand} schedule create --project ID (--at 시각 | --in 기간 | --every 기간 | --cron "분 시 일 월 요일") [--] 프롬프트
  ${einCommand} schedule list | cancel <예약 번호> | run [예약 번호]
시각은 2026-12-10T09:00처럼 로컬 시각으로, 기간은 30m·2h·1d처럼 분(m)·시간(h)·일(d) 단위로 적습니다.
--every와 --at 또는 --in을 함께 쓰면 첫 실행 시각을 지정합니다. 예약 결과는 설정한 ownerDm으로 받습니다.`;
const createFlags = ["--project", "--at", "--in", "--every", "--cron"];
const positiveId = (value?: string) => value && /^[1-9]\d*$/u.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : undefined;
const clock = (ms: number) => new Date(ms).toLocaleString("sv-SE");

function duration(value: string): number {
  const match = /^([1-9]\d{0,5})([mhd])$/u.exec(value);
  const unit = match?.[2] === "m" ? 60_000 : match?.[2] === "h" ? 3_600_000 : match?.[2] === "d" ? 86_400_000 : undefined;
  if (!match || unit === undefined) throw new SetupError(usage);
  return Number(match[1]) * unit;
}

function localTime(value: string): number {
  const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/u.exec(value);
  if (parts) {
    // Parsing can silently roll an impossible date or a skipped DST hour forward.
    const date = new Date(value);
    if (date.getFullYear() === Number(parts[1]) && date.getMonth() + 1 === Number(parts[2])
      && date.getDate() === Number(parts[3]) && date.getHours() === Number(parts[4])
      && date.getMinutes() === Number(parts[5]) && date.getSeconds() === Number(parts[6] ?? 0)) {
      return date.getTime();
    }
  }
  throw new SetupError("시각은 2026-12-10T09:00처럼 유효한 로컬 시각으로 적으세요.");
}

function cronStart(expression: string, now: number): number {
  let next: Date | null;
  try {
    next = Bun.cron.parse(expression, now);
  } catch (cause) {
    throw new SetupError("cron 식은 '분 시 일 월 요일' 다섯 칸으로 적으세요.", { cause });
  }
  if (!next) throw new SetupError("cron 식과 일치하는 실행 시각이 없습니다.");
  return next.getTime();
}

function parseCreate(args: string[], now: number): ScheduleInput {
  const options = new Map<string, string>();
  const rest = [...args];
  while (rest[0]?.startsWith("--")) {
    const flag = rest.shift();
    if (flag === "--") break;
    const value = rest.shift();
    if (flag === undefined || !createFlags.includes(flag) || value === undefined || options.has(flag)) throw new SetupError(usage);
    options.set(flag, value);
  }
  const project = projectId.safeParse(options.get("--project")).data;
  const prompt = rest.join(" ").trim();
  const [at, after, every, cron] = ["--at", "--in", "--every", "--cron"].map(flag => options.get(flag));
  const starts = [at, after].filter(value => value !== undefined).length;
  if (!project || !prompt || starts > 1 || (every !== undefined && cron !== undefined) || (cron !== undefined && starts > 0)) {
    throw new SetupError(usage);
  }
  const start = at !== undefined ? localTime(at) : after !== undefined ? now + duration(after) : undefined;
  if (cron !== undefined) return { project, prompt, cadence: { kind: "cron", cron }, firstAt: cronStart(cron, now) };
  if (every !== undefined) {
    const everyMs = duration(every);
    return { project, prompt, cadence: { kind: "interval", everyMs }, firstAt: start ?? now + everyMs };
  }
  if (start === undefined) throw new SetupError(usage);
  return { project, prompt, cadence: { kind: "once" }, firstAt: start };
}

/** A second connection beside a live receiver: short write transactions, waiting briefly for its lock. */
function withStore<T>(config: Config, use: (store: ScheduleStore | null) => T, expected?: { project: string; id: number }): T {
  try {
    using db = hasPrivateStateFile(config.stateFile) ? new Database(config.stateFile, { readwrite: true, strict: true }) : null;
    db?.exec("PRAGMA busy_timeout = 2000");
    const ready = db?.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'jobs'").get();
    if (!db || !ready) return use(null);
    checkReceiverIdentity(db, config.team, config.botUser);
    const store = new ScheduleStore(db);
    if (!expected) return use(store);
    // Keep the ownership check and the mutation under the same write lock.
    return db.transaction(() => {
      if (!db.query("SELECT 1 FROM schedules WHERE id = ? AND project = ?").get(expected.id, expected.project)) {
        throw new SetupError("선택한 프로젝트의 예약을 확인하세요.");
      }
      return use(store);
    }).immediate();
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "SQLITE_BUSY") {
      throw new StateError("상태 파일이 잠겨 있습니다. 잠시 후 다시 실행하세요.");
    }
    throw error;
  }
}

function prepared(store: ScheduleStore | null): ScheduleStore {
  if (!store) throw new SetupError(`먼저 ${einCommand} orchestrate를 한 번 실행해 상태 파일을 준비하세요.`);
  return store;
}

function cadenceLabel(row: ScheduleSummary): string {
  switch (row.kind) {
    case "once": return "1회";
    case "interval": return `${(row.everyMs ?? 0) / 60_000}분마다`;
    case "cron": return `cron ${row.cron ?? ""}`;
    default: return row.kind satisfies never;
  }
}

function lastLabel(row: ScheduleSummary): string {
  if (row.lastId === null) return "-";
  if (row.lastStatus === "failed") return `${row.lastId} 실패: ${row.lastReason ?? "사유 없음"} (재시도하지 않음)`;
  const job = row.jobId === null ? "" : ` · ${einCommand} jobs show ${row.jobId}`;
  switch (row.jobStatus) {
    case "queued": return `${row.lastId} 대기 중${job}`;
    case "active": return `${row.lastId} 실행 중${job}`;
    case "waiting": return `${row.lastId} 사용자 응답 대기${job}`;
    case "done": return `${row.lastId} 완료${job}`;
    case "held": return `${row.lastId} 보류, 운영자 확인 필요${job}`;
    default: return `${row.lastId} 작업 기록 없음, 운영자 확인 필요`;
  }
}

function report(occurrence: Occurrence): string {
  return occurrence.status === "delivered"
    ? `회차 ${occurrence.id}: 작업 큐에 등록했습니다.`
    : `회차 ${occurrence.id}: ${occurrence.reason ?? "전달 실패"}로 실행하지 않았습니다. 이 회차는 재시도하지 않습니다.`;
}

export function scheduleCommand(configPath: string, args: string[], scope?: { project: string; cwd: string }): void {
  const [command, ...rest] = args;
  if (command === undefined || command === "--help" || command === "-h") {
    console.log(usage);
    return;
  }
  const now = Date.now();
  const id = positiveId(rest[0]);
  if (scope && command !== "create" && (!id || (command !== "run" && command !== "cancel"))) throw new SetupError(usage);
  const expected = scope && id ? { project: scope.project, id } : undefined;
  function readConfig() {
    const config = loadConfig(configPath);
    if (scope) {
      const folder = config.projects[scope.project]?.path;
      if (!folder || realpathSync(folder) !== scope.cwd) throw new SetupError("Slack 프로젝트의 작업 폴더를 확인하세요.");
    }
    return config;
  }
  switch (command) {
    case "create": {
      const input = parseCreate(rest, now);
      const config = readConfig();
      if ((scope && input.project !== scope.project) || !Object.hasOwn(config.projects, input.project)) throw new SetupError("등록된 프로젝트 ID를 지정하세요.");
      if (!config.ownerDm) throw new SetupError("예약 결과를 받을 수 있게 설정 파일에 ownerDm을 지정하세요.");
      const created = withStore(config, store => prepared(store).create(input, now));
      console.log(`예약 #${created}을 만들었습니다. 첫 실행: ${clock(input.firstAt)}`);
      return;
    }
    case "list": {
      if (rest.length) throw new SetupError(usage);
      const rows = withStore(loadConfig(configPath), store => store?.list() ?? []);
      if (!rows.length) {
        console.log("예약된 작업이 없습니다.");
        return;
      }
      const states = { active: "활성", cancelled: "취소됨", completed: "종료" };
      console.log("번호\t프로젝트\t주기\t다음 실행\t상태\t최근 회차");
      for (const row of rows) {
        console.log([row.id, row.project, cadenceLabel(row), row.nextAt === null ? "-" : clock(row.nextAt),
          states[row.status], lastLabel(row)].join("\t"));
      }
      return;
    }
    case "cancel": {
      if (rest.length !== 1 || id === undefined) throw new SetupError(usage);
      if (!withStore(readConfig(), store => prepared(store).cancel(id, now), expected)) {
        throw new SetupError(`취소할 수 있는 예약 #${id}이 없습니다.`);
      }
      console.log(`예약 #${id}을 취소했습니다. 이후 회차는 실행하지 않습니다.`);
      return;
    }
    case "run": {
      if (rest.length > 1 || (rest.length === 1 && id === undefined)) throw new SetupError(usage);
      const config = readConfig();
      const fired = withStore(config, store => {
        const ready = prepared(store);
        if (id === undefined) return ready.fireDue(now, config);
        const one = ready.runNow(id, now, config);
        if (!one) throw new SetupError(`실행할 수 있는 예약 #${id}이 없습니다.`);
        return [one];
      }, expected);
      console.log(fired.length ? fired.map(report).join("\n") : "실행 시각이 된 예약이 없습니다.");
      return;
    }
    default:
      throw new SetupError(usage);
  }
}
