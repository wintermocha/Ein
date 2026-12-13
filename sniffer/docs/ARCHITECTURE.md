# Sniffer 아키텍처

기준일: 2026-11-26 KST. 이 문서는 현재 소스 코드를 기준으로 Sniffer의 구조를 설명합니다. 각 제품 API의 공식 명세는 문서 끝의 참고 링크와 `PROVENANCE.md`에서 확인할 수 있습니다.

## 1. 핵심 설계 원칙

**기억 에이전트는 읽기만 담당하고, 저장은 메인 LLM이 요청합니다. 저장소·검색 코어는 공통 Go 엔진이 맡고, 모델 실행과 대화 관리는 각 제품의 네이티브 기능에 맡깁니다.**

Ein은 전체 프로젝트 이름이고, Sniffer는 그 안에서 장기 기억을 다루는 엔진이자 실행 명령입니다. Go 코어가 사용자가 지정한 기본 기억을 로컬에서 선택합니다. 추가 검색에서는 제품의 기억 LLM이 검색어를 고르고 현재 질문에 필요한 기억을 제안합니다.

| 역할 | 담당 | 구현 위치 |
| --- | --- | --- |
| 현재 대화에 필요한 기억 판단 | 제품의 기억 LLM | Claude 네이티브 에이전트 / Codex 스레드 / `agy` 대화 |
| 모델 호출, 대화 이력, 프롬프트 캐시 | 제품 런타임 | 각 제품의 네이티브 API |
| 관찰 전달, 호출 순서, 취소 제어 | 제품 어댑터 | Claude TS mod, `internal/native`, `internal/worker` |
| 한영 검색, 범위 제한, 본문 분할 조회 | 공통 Go reader | `internal/search`, `internal/recall` |
| 저장 필요성과 저장 내용 결정 | 메인 LLM | 메인 전용 writer 도구 또는 CLI |
| YAML 검증, Git 커밋, 충돌·복구 처리 | 공통 Go writer | `internal/store`, `internal/model` |
| 버전·범위 재검증, 중복 전달 방지 | 공통 Go 코어 | `internal/recall`, `internal/ledger` |

## 2. 전체 동작 흐름

```mermaid
flowchart TD
  M["메인 LLM"]
  subgraph Recall["자동 회상 경로 (읽기 전용)"]
    O["제품 어댑터 / Hook"]
    A["제품별 Sniffer 기억 에이전트<br/>(읽기 전용)"]
    R["공통 Go Reader<br/>(search · read · context)"]
    V["Go 검증기<br/>(범위 · 최신 revision 재확인)"]
    L["전달 원장 (Ledger)<br/>claim · 중복 억제 · ACK"]
    O -->|"질문·도구 관찰 전달"| A
    O -->|"기본 기억 로컬 조회 (always_on)"| V
    A <-->|"검색어 선택 · 본문 페이지 조회"| R
    A -->|"Decision (ID + revision)"| V
    V -->|"저장된 설명과 검증된 출처 조립"| L
    L -->|"주입할 기억 반환"| O
  end
  subgraph Write["명시적 저장 경로 (메인 전용)"]
    W["Go Writer<br/>(YAML 검증 · CAS · Journal)"]
  end
  G[("Git Markdown 저장소")]
  M -->|"관찰 발생"| O
  O -->|"검증된 기억 주입"| M
  R <-->|"committed HEAD 읽기"| G
  M -->|"명시적 save / promote"| W
  W -->|"원자적 Git 커밋"| G
```

읽기 전용 에이전트에는 저장 도구를 연결하지 않습니다. Go 엔진이 최종 ID와 `revision`을 다시 검증한 뒤 같은 Git blob의 `description`을 요약으로 사용합니다. 별도 요약 모델을 호출하지 않습니다. 저장 경로는 회상 경로와 분리되어 있습니다.

### 제품별 연결 방식

| 구분 | Claude Code | Codex | `agy` CLI |
| --- | --- | --- | --- |
| 연결 계층 | TS mod | command hooks + 얇은 Go 코디네이터 | command hooks + 얇은 Go 코디네이터 |
| 기억 대화 | 회상 요청마다 `agent.spawn` | 같은 `app-server` 프로세스의 `thread/start` 및 `turn/start` | 계속 열어 둔 `stream-json` stdin, 같은 conversation ID |
| 모델 | Haiku 5.5 / medium | GPT-6 Luna / low / Fast | Gemini `gemini-4-hydrogen-low` |
| reader 접점 | 네이티브 custom tools → Go `bridge tool` | dynamic tool callback → Go reader | 전용 reader MCP → Go reader |
| 상주 Go HTTP 워커 | 없음 | 있음 (이벤트·취소 전달용) | 있음 (이벤트·취소 전달용) |
| 메인 저장 접점 | 메인 전용 네이티브 custom tools | 메인 writer MCP 또는 명시적 CLI | 메인 writer MCP 또는 명시적 CLI |
| 전달 시점 | 프롬프트 또는 실제 메인 도구 결과 경계 | 공식 추가 context 지원 hook | `PreInvocation.injectSteps` |

`codex app-server`를 새로 띄운다고 해서 실행 중인 메인 Codex CLI의 스레드에 자동으로 붙지는 않습니다. 대신 메인 hook이 크기를 제한한 관찰 내용을 전용 기억 스레드로 전달합니다. `agy` 역시 메인 대화의 내부 기록 전체를 자동으로 공유하지 않고 hook으로 관찰 내용을 넘기는 방식입니다.

## 3. 회상 흐름과 Go 엔진의 역할

1. 현재 프로젝트 경로를 확인해 제품·메인 세션과 연결합니다. 등록되지 않았거나 서로 다른 프로젝트 루트가 섞인 작업 공간은 거절합니다.
2. Go 코어가 커밋된 기억에서 `always_on: true`인 기본 기억을 고릅니다. 같은 `key`에서는 표시 여부와 무관하게 전체 허용 범위의 우선순위를 먼저 적용합니다. 어댑터는 첫 주입 경계에서 기본 기억을 전달하고 사용자 질문과 도구 관찰에 대한 추가 검색은 비동기로 시작합니다.
3. 에이전트는 `memory_search`로 검색어를 정해 찾아보고, 필요하면 한국어·영어 표현을 바꿔 다시 검색합니다. 긴 문서는 `memory_read`로 페이지 단위로 읽어 볼 수 있습니다.
4. 에이전트는 최대 3개의 `{id, revision}` 또는 `none`을 반환합니다. 저장이나 승격을 지시하는 Decision은 허용하지 않습니다.
5. 실제로 문맥을 주입하기 직전에 현재 범위 계층, 기억 파일의 blob `revision`, 동일 key 덮어쓰기 규칙(사람 작성 > `needs-human`·교정 누적 에이전트 기억 > 일반 기억 순으로 앞서고, 같은 순위면 더 가까운 범위 우선)을 다시 검사합니다.
6. 전달 원장(delivery ledger)에 요약 전달 `claim`을 기록하고 `summary`, `id`, `scope`, `revision`과 만료 시각이 있으면 `expires`를 어댑터에 돌려줍니다. 본문과 로컬 경로는 포함하지 않습니다.
7. 어댑터가 전달을 마친 것으로 확인되면 `emitted`로 기록하고, 전달 여부가 불확실한 경우에는 `uncertain`으로 남깁니다.

추가 검색에서 어떤 검색어를 쓸지는 기억 에이전트가 결정합니다. Go 코어는 YAML 스키마, 범위·버전 일치, 용량 제한, 중복 차단을 검사합니다.

### 읽기 도구 사양

| 도구 | 입출력 | 제한 |
| --- | --- | --- |
| `memory_context` | 현재 요청의 제한된 관찰 내용 | 다른 세션의 대화를 열지 않음 |
| `memory_search` | 검색어, 최대 20건(`description`, 1,000자 발췌, `revision`) | 현재 프로젝트와 상위 범위만 조회 |
| `memory_read` | 기억 ID, 문자 `offset`과 `limit` | 기본 6,000자, 회당 최대 16,000자(이어 읽기 가능) |

한 요청 안에서 도구 호출 시도는 최대 12회, 결과 크기는 합계 192 KiB까지 허용하며 실패한 시도도 횟수에 포함합니다. 자동 전달에는 기본 12 KiB 예산을 따로 적용합니다. 안내문과 JSON 이스케이프를 포함한 요약·출처의 UTF-8 바이트 수를 계산합니다. 남은 예산을 넘는 항목은 자르거나 전달 처리하지 않고 건너뜁니다. 본문 길이는 이 계산에 영향을 주지 않습니다.

## 4. 세션 수명과 재사용

### Claude Code

TS mod가 요청마다 읽기 전용 자식을 시작합니다. `agent.report`를 가로채 자식의 Decision에서 ID와 revision을 꺼내고 Go 코어에 검증을 맡깁니다.

정상 답변 종료 시 아직 실행 중인 자식은 중지하고 이미 받은 미전달 참조만 다음 사용자 요청을 위해 잠시 보관합니다. 중단·압축·세션 종료·작업 경로 변경 시에는 보관한 참조를 폐기합니다. [Claude mod 생명주기](CLAUDE-MOD.md)

### Codex와 `agy`

`sniffer run`이 메인 CLI와 Go 코디네이터를 연결합니다. 코디네이터는 메인 대화 ID별로 네이티브 기억 세션을 하나씩 관리하며, 정상적인 요청에서는 같은 세션을 재사용합니다. 이미 실행 중인 세션에 새 요청을 겹쳐 보내지는 않습니다.

자동 회상이 켜져 있으면 코디네이터가 시작할 때 허용 범위의 Git 스냅샷을 백그라운드에서 준비합니다. 이 스냅샷은 프로세스 메모리에만 저장합니다. 조회할 때마다 프로젝트와 작업 폴더 연결을 확인하고 Git HEAD가 바뀌면 다시 읽습니다. 만료 여부는 전달 시점에 확인합니다. 별도 코디네이터가 없는 Claude mod는 세션 시작 시 후보의 ID와 revision만 준비하고 첫 요청에서 로컬 저장소를 다시 확인합니다.

모델 호출이 취소되거나 프로토콜 오류로 대화 상태를 확신할 수 없게 되면 해당 전송 프로세스를 종료합니다. 다음 요청에서는 새 네이티브 대화를 열고 최근 메인 관찰 내용 일부를 복구용 초기 문맥(seed)으로 넘겨줍니다. 다만 이전 모델의 사고 과정이나 도구 응답, 전체 대화 기록을 그대로 복원하는 방식은 아니므로 에이전트가 다시 검색하고 읽어야 합니다.

런처가 종료되거나 연결이 끊기면 owner pipe의 EOF를 받은 코디네이터가 리스너와 하위 프로세스를 정리합니다. 정상 `Stop`에서는 현재 턴의 주입을 닫습니다. 코디네이터는 다음 사용자 요청이 올 때까지 기존 제한 시간 안에서 회상 작업이 끝날 수 있게 두고, 그 요청이 들어오면 완료된 결과만 재검토합니다.

## 5. 관찰 범위와 주입 시점

기억 에이전트를 따로 유지한다고 해서 메인 LLM의 내부 사고 과정까지 읽는 것은 아닙니다. 어댑터가 각 제품의 공식 API로 전달받은 정보만 넘깁니다.

| 제품 | 관찰하는 정보 | 구현 범위 |
| --- | --- | --- |
| Claude Code | 최근 공개 세션 메시지와 메인 도구 관찰, 새 사용자 요청 | 네이티브 hook 계약 범위 내의 일부 발췌 |
| Codex | 사용자 프롬프트, 허용된 도구 메타데이터, `PostToolUse`의 제한된 텍스트 결과 | 전체 transcript를 재생하지는 않음 |
| `agy` | `lastUserInput`, 공식 `toolCall` 메타데이터와 오류 텍스트 | 공식 hook에 포함된 메타데이터만 사용(transcript 파일 직접 읽기 미구현) |

Codex의 도구 결과 발췌는 최대 4 KiB로 제한되며, 임의의 셸 명령 본문이나 파일 쓰기 전체 본문, 비텍스트 MCP 결과는 관찰에서 제외합니다. 흔한 토큰과 비밀번호 패턴은 마스킹하지만, 자유 텍스트 안의 모든 비밀 정보를 완벽히 가려 내지는 못하므로 주의해야 합니다.

사용자 프롬프트는 기본 설정에서 추가 검색 모델을 기다리지 않습니다. 현재 턴의 도구 호출 등 다음 주입 시점에 준비된 결과를 전달합니다. 정상 종료 후에는 60초 안에 들어온 같은 대화의 다음 사용자 요청에서만 미전달 참조를 재검토합니다. 프로젝트·작업 폴더·범위 계층·epoch가 일치하고 새 질문의 로컬 검색 결과에도 같은 ID와 revision이 있어야 합니다. 만료·중복·출력 제한을 적용한 후 전달하며 추가 응답을 시작하지 않습니다.

## 6. 저장 경로

어떤 내용을 어느 범위에 기억으로 남길지는 메인 LLM이 결정합니다. Claude Code에서는 메인 전용 `memory_save`·`memory_promote` 도구를, Codex와 `agy`에서는 메인에 연결한 writer MCP나 `sniffer memory save/promote` 명령을 씁니다.

```mermaid
sequenceDiagram
  participant M as 메인 LLM
  participant W as Go Writer
  participant G as Git 저장소
  M->>W: 저장·승격 요청 (Markdown, scope, expected revision, request ID)
  W->>W: 1. writer lock(flock) 획득 · request ID 확인 · YAML 검증
  W->>G: 2. committed HEAD와 대상 blob revision 충돌 확인
  G-->>W: 현재 snapshot · blob revision
  W->>W: 3. 변경 전/후 바이트를 복구 Journal에 선기록
  W->>G: 4. private index 구성 → commit-tree → update-ref(CAS)
  G-->>W: 새 commit · blob revision 확정
  W->>W: 5. Journal 완료 표시 · lock 해제
  W-->>M: commit, revision, 변경 경로 반환
```

새 문서를 만들 때만 `--if-revision new`를 쓰고, 수정할 때는 실제 blob `revision`을 넘겨야 합니다. 같은 `request_id`와 같은 입력으로 재시도하면 기존 결과를 돌려주고, 같은 `request_id`에 다른 입력을 넣으면 거부합니다. 기억의 원문을 임의로 쪼개거나 범위를 자동으로 올리지는 않으며, 전체·부분 승격 역시 별도의 명시적 저장 요청으로만 처리합니다.

저장 경계는 일차적으로 기억 에이전트의 제품 권한 제한으로 막고, 추가로 Go role·MCP 프로필·bridge의 main/agent 검사로 한 번 더 확인합니다. 다만 이는 같은 로컬 사용자 환경에서 실수로 권한이 섞이는 것을 막는 애플리케이션 계층의 구분이며, 운영체제 수준의 프로세스 격리 기능을 대체하는 보안 경계는 아닙니다.

## 7. 중앙 저장소와 공유 범위

| 경로 | 내용 |
| --- | --- |
| `~/.ein/config.json` | 실제 프로젝트 경로, 제품 실행 파일 경로, 예산 설정 |
| `~/.ein/bin/sniffer` | 공통 Go 실행 파일 |
| `~/.ein/adapters/` | Claude mod와 CLI hook 예제 |
| `~/.ein/memory/store/` | 별도 Git 저장소, Markdown과 scope registry |
| `~/.ein/memory/state/sessions/` | 현재 request·bounded observation·도구 예산, private 파일 |
| `~/.ein/memory/state/deliveries/` | 내용 해시와 전달 영수증, 본문 없음 |
| `~/.ein/memory/state/transactions/` | 저장 journal, 복구용 변경 전후 bytes 포함 |
| `~/.ein/memory/state/handoffs/` | `ein handoff prepare`로 저장한 프로젝트·폴더·브랜치별 인수인계 메모 |
| `~/.ein/run/<run-id>/` | Codex/agy 연결 token·native runtime·현재 context |

“읽기 전용”은 기억 본문과 Git 저장소를 수정하지 않는다는 뜻입니다. 회상 에이전트 대화를 이어 가기 위한 로컬 요청 상태와 도구 예산 메타데이터는 기록됩니다. 반면 일반 `memory search/list/read` CLI 명령은 세션 파일이나 전달 원장 파일도 만들지 않습니다. Ein 설정에만 등록된 프로젝트도 마찬가지로, 저장소 초기화와 프로젝트 범위 등록은 첫 명시적 저장·승격 때만 일어납니다. 그 전의 조회와 자동 회상은 이 프로젝트를 전역 바로 아래의 빈 범위로 보고 Git 저장소나 저장 트랜잭션을 만들지 않습니다.

논리 계층은 전역, 그룹, 프로젝트, 작업 폴더로 구성됩니다. 프로젝트를 지정하지 않은 폴더는 전역 바로 아래에 연결합니다. 여러 작업 폴더를 한 프로젝트에 연결하면 프로젝트와 상위 그룹의 기억을 공유하고 각 폴더의 기억은 그 작업 폴더에서만 조회합니다. 터미널·네이티브 에이전트는 실제 작업 경로가 속한 등록 폴더를 확인해 조회 범위를 정합니다.

## 8. 중복 전달 방지와 변경 판별

같은 제품·메인 대화·프로젝트·컨텍스트 epoch에서 수동 전문 회상은 기억 ID와 내용 해시(`content_hash`)로 중복을 판별합니다. 자동 요약은 여기에 출처 해시(`reference_hash`)도 비교합니다. 이 해시는 기억 파일의 `revision`, 범위, 만료 시각으로 계산합니다. 다른 파일만 바뀌면 재전달하지 않습니다. 만료 연장이나 범위 승격으로 출처가 바뀌면 다음에 그 기억이 선택될 때 새 참조를 한 번 전달합니다.

`claim` 이후 `ACK`가 유실되더라도 같은 참조의 자동 재전달을 막습니다. 이 기록만으로 모델이 내용을 읽고 활용했는지 알 수는 없습니다. `summary_only`가 참인 기록은 같은 내용의 첫 수동 `memory recall`을 막지 않습니다. 출처 해시가 없는 이전 원장에서는 전문 전달 기록에 기존 내용 기준을 적용하고, 요약 기록은 현재 참조로 한 번 갱신할 수 있습니다. `memory read`는 원장과 독립적으로 동작합니다.

대화 압축이나 `/clear` 등으로 리셋이 일어나면 epoch 번호가 올라갑니다. 같은 reset 이벤트 ID는 한 번만 반영하며, 이미 지난 이전 요청의 cancel/reset 신호가 늦게 도착해 현재 요청을 끊거나 원장을 초기화하지는 않습니다.

기억 스냅샷을 읽는 동안에도 압축을 처리할 수 있도록 세션 잠금을 잠시 풉니다. 조회가 끝나면 잠금을 다시 잡고 epoch와 요청 ID가 그대로일 때만 새 요청을 기록합니다. 새 ID를 기록한 직후 워커가 아직 이전 ID를 가지고 있다면 현재 작업의 이벤트 ID와 턴을 대조해 압축 대상을 확인합니다.

## 9. 캐시, 비용, 인증

네이티브 대화를 재사용하면 매 요청마다 임시 프로세스를 새로 띄울 때보다 대화 이력과 고정 프롬프트 앞부분을 유지해 프롬프트 캐시가 동작할 여지가 생깁니다. 다만 실제 캐시 적중 여부는 모델, 계정, 프롬프트 prefix, 제품 요청 형식, TTL에 따라 달라지며 이 패키지에서 실제 적중률을 측정하지는 않았습니다.

Codex와 `agy` 어댑터는 제품이 보고하는 사용량(usage) 수치를 읽어 오지만, 이는 자동 과금 계산용이 아니며 제품마다 `input`/`cached` 집계 기준이 다릅니다. Codex의 total input에는 cached 토큰이 이미 포함되어 있으므로 중복해서 더하면 안 되고, `agy`의 누적 수치는 이전 값과의 차이(delta)만 누적해야 합니다.

인증은 각 제품 CLI가 자체적으로 관리합니다. Claude 네이티브 에이전트는 실행 중인 Claude 세션의 인증을 그대로 쓰고, Codex/`agy` 자식 프로세스는 같은 OS 사용자와 환경을 상속합니다. Sniffer가 별도로 인증 JSON이나 토큰 파일을 복사해 옮기지는 않으며, 환경변수나 제품 프로필이 서로 다른 계정을 가리키는 경우까지 같은 계정으로 강제하지는 않습니다.

## 10. 테스트 범위와 지원하지 않는 기능

Go 저장·검색·전달 기록 로직은 실제 Git과 파일 시스템 위에서 테스트합니다. 제품별 어댑터는 테스트용 모의 CLI 프로세스로 핸드셰이크, 다중 턴 유지, reader 호출, 취소, 도구 권한 제한을 검증하고, Claude mod는 별도 Node hook 계약 테스트를 제공합니다. [검증과 데모](../README.md#검증과-출처)

실제 Mac 환경에서 세 제품 CLI를 로그인해 돌리는 연동 확인(Claude mod 실로딩, 모델 사용 권한, 실제 모델 응답 품질)은 실환경에서 별도로 확인해야 합니다. Codex의 experimental dynamic tools와 각 제품의 hook/API는 버전에 따라 달라질 수 있습니다. `agy`는 작업 공간 전용 guard를 불러오기 위해 `inheritCustomizations: true`를 사용하므로 사용자 전역 customization이 함께 로드될 수 있고, 제품 정책이 제한을 덮어쓰거나 허용되지 않은 도구가 노출되면 해당 회상 결과를 쓰지 않습니다. 이 guard 역시 CLI hook 계층의 제어이므로 OS 샌드박스를 대신하지는 않습니다.

GUI, 원격 공유 서버, 자동 Git 원격 동기화, 전체 대화 transcript 수집, 과거 프로토타입 데이터 자동 마이그레이션 기능은 포함되어 있지 않습니다.

## 구현 파일 및 공식 API 참고

- `internal/native/types.go`, `decision.go`: 모델, reader 도구 스키마, Decision 계약
- `internal/recall/service.go`, `tools.go`: 검색 호출, 요청 세대 관리, 최신 상태 재검증, 전달
- `internal/worker/engine.go`: Codex/`agy` 이벤트 연결과 네이티브 세션 수명 관리
- `adapters/claude-mod/hooks/register.ts`: Claude 네이티브 에이전트와 메인 전용 writer
- Claude: https://code.claude.com/docs/en/plugins/mods/api
- Claude events: https://code.claude.com/docs/en/plugins/mods/events
- Codex: https://learn.chatgpt.com/docs/app-server
- Codex hooks: https://learn.chatgpt.com/docs/hooks
- `agy`: https://antigravity.google/docs/cli/headless/
- `agy` hooks: https://antigravity.google/docs/hooks
