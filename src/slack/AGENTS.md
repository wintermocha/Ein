# src/slack/ — Slack 수신·발신·세션 연결

## OVERVIEW
Socket Mode 이벤트 수신부터 회신 발송, 진행 표시, 선택지, 북마크, 음성, 열린 에이전트 세션 연결까지 Slack 경계 전체. 점수 24: 31파일 4.8k LOC, `route`·`recover`·`DeliveryStore`가 저장소 전역에서 많이 참조됨.

## WHERE TO LOOK
| 흐름 | 파일 | 핵심 심볼 |
| --- | --- | --- |
| 수신 루프 진입 | `live.ts` | `listen(config, controller, mode)` (`listen`/`orchestrate`/attached) |
| WebSocket | `socket.ts`, `socket-session.ts` | `listenSocket`, `SocketFailure` |
| 이벤트 분류·정책 | `routing.ts` | `route(event, policy, context)` |
| 끊김 후 따라잡기 | `recovery.ts`, `checkpoints.ts`, `api.ts` | `recover`, `Checkpoints`, `RecoveryIssue` |
| replay / stdout 레코드 | `input.ts` | `replay`, `writeRecord` |
| 회신 큐 | `delivery-store.ts` | `DeliveryStore` (SQLite) |
| 실제 발송 | `sender.ts`, `sender-http.ts` | `runSender`, `deliverNext` |
| 진행 메시지 | `progress.ts`, `progress-store.ts` | `startProgress` |
| 선택지(리액션) | `choice-*.ts` | `stepChoice`, `startChoiceWorker` |
| 북마크 → 기억 | `bookmark-store.ts`, `bookmark-worker.ts` | `processBookmarks` |
| 음성 메시지 전사 | `voice-worker.ts`, `voice-store.ts` | `processSlackVoice` |
| 스레드 문맥 | `thread-history.ts` | `fetchThreadHistory` |
| 열린 세션 연결(`ein slack connect/next/reply/...`) | `session.ts`, `session-ipc.ts`, `attached-inbox.ts`, `attached-recheck.ts` | `AttachedInbox` |
| 세션 안 작업 제어 | `task-commands.ts`, `job-correction-command.ts` | `TaskCommands` |
| API 속도 제한 기록 | `api-limits.ts` | `retryAfterMs` |

## CONVENTIONS
- `*-store.ts` = `bun:sqlite` 테이블 소유자, `*-worker.ts` = 그 테이블을 소비하는 루프. 새 기능도 store/worker 쌍으로 나눈다.
- HTTP는 `ky`, WebSocket은 패치된 `@slack/socket-mode@3.2.0`(루트 `patches/`). 응답은 Zod로 파싱한다.
- `live.ts`의 `Outage`: 지속 장애당 운영자 진단 1회(2분 지연, stderr).
- `src/orchestrator/orchestrator.ts`는 이 디렉터리의 `runSender`·`startProgress`·`fetchThreadHistory`·`startChoiceWorker`를 조립해 쓴다. 반대 방향 의존도 타입에 그치지 않는다. 열린 세션 연결·작업 제어·북마크·재확인 경로의 7개 파일이 `src/orchestrator/`를 직접 import한다.
  - 런타임 값: `session.ts`(`TaskScheduler`, `taskSpec`, `orchestrationRunner`, `verificationWorkerRunner`, `taskGuide`), `session-ipc.ts`(`taskSpec`), `attached-inbox.ts`(`VerificationStore`), `attached-recheck.ts`(`recheckHeldDelivery`), `live.ts`(동적 import한 `prepareOrchestration`)
  - 타입만: `live.ts`(`Orchestration`), `bookmark-store.ts`(`JobQueue`), `task-commands.ts`(`VerificationStore`, `ApprovalAction`)
  - orchestrator의 작업 스펙·스케줄러·검수 저장소·재확인 함수를 바꾸면 위 파일도 함께 확인한다.

## ANTI-PATTERNS
- `chat.postMessage` 등 발신 API를 새 파일에서 직접 호출하지 말 것. 현재 호출은 `sender-http.ts`, `progress.ts`, `progress-store.ts`뿐이고, 회신은 `DeliveryStore`에 기록한 뒤 sender가 보낸다.
- 상태에 반영하는 이벤트는 SQLite 커밋 후에만 ACK. 커밋 전에 ACK하지 말 것.
- 발송 결과가 불확실하면 재전송하지 말고 보류 상태로 남긴다 (중복 메시지 방지).
- 소유자(`ownerUser`)가 아닌 사용자의 메시지로 작업·위임·기억 저장을 시작하지 말 것.
- `listen` 모드의 stdout에 진단을 쓰지 말 것. stdout은 lead가 읽는 레코드 채널이다.
