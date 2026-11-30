# Task Verification

`ein slack connect`에서 아인은 Slack 요청을 받는 **메인 세션**입니다. 수신기와 발송기는 Slack 연결을 담당하고, Task Runner는 수신기 프로세스 안에서 위임한 작업을 실행·검수합니다. [전체 구성](../../README.md#에이전트-실행-흐름) · [활성화와 모델 설정](../slack-cli.md#task-verification)

## 위임 전후에 아인이 다음 요청을 받는 시점

**Task Verification을 껐을 때** 아인이 `ein task`로 위임하면 워커의 답변이 아인에게 돌아옵니다. 아인이 원래 요청의 답장을 제출하면 수신기가 다음 요청을 건넵니다.

```mermaid
sequenceDiagram
    participant IO as Slack 수신기·발송기
    participant M as 아인 · 메인 세션
    participant W as 프로젝트 워커
    IO->>M: 요청 A 전달
    M->>W: ein task로 작업 위임
    W-->>M: 작업 결과 반환
    M->>IO: 요청 A의 답장 제출
    IO-->>M: 다음 요청 B 전달 가능
    Note over IO: 발송기가 A의 원래 대화에 게시
```

**Task Verification을 켰을 때** `ein slack delegate`가 작업과 답장 목적지를 저장하면서 같은 트랜잭션에서 아인의 수신 슬롯을 해제합니다. 아래에서 요청 B는 A와 다른 Slack 대화에서 온 요청입니다.

```mermaid
sequenceDiagram
    participant S as Slack
    participant IO as 수신기·발송기
    participant M as 아인 · 메인 세션
    participant T as Task Runner
    participant W as 프로젝트 워커
    S->>IO: 요청 A
    IO->>M: A와 접수 번호
    M->>IO: 프로젝트·목표·완료 조건 위임
    Note over IO: 작업과 답장 목적지 저장 및 수신 슬롯 해제
    IO-->>M: 작업 ID
    par 아인이 다음 요청 처리
        S->>IO: 요청 B
        IO->>M: B와 새 접수 번호
    and Task Runner가 A 처리
        T->>W: A 실행
        W-->>T: 산출물과 요청자용 답변 제출
        T->>T: 기준별 검수 및 필요한 보완
        T->>IO: 승인한 답변을 A의 발송 대기열에 등록
        IO->>S: A가 들어온 DM 또는 스레드에 게시
    end
```

이전 결정에 관한 질문처럼 `memoryQuery`가 지정된 작업에서는 Task Runner가 등록 프로젝트의 **Sniffer**에서 기억을 조회합니다. 워커와 검수 세션은 그 검색 결과를 근거로 사용합니다. 접수 번호·답장 목적지·시도별 판정은 수신기의 **SQLite**에 저장합니다.

## 완료 기준을 누가 검사하는가

```mermaid
flowchart TD
    W["워커가 결과 제출"] --> C["Task Runner · 쓰기 작업은 커밋 고정 후 자동 검사"]
    C -->|"파일 또는 문구 검사 실패"| F["실패한 기준과 근거"]
    C -->|"자동 검사 통과 또는 검사 없음"| K{"정성 기준이 있는가?"}
    K -->|"없음"| A["검사로 확인한 사실을 답변으로 작성"]
    K -->|"있음"| V["독립된 읽기 전용 Verifier Session · 기준별 근거와 답변 확인"]
    V -->|"통과"| P["검수한 워커 답변 선택"]
    V -->|"보완 가능"| F
    V -->|"요구사항 결정 필요"| E["아인 수신함에 새 접수 번호로 판단 요청"]
    F --> R{"같은 실패가 반복되거나 재작업 2회를 썼는가?"}
    R -->|"아니요"| J["Task Runner · 보완 지시로 워커 재실행"]
    J --> W
    R -->|"예"| E
    V -->|"실행 오류 또는 잘못된 판정 형식 · 검수만 1회 재시도"| V
    V -->|"재시도도 오류"| E
    A --> G{"산출물과 검사 근거가 여전히 일치하는가?"}
    P --> G
    G -->|"예"| D["현재 시도의 답변을 원래 대화 발송 대기열에 한 번 등록"]
    G -->|"아니요"| E
```

파일 검사만으로 답할 수 있으면 모델을 호출하지 않습니다. 별도 판단이 필요하면 기본적으로 메인과 같은 모델을 **새 검수 세션**에서 실행합니다. 워커가 제안한 답변과 내부 근거를 구분하며, 발송기에는 승인된 본문만 전달합니다.

## 발송과 복구

`ein slack task status ID`에서 `phase: approved`는 검수 통과를, `delivery: sent`는 Slack 게시 확인을 뜻합니다. 발송 응답을 잃으면 발송기가 원래 대화 기록을 대조합니다. 게시 여부를 확인할 수 없는 답변은 `held`로 남습니다.

수신기가 재시작하면 같은 폴더와 세션으로 연결하세요. 기능이 켜져 있으면 대기 중인 작업을 이어서 실행합니다. 실행 도중 중단된 작업은 새 접수 번호로 아인의 수신함에 돌아옵니다. 아인이 B를 처리 중이라면 그 차례가 끝난 뒤 A의 예외를 받습니다.
