# sniffer/internal/ — Sniffer Go 내부 패키지

## 개요

`sniffer` 바이너리의 Go 구현 전체가 10개 내부 패키지에 들어 있다. CLI 진입(`app`), 회상 실행(`worker` → `recall`), Git 저장(`store`), 기반 패키지(`model`, `config`, `host`, `native`)가 단방향으로 계층화되어 있으며, 읽기 전용 회상 경로와 쓰기 저장 경로가 패키지 수준에서 분리되어 있다.

## 구조

비테스트 import 기준 `worker`·`recall`은 `store`를 import하지 않으며, `store`를 직접 쓰는 패키지는 `app`뿐이다. `app`은 `ledger`를 제외한 모든 패키지를 import하고, `model`·`config`·`host`·`native`는 내부 패키지 의존이 없다(역방향 import 금지).

```mermaid
flowchart TD
    APP["app<br/>(CLI 명령 분기)"] --> WORKER["worker<br/>(지속 회상 엔진)"]
    APP --> STORE["store<br/>(Git 저장·복구 · app 전용)"]
    APP --> RECALL["recall<br/>(읽기 전용 도구 서비스)"]
    WORKER --> RECALL

    RECALL --> SEARCH["search<br/>(어휘 검색)"]
    RECALL --> LEDGER["ledger<br/>(전달 claim 기록)"]

    STORE --> MODEL["model<br/>(디스크·와이어 타입)"]
    SEARCH --> MODEL
    LEDGER --> MODEL
    RECALL --> BASE["기반 패키지<br/>(model · config · host · native)"]
    WORKER --> BASE
    APP --> BASE
```

```text
app/     # CLI 명령 구현 (Run, memory/project/group/folder/delegate/handoff/hook/mcp/bridge/worker)
worker/  # Codex·agy 지속 대화를 회상 엔진으로 감싼 Engine, HTTP Client
native/  # 제품별 네이티브 대화 프로토콜 어댑터 (NewCodex, NewAGY, Decision 스키마)
recall/  # 제품 독립 읽기 전용 기억 도구 서비스 (Begin/Tool/Complete/Ack)
store/   # 기억 Markdown의 전용 로컬 Git 저장소 (New, Parse, Render, 쓰기·복구)
search/  # 범위 제한 로컬 어휘 검색 (List, Read, Find)
ledger/  # Git 저장소와 분리된 전달 claim 기록 (중복 주입 방지)
host/    # 공식 CLI hook 이벤트 → Sniffer 이벤트 변환 (크기 상한)
config/  # Git 트리 밖 머신 로컬 설정, Ein 설정(EIN_CONFIG) 연동, 폴더 바인딩
model/   # 디스크·와이어 타입과 검증 (Memory, Scope, Registry, HashMemory)
```

## 찾아볼 위치

| 작업 | 위치 |
| --- | --- |
| 명령 분기·플래그 | `app/app.go` |
| `delegate`, `handoff` | `app/delegate.go`, `app/handoff*.go` |
| hook 설치 | `app/install_hooks.go` |
| 기억 저장·revision 대조·복구 | `store/write.go` |
| 회상 세션 진행 | `worker/engine.go`, `recall/service.go` |
| Codex/agy 프로토콜 | `native/codex.go`, `native/agy.go` |
| 프로젝트·폴더 해석 | `config/config.go` (`Resolve`, `ResolveWorkspaces`), `config/folder.go` |
| 세션 모델 기본값 | `config/session-models.json` |

## 관례

- 패키지 doc 주석에는 "무엇을 한다"와 "무엇을 하지 않는다"를 함께 적는다(예: `host`, `recall`, `search`). 새 패키지도 같은 형식을 따른다.
- 테스트는 같은 패키지의 `*_test.go`에 둔다(`worker/engine_test.go`, `store/store_test.go` 등).
- 생성자는 `New`/`NewX`로 두고, 제품 경계는 인터페이스(`native.Session`, `native.ToolHandler`)와 함수 타입(`worker.SnapshotFunc`, `worker.SessionFactory`)으로 추상화한다.
- 크기 상한은 상수로 관리한다: `host.MaxEventBytes`(1 MiB), `host.MaxContextBytes`(24 KiB). 컨텍스트는 유효한 UTF-8이어야 한다.
- 콘텐츠 해시는 호출자가 보낸 값을 믿지 않고 정규 콘텐츠에서 다시 계산한다(`ledger`, `model.HashMemory`).

## 금지 패턴

- `recall.Service.Tool`에 쓰기 연산을 추가하지 않는다. 읽기 도구는 전달 claim도, Git 커밋도 만들지 않는다. `Manual`은 운영자 전용이며 네이티브 회상 도구에 노출하지 않는다.
- `ledger.New`나 읽기 전용 명령이 파일시스템에 캐시·잠금·세션 기록을 만들지 않게 한다.
- ledger 영수증에 설명·본문·경로·인증 데이터를 넣지 않는다. claim 성공을 모델이 기억을 소비했다는 증거로 간주하지도 않는다.
- `config.Resolve`에서 경로를 단순 문자열 접두사로 비교하지 않는다. 경로 구성 요소 단위 최장 일치만 사용하며, 섞이거나 알 수 없는 workspace는 병합하지 않고 거부한다.
- `worker.Engine`에서 취소된 `Run`과 새 `Run`이 같은 스레드에서 경합하지 않도록 순차 실행을 유지한다.
- `store` 복구는 바이트와 HEAD가 기록된 파일로만 한정한다. 프로젝트 스냅샷은 선택된 프로젝트만 구체화한다.
- 다른 사용자의 계층을 덮어쓰지 않도록 폴더 계획 무효화 로직(`store/folder.go`)을 우회하지 않는다.
- `agy` 런타임 파일은 비공개 경로로 한정하고 제한된 도구 목록을 유지한다. Codex 기능 제한이 승인·샌드박스 경계를 우회하게 하지 않는다.
