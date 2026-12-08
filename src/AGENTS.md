# src/ — Ein TypeScript CLI 앱

## 개요

Bun으로 실행하는 `ein` CLI 전체와 6개 하위 모듈(`slack/`, `orchestrator/`, `cue/`, `herdr/`, `memory/`, `setup/`)을 담고 있다. 단일 진입점 `cli.ts`에서 명령을 분기하며, 공통 설정(`config.ts`)·SQLite 수신 상태(`state.ts`, `state-file.ts`)·자격 증명 마스킹(`redaction.ts`)을 기반으로 각 하위 도메인이 동작한다.

## 구조

```mermaid
flowchart TD
    CLI["cli.ts<br/>(유일한 진입점 · 지연 import)"]
    SLACK["slack/<br/>(Slack 수신·발신·세션 연결)"]
    ORCH["orchestrator/<br/>(배정·턴·워커·검수)"]
    CUE["cue/<br/>(음성 입력 Cue)"]
    SETUP["setup/<br/>(온보딩 · 폴더 바인딩)"]
    OPS["운영 명령<br/>(doctor · update · debug)"]
    HERDR["herdr/<br/>(Herdr pane 실행기)"]
    MEM["memory/<br/>(대화 기록 · Sniffer 호출)"]
    SNIFF["sniffer 바이너리<br/>($EIN_HOME/bin/sniffer)"]
    CORE["공통 기반<br/>(config · state · state-file · redaction · private-directory)"]

    CLI --> SLACK
    CLI --> ORCH
    CLI --> CUE
    CLI --> SETUP
    CLI --> OPS
    ORCH <-->|"세션 연결 · 발신 · 진행 표시"| SLACK
    ORCH -->|"pane 세션 시작·프롬프트"| HERDR
    SETUP -->|"서브프로세스 JSON"| SNIFF
    MEM -->|"서브프로세스"| SNIFF
    CLI -.-> CORE
    SLACK -.-> CORE
    ORCH -.-> CORE
```

```text
src/
├── cli.ts            # 유일한 진입점. 명령 분기, 다수 하위 명령은 dynamic import
├── cli-invocation.ts # einCommand / cueInvocation / agentEinCommand 상수 (도움말·안내문 공용)
├── config.ts         # Zod 설정 스키마, loadConfig, SetupError / PublicSetupError
├── state.ts          # ReceiverState: 수신 SQLite 상태 (bun:sqlite)
├── state-file.ts     # 상태 파일 잠금·소유자 확인 (lockReceiver, checkReceiverIdentity)
├── doctor.ts / update.ts / debug.ts
├── slack/            # Slack 수신·발신·세션 연결 ([AGENTS.md](slack/AGENTS.md))
├── orchestrator/     # 작업 분배·턴 실행·워커·검수 ([AGENTS.md](orchestrator/AGENTS.md))
├── cue/              # 음성 입력 Cue ([AGENTS.md](cue/AGENTS.md))
├── herdr/            # herdr pane 위의 에이전트 세션 실행기 (HerdrRunner)
├── memory/           # Sniffer 바이너리 호출 및 에이전트 대화 기록 읽기
└── setup/            # `ein setup`, project connect, folder bind 온보딩
```

## 찾아볼 위치

| 작업 | 위치 | 비고 |
| --- | --- | --- |
| 새 CLI 명령 | `cli.ts` | 무거운 모듈은 `await import(...)`로 지연 로드 |
| 설정 필드 추가 | `config.ts` | Zod 스키마 수정 |
| 에이전트 세션 시작·프롬프트 주입 | `herdr/runners.ts` (`HerdrRunner`) | `herdr` 실행 파일 필요 |
| omo 브리지 | `herdr/herdr-omo.ts` (`runOmoBridge`) | 숨은 명령 `__omo-bridge` |
| Sniffer 호출·환경 변수 | `memory/sniffer.ts` | `snifferEnvironment`, `$EIN_HOME/bin/sniffer` |
| Claude·Codex·agy 대화 기록 검색 | `memory/source-*.ts`, `memory/history.ts` | `ein history search` |
| 온보딩·Slack DM 연결 | `setup/setup.ts`, `setup/slack.ts` | 매니페스트 `setup/slack-manifest.json` |
| 프로젝트 연결·폴더 바인딩 | `setup/project-connect.ts`, `setup/folders.ts` | `project-connect.ts`는 `SetupStore`로 `config.json`을 갱신하고 `folders.ts`에서는 `directory`만 가져온다. Sniffer JSON 호출 헬퍼는 `folders.ts`에 정의된다. 동기 `snifferJSON`은 `folders.ts`(폴더 inspect·bind)와 `setup/memory.ts`가, 시간 제한과 취소가 있는 `snifferJSONWithin`은 `memory/history.ts`와 `inspectFolderWithin`(Cue 용어 범위 조회)이 쓴다 |
| 토큰 마스킹 | `redaction.ts` (`redactCredentials`) | 로그·오류 출력 전에 적용 |

## 관례

- 모듈별 `index.ts`를 두지 않는다. 파일 단위 named export와 상대 경로 import를 사용하며, 타입은 `import type`으로 가져온다(`verbatimModuleSyntax`).
- `exactOptionalPropertyTypes`가 켜져 있으므로 선택 필드에 `undefined`를 넘길 때는 타입에 `| undefined`를 명시한다.
- 비공개 디렉터리는 `ensurePrivateDirectory`(`private-directory.ts`)로 생성한다.
- `docs/AGENT-PRINCIPLES.md`는 텍스트로 import한다(`with { type: "text" }`, 타입 선언 `agent-principles.d.ts`). 이 문서를 바꾸면 런타임 에이전트 프롬프트도 함께 바뀐다.
- 외부 프로세스(`herdr`, `sniffer`, 실행기 CLI)는 argv 배열로 실행하고 셸 문자열을 조립하지 않는다.

## 금지 패턴

- `PublicSetupError` 메시지에 고정 문구나 스키마로 검증된 식별자 외의 값(토큰, 파일 경로, 사용자 입력 원문)을 넣지 않는다(`config.ts` 주석 참고).
- Go 기억 패키지를 TypeScript에서 재구현하지 않는다. 기억 기능은 항상 `sniffer` 하위 프로세스를 거친다.
