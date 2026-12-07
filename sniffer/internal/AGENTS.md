# sniffer/internal/ — Sniffer Go 패키지

## OVERVIEW
`sniffer` 바이너리의 구현 전부(10개 패키지, 52파일 중 비테스트 33). 점수 28: 하위 패키지 10개, `model`·`config`가 각각 20개 넘는 파일에서 import되는 중심 패키지.

## STRUCTURE
비테스트 import 기준 주 의존: `app → worker·store`, `worker → recall → native·search·ledger·host·config`, `store·search·ledger → model`. `app`은 `ledger`를 뺀 모든 패키지를 직접 import하고, `worker`·`recall`도 `native`·`config`·`host`·`model`을 직접 쓴다. 읽기 전용 회상(`recall`)은 Git 저장/복구(`store`)를 import하지 않으며 `store`를 쓰는 곳은 `app`뿐이다. `native`·`config`·`host`·`model`은 내부 의존 없음. 역방향 import 금지.
```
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

## WHERE TO LOOK
| 작업 | 위치 |
| --- | --- |
| 명령 분기·플래그 | `app/app.go` (639줄) |
| `delegate`, `handoff` | `app/delegate.go`, `app/handoff*.go` |
| hook 설치 | `app/install_hooks.go` |
| 기억 저장·revision 대조·복구 | `store/write.go` (846줄) |
| 회상 세션 진행 | `worker/engine.go`, `recall/service.go` |
| Codex/agy 프로토콜 | `native/codex.go`, `native/agy.go` |
| 프로젝트·폴더 해석 | `config/config.go` (`Resolve`, `ResolveWorkspaces`), `config/folder.go` |
| 세션 모델 기본값 | `config/session-models.json` |

## CONVENTIONS
- 패키지 doc 주석은 "무엇을 한다"와 "무엇을 하지 않는다"를 함께 적는다 (예: `host`, `recall`, `search`). 새 패키지도 같은 형식.
- 테스트는 같은 패키지의 `*_test.go`. 대형 테스트: `worker/engine_test.go`(992줄), `store/store_test.go`.
- 생성자는 `New`/`NewX`, 제품 경계는 인터페이스(`native.Session`, `native.ToolHandler`)와 함수 타입(`worker.SnapshotFunc`, `worker.SessionFactory`).
- 크기 상한은 상수로: `host.MaxEventBytes`(1 MiB), `host.MaxContextBytes`(24 KiB), 컨텍스트는 유효 UTF-8.
- 콘텐츠 해시는 호출자 값을 믿지 않고 정규 콘텐츠에서 다시 계산한다 (`ledger`, `model.HashMemory`).

## ANTI-PATTERNS
- `recall.Service.Tool`에 쓰기 연산을 추가하지 말 것. 읽기는 전달 claim도, Git 커밋도 만들지 않는다. `Manual`은 운영자 전용이며 네이티브 회상 도구에 노출하지 말 것.
- `ledger.New`나 읽기 전용 명령이 파일시스템에 캐시·잠금·세션 기록을 만들지 않게 할 것.
- ledger 영수증에 설명·본문·경로·인증 데이터를 넣지 말 것. claim 성공은 모델이 소비했다는 증거가 아니다.
- `config.Resolve`에서 경로를 문자열 접두사로 비교하지 말 것. 경로 구성 요소 단위 최장 일치만 쓴다. 섞인·미지의 workspace는 병합하지 말고 거부.
- `worker.Engine`에서 취소된 `Run`과 새 `Run`이 같은 스레드에서 경합하지 않게 순차 실행을 유지할 것.
- store 복구는 바이트와 HEAD가 기록된 파일로만 한정. 프로젝트 스냅샷은 선택된 프로젝트만 구체화.
- 다른 사용자의 계층을 덮어쓰지 않도록 폴더 계획 무효화 로직(`store/folder.go`)을 우회하지 말 것.
- agy 런타임 파일은 비공개 경로로 한정하고 제한된 도구 목록을 유지. Codex 기능 제한이 승인·샌드박스 경계를 우회하게 하지 말 것.
