# test/ — Bun 테스트 스위트

## OVERVIEW
`src/` 전체를 검증하는 `bun:test` 스위트(`*.test.ts` 86개: 최상위 68 + `cue/` 18, 셸 테스트 2개, `fixtures/`). 점수 18: 105파일, 고유 fixture 체계, `src/` 심볼 다수를 직접 import.

## STRUCTURE
```
test/
├── *.test.ts          # 대상 모듈 이름을 따름 (routing.test.ts → src/slack/routing.ts)
├── cue/               # src/cue 전용, `bun run test:voice`로 따로 실행 (CI herdr-voice 잡, Ubuntu)
├── fixtures/          # 공용 하네스와 자식 프로세스용 가짜 외부 서비스
├── package.sh         # scripts/package.sh 산출물 검사
└── install-release.sh # scripts/install-release.sh 검사 (release 워크플로에서 실행)
```

## WHERE TO LOOK
| 필요 | fixture | 심볼 |
| --- | --- | --- |
| Dispatcher + 메모리 SQLite 하네스 | `fixtures/dispatch.ts` | `createHarness`, `timestamp` |
| 로컬 TLS Slack 피어 | `fixtures/sdk-peer.ts` | `startPeerTLS`, `waitFor` |
| 자식 프로세스의 Slack HTTP를 피어로 돌리기 | `fixtures/sdk-slack-redirect.ts` | 전역 `fetch` 교체 (`EIN_TEST_SLACK_API`) |
| CLI ↔ 가짜 Slack 배선 | `fixtures/cli-slack-wire.ts`, `fixtures/local-slack.ts` | `installLocalSlack` |
| 가짜 herdr를 `PATH`에 설치 | `fixtures/attached-herdr.ts` | `installFixtureHerdr` |
| orchestrate 테스트용 가짜 herdr CLI | `fixtures/orchestrate-herdr.ts` | — (단독 실행 스크립트, export 없음) |
| 열린 세션 연결 흐름 | `fixtures/attached-session.ts` | `sessionFixture`, `cli`, `wire`, `readTurn` |
| 검수용 가짜 Codex | `fixtures/verification-codex.ts` | — |

## CONVENTIONS
- 테스트마다 `mkdtemp(tmpdir())`로 격리된 폴더를 만들고 `afterEach` 또는 `finally`에서 재귀 삭제한다. `EIN_HOME`·`EIN_CONFIG`도 임시 경로로 지정.
- 외부 시스템은 실제 호출 대신 fixture로 대체: 런타임 주입(`createRunTurn`의 runtime), 가짜 실행 파일을 `PATH` 앞에 배치, 루프백 TLS 피어.
- CLI 통합 테스트는 `Bun.spawn`/`Bun.spawnSync`로 `src/cli.ts`를 실제 실행한다.
- `src/`는 `test/fixtures/`를 import하지 않는다. 방향은 항상 test → src.
- 테스트 설명·단언 문자열에 한국어 사용 가능.

## ANTI-PATTERNS
- 실제 Slack, 실제 herdr, 개인 설치 도구가 실행되게 두지 말 것. fixture가 외부 도구를 가려(shadow) 막는다.
- 테스트 전용 CA를 시스템 신뢰 저장소에 넣지 말 것. 신뢰는 fixture 자식 프로세스에만 준다 (`fixtures/sdk-peer.ts`).
- Slack HTTP를 `https://slack.com/api/`와 루프백 외의 곳으로 보내지 말 것 (`fixtures/sdk-slack-redirect.ts`가 차단).
- `test.skip`, `@ts-ignore`, `@ts-expect-error`로 실패를 숨기지 말 것. 현재는 환경 조건부 `test.skipIf`(플랫폼, 설치된 herdr·에이전트 CLI 유무)만 있다.
- 실제 API 키를 쓰지 말 것. fixture 전용 자격 증명만 사용.
- 새 비동기 테스트에 고정 sleep을 추가하지 말 것. 파일·이벤트 신호를 기다린다.
- `tsconfig.json`의 `include`에 `test/**/*.ts`가 포함되므로 테스트도 `bun run typecheck`를 통과해야 한다.
