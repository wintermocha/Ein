import { v_flex, h_flex, InputState } from "gpui-base";
import { checking } from "herdr";

const row = (...children) => h_flex().items_center().flex_wrap().gap(6).children(children);
const column = () => v_flex().w_full().gap(8);
const pages = ["slack", "tasks", "tools"];
const slackProject = id => /^[a-z][a-z0-9_-]{0,63}$/.test(id) && id !== "constructor";
const cadence = { in: "한 번", every: "반복", at: "시각", cron: "Cron" };
const key = project => JSON.stringify([project?.id, project?.root]);

export function initOperations(view) {
  view.ops = { busy: false };
  resetInputs(view);
}

function resetInputs(view) {
  const inputs = {
    session: InputState.new({ placeholder: "세션 이름" }),
    task: InputState.new({ placeholder: "맡길 작업을 입력하세요" }),
    model: InputState.new({ placeholder: "모델 ID (선택)" }),
    effort: InputState.new({ placeholder: "추론 강도 (선택)" }),
    at: InputState.new({ placeholder: "현지 시각 · YYYY-MM-DDTHH:mm" }),
    cron: InputState.new({ placeholder: "분 시 일 월 요일 · 0 9 * * 1-5" }),
    taskId: InputState.new({ placeholder: "Slack 작업 ID (UUID)" }),
    delay: InputState.new({ placeholder: "예: 30m, 2h, 1d" }),
    prompt: InputState.new({ placeholder: "예약할 작업을 입력하세요" }),
  };
  view.ops.inputs = inputs;
  for (const input of Object.values(inputs)) {
    input.on("change", (_, cx) => {
      view.ops.confirm = null;
      cx.notify();
    });
  }
}

function serviceStatus(stdout) {
  if (stdout.includes("설치되어 있지 않습니다")) return "미설치";
  if (stdout.includes("등록되지 않았습니다")) return "등록 안 됨";
  return /^\s*state = running\s*$/m.test(stdout) ? "실행 중" : "등록됨 · 실행 상태 미확인";
}

// Read only the columns we show. The CLI's other fields can contain private details.
function entries(stdout, id, schedules) {
  const rows = [];
  for (const line of stdout.split("\n")) {
    const [number, project, label, next, status] = line.split("\t");
    if (project !== id || !/^[1-9]\d*$/.test(number) || !label) continue;
    if (schedules && !["활성", "취소됨", "종료"].includes(status)) continue;
    rows.push({ number, label, next, status });
  }
  return rows;
}

export function refreshOperations(view, cx) {
  const { ops, project, page } = view;
  if (key(project) !== ops.key) {
    if (ops.key !== undefined) {
      // Do not carry the previous folder’s undo history into another project.
      for (const input of Object.values(ops.inputs)) input.release();
      resetInputs(view);
    }
    ops.key = key(project);
    ops.data = {};
    ops.result = {};
    ops.cadence = "in";
    ops.options = false;
    ops.worktree = false;
    if (project) ops.inputs.session.set_value("ein-" + project.id);
  }
  ops.confirm = null;
  const generation = ops.generation = {};
  if (checking() || !pages.includes(page)) return;
  const data = ops.data;
  function read(field, args, parse, scope = project) {
    data[field] = undefined;
    cx.spawn(async cx => {
      let value = null;
      try {
        const response = await view.command(args, scope);
        if (response.code === 0) value = parse(response.stdout);
      } catch {
        // No CLI diagnostics in the panel: errors can contain credentials or text.
      }
      if (ops.generation !== generation || ops.key !== key(view.project)) return;
      data[field] = value;
      cx.notify();
    });
  }
  if (page === "tools" || page === "slack") read("service", ["service", "status"], serviceStatus, null);
  if (page === "tools") read("cue", ["desktop", "cue", "status"], () => true, null);
  if (page === "slack") read("slack", ["check"], () => true, null);
  if (!project) return;
  if (page === "tasks") {
    read("runner", ["orchestration", "status"], text => {
      const line = text.split("\n")[0].trim();
      return line === "disabled" ? "" : /^enabled (claude|codex|omo)$/.exec(line)?.[1] ?? null;
    });
    read("jobs", ["jobs"], text => entries(text, project.id, false));
  }
  if (page === "slack" && slackProject(project.id)) read("schedules", ["schedule", "list"], text => entries(text, project.id, true));
}

// A single lock spans tab switches, refreshes and project changes. Results only
// belong to the project instance that started the operation.
function execute(view, cx, args, describe, failure, project, timeout) {
  const { ops, page } = view;
  if (ops.busy) return;
  const result = ops.result;
  result[page] = "";
  ops.busy = true;
  cx.notify();
  cx.spawn(async cx => {
    try {
      const response = await view.command(args, project, timeout);
      if (response.code !== 0 && !(args[0] === "doctor" && response.code === 1)) throw new Error();
      if (ops.result === result) result[page] = describe(response.stdout);
    } catch {
      if (ops.result === result) result[page] = failure;
    } finally {
      ops.busy = false;
      if (ops.result === result && page === view.page) refreshOperations(view, cx);
      cx.notify();
    }
  });
}

export function operations(view) {
  const { ops, page, project } = view;
  const { data, inputs, result } = ops;
  const body = column();
  if (!data || key(project) !== ops.key) return body.child(view.note("프로젝트를 확인하고 있습니다."));
  const note = text => body.child(view.note(text));
  const title = text => body.child(view.heading(text));
  const field = name => body.child(view.field(inputs[name], "op-" + name));
  const button = (id, text, action, primary = false, disabled = false) =>
    view.button("op-" + id, text, cx => {
      if (ops.busy || disabled || ops.data !== data || view.page !== page || key(view.project) !== ops.key || ops.confirm !== confirm) return;
      ops.confirm = null;
      try { action(cx); }
      catch { result[page] = "열 수 없습니다. 작업 폴더와 실행 환경을 확인하세요."; }
      cx.notify();
    }, primary, disabled || ops.busy);
  const launch = (args, label, scope = project) => () => view.launch(args, label, scope);
  const run = (args, message, failure, scope = project, timeout) => cx =>
    execute(view, cx, args, typeof message === "string" ? () => message : message, failure, scope, timeout);
  const ask = (label, action) => () => { ops.confirm = { label, action }; };
  const confirm = ops.confirm;
  if (confirm) {
    note(confirm.label);
    body.child(row(button("confirm", "확인", cx => confirm.action(cx), true),
      button("back", "돌아가기", () => {})));
    return body;
  }
  if (ops.busy) note("요청을 처리하고 있습니다. 창을 열어 두세요.");
  if (result[page]) {
    note(result[page]);
    body.child(row(button("clear", "결과 닫기", () => { result[page] = ""; })));
  }
  if (page === "tools") {
    title("음성 입력");
    note(data.cue === undefined ? "음성 입력 준비 상태를 확인하고 있습니다." : data.cue ? "Enter로 녹음을 마칩니다. Mac에서는 초안을 검토한 뒤 c로 복사하세요." : "음성 설정에서 녹음·전사 도구를 준비하세요.");
    body.child(row(button("cue", "Ein Cue 열기", launch(["desktop", "cue"], "Ein Cue"), true),
      button("cue-setup", "음성 설정", ask("필요한 도구를 Homebrew로 설치하고 Whisper 모델을 받습니다(약 488 MB). 계속할까요?",
        launch(["desktop", "cue", "setup"], "Ein Cue 설정", null)))));
    title("프로젝트 자료");
    if (project) body.child(row(button("terminal", "프로젝트 터미널", () => view.openTerminal())));
    body.child(row(button("handoff", "인수인계", launch(["handoff"], "인수인계"), false, !project),
      button("import", "기억 가져오기", launch(["setup", "--memory"], "기억 가져오기", null))));
    title("설치 및 연결 확인");
    body.child(row(button("doctor", "전체 진단", ask("Slack API에 연결해 인증을 확인하고 이 컴퓨터의 설치 상태를 점검할까요?",
      run(["doctor"], text => {
        const report = text.split("\n").filter(line => /^\[(통과|경고|실패)\]/.test(line)).slice(0, 20);
        if (!report.length) throw new Error();
        return report.join("\n");
      }, "진단 결과를 불러오지 못했습니다.", null, 30000))),
      button("tui", "Herdr TUI 열기", () => view.openTui())));
    title("macOS 백그라운드 서비스");
    note((data.service === undefined ? "확인 중" : data.service ?? "상태 확인 실패") + " · Herdr TUI로 Slack 작업을 자동 배정합니다.");
    const service = (action, label, warning) => button("service-" + action, label,
      ask(warning, run(["service", action], "서비스 설정을 변경했습니다.", "서비스 설정을 바꾸지 못했습니다. macOS 로그인 상태를 확인하세요.", null)));
    if (data.service === "미설치") {
      body.child(service("install", "서비스 설치", "로그인할 때마다 수신기를 시작합니다. 다른 수신기를 먼저 종료하세요."));
    } else if (data.service) {
      body.child(row(service("restart", "다시 시작", "진행 중인 작업이 중단될 수 있습니다. 서비스를 다시 시작할까요?"),
        service("uninstall", "제거", "서비스를 중지하고 자동 실행을 해제할까요? 기록은 보존합니다.")));
    }
    if (data.service) body.child(row(button("logs", "터미널에서 로그 보기", launch(["service", "logs"], "Ein 서비스 로그", null))));
    return body;
  }
  if (page === "tasks") {
    if (!project) return body.child(view.note("위임할 프로젝트를 먼저 선택하세요."));
    title("이 폴더의 위임 설정");
    const runner = data.runner;
    note(runner === undefined ? "확인 중" : runner === null ? "설정을 읽지 못했습니다." :
      runner ? runner + " 사용 중" : "실행기를 선택하면 위임이 켜집니다.");
    body.child(row(...["codex", "claude", "omo"].map(name => button(name, name === "omo" ? "OMO" : name === "codex" ? "Codex" : "Claude",
      run(["orchestration", "enable", name], "실행기를 선택했습니다.", "위임 설정을 저장하지 못했습니다."), runner === name, runner === name)),
      button("disable", "끄기", run(["orchestration", "disable"], "위임을 껐습니다.", "위임을 끄지 못했습니다."), false, !runner)));
    if (runner) {
      title("작업 위임");
      field("task");
      const task = inputs.task.value().trim();
      const model = ops.options ? inputs.model.value().trim() : "";
      const effort = ops.options && runner === "codex" ? inputs.effort.value().trim() : "";
      const badModel = model && !/^[A-Za-z0-9][A-Za-z0-9._:/@+\[\]-]{0,255}$/.test(model);
      const badEffort = effort && !["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"].includes(effort);
      if (ops.options) {
        field("model");
        if (badModel) note("모델 ID는 공백 없이 256자 이내로 입력하세요.");
        if (runner === "codex") field("effort");
        if (badEffort) note("none, minimal, low, medium, high, xhigh, max, ultra 중에서 선택하세요.");
      }
      const location = ops.worktree ? "새 Git 워크트리" : "현재 폴더";
      const selected = [runner, model, effort].filter(Boolean).join(" · ");
      body.child(row(button("location", "워크트리 " + (ops.worktree ? "켬" : "끔"), () => { ops.worktree = !ops.worktree; }, ops.worktree),
        button("options", "모델 설정", () => { ops.options = !ops.options; }, ops.options),
        button("delegate", "작업 맡기기", ask(selected + "에 작업을 맡깁니다. 실행 한도는 9분입니다. " + location + "의 파일이 바뀌거나 모델 비용이 발생할 수 있습니다.",
          run(["task", ...(ops.worktree ? ["--worktree"] : []), "--runner", runner,
            ...(model ? ["--model", model] : []), ...(effort ? ["--effort", effort] : []), "--", task], text => {
            if (inputs.task.value().trim() === task) inputs.task.set_value("");
            return text.length > 6000 ? text.slice(0, 6000) + "\n… 답변 일부만 표시합니다." : text.trim() || "작업이 끝났습니다.";
          }, "완료 여부를 확인하지 못했습니다. 다시 실행하기 전에 작업 폴더를 확인하세요.", project, 600000)), true, !task || !!badModel || !!badEffort)));
    }
    title("최근 Slack 작업");
    if (!data.jobs?.length) note(data.jobs === null ? "Slack 설정과 작업 기록을 확인하세요." : data.jobs ? "표시할 작업이 없습니다." : "확인 중");
    for (const job of data.jobs?.slice(0, 6) ?? []) {
      body.child(row(button("job-" + job.number, "#" + job.number + "  " + job.label, run(["jobs", "show", job.number], text => {
        const lines = text.split("\n");
        if (lines[1] !== "프로젝트: " + project.id) throw new Error();
        return lines.filter(line => /^(작업 #|실행 단계:|Task Verification:|결과:|Slack 전송:|보류 사유:)/.test(line)).join("\n");
      }, "이 프로젝트의 작업 정보를 확인하지 못했습니다."))));
    }
    title("Slack 위임 제어");
    field("taskId");
    const id = inputs.taskId.value().trim();
    const invalid = !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id);
    const control = (action, label) => {
      const request = run(["slack", "task", action, id], text => {
        if (action !== "status") return text.trim();
        const info = JSON.parse(text);
        return "단계 " + info.phase + " · 시도 " + info.attempt + "회 · 전송 " + (info.delivery ?? "대기");
      }, "연결된 Slack 세션과 작업 ID를 확인하세요.");
      return button("task-" + action, label, action === "status" ? request : ask("작업 " + id + "에 " + label + " 요청을 보낼까요?", request), false, invalid);
    };
    body.child(row(control("status", "상태"), control("pause", "정지"), control("resume", "재개"), control("cancel", "취소")));
    return body;
  }

  title("Slack 설정");
  const compatible = project && slackProject(project.id);
  if (project && !compatible) note("Slack 연결과 예약에는 영문 소문자로 시작하는 프로젝트 ID가 필요합니다. constructor는 쓸 수 없습니다.");
  note(data.slack === undefined ? "확인 중" : data.slack ? "설정 형식 확인됨 · 오프라인 검사" : "연결 설정을 확인하세요.");
  body.child(row(button("setup", "Slack 설정", launch(["setup", "--slack"], "Slack 설정", null)),
    button("connect", "프로젝트 연결", launch(["project", "connect", "--id", project?.id], "Slack 프로젝트 연결"), false, !data.slack || !compatible)));
  title("수신기");
  const running = data.service === "실행 중" || data.service === "등록됨 · 실행 상태 미확인";
  const canStart = data.slack && (data.service === "미설치" || data.service === "등록 안 됨");
  note(data.service === null ? "서비스 상태를 확인하지 못했습니다. 새로고침한 뒤 다시 시도하세요." :
    running ? "백그라운드 서비스가 등록되어 있습니다. 도구에서 관리하세요." : "수신기는 하나만 실행하세요. 자동 배정에는 Herdr TUI가 필요합니다.");
  if (project) {
    field("session");
    const name = inputs.session.value().trim();
    const valid = /^[\w.-]{1,128}$/.test(name);
    const blocked = !valid || !canStart;
    body.child(row(button("receiver", "세션 수신 시작", ask("이 세션에서 Slack 요청을 받을까요? 기존 수신기를 먼저 종료하세요.",
      launch(["slack", "connect", "--session", name], "Slack · " + name)), true, blocked),
      button("wait", "Codex에서 대기", ask("먼저 수신기를 시작하세요. Codex가 이 세션의 Slack 요청을 처리하며 모델 비용이 발생할 수 있습니다. 계속할까요?",
        () => view.startSlackAgent(name)), false, blocked)));
    note(valid ? "수신을 먼저 시작하세요. 다른 에이전트는 같은 폴더에서 이 명령으로 요청을 기다릴 수 있습니다.\nein slack next --session " + name : "세션 이름은 영문, 숫자, 점, 밑줄, 하이픈으로 1~128자까지 가능합니다.");
  }
  body.child(row(button("workspace", "TUI 서버 준비", ask("자동 배정용 Herdr TUI 서버와 작업 공간을 준비할까요?",
    run(["desktop", "workspace"], text => text.trim(), "Herdr TUI 설치와 Slack 설정을 확인하세요.", null)), false, !data.slack),
    button("tui", "TUI 열기", () => view.openTui()),
    button("orchestrate", "자동 배정 시작", ask("설정된 모든 프로젝트의 Slack 요청을 실행하고 결과를 회신합니다. 시작할까요?",
      launch(["orchestrate"], "Slack 자동 배정", null)), false, !canStart)));
  if (!project) return body.child(view.note("프로젝트를 선택하면 세션 연결과 예약을 사용할 수 있습니다."));
  if (!compatible) return body;
  title("작업 예약");
  note("Slack 자동 배정에 등록한 프로젝트에서 실행하며 결과는 소유자 DM으로 보냅니다.");
  field("prompt");
  body.child(row(...Object.entries(cadence).map(([mode, label]) =>
    button("when-" + mode, label, () => { ops.cadence = mode; }, ops.cadence === mode))));
  const mode = ops.cadence;
  const entry = mode === "at" || mode === "cron" ? mode : "delay";
  field(entry);
  const prompt = inputs.prompt.value().trim();
  const delay = inputs[entry].value().trim();
  const valid = mode === "at" ? /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(delay) && Date.parse(delay) > Date.now() :
    mode === "cron" ? delay.length <= 256 && delay.split(/\s+/).length === 5 && !delay.startsWith("--") : /^[1-9]\d{0,5}[mhd]$/.test(delay);
  if (delay && !valid) note(mode === "cron" ? "Cron 식은 다섯 칸, 256자 이내로 입력하세요." :
    mode === "at" ? "미래 시각을 2030-01-01T09:00 형식으로 적으세요." : "30m, 2h, 1d처럼 기간과 단위를 적으세요.");
  const timing = mode === "every" ? delay + "마다" : mode === "in" ? delay + " 후 한 번" : mode === "at" ? delay + "에 한 번" : "Cron 식 " + delay + "에 따라";
  body.child(row(button("schedule", "예약하기", ask(project.id + "에서 " + timing + " 실행해 소유자 DM으로 보낼까요?",
    run(["schedule", "create", "--project", project.id, "--" + mode, delay, "--", prompt], text => {
      if (inputs.prompt.value().trim() === prompt) inputs.prompt.set_value("");
      return text.trim();
    }, "예약 여부를 확인하세요. Slack 프로젝트, 소유자 DM, 수신기 설정이 필요합니다.")), true, !data.slack || !prompt || !valid)));
  if (!data.schedules?.length) note(data.schedules === null ? "예약을 읽지 못했습니다." : data.schedules ? "예약이 없습니다." : "확인 중");
  for (const item of data.schedules?.slice(0, 12) ?? []) {
    note("#" + item.number + " · " + item.label + " · " + item.status + (item.next === "-" ? "" : "\n" + item.next));
    if (item.status !== "활성") continue;
    body.child(row(button("now-" + item.number, "지금 실행", ask("예약 #" + item.number + "을 즉시 실행해 소유자 DM으로 보낼까요?",
      run(["schedule", "run", item.number], text => text.trim(), "예약 실행 여부를 확인하지 못했습니다."))),
      button("cancel-" + item.number, "예약 취소", ask("예약 #" + item.number + "의 이후 실행을 취소할까요?",
        run(["schedule", "cancel", item.number], "예약을 취소했습니다.", "예약 취소 여부를 확인하지 못했습니다.")))));
  }
  if (data.schedules?.length > 12) note("최근 12개를 표시합니다. 전체 목록은 ein schedule list에서 확인하세요.");
  return body;
}
