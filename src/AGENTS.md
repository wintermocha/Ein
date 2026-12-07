# src/ — Ein TypeScript 앱

## OVERVIEW
Bun으로 실행하는 `ein` CLI 전체(121파일, 6개 하위 모듈). 점수 28: 파일 수·심볼 밀도·참조 중심성(`ReceiverState` 80+회) 모두 높음.

## STRUCTURE
```
src/
├── cli.ts            # 유일한 진입점. command 분기, 다수 하위 명령은 dynamic import
├── cli-invocation.ts # einCommand / cueInvocation / agentEinCommand 상수 (도움말·안내문 공용)
├── config.ts         # Zod 설정 스키마, loadConfig, SetupError / PublicSetupError
├── state.ts          # ReceiverState: 수신 SQLite 상태 (bun:sqlite)
├── state-file.ts     # 상태 파일 잠금·소유자 확인 (lockReceiver, checkReceiverIdentity)
├── doctor.ts / update.ts / debug.ts
├── slack/            # Slack 수신·발신·세션 (자체 AGENTS.md)
├── orchestrator/     # 작업 분배·턴 실행·워커·검수 (자체 AGENTS.md)
├── cue/              # 음성 입력 Cue (자체 AGENTS.md)
├── herdr/            # herdr pane 위의 에이전트 세션 실행기 (HerdrRunner)
├── memory/           # Sniffer 바이너리 호출 + 에이전트 대화 기록 읽기
└── setup/            # `ein setup`, project connect, folder bind 온보딩
```

## WHERE TO LOOK
| 작업 | 위치 | 비고 |
| --- | --- | --- |
| 새 CLI 명령 | `cli.ts` | 무거운 모듈은 `await import(...)`로 지연 로드 |
| 설정 필드 추가 | `config.ts` | Zod 스키마 수정 |
| 에이전트 세션 시작·프롬프트 주입 | `herdr/runners.ts` (`HerdrRunner`) | `herdr` 실행 파일 필요 |
| omo 브리지 | `herdr/herdr-omo.ts` (`runOmoBridge`) | 숨은 명령 `__omo-bridge` |
| Sniffer 호출·환경 변수 | `memory/sniffer.ts` | `snifferEnvironment`, `$EIN_HOME/bin/sniffer` |
| Claude/Codex/agy 대화 기록 검색 | `memory/source-*.ts`, `memory/history.ts` | `ein history search` |
| 온보딩·Slack DM 연결 | `setup/setup.ts`, `setup/slack.ts` | 매니페스트 `setup/slack-manifest.json` |
| 프로젝트 연결·폴더 바인딩 | `setup/project-connect.ts`, `setup/folders.ts` | `project-connect.ts`는 `SetupStore`로 `config.json`을 갱신하고 `folders.ts`에서는 `directory`만 가져온다. Sniffer JSON 호출 헬퍼 `snifferJSON`은 `folders.ts`에 정의되어 `folders.ts`(폴더 inspect·bind), `setup/memory.ts`, `memory/history.ts`가 쓴다 |
| 토큰 마스킹 | `redaction.ts` (`redactCredentials`) | 로그·오류 출력 전에 적용 |

## CONVENTIONS
- 모듈별 `index.ts` 없음. 파일 단위 named export, 상대 경로 import, 타입은 `import type`(`verbatimModuleSyntax`).
- `exactOptionalPropertyTypes`: 선택 필드에 `undefined`를 넘길 때는 타입에 `| undefined`를 명시한다.
- 비공개 디렉터리는 `ensurePrivateDirectory`(`private-directory.ts`)로 만든다.
- `docs/AGENT-PRINCIPLES.md`는 텍스트로 import(`with { type: "text" }`, 선언 `agent-principles.d.ts`). 문서를 바꾸면 에이전트 프롬프트가 함께 바뀐다.
- 외부 프로세스(`herdr`, `sniffer`, 실행기 CLI)는 argv 배열로 실행하고 셸 문자열을 조립하지 않는다.

## ANTI-PATTERNS
- `PublicSetupError` 메시지에 고정 문구·스키마 검증된 식별자 외의 값(토큰, 경로, 입력 원문)을 넣지 말 것 (`config.ts` 주석).
- Go 패키지를 TS에서 재구현하지 말 것. 기억 기능은 항상 `sniffer` 하위 프로세스를 거친다.
