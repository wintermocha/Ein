# src/slack/ — Slack 수신·발신·세션 연결

## 개요

Socket Mode 이벤트 수신과 연결 복구부터 회신 발송, 진행 표시, 리액션 선택지, 북마크, 음성 메시지 전사, 열린 에이전트 세션 연결까지 Slack 경계 전체를 담당한다.

## 구조

```mermaid
flowchart LR
    SM["Slack Socket Mode"] -->|"이벤트 수신"| SOCK["socket.ts · live.ts"]
    SOCK -->|"정책 분류"| ROUTE["routing.ts (route)"]
    ROUTE -->|"SQLite 커밋 후 ACK"| DB[("inbound.sqlite<br/>ReceiverState")]
    REC["recovery.ts · checkpoints.ts<br/>(연결 끊김 따라잡기)"] -->|"누락 보충"| DB

    subgraph Workers["store / worker 쌍 및 세션 연결"]
        PROG["progress-store ↔ progress<br/>(진행 상태 표시)"]
        CHOICE["choice-store ↔ choice-worker<br/>(리액션 선택지)"]
        BOOK["bookmark-store ↔ bookmark-worker<br/>(북마크 → 기억)"]
        VOICE["voice-store ↔ voice-worker<br/>(음성 전사)"]
        ATTACH["session · session-ipc<br/>attached-inbox · attached-recheck<br/>(열린 세션 연결)"]
    end

    DB -.-> Workers
    DB -->|"JobQueue 배정·처리"| ORCH["src/orchestrator/<br/>(JobQueue · 검수 승인)"]
    ORCH -->|"회신 등록"| DELIV["DeliveryStore (SQLite)<br/>유일한 회신 큐"]
    ATTACH -->|"회신 등록"| DELIV
    DELIV -->|"순차 발송"| SEND["sender.ts · sender-http.ts"]
    SEND -->|"chat.postMessage"| API["Slack Web API"]
```

## 찾아볼 위치

| 흐름 | 파일 | 핵심 심볼 |
| --- | --- | --- |
| 수신 루프 진입 | `live.ts` | `listen(config, controller, mode)` (`listen`/`orchestrate`/`attached`) |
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

## 관례

- `*-store.ts`는 `bun:sqlite` 테이블 소유자, `*-worker.ts`는 그 테이블을 소비하는 루프다. 새 기능을 추가할 때도 store/worker 쌍으로 나눈다.
- HTTP 통신은 `ky`, WebSocket은 패치된 `@slack/socket-mode@3.2.0`(루트 `patches/`)을 사용하며 응답은 Zod로 파싱한다.
- `live.ts`의 `Outage`는 지속 장애당 운영자 진단을 1회만 출력한다(2분 지연 후 `stderr`).
- **`src/orchestrator/`와의 양방향 의존**:
  - `src/orchestrator/orchestrator.ts`는 `runSender`, `startProgress`, `fetchThreadHistory`, `startChoiceWorker`를 조립해 사용한다.
  - 반대 방향으로 열린 세션 연결·작업 제어·북마크·재확인 경로의 7개 파일도 `src/orchestrator/`를 직접 import한다. `taskSpec`, 스케줄러, 검수 저장소, 재확인 함수를 바꿀 때 아래 파일도 함께 확인한다.
    - **런타임 값**: `session.ts`(`TaskScheduler`, `taskSpec`, `orchestrationRunner`, `verificationWorkerRunner`, `taskGuide`), `session-ipc.ts`(`taskSpec`), `attached-inbox.ts`(`VerificationStore`), `attached-recheck.ts`(`recheckHeldDelivery`), `live.ts`(동적 import한 `prepareOrchestration`)
    - **타입만**: `live.ts`(`Orchestration`), `bookmark-store.ts`(`JobQueue`), `task-commands.ts`(`VerificationStore`, `ApprovalAction`)

## 금지 패턴

- `chat.postMessage` 등 발신 API를 새 파일에서 직접 호출하지 않는다. 현재 호출처는 `sender-http.ts`, `progress.ts`, `progress-store.ts`뿐이며, 일반 회신은 반드시 `DeliveryStore`에 기록한 뒤 `sender`가 전송한다.
- 로컬 상태에 반영하는 이벤트는 SQLite 커밋을 마친 뒤에만 ACK한다. 커밋 전에 ACK하지 않는다.
- 발송 결과가 불확실할 때는 임의로 재전송하지 말고 보류 상태로 남겨 중복 발송을 막는다.
- 소유자(`ownerUser`)가 아닌 사용자의 메시지로 작업·위임·기억 저장을 시작하지 않는다.
- `listen` 모드의 `stdout`에 진단 로그를 쓰지 않는다. `stdout`은 lead가 읽는 레코드 채널이다.
