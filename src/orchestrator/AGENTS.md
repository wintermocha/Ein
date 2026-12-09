# src/orchestrator/ — 작업 분배·턴 실행·워커·검수

## 개요

Slack 요청을 메인 에이전트 세션 턴으로 넘겨 처리하고, 위임 작업(`task`)을 격리된 워커와 git worktree, 읽기 전용 검수 단계를 거쳐 실행하는 코어 모듈이다. `createRunTurn`, `taskSpec`, `Dispatcher`가 핵심 축을 이룬다.

## 구조

메인 세션 턴은 비공개 결과 파일을 통해 계약을 검증하고, 위임 워커·검수기는 자식 프로세스 stdout에서 최종 답을 해석하는 두 갈래 경로로 동작한다.

```mermaid
flowchart TD
    DISP["Dispatcher<br/>(dispatch.ts · 오케스트레이션)"] -->|"메인 세션 턴"| TURN["createRunTurn<br/>(agent-turn.ts · HerdrRunner)"]
    TURN -->|"비공개 결과 파일 검증"| TFILE["turn-files.ts<br/>(권한 · 심볼릭 링크 검사)"]
    TFILE -->|"성공 시 회신 등록"| DELIV["DeliveryStore"]
    TURN -.->|"세션·결과 불확실"| HOLD["holdReason<br/>(fail-closed 보류)"]

    DISP -->|"오케스트레이션 위임<br/>(명령 승인 미지원)"| JVER["JobVerification<br/>(job-verification.ts)"]
    ATTACH["attached 위임<br/>(VerificationStore · TaskScheduler · taskSpec)"] -->|"명령 승인 지원<br/>(CommandApprovals)"| RUNNER["task-runner.ts<br/>(TaskRunner)"]
    JVER --> RUNNER

    RUNNER -->|"read(job:): 원 폴더<br/>write·attached: worktree·스냅샷"| WORKER["runWorker<br/>(worker-task.ts → finalReply)"]
    WORKER -->|"완료 후 reviewWorkspace"| CHECKS["결정적 검사 (checks)<br/>파일 검사 · attached 명령 검사"]
    CHECKS -->|"criteria 있음"| VERIFY["읽기 전용 모델 검수<br/>(this.review)"]
    CHECKS -->|"criteria 없음 · 스냅샷 일치"| DELIV
    VERIFY -->|"통과 · 스냅샷 일치"| DELIV
```

```text
orchestrator.ts        # 조립: Dispatcher + createRunTurn + HerdrRunner + slack sender/progress/choice
dispatch.ts            # Dispatcher: 큐에서 job을 꺼내 세션에 배정, 실패 시 hold 사유 생성
session-routing.ts     # SessionRouting: 스레드·채널 → 프로젝트·세션 대상 결정
agent-turn.ts, turn-*.ts, thread-prompt.ts
                       # 메인 세션 1턴: 프롬프트 프레임, 결과 파일 계약, 실행 중 교정
job-*.ts, jobs.ts      # SQLite job 큐, 질문·교정·재확인·검수 상태, `ein jobs`
task-*.ts              # 위임 작업 스펙·옵션·예산·스케줄러·실행·제어 저장소
worker-*.ts            # 워커 프로세스 실행과 출력 수집 (`runWorker`, `finalReply`)
verification-*.ts      # 검수 결과 저장·원장
git-worktree.ts        # `--worktree` 작업용 격리 Git worktree
command-*.ts           # 위임 작업 명령 승인(`CommandApprovals`)과 실행 샌드박스(`commandSandbox`)
host-boot-id.ts        # 호스트 부트 ID (`hostBootId`, `task-control-store.ts`가 사용)
review-bun-cache.ts    # 명령 검사용 Bun 캐시 준비 (`stageBunReviewCache`, `task-command-check.ts`가 사용)
```

## 찾아볼 위치

| 작업 | 위치 |
| --- | --- |
| 턴 결과 계약(JSON 스키마, `DispatchHold`) | `turn-contract.ts` |
| 턴 결과 파일 경로·권한·읽기 | `turn-files.ts` (`readTurnResult`, `SessionLostError`) |
| 실행 중 턴에 사용자 교정 주입 | `turn-corrections.ts`, `job-corrections.ts` |
| 위임 스펙 검증(`checks`/`criteria`) | `task-spec.ts` (`taskSpec`), 문서 [task-verification 가이드](../../docs/task-verification/README.md) |
| 작업 시간·비용 한도 | `task-budget.ts` (`TaskBudget`), `EIN_TASK_SILENCE_MS`, `EIN_TASK_TIMEOUT_MS` |
| 작업 일시정지·취소 | `task-control-store.ts`, `task-scheduler.ts` |
| 작업 폴더 결정 | `task-workspace.ts`, `git-worktree.ts` |
| 워커·검수기 실행과 최종 답 해석 | `task-runner.ts` → `worker-task.ts`(`runWorker`) → `worker-output.ts`(`finalReply`) |
| 위임 작업 명령 검사·승인 | `task-command-check.ts`(`runCommandCheck`), `command-approvals.ts`, `command-sandbox.ts` |
| 검수 세션 실행 | `job-verification.ts`, `verification-store.ts`, `verification-ledger.ts` |

## 관례

- 턴 실행기는 `createRunTurn(runtime, privateRoot, options)`로 만든 `RunTurn` 함수다. 테스트에서는 `runtime`(`HerdrRunner`의 `ensure`/`prompt` 부분 집합)을 가짜로 주입한다.
- 메인 턴 결과는 `stdout`이 아니라 비공개 디렉터리의 결과 파일로 받는다(`agent-turn.ts`가 `turn-files.ts`의 `turnFiles`·`readTurnResult` 사용). 경로, 파일 권한, 심볼릭 링크 교체를 함께 검증한다.
- 위임 워커와 검수기에는 결과 파일 계약이 없다. `task-runner.ts`가 `runWorker`로 자식 프로세스를 띄우면 `worker-task.ts`가 `stdout`을 모으고, `worker-output.ts`의 `finalReply`가 실행기별(`codex`/`omo`/`claude`) 출력 스트림에서 최종 답을 해석한다.
- 오류는 타입(`SessionLostError`, `TurnError`, `RunnerError`, `AmbiguousWorkspaceError`)으로 구분해 `dispatch.ts`의 `holdReason`에서 운영자용 문구로 변환한다.

## 금지 패턴

- 같은 attempt에 다른 입력을 재사용하거나 재시작 후 프롬프트를 두 번 보내지 않는다(`test/agent-turn.test.ts`로 고정).
- 세션 상태가 불확실하면 재실행하지 않고 보류(`hold`)한다(fail-closed).
- 검수 세션이 산출물을 수정하게 두지 않는다. 검수는 읽기 전용 판정만 수행한다.
- 터미널 제어 문자나 유니코드 방향 문자를 프롬프트 한 줄 값에 그대로 넣지 않는다(`agent-turn.ts`의 `oneLine`).
- 작업 승인이나 검수 통과를 사용자 승인으로 간주하지 않는다.
