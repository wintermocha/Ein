# Task Verification으로 Slack 위임 작업 자동 검수하기

`ein slack connect`에서 아인은 Slack 요청을 받는 **메인 세션**입니다. 수신기와 발송기는 Slack 연결을 담당하고, **Task Runner**는 수신기 프로세스 안에서 위임한 작업을 실행·검수하고 필요 시 보완 재작업을 마친 뒤 원래 DM이나 스레드에 답장합니다. [전체 구성](../../README.md#에이전트-실행-흐름) · [활성화와 모델 설정](../slack-cli.md#task-verification)

## `ein orchestrate`에서 프로젝트 작업 위임하기

`taskVerification.enabled`를 켜고 `ein orchestrate`를 다시 시작하세요. 예를 들어 Slack에서 “`project:ein` 릴리스 안내에 설치 명령이 있는지 확인해 줘”라고 보내면 메인 세션이 확인할 파일이나 답변의 완료 조건을 적어 워커에 위임합니다. 인사나 감사처럼 대화만으로 답할 수 있는 멘션에는 메인이 바로 답합니다.

`ein orchestrate`의 기본 모드는 `read`이며 워커가 원본 프로젝트를 읽기 전용으로 조사합니다. `write`는 커밋이 있는 Git 저장소 루트가 필요하며 전용 worktree에서 실행합니다. 이 경로의 `checks`는 파일 검사만 지원합니다.

프로젝트를 생략하면 스레드에 연결된 프로젝트에만 위임합니다. 스레드에 연결된 프로젝트가 없으면 전용 채널의 프로젝트를 사용합니다. 다른 프로젝트에서 작업하려면 요청에 `project:<id>`를 적으세요. 메인이 프로젝트를 되물으면 같은 스레드에 `project:<id>`만 답하거나 해당 프로젝트의 이모지 선택지를 고를 수 있습니다.

`project:<id>`로 요청한 작업을 위임하기 전에 메인이 진행 여부를 물으면, 텍스트나 ❌ 선택지로 거절할 수 있습니다. 메인이 요청을 취소하면 워커를 시작하지 않고 원래 대화에 취소를 알립니다. 같은 DM이나 스레드에서 바로 다음 요청을 보낼 수 있습니다.

Task Runner는 지정된 파일 조건을 검사하고 정성 기준이 있으면 독립 검수 세션을 엽니다. 보완 가능한 실패는 최대 두 번 재작업하고, 통과한 답변을 원래 DM이나 스레드에 게시합니다. 상위 판단이 필요하거나 재작업 한도에 도달하면 메인 세션이 같은 작업 번호에서 실패 사유를 검토해 답하거나 사용자에게 질문합니다. 진행 상태는 `ein jobs show <작업 번호>`로 확인하세요.

## `ein slack connect`에서 동기 위임과 무엇이 다른가요

**Task Verification을 껐을 때** 아인이 `ein task`로 위임하면 워커의 답변이 아인에게 돌아옵니다. 아인이 원래 요청의 답장을 제출해야 수신기가 다음 요청을 건넵니다.

```mermaid
sequenceDiagram
    participant S as Slack
    participant IO as 수신기·발송기
    participant M as 아인 (메인 세션)
    participant W as 프로젝트 워커
    S->>IO: 요청 A
    IO->>M: A와 접수 번호 전달
    M->>W: ein task로 작업 위임
    Note over M: 워커가 끝날 때까지 다음 요청 대기
    W-->>M: 작업 결과 반환
    M->>IO: ein slack reply로 A 답장 제출
    IO->>S: A 원래 대화에 게시
    S->>IO: 요청 B
    IO->>M: 이제야 요청 B 전달
```

**Task Verification을 켰을 때** `ein slack delegate`가 작업과 답장 목적지를 저장하면서 같은 트랜잭션에서 아인의 수신 슬롯을 해제합니다. 아래에서 요청 B는 A와 다른 Slack 대화에서 온 요청입니다.

```mermaid
sequenceDiagram
    participant S as Slack
    participant IO as 수신기·발송기
    participant M as 아인 (메인 세션)
    participant T as Task Runner
    participant W as 프로젝트 워커
    S->>IO: 요청 A
    IO->>M: A와 접수 번호 전달
    M->>IO: ein slack delegate (목표·완료 조건 제출)
    Note over IO: 작업·답장 목적지 저장 및 수신 슬롯 즉시 해제
    IO-->>M: 작업 ID 반환
    par 아인이 다음 요청 처리
        S->>IO: 요청 B (다른 대화)
        IO->>M: B와 새 접수 번호 전달
    and Task Runner가 A 실행·검수
        IO->>T: 대기 작업 A 전달
        T->>W: 전용 작업 폴더에서 워커 실행
        W-->>T: 산출물과 요청자용 답변 제출
        Note over T: 자동 검사(checks) 및 Verifier 정성 검수(criteria)<br/>미충족 시 최대 2회 보완 재작업
        T->>IO: 승인된 답변을 A 발송 대기열에 등록
        IO->>S: A가 들어온 DM 또는 스레드에 게시
    end
```

| 구분 | 기존 동기 위임 (`ein task`) | 비동기 Task Verification (`ein slack delegate`) |
| --- | --- | --- |
| **메인 에이전트 대기** | 자식 워커가 끝날 때까지 대기 | 작업 접수 즉시 해제되어 다음 Slack 요청 수신 |
| **완료 조건 검증** | 메인 에이전트가 직접 확인하거나 생략 | 파일·명령 검사(`checks`) + 읽기 전용 Verifier(`criteria`) 검수 |
| **보완 재작업** | 메인 에이전트가 결과를 보고 다시 지시 | Task Runner가 실패 근거를 담아 최대 2회 자동 재작업 |
| **Slack 회신 주체** | 메인 에이전트가 `ein slack reply` 실행 | 검수 통과 시 Task Runner가 원래 대화 발송 대기열에 자동 적재 |
| **작업 폴더와 권한** | 기본적으로 현재 작업 폴더에서 직접 실행 | `read`와 `write` 모두 전용 작업 폴더에서 실행하고 고정된 스냅샷으로 검수 |

이전 결정에 관한 질문처럼 `memoryQuery`가 지정된 작업에서는 Task Runner가 등록 프로젝트의 **Sniffer**에서 기억을 조회합니다. 워커와 검수 세션은 그 검색 결과를 근거로 사용합니다. 접수 번호·답장 목적지·시도별 판정은 수신기의 **SQLite**에 저장합니다.

## 완료 기준 검수·재작업·이관 흐름

```mermaid
flowchart TD
    W["워커 응답 수신 · 작업 스냅샷 고정"] -->|"사용자 결정·승인 요청 (ask)"| E
    W -->|"응답 형식 오류 · checks 단독"| E
    W -->|"응답 형식 오류 · criteria 있음"| F
    W -->|"완료 보고 JSON 확인"| S["파일·승인된 명령 검사"]
    S -->|"새 명령"| Q["소유자에게 해당 명령 승인 요청"]
    Q -->|"허용"| S
    Q -->|"거절 · 필수 검사 미실행"| E
    S -->|"checks 실패"| F["재작업 판단<br/>(실패 기준·근거 기록)"]
    S -->|"checks 통과 또는 없음"| K{"정성 기준(criteria)<br/>존재 여부"}
    K -->|"없음"| A["자동 검사 확인 사실로 답변 작성"]
    K -->|"있음"| V["읽기 전용 Verifier Session<br/>(기준·답변 대조 · 오류 시 검수만 1회 재시도)"]
    V -->|"pass (통과)"| P["검수 통과한 워커 답변 채택"]
    V -->|"rework (보완 가능)"| F
    V -->|"escalate 또는 2회 연속 검수 오류"| E["아인 수신함으로 이관<br/>(새 접수 번호 · 직접 판단 요청)"]
    F --> R{"총 3회 시도 소진 또는<br/>직전과 같은 피드백?"}
    R -->|"아니요"| J["실패 근거를 담아 워커 재실행"]
    J --> W
    R -->|"예"| E
    A --> G{"발송 직전 스냅샷·파일<br/>변경 여부 재확인"}
    P --> G
    G -->|"변경 없음"| D["원래 대화 발송 대기열에 1회 등록"]
    G -->|"검수 중 변경 감지"| E
```

1. **위임 접수:** 에이전트가 `ein slack delegate`로 작업 명세 JSON을 제출하면, Ein이 단일 SQLite 트랜잭션에서 작업을 저장하고 기존 수신 슬롯을 닫습니다.
2. **작업 실행:** Task Runner가 대기 중인 작업을 꺼내 실행합니다. `ein slack delegate`는 원본 대신 전용 작업 폴더에서 실행하며, 기본값은 쓰기 모드입니다. 조사만 맡길 때는 `"mode":"read"`를 명시하세요. 이 권한은 재작업에도 유지됩니다. Task Runner가 매 시도의 작업 결과를 스냅샷으로 고정합니다. 작업 중 사용자의 결정이나 승인이 필요해 워커가 `{"kind":"ask","question":"..."}`를 반환하면 자동 검사나 재작업을 거치지 않고 즉시 아인 수신함으로 질문을 이관합니다.
3. **자동 검사 (`checks`):** Task Runner가 파일 조건을 확인하고, 필요한 검수 명령을 임시 검수 폴더에서 실행합니다. 하나라도 어긋나면 검수 모델을 부르지 않고 즉시 재작업을 예약합니다.
4. **정성 검수 (`criteria`):** 워커는 모든 작업의 완료 보고를 `{"reply":"...","evidence":["..."]}` 형식으로 제출합니다. `criteria`가 있으면 Task Runner가 별도의 읽기 전용 **Verifier Session**을 열어 각 기준과 실제 답변 본문을 대조합니다. Verifier는 같은 스냅샷을 읽기 전용으로 검수합니다.
5. **재작업 또는 이관:** 보완할 수 있으면 실패한 기준과 근거를 담아 최대 두 번(총 3회 시도) 재작업합니다. 한도를 넘기거나 상위 판단이 필요하면 메인 세션에 사유를 전달합니다. `ein slack connect`는 새 접수 번호를 만들고, `ein orchestrate`는 기존 작업 번호를 유지합니다.
6. **원래 대화 발송:** 검수를 통과하고 발송 직전 스냅샷·파일 검사까지 일치하면, 원래 Slack 대화의 발송 대기열에 넣어 한 번만 게시합니다.

## 사전 준비와 설정

### 사전 요구사항

- **실행기:** `codex`, `claude`, `omo` 중 작업과 검수에 사용할 실행기가 `PATH`에 있어야 합니다.
- **작업 폴더**는 위임할 프로젝트 경로입니다. `ein slack delegate`는 커밋된 Git 저장소 루트에서 작업 브랜치를 만들고, 일반 폴더에서는 전용 복사본을 사용합니다. Ein 수신기의 설정·상태·토큰 파일이 Git에 추적된 경우에도 해당 파일을 제외한 복사본을 사용합니다.

### 켜는 방법

**처음 Slack을 연결할 때**는 `ein setup` 또는 `ein setup --slack`의 마지막 단계에서 Task Verification 활성화 여부를 묻습니다. 비대화형으로 확정할 때는 다음 플래그를 사용합니다.

```sh
ein setup --confirm <사용자 ID> --task-verification on
```

**이미 연결된 설정에서 켜려면** `EIN_CONFIG`(기본 `~/.config/ein/config.json`)에 `taskVerification` 항목을 추가한 뒤, 사용 중인 수신기를 다시 시작하세요. `ein slack connect`는 같은 작업 폴더와 세션 이름으로, `ein orchestrate`는 같은 설정 파일로 실행합니다.

```json
{
  "taskVerification": {
    "enabled": true
  }
}
```

| 설정 키 | 기본값 | 설명 |
| --- | --- | --- |
| `taskVerification.enabled` | `false` | `ein slack delegate`와 `ein orchestrate`의 프로젝트 위임에 Task Runner 검수를 활성화합니다. |
| `taskVerification.maxMinutes` | `null` | `ein slack delegate` 워커와 검수의 누적 활성 시간 상한(분). 대기 및 일시정지 시간은 제외합니다. |
| `taskVerification.maxTokens` | `null` | `ein slack delegate` 최초 실행, 재작업, 검수 및 검수 재시도의 토큰 합계 상한입니다. |
| `taskVerification.verifierRunner` | 메인 세션 상속 | `criteria` 검수를 고정할 실행기(`codex`, `claude`, `omo`)입니다. |
| `taskVerification.verifierModel` | 실행기가 같으면 메인 모델 상속 | 검수에 사용할 모델 ID입니다. `verifierRunner` 없이 `verifierModel`만 지정하면 하위 호환을 위해 `codex` 모델 ID로 해석합니다. |

### 작업 실행기와 검수 실행기(Verifier) 선택 순서

**작업 워커**는 대상 폴더의 작업 환경을 따릅니다.

1. 대상 폴더의 `ein orchestration` 설정 (`ein orchestration enable codex|claude|omo`)
2. Ein 설정 파일 최상위의 `runner`
3. 위 두 값이 모두 없으면 `codex`

작업 워커의 모델은 `config.json`의 `models.<runner>` 설정(또는 각 실행기의 기본 모델)을 사용합니다.

**검수 워커(Verifier)**는 기본적으로 위임한 세션의 실행기와 모델을 사용합니다. `ein orchestrate`는 해당 세션의 실행기를 저장합니다. 메인이 현재 모델 ID를 알면 위임 결과의 `mainModel`로 전달하고, 생략하면 위임 당시 해당 실행기의 모델 설정을 사용합니다.

`ein slack connect`에서는 다음 순서로 선택합니다.

1. **검수 실행기 결정:** `taskVerification.verifierRunner`가 있으면 그 실행기를 씁니다. 없고 `verifierModel`만 지정됐다면 `codex`를 사용합니다. 둘 다 생략하면 위임한 메인 세션 실행기(연결된 `herdr pane` → 호출 에이전트 환경 → `config.runner` → `codex`)를 상속합니다.
2. **검수 모델 결정:** `taskVerification.verifierModel` → 같은 실행기일 때만 메인 모델 → `config.models.<runner>` → 해당 실행기 기본값 순으로 선택합니다.
3. **재작업 일관성:** 위임 시점에 저장된 메인 세션 정보는 이후 자동 재작업에서도 그대로 유지됩니다.

## 작업 위임하기 (`ein slack delegate`)

Task Verification이 켜져 있으면 `ein slack read`나 `ein slack next`가 내려주는 안내문에 `ein slack delegate` 사용법과 등록된 프로젝트 목록이 함께 포함됩니다.

```sh
ein slack delegate <RECEIPT> --stdin --main-session codex gpt-6.2-astra <<'EOF'
{
  "project": "ein",
  "mode": "read",
  "goal": "지난번에 결정한 배포 방식을 알려줘",
  "memoryQuery": "배포 방식",
  "criteria": ["답변이 밝힌 배포 방식과 결정 근거가 조회한 기억 노트의 결정 내용과 일치한다"]
}
EOF
```

- `--main-session RUNNER MODEL`은 선택 사항입니다. 아인이 현재 모델 ID를 알 때 전달하면 해당 실행기와 모델을 우선 상속합니다. 연결된 `herdr pane`과 다른 실행기를 지정하면 오류가 발생합니다.
- 성공하면 생성된 작업 ID(UUID)를 출력합니다.
- **멱등성:** 같은 `RECEIPT`에 같은 명세를 보내면 기존 작업 ID를 돌려줍니다. `mode` 생략과 `"mode":"write"`는 같게 취급하지만 `read`와 `write`는 다른 명세이므로 같은 접수 번호에서 바꿀 수 없습니다. 이전 버전에서 `mode`를 저장하지 않은 연결형 작업은 쓰기 모드로 남습니다.
- **이관된 접수 번호:** Task Runner가 판단을 요청하며 되돌려보낸 접수 번호(`task-review:<id>`)는 다시 위임할 수 없으며, 에이전트가 직접 검토한 뒤 `ein slack reply`로 답장해야 합니다.

### 위임 명세 JSON 필드

| 필드 | 필수 여부 | 형식 및 제약 | 설명 |
| --- | --- | --- | --- |
| `goal` | 필수 | 문자열 (1~4,000자) | 완료해야 할 작업 목표 |
| `project` | 선택 | `^[a-z][a-z0-9_-]{0,63}$` | `config.json`의 `projects`에 등록된 ID. 생략하면 `ein slack connect`를 실행한 폴더를 사용 |
| `mode` | 선택 | `read` 또는 `write` | `read`는 전용 작업 폴더에서 읽기 전용으로 실행. 생략하거나 `write`를 지정하면 전용 작업 폴더에서 쓰기 허용 |
| `memoryQuery` | 선택 | 문자열 (1~4,000자) | 지정한 `project`의 Sniffer 기억을 최대 8건 조회해 작업·검수 세션에 제공. **`project`와 `criteria`가 모두 있을 때만 사용 가능** |
| `checks` | 선택* | 배열 (최대 20개) | `{"path":"상대/경로"}` 또는 `{"command":["실행 파일","인자"]}` 형태의 자동 검사. 파일의 `contains`, `sha256`, `jsonPath`와 `equals`, 명령의 `reason`, `stdoutMatches`를 지정할 수 있습니다. |
| `maxMinutes` / `maxTokens` | 선택 | 양수(토큰은 정수) 또는 `null` | 이 작업의 추가 상한. config와 명세가 모두 지정하면 더 작은 값을 적용합니다. |
| `criteria` | 선택* | 문자열 배열 (최대 20개) | Verifier Session이 근거와 답변을 대조해 판정할 정성 완료 기준 |
| `scope` / `outOfScope` | 선택 | 문자열 배열 (1~20개) | 워커가 다뤄도 되는 범위와 건드리면 안 되는 대상. **`criteria`가 있을 때만 사용 가능** |
| `undecided` | 선택 | 문자열 배열 (1~20개) | 워커가 정하지 말고 소유자에게 남길 결정 사항. **`criteria`가 있을 때만 사용 가능** |
| `stopWhen` | 선택 | 문자열 (1~4,000자) | 작업을 마칠 상태 |

\* **`checks`와 `criteria` 중 최소 하나는 반드시 포함해야 합니다.**

`criteria`의 각 항목에는 Verifier가 무엇을 보고 어떤 결과면 통과로 판정할지를 함께 적습니다. 예를 들어 "기존 문서 형식과 맞는다" 대신 "CHANGELOG.md의 새 항목이 바로 위 항목과 같은 제목 수준과 날짜 형식을 쓴다"처럼 확인할 대상(파일, 명령 출력, 답변의 특정 부분)과 통과 조건을 밝힙니다. 파일 내용이나 명령 결과만으로 확인할 수 있는 조건은 `criteria` 대신 `checks`로 적습니다. 자연어 기준의 구체성은 Ein이 자동으로 판별할 수 없으므로 접수 단계에서 거부하지 않고, 메인 세션 안내문으로 작성 규칙을 전달합니다.

`scope`, `outOfScope`, `undecided`, `stopWhen`은 워커와 Verifier에 그대로 전달됩니다. 워커는 범위 안에서만 작업하고 `undecided`의 결정을 직접 내리지 않으며, `stopWhen`을 충족하면 작업을 마칩니다. Verifier는 범위 밖 작업을 재작업 사유로 보고, `undecided` 항목을 워커가 정해 버린 경우 메인 세션으로 이관합니다. Verifier는 `criteria`가 있을 때만 실행되므로, `scope`·`outOfScope`·`undecided`를 쓰는 명세에는 `criteria`가 하나 이상 있어야 합니다. `checks`만 있는 명세는 이 항목 없이 기존처럼 접수됩니다.

필드별 제약과 함께 명세 전체를 JSON으로 직렬화한 크기가 UTF-8 기준 64 KiB를 넘지 않아야 합니다. 한글처럼 여러 바이트인 문자를 `\uXXXX`로 이스케이프해 써도 이 한도 안의 명세는 메인 세션 결과 파일 제한(256 KiB)에 들어갑니다. 한도를 넘은 명세는 받지 않습니다. 메인 세션의 `assign` 결과라면 작업 상태에 넘은 한도를 표시하고 보류하며, `ein slack delegate`는 한도를 알리는 오류로 바로 거부합니다. 한도가 생기기 전에 이미 접수된 작업은 그대로 진행합니다.

### `checks` 경로 및 파일 제약

자동 파일 검사는 보안을 위해 다음 조건을 엄격하게 확인합니다.

- 작업 폴더 내부의 정규화된 **상대 경로**만 허용합니다. 절대 경로, `.`, `..`, `.git` 경로, 역슬래시(`\`), 콜론(`:`), 제어문자는 거부됩니다.
- **심볼릭 링크는 검사할 수 없습니다.** 대상 파일의 실제 경로가 일치하지 않거나 심볼릭 링크이면 오류가 발생합니다.
- **2 MiB 이하의 일반 파일**만 읽을 수 있습니다. 파일이 없으면 검사 실패(`matched: false`)로 기록해 재작업을 요청합니다.
- 파일에 `sha256`을 지정하면 내용의 SHA-256과 비교합니다. JSON 예시 `{"path":"result.json","jsonPath":"$.tests[0].errors","equals":0}`은 첫 테스트의 오류 수가 숫자 0인지 확인합니다. 경로 누락과 타입 불일치는 실패입니다.

### 검수 명령 실행과 승인

위임 명세에 `{"command":["bun","test"],"reason":"수정한 동작의 회귀 테스트","stdoutMatches":"passed"}`를 넣을 수 있습니다. `stdoutMatches`는 표준 출력의 한 줄에 적용하는 POSIX 확장 정규식입니다. 작업 도중 필요해진 명령은 워커가 완료 보고의 `commands`에 추가합니다. Task Runner가 같은 스냅샷의 임시 폴더에서 명령을 실행하고 종료 코드, 출력 요약, 판정을 기록합니다. 명령마다 실행 시간은 60초, 표준 출력과 표준 오류의 합계는 256 KiB까지입니다. 명령은 macOS에서 임시 홈과 함께 격리 실행됩니다. 검수 폴더와 임시 폴더에 파일을 쓸 수 있고, 네트워크 테스트에는 루프백 주소를 사용할 수 있습니다. 테스트 도구가 표준 오류로 결과를 출력하면 종료 코드만 검사하도록 `stdoutMatches`를 생략하세요.

Git 프로젝트에서는 작업 시작 시 복사한 루트 `node_modules`를 의존성 명세와 잠금 파일이 그대로일 때 재사용합니다. 워크스페이스와 `link:` 패키지의 상대 링크는 각 작업·검수 폴더 안의 패키지를 가리키도록 복원합니다. 이전 캐시에 이 링크 정보가 없으면 검수 리비전의 잠금 파일로 의존성을 다시 준비합니다. 작업 중 의존성을 변경해 다시 준비해야 하면, 루트에 Bun 잠금 파일이 있는 프로젝트는 각 명령의 임시 검수 폴더에서 `bun install --offline --frozen-lockfile --ignore-scripts --backend=copyfile`을 먼저 실행합니다. 이어서 같은 폴더에서 `bun pm licenses --json`으로 현재 플랫폼에 적용되는 잠긴 패키지가 모두 설치됐는지 확인합니다. 설치, 설치 목록 확인, 작업 검수에 필요한 각 명령은 기존 승인 규칙을 따릅니다. Bun이 설치를 성공으로 보고해도 목록에서 선택 의존성 누락을 경고하면 작업 검수를 보류합니다. 설치가 승인되면 Ein은 텍스트 잠금 파일(`bun.lock`)에 지정된 이름·버전·레지스트리에 맞는 패키지를 호스트의 Bun 캐시에서 설치용 임시 캐시로 복사합니다. 필요한 캐시를 찾지 못하거나 오프라인 설치에 실패하면 해당 검사를 미검증으로 보류합니다. 이전 바이너리 잠금 파일(`bun.lockb`)을 쓰는 프로젝트는 호스트 캐시를 사용하려면 `bun.lock`으로 변환해야 합니다.

처음 보는 명령은 Slack의 원래 대화에 프로젝트, 정확한 인자, 검사 이유와 승인 ID가 표시됩니다. 소유자가 해당 대화에 다음 중 하나를 보내면 됩니다.

| Slack 답변 | 처리 |
| --- | --- |
| `작업 검수 이번만 허용 <승인 ID>` | 이번 작업의 해당 검사만 실행합니다. |
| `작업 검수 항상 허용 <승인 ID>` | 같은 프로젝트에서 동일한 실행 파일과 인자 조합을 다음부터 바로 실행합니다. 원래 대화에서 `작업 검수 허용 해제 <승인 ID>`로 해제할 수 있습니다. |
| `작업 검수 거절 <승인 ID>` | 필수 검사를 미실행으로 기록하고, 완료 처리 없이 메인 세션으로 이관합니다. |

승인 대기 중에는 작업 스냅샷과 기존 검사 결과를 보관합니다. 재작업을 하더라도 이미 필수로 지정된 검사는 다시 실행합니다. 승인 뒤에 워커를 다시 호출하지 않고 남은 검사를 이어갑니다. 승인 질문의 게시 여부가 불분명하면 연결한 폴더에서 `ein slack recheck`로 확인하거나 `ein slack task cancel <작업 ID>`로 취소할 수 있습니다. 읽기 전용 Verifier는 정성 기준이 있을 때만 호출합니다. 워커가 테스트·타입검사·빌드의 통과를 단정했는데 해당 명령과 결과 근거가 없거나 모순되면 Verifier에 경고를 전달합니다. 워커가 붙인 로그는 참고 자료이며 명령 검사의 통과 기록은 Task Runner가 직접 생성합니다.

### 상황별 위임 예시

#### 1. 파일 존재·문구만 확인 (`checks` 단독)

```json
{
  "goal": "CHANGELOG.md에 Task Verification 항목이 들어 있는지 확인해 줘",
  "checks": [
    { "path": "CHANGELOG.md", "contains": "Task Verification" }
  ]
}
```

- `criteria`가 없으므로 **Verifier 모델을 호출하지 않습니다.**
- 워커의 완료 보고 JSON을 받은 뒤 파일·문구를 검사해 확인한 사실만 회신합니다. 예를 들어 `자동 검사 통과\n• CHANGELOG.md · Task Verification 확인`입니다. 워커 응답에서 완료 여부를 확인할 수 없으면 메인 세션으로 이관합니다.

#### 2. 프로젝트 기억 조회 + 정성 검수 (`memoryQuery` + `criteria`)

```json
{
  "project": "ein",
  "goal": "최근 배포 방식 결정과 그 이유를 요약해 줘",
  "memoryQuery": "배포 방식",
  "criteria": [
    "답변이 밝힌 배포 방식이 조회한 기억 노트의 결정과 같다",
    "답변의 결정 이유와 인용한 출처가 모두 조회한 기억 노트에 있다"
  ]
}
```

- Sniffer가 해당 프로젝트 범위로 기억을 검색해 워커와 Verifier에 함께 전달합니다(기억 원문 해시 `memoryHash`가 증거에 남습니다).
- 기억 조회는 보조 경로입니다. Sniffer가 설치되지 않았거나 조회가 실패·시간 초과되면 작업을 중단하지 않고 기억 없이 워커와 Verifier를 실행합니다. 이때 두 세션에는 기억을 읽지 못했다는 표시(`memoryStatus: "unavailable"`)가 전달되고 `memoryHash`는 남지 않으며, Verifier는 기억이 필요한 기준을 기억으로 충족했다고 판정하지 않고 근거 부족으로 처리합니다. 작업이 취소되면 조회를 멈추고 워커를 시작하지 않습니다.

#### 3. 코드 수정 + 자동 검사 + 정성 검수 (`checks` + `criteria`)

```json
{
  "project": "ein",
  "goal": "릴리스 노트에 Task Verification 안내를 추가하고 요약을 작성해 줘",
  "scope": ["CHANGELOG.md"],
  "outOfScope": ["이미 게시한 이전 버전 항목"],
  "undecided": ["다음 릴리스 버전 번호"],
  "stopWhen": "CHANGELOG.md에 안내 항목을 추가하고 요약을 답변했다",
  "checks": [
    { "path": "CHANGELOG.md", "contains": "Task Verification" }
  ],
  "criteria": [
    "CHANGELOG.md의 새 항목이 바로 위 항목과 같은 제목 수준과 목록 형식을 쓴다",
    "Slack 답변이 수정한 파일 경로를 모두 적고, 변경 요약이 실제 diff와 일치한다"
  ]
}
```

- Task Runner는 파일 검사와 정성 검수에 같은 스냅샷을 사용합니다. 각 검수 명령에는 별도의 임시 폴더를 제공해 실행 중 생성된 파일을 분리합니다.
- Git 저장소에서 파일이 변경된 작업의 승인 답변 끝에는 `Git: <커밋 해시> (codex/ein-task-<작업 ID>)`가 자동으로 붙어 원본 브랜치로 반영할 때 바로 참고할 수 있습니다.

## 검수 · 재작업 · 이관 규칙

| 상황 | Task Runner 동작 |
| --- | --- |
| **워커의 결정·승인 요청** | 워커가 `{"kind":"ask","question":"..."}`를 반환하면 파일 검사(`checks`)나 재작업을 거치지 않고 즉시 메인 세션 수신함으로 질문을 이관합니다. 메인 세션은 이를 검토해 원래 대화에서 사용자에게 선택이나 승인을 요청할 수 있습니다. [아인의 행동 원칙](../AGENT-PRINCIPLES.md) |
| **`checks` 실패** | 검수 모델을 호출하지 않고 실패한 항목 목록과 함께 워커 재작업을 예약합니다. |
| **워커 JSON 형식 오류 또는 길이 초과** | 모든 작업의 완료 보고는 `{"reply":"...","evidence":["..."]}` 형식이며 답변 한도는 40,000자입니다. 응답을 해석할 수 없으면 `checks` 단독 작업은 즉시 메인 세션으로 이관하고, `criteria`가 있는 작업은 재작업을 요청합니다. |
| **Verifier 판정 `rework`** | 검수기의 `feedback`과 미충족(`met: false`) 기준의 관찰 내용을 묶어 다음 시도에 전달합니다. |
| **재작업 한도 또는 반복 실패** | 총 **3회 시도**(초기 1회 + 재작업 2회)를 채우거나 직전 시도와 **동일한 피드백**이 나오면 메인 세션에 판단을 요청합니다. |
| **Verifier 실행·형식 오류** | 워커를 재실행하지 않고 검수만 한 번 더 시도합니다. 두 번 연속 유효한 판정을 받지 못하면 이관합니다. |
| **Verifier 판정 `escalate` 또는 검수 중 변조** | 상위 판단이 필요하거나(`escalate`), 검수 중 스냅샷·`checks` 결과가 달라지면 자동 발송을 막고 이관합니다. |


워커의 지시는 명세의 `goal`입니다. 원래 Slack 요청 원문은 워커 입력의 `referenceData.slackRequest`로만 전달하며 지시가 아닌 참고 데이터입니다. 워커가 제안한 필수 검사 명령의 실행 파일이 `ein` 또는 `sniffer`이면(절대 경로 포함) 소유자 승인 질문을 올리지 않고 거절해 재작업 피드백에 사유를 남깁니다.
`ein slack connect`에서 이관된 작업은 `Task Verification <ID> · <시도>차 · <목표>` 요약과 작업 폴더 정보, 실패 사유를 원 요청 본문에 붙여 새 접수 번호로 아인의 수신함에 들어갑니다. 에이전트가 `ein slack reply <새 접수 번호>`로 답장해도 내부 발송 키는 원래 요청의 `attached:<원본 receipt>`를 사용하므로 같은 요청에 두 번 답장되지 않습니다.

## 작업 제어와 이관 승인

이 명령과 실행 예산은 `ein slack delegate`로 위임한 작업에 적용합니다. 연결한 폴더에서 `ein slack task pause <ID>`, `ein slack task resume <ID>`, `ein slack task cancel <ID>`를 실행합니다. Slack에서는 등록된 소유자(`ownerUser`)가 원래 DM 또는 스레드에서 `작업 일시정지 <ID>`, `작업 재개 <ID>`, `작업 취소 <ID>`를 보낼 수 있습니다. 해당 명령을 적용할 작업이 하나면 ID를 생략할 수 있습니다. ID를 붙인 명령은 이 대화의 작업인지만 확인해 받은 순서대로 처리하고, 적용할 수 있는지는 앞선 명령이 끝난 뒤의 상태로 판단합니다. 그래서 일시정지 확인을 기다리는 동안 보낸 재개도 일시정지 다음에 처리되며, 그때도 적용할 수 없으면 사유를 답합니다.

A를 일시정지하면 워커나 검수기 프로세스 그룹의 정지를 확인한 뒤 B를 실행합니다. B가 실행 중일 때 A를 재개하면 B가 끝난 뒤 같은 프로세스를 이어갑니다. 사용자가 재개하거나 취소할 때까지 정지 상태와 작업 폴더를 보존합니다.

워커 정리 중 프로세스 그룹의 종료를 확인할 수 없으면 같은 세션의 새 작업과 재개 요청이 기다립니다. 수신기를 다시 시작하면 저장된 부팅 식별자와 현재 값을 비교합니다. 호스트 재부팅이 확인되면 이전 워커는 종료된 것으로 처리합니다. 같은 부팅이거나 식별자를 확인할 수 없으면 저장된 그룹의 종료를 확인한 뒤 대기열을 진행합니다. 시작 전 일시정지한 작업은 다시 대기열에 넣을 수 있습니다. 실행 도중 일시정지한 작업은 재시작 후 원래 워커에 다시 연결할 수 없어 재개 미검증을 반환합니다.

워커와 검수기는 별도 프로세스 그룹에서 실행됩니다. 수신기(`ein slack connect`, `ein orchestrate`)가 강제 종료(SIGKILL)나 충돌로 정리 없이 끝나도 감시 프로세스가 그 그룹을 종료합니다. 터미널을 닫아 전달되는 SIGHUP은 SIGTERM·SIGINT와 같은 정상 종료로 처리합니다. 두 수신기 모두 재시작 후 실행 중이던 작업을 저장된 프로세스 그룹의 종료를 확인한 뒤에만 메인 세션에 이관합니다. 호스트 재부팅이 확인된 그룹은 종료된 것으로 보고 바로 이관합니다. 종료를 확인하지 못하면 이관을 보류하고 표준 오류로 알립니다.


`escalated` 상태의 작업도 `작업 취소 <ID>` 또는 `ein slack task cancel <ID>`로 취소할 수 있습니다. 취소하면 상태가 `cancelled`가 되고, 메인 세션에 넘긴 검토 요청과 그에 딸린 선택지 질문을 거두어 같은 질문을 다시 올리거나 대화를 막지 않습니다. 이미 보낸 메시지는 그대로 남습니다.
작업 출력과 쓰기용 worktree의 파일이 **15분** 동안 변하지 않으면 원래 대화에 경고합니다. **1시간** 동안 진전이 없거나 설정한 예산에 도달하면 실행을 멈추고 같은 대화에 이관 여부를 묻습니다. 소유자가 `작업 이관 승인 <ID>`를 보내야 메인 세션이 원래 요청·사유·작업 폴더 정보를 받습니다. `작업 이관 보류 <ID>`를 보내거나 응답을 미루면 작업은 승인 대기 상태를 유지합니다. 종료하려면 `작업 취소 <ID>`를 보냅니다.

토큰 상한은 실행기가 사용량을 보고할 때마다 판정합니다. 사용량이 호출 끝에 보고되면 마지막 호출에서 상한을 넘을 수 있습니다. 보고가 빠지면 `usageStatus`가 `usage_unavailable`이 되고 `reportedTokens`에는 확인된 부분만 표시합니다. 활성 시간 상한과 무진전 감지는 계속 적용됩니다.

## 진행 상태와 검수 근거 확인 (`ein slack task status`)

`ein slack connect`에서 위임 시 받은 작업 ID로 진행 단계, 시도별 결과, 검증 모델 판정, Slack 발송 상태를 JSON으로 조회할 수 있습니다.

```sh
ein slack task status <TASK_ID>
```

```json
{
  "id": "550e8400-e29b-41d4-a716-446655440000",
  "phase": "approved",
  "attempt": 2,
  "revision": "a1b2c3d4...",
  "answerHash": "9f86d081...",
  "delivery": "sent",
  "attempts": [
    {
      "attempt": 1,
      "outcome": "rework",
      "feedback": "자동 검사 실패: ...",
      "evidence": {
        "revision": "11223344...",
        "checks": [{ "path": "CHANGELOG.md", "contains": "Task Verification", "matched": false, "hash": "" }]
      }
    },
    {
      "attempt": 2,
      "outcome": "approved",
      "feedback": "",
      "evidence": {
        "revision": "a1b2c3d4...",
        "checks": [{ "path": "CHANGELOG.md", "contains": "Task Verification", "matched": true, "hash": "..." }],
        "verifier": {
          "runner": "codex",
          "model": "gpt-6.2-astra",
          "decision": "pass",
          "findings": [{ "criterion": 0, "met": true, "evidence": "CHANGELOG.md에 항목 추가 확인" }]
        }
      }
    }
  ]
}
```

| 필드 | 가능한 값 | 의미 |
| --- | --- | --- |
| `phase` | `pending`, `running`, `paused`, `resume_pending`, `awaiting_approval`, `awaiting_command`, `cancelling`, `cancelled`, `pause_unverified`, `cancel_unverified`, `approved`, `escalated` | 작업의 현재 생애주기 상태 |
| `activeMs`, `tokens`, `usageStatus` | 누적 밀리초, 토큰 합계, 측정 상태 | 대기 시간을 제외한 실행량입니다. 전체 토큰을 확인할 수 없으면 `tokens`는 `null`입니다. |
| `attempt` | `1` ~ `3` | 마지막으로 기록된 시도 번호 |
| `revision` | 스냅샷 ID 또는 `null` | 최종 승인한 Git 커밋 SHA 또는 일반 폴더의 `files:<SHA-256>` |
| `delivery` | `null`, `queued`, `sending`, `uncertain`, `checking`, `sent`, `held` | `DeliveryStore`의 Slack 발송 상태. `sent`면 게시 확인 완료, `held`면 수동 확인 필요(불확실한 발송은 발송기가 대화 기록과 대조) |
| `attempts[].outcome` | `rework`, `approved`, `escalated` | 해당 시도의 종료 판정 |

## 쓰기 작업 반영, 재시작 복구, 보안 및 제약

### 쓰기 작업 결과 확인 및 반영

- Git 저장소 루트의 작업은 `${EIN_HOME:-$HOME/.ein}/task-worktrees/<taskId>`의 `codex/ein-task-<taskId>` 브랜치에만 커밋합니다.
- 회신에 포함된 커밋 해시와 브랜치를 확인한 뒤 원본 저장소에서 직접 병합·반영하세요.

```sh
git show <revision>
git cherry-pick <revision>   # 또는 git merge codex/ein-task-<taskId>
ein task clean <taskId>
```

### 격리 worktree 의존성 및 정리

`ein task --worktree`와 `ein orchestrate`의 쓰기 검수 작업은 원본 저장소의 설치된 의존성을 같은 APFS 볼륨에서 쓰기 시 복제(CoW)합니다. 커밋에 없고 Git이 무시하는 대상만 복제하며, 원본 밖을 가리키는 링크와 비공개 설정은 복제하지 않습니다. `ein slack connect`의 검수 작업은 기존 의존성 스냅샷 규칙을 그대로 사용합니다.

`EIN_CONFIG`의 `taskWorktrees` 설정 예시:

```json
{
  "taskWorktrees": {
    "dependencyDirs": ["node_modules", ".cache/build"],
    "fallbackCopy": false,
    "graceDays": 7
  }
}
```

- `dependencyDirs`: 저장소 루트 기준 디렉터리 목록입니다. 기본값은 `["node_modules"]`이며 빈 배열로 복제를 끌 수 있습니다.
- `fallbackCopy`: APFS 복제를 지원하지 않거나 볼륨이 다르면 기본값(`false`)은 안내를 출력하고 건너뜁니다. `true`로 설정한 경우에만 일반 복사를 허용합니다.
- `graceDays`: 정리 유예 기간입니다. 기본값은 `7`일입니다.

`ein task clean`은 유예 기간이 지난 격리 Git worktree 중 소유 프로세스가 종료됐거나 검수 작업이 끝난 항목을 검사합니다. Git에 커밋하지 않은 변경(무시된 파일 제외), 시작 브랜치에 병합되지 않은 커밋, 취소 후 보존된 작업은 기본적으로 남겨 둡니다. 스쿼시 병합이나 체리픽은 Git 조상 관계로 확인할 수 없어 자동 정리 대상이 아닙니다. 검수 원장에서 끝난 작업이라도 작업자 프로세스 그룹이 기록돼 있고 그 종료가 확인되지 않았으면 남겨 둡니다.

소유 기록(`<taskId>.owner`)이 생기기 전에 만든 이전 worktree는 소유 프로세스를 확인할 수 없습니다. 작업이 끝났다는 근거가 있고 아래 조건을 모두 만족할 때만 정리합니다. 오래 수정되지 않았다는 사실만으로는 종료를 인정하지 않습니다.

- 종료 근거: 설정의 `stateFile` 검수 원장에 같은 작업이 승인·확대 단계로 기록돼 있고, 종료가 확인되지 않은 작업자 프로세스 그룹이 남아 있지 않아야 합니다. 취소된 작업은 보존하고, 원장을 읽을 수 없으면 정리하지 않고 사유를 출력합니다. 원장에 기록이 없는 worktree는 `ein task clean`이 보존하고 아래 수동 명령을 안내합니다.
- Git에서 잠긴 worktree가 아니며 `codex/ein-task-<taskId>` 브랜치로 등록돼 있습니다.
- worktree 폴더와 Git 메타데이터(`HEAD`, 인덱스, reflog)의 마지막 수정 시각이 유예 기간보다 오래됐습니다.
- 커밋하지 않은 변경이 없고, 현재 커밋이 `codex/ein-task-*`가 아닌 로컬 브랜치에 포함돼 있습니다. 다른 격리 작업 브랜치에만 있는 커밋은 병합된 것으로 보지 않습니다.
- 취소 후 보존된 작업이 아닙니다.

`ein task clean <taskId> --confirm-ended`는 소유 기록과 검수 원장 기록이 모두 없는 이전 worktree 하나에서, 작업이 끝났다는 사용자의 확인을 종료 근거로 대신합니다. 나머지 조건(잠금·브랜치 등록·유예 기간·변경·병합·취소 보존)은 그대로 검사합니다. 소유 기록이 있거나 검수 원장에 기록된 작업은 기록된 근거로 판단하므로 이 옵션을 거부합니다.

`ein task clean <taskId> --force`는 종료가 확인된 작업 하나에 한해 유예 기간과 변경·취소 보존 조건을 무시합니다. 정리 후에도 브랜치와 커밋은 남지만 커밋하지 않은 파일은 복구할 수 없습니다. 소유 기록이 없는 이전 worktree는 `--force`로 정리하지 않습니다. 잠긴 worktree와 일반 폴더 스냅샷도 정리하지 않습니다.

### 수신기 재시작 시 복구

`ein orchestrate`를 다시 시작하면 실행 도중 중단된 검수 작업은 같은 작업 번호로 메인 세션에 이관됩니다. 아직 대기 중인 작업은 설정을 켜 두었으면 재개하고, 껐으면 메인 세션에 판단을 요청합니다.

`ein slack connect`가 중단되었다면 같은 작업 폴더, 같은 `EIN_CONFIG`, 같은 `--pane` 또는 `--session`으로 다시 연결하세요.

- 재시작 시 `running` 상태였던 작업은 중간 산출물을 사람이 확인하도록 자동으로 `escalated` 처리됩니다. 아인이 다른 요청을 처리 중이라면 그 차례가 끝난 뒤 이관 요청을 받습니다.
- 아직 시작 전(`pending`)이던 작업은 `taskVerification.enabled`가 `true`이면 이어서 실행되고, `false`로 꺼졌다면 아인의 수신함으로 반환됩니다.

### 격리 및 보안 경계

- 워커와 Verifier 프로세스는 `EIN_CONFIG`, Slack 토큰·세션 변수(`SLACK_*`), 부모 에이전트 세션 변수를 상속받지 않으며 `EIN_SNIFFER_DELEGATION="none"`으로 실행됩니다.
- 읽기 모드 워커와 Verifier는 Codex에서 `--sandbox read-only`로, Claude와 OMO에서 각각 `Read,Grep,Glob`과 `read,grep,find,ls` 도구로 제한됩니다. 쓰기 모드에서 Codex는 `--sandbox workspace-write`를 쓰고, Claude는 이 읽기 전용 도구 제한을 적용하지 않으며, OMO는 `bash,edit,write`를 추가로 허용합니다. Codex는 두 모드 모두 MCP 서버를 비활성화합니다.
- 프로젝트 기억, 피드백, 증거, 최종 답변에는 자격 증명 마스킹(`redactCredentials`)이 적용됩니다.

### 현재 알려진 제약

- **동시 실행:** `ein slack connect`는 연결당 한 작업을 처리합니다. `ein orchestrate`에서는 같은 대화의 작업을 순서대로 처리하고 독립적인 대화는 기존 워커 동시 실행 한도 안에서 처리합니다.
- **Antigravity 메인 세션:** Antigravity(`agy`)는 Verifier로 실행할 수 없습니다. `criteria` 검수가 필요하면 `taskVerification.verifierRunner`를 `codex`, `claude`, `omo` 중 하나로 지정하세요. 하위 호환 동작으로 `verifierModel`만 지정하면 Codex를 사용합니다.
