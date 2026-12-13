# 저장소 구조와 트랜잭션

이 문서는 Go 엔진의 기억 저장 형식과 검색, 쓰기 트랜잭션, 장애 복구 동작을 설명합니다. [설치와 사용법](../README.md) · [호스트별 연결](INTEGRATIONS.md)

## 1. 물리 경로와 논리 범위

기본 Sniffer 루트는 `~/.ein/`입니다. 장기 기억은 **`~/.ein/memory/store/` 한 곳**에 모아서 관리하며, 각 프로젝트 폴더 안에 기억 저장소를 만들지 않습니다.

| 경로 | 내용 | 기억 Git에 포함 |
| --- | --- | --- |
| `memory/store/.ein-store.json` | Sniffer 전용 저장소 식별 마커 | 예 |
| `memory/store/scopes.json` | `global`, `group`, `project`의 부모 관계 | 예 |
| `memory/store/glossary.json` | 한영 검색 대응어 묶음 | 예 |
| `memory/store/global/<id>.md` | 전역 공통 기억 | 예 |
| `memory/store/groups/<slug>/<id>.md` | 특정 상위 그룹의 기억 | 예 |
| `memory/store/projects/<slug>/<id>.md` | 프로젝트 전용 기억 | 예 |
| `memory/store/folders/<folder-id>/<id>.md` | 등록한 작업 폴더 전용 기억 | 예 |
| `memory/state/store.lock` | 프로세스 간 writer 잠금 | 아니요 |
| `memory/state/transactions/<request-hash>.json` | 저장·승격 복구 저널 | 아니요 |
| `config.json` | 실제 프로젝트 경로와 고정 ID 연결 | 아니요 |
| `run/` | 실행 중 워커·세션 연결 정보 | 아니요 |

`state` 디렉터리가 `store` 내부에 들어가도록 설정하면 거부됩니다. 기존 경로의 심볼릭 링크를 풀었을 때 `store` 안쪽을 가리키는 경우도 마찬가지로 차단합니다. Mac에서 상위 시스템 경로가 정규화되는 것은 허용하지만, 실제 `store`/`state` 디렉터리 자체나 작업 대상 경로에 심볼릭 링크를 두는 것은 허용하지 않습니다.

아래는 샘플 데이터의 논리 계층 예시입니다. OS 디렉터리 상의 상위 폴더를 따라 자동으로 공유하지 않으며, 오직 `scopes.json`에 명시된 관계만 따릅니다.

```mermaid
flowchart TD
  G["global"] --> W["group:work"]
  G -.->|"프로젝트 미지정 폴더"| F0["folder:단독-폴더-ID"]
  W --> P["group:payments"]
  W --> C["project:folder-3"]
  P --> A["project:folder-1"]
  P --> B["project:folder-2"]
  A -.->|"폴더 전용 기억"| F1["folder:folder-1-작업폴더-ID"]
```

소속 계층은 위(`global`)에서 아래(`folder`)로 이어지지만, 기억 검색은 반대로 현재 작업 폴더(`folder`) → 소속 `project` → 상위 `group` → `global` 순으로 범위를 넓혀 조회합니다. `folder-1`의 작업 폴더는 자기 폴더 기억, `folder-1`, `payments`, `work`, `global`을 이 순서로 읽습니다. `folder-2`도 같은 상위 기억을 읽지만 `folder-1`이나 그 하위 폴더의 전용 기억은 읽지 않습니다. `folder-3`은 `work`와 `global`을 읽고 `payments`에는 접근하지 않으며, 프로젝트에 연결하지 않은 단독 폴더는 자기 폴더 기억과 `global`만 읽습니다. 이 구분은 Sniffer 조회 범위이며 같은 Mac 사용자 계정의 파일 접근을 격리하는 운영체제 보안 경계는 아닙니다.

## 2. 독립 Git 저장소 초기화

`sniffer memory init`은 비어 있는 새 디렉터리에 독립된 Git 저장소를 만듭니다. 이미 정상적으로 초기화된 Sniffer 저장소라면 새 커밋 없이 그대로 성공합니다. 반면 아래 경우에는 초기화를 거부합니다.

- Sniffer 저장소가 아닌 비어 있지 않은 디렉터리
- 다른 Git 저장소 안쪽의 하위 디렉터리
- 자체 `.git` 디렉터리가 없는 worktree나 상위 저장소 종속 경로
- 커밋된 마커, 범위 레지스트리, 기억 경로 형식이 잘못된 저장소

초기 커밋에는 전용 마커, `global` 범위, 한영 용어집(`glossary.json`)만 들어갑니다. 사용자의 애플리케이션 Git 저장소를 건드리거나 remote를 등록하지 않으며, 로컬 객체·인덱스·ref 작업만 수행할 뿐 `push`, `fetch`, `pull`은 호출하지 않습니다. 별도 Git 사용자 설정이 없어도 동작하도록 이 저장소 작업에만 Sniffer 작성자 정보를 지정하며, 실행 시 Git hooks, 커밋 서명, `fsmonitor`, 외부 attributes나 전역 Git 설정의 영향을 받지 않도록 격리해 실행합니다.

## 3. 기억 문서 형식

아래는 예시 기억 문서입니다.

```yaml
---
schema_version: 1
id: m-local-port
scope_id: project:folder-1
description: "가상 folder-1의 로컬 서버 포트는 4317이다"
key: folder1.server.port
aliases: ["로컬 포트", "local port", "PORT"]
tags: ["fictional", "configuration"]
updated_at: "2026-11-25T00:00:00Z"
---
# 가상 로컬 설정
folder-1의 개발 서버 기본 포트는 4317이다.
```

Markdown 본문은 비어 있으면 안 됩니다. YAML frontmatter의 필드 규칙은 다음과 같습니다.

| 필드 | 필수 | 검증 및 의미 |
| --- | --- | --- |
| `schema_version` | 예 | 정수 `1` |
| `id` | 예 | 소문자 ASCII 슬러그, 최대 64자; 저장소 전체에서 유일 |
| `scope_id` | 예 | 등록된 `global`, `group:<slug>`, `project:<slug>`, `folder:<folder-id>`. 저장할 때 `folder:current`는 현재 작업 폴더 ID로 변환된다. |
| `description` | 예 | 비어 있지 않은 문자열; 최대 2,048 bytes |
| `key` | 아니요 | 의미상 규칙 이름; 최대 256 bytes; 같은 범위 안에서 유일 |
| `aliases` | 아니요 | 문자열 배열; 최대 32개, 항목당 최대 256 bytes |
| `tags` | 아니요 | 문자열 배열; 최대 32개, 항목당 최대 256 bytes |
| `always_on` | 아니요 | YAML 불리언. `true`이면 세션 시작 시 기본 기억 후보가 됩니다. 생략하거나 `false`로 저장하면 일반 기억으로 검색됩니다. |
| `updated_at` | 아니요 | RFC 3339 시각 문자열 |
| `expires` | 아니요 | 시간대가 있는 RFC 3339 시각. 해당 시각부터 만료되며, 없으면 만료되지 않음 |
| `derived_from` | 아니요 | 원본 `id`와 Git blob `revision` 객체 |
| `by` | 아니요 | 작성 주체 `human` 또는 `agent`. 모든 저장 명령은 Sniffer가 `agent`로 기록한다. `human`을 기록하는 소유자 승인 경로는 [#203](https://github.com/wintermocha/Ein/issues/203)에서 추가한다 |
| `n` | 아니요 | 0 이상의 정수. 에이전트 기억의 누적 교정 횟수로, Sniffer가 관리한다 |
| `status` | 아니요 | `needs-human`만 허용. 누적 교정 횟수가 임계치에 도달한 에이전트 기억 |
| `read_only` | 아니요 | 문자열 `"true"`만 허용. 사람 작성 기억과 같이 보호한다 |

전체 입력 파일은 최대 96 KiB, frontmatter는 최대 16 KiB, 정규화된 본문은 최대 64 KiB까지 허용합니다. `description`, `body`, `key`는 Unicode NFC와 LF 줄바꿈을 기준으로 다룹니다.

기존 기억을 기본 기억으로 지정하려면 `memory read --format markdown`으로 읽은 문서의 frontmatter에 `always_on: true`를 추가하고 현재 blob의 `revision`으로 `memory save`를 실행합니다. 해제하려면 `always_on: false`로 바꾸거나 필드를 지워 저장합니다. 이 설정만 바꾸면 `revision`은 달라지지만 `content_hash`와 교정 횟수 `n`은 유지됩니다. 기본 기억 후보에도 같은 범위·우선순위·만료·중복·출력 상한이 적용됩니다.

- **YAML 제한**: 표준 YAML 파서를 쓰되 이 스키마에 정의된 형식만 받습니다. 중복 키, 알 수 없는 필드, 숫자로 된 `description`, 복잡한 객체 태그, 앵커, YAML 별칭(`*alias`), 다중 YAML 문서는 모두 거부합니다(검색용 `aliases` 문자열 배열은 지원합니다).
- **경로·무결성 검사**: 파일 경로는 `scope_id`와 `id`로 계산한 경로와 정확히 일치해야 합니다. `../`, 절대 경로, 역슬래시, 잘못된 슬러그, 중복 ID, 범위 불일치, 심볼릭 링크·gitlink·실행 권한 비트가 붙은 커밋 항목은 거부합니다. 레지스트리와 용어집 JSON에서도 중복 키나 잘못된 구조는 허용하지 않습니다.
- **`key` 유일성**: 비어 있지 않은 `key`는 한 범위 안에서 하나의 기억만 쓸 수 있습니다. 같은 범위에 같은 `key`를 만드는 저장과 승격(미리보기 포함)은 HEAD를 바꾸지 않고 거부합니다. 다른 계층의 같은 `key`는 충돌이 아니라 덮어쓰기이며, 검색은 더 가까운 범위의 기억을 고릅니다. 단, 순위가 더 높은 기억은 어느 범위에 있든 앞서며, 순위는 사람 작성 기억, `needs-human`이거나 `n > 0`인 에이전트 기억, 그 밖의 기억 순서입니다. 그래서 상위 기억이 보호 대상이 되기 전부터 하위 범위에 있던 같은 `key`의 기억도 그 기억을 가리지 못하고, 교정이 누적된 하위 에이전트 기억도 상위의 사람 작성 규칙을 가리지 못합니다. 같은 순위면 더 가까운 범위가 우선합니다. 이 규칙 이전에 같은 범위에 같은 `key`가 저장된 경우, 그 `key`에 닿는 검색만 충돌한 기억 ID를 알리며 실패하고 무관한 검색은 그대로 결과를 돌려줍니다. 알려 준 기억 중 하나만 남기고 나머지의 `key`를 바꿔 `memory save`하면 복구됩니다.
- **파생 출처(`derived_from`)**: 대상 원본 ID가 저장소에 실제로 존재하고, 지정한 Git blob `revision`이 그 ID의 유효한 기억 문서인지 확인합니다(과거 이력 전체의 사실 여부까지 외부 근거로 검증하지는 않습니다).

## 4. 검색은 커밋된 HEAD만 읽는다

`Snapshot`은 시작할 때 `HEAD` 커밋 하나를 고정합니다. `scopes.json`, `glossary.json`, 모든 기억 파일은 그 커밋의 Git blob에서만 읽어 오므로, 작업 디렉터리에 남아 있는 미완성 편집이나 임시 파일이 검색에 섞이지 않습니다. 여러 파일을 한 번에 바꾸는 부분 승격도 커밋 전에는 이전 상태, 커밋 후에는 새 공유 기억과 수정된 원본 상태로 한 번에 바뀝니다.

`memory search`, `memory list`, `memory read`는 기억 파일이나 Git 인덱스, 저널, 전달 원장을 건드리지 않습니다. 검색 단계에서부터 현재 프로젝트와 상위 범위로 대상을 좁히므로, 다른 프로젝트의 비공개 기억을 LLM에 넘긴 뒤 나중에 걸러 내는 일이 없습니다. 로컬 검색에는 벡터 DB나 임베딩 API가 필요 없으며, 자동 회상의 LLM 판단 단계만 각 제품의 네이티브 에이전트가 담당합니다.

자동 회상과 CLI 검색은 만료된 기억을 제외합니다. 가까운 범위의 만료된 기억은 같은 `key`를 가진 상위 범위 기억을 가리지 않습니다. `memory list --expired`로 만료된 기억만 확인하거나, `memory read --format markdown`으로 문서를 읽어 `expires`를 변경 또는 삭제한 뒤 `memory save --if-revision <revision>`으로 갱신할 수 있습니다.

### 작성 주체 보호와 승격

- **사람 작성 기억**: `by: human`, `read_only: "true"`, 그리고 `by`가 없는 레거시 합의 항목(`key`가 `agreement:`로 시작)은 사람 작성으로 봅니다. 에이전트 경로(`memory save`, `memory promote`, `memory lessons save`, MCP `memory_save`·`memory_promote`)는 이 기억의 수정·이동·부분 승격(미리보기 포함)을 HEAD를 바꾸지 않고 거부합니다. 에이전트는 새 기억에 `by: human`, `status`, `read_only`, `n`을 지정할 수 없습니다. 회상은 더 가까운 범위의 같은 `key`를 고르므로, 상위 범위에 만료되지 않은 사람 작성·`needs-human`·`n > 0` 기억이 있으면 같은 `key`를 하위 범위에 만드는 에이전트 저장(`key` 변경 포함)과 전체·부분 승격도 HEAD를 바꾸지 않고 거부합니다.
- **누적 교정 횟수**: 기존 에이전트 기억의 `content_hash`를 바꾸는 저장은 `n`을 1 늘립니다. 에이전트는 `n`을 낮추거나 초기화할 수 없고, `n > 0`인 기억의 `expires`도 바꿀 수 없습니다(만료 후 재추가로 횟수를 비우지 못하게 함). Sniffer에는 기억 삭제 명령이 없으며, 전체 승격은 원본의 `n`을 그대로 옮깁니다. 부분 승격은 원본 본문을 다시 쓰므로 원본의 `n`을 1 늘리고(임계치에 도달하면 `needs-human`으로 표시), 새 공유 기억은 승격 직전 원본의 `n`을 이어받습니다.
- **승격**: `n`이 `lesson_threshold`(기본 2)에 도달하면 `status: needs-human`으로 표시하고, 그 저장 결과에 `needs_human: true`와 `notice`를 한 번 돌려줍니다. 이후 에이전트의 수정·이동은 거부되므로 안내가 반복되지 않습니다. `memory audit`의 `needs_human`은 확인 대기 기억 ID를 보여 줍니다.
- **사람 작성 기록 경로**: 지금은 `by: human`을 기록하거나 사람 작성·`needs-human` 기억을 해제하는 명령이 없습니다. TTY나 환경변수 같은 실행 환경 검사로는 소유자 승인을 증명할 수 없으므로(에이전트도 소유자와 같은 OS 사용자로 실행됨), 에이전트가 만들 수 없는 소유자 승인 경로를 [#203](https://github.com/wintermocha/Ein/issues/203)에서 추가할 때까지 열지 않습니다.

`memory audit [--project ID | --global] [--scope SCOPE]`는 보이는 범위 안에서 같은 범위에 속하며 정규화된 본문이 동일한 문서의 ID를 보고합니다. 만료 여부나 설명의 차이는 중복 판정에 영향을 주지 않습니다. 다른 범위는 함께 묶지 않으며, 본문을 출력하거나 문서를 변경하지 않습니다.

`glossary.json`은 문자열 배열의 배열로, 각 묶음이 서로 대응하는 용어(2개 이상)를 담습니다. 기본값에는 `["멱등성", "idempotency"]`, `["재시도", "retry"]`, `["설정", "configuration", "config"]` 등이 들어 있습니다. 한영 검색은 원 검색어, `aliases`, 양방향 glossary 확장, 제한된 한글 부분 일치를 조합해 동작하며, 임의의 모든 번역이나 의미적 유사도 검색을 제공하지는 않습니다.

## 5. 세 가지 버전 식별자

| 식별자 | 계산 대상 | 사용 목적 |
| --- | --- | --- |
| `snapshot` / commit | 레지스트리, 용어집, 기억 전체 Git tree | 일관된 조회 기준 시점 |
| `revision` | 해당 기억 파일의 Git blob | 수정 전제 조건, 동시 수정 충돌 감지 |
| `content_hash` | 정규화한 `description`, 본문, `key` | 동일 내용의 반복 전달 억제 |

스냅샷을 읽을 때는 `HEAD` 커밋을 한 번 확정하고, 해당 트리에 기록된 객체 ID로 blob을 조회합니다. 추적 파일과 출처 검증에 필요한 과거 blob은 단일 `git cat-file --batch` 프로세스로 읽습니다. 추적 파일은 blob당 1 MiB, 스냅샷 전체 64 MiB로 제한하며, 한도를 넘는 blob은 본문을 읽기 전에 거부합니다. 스냅샷을 읽기 위해 새 캐시나 잠금 파일을 만들지 않습니다.

`content_hash`는 NFC·LF·양끝 공백 정규화를 거친 `description`, 본문, `key`의 JSON 표현을 SHA-256으로 계산한 값입니다. 따라서 ID, `scope_id`, 파일 경로, `updated_at`, `expires`, `aliases`, `tags`, `derived_from`, 전체 Git 커밋 해시는 포함되지 않습니다. 다른 기억이 커밋되거나 범위 승격으로 파일이 옮겨지더라도, `description`·본문·`key`가 그대로면 같은 내용으로 보아 다시 주입하지 않습니다.

예를 들어 전체 승격을 하면 `scope_id` 필드가 바뀌므로 blob `revision`은 달라지지만, ID와 `content_hash`는 그대로 유지됩니다. 세션별 전달 기록은 워커의 전달 원장(ledger)이 따로 관리하며, 저장소의 `request_id`는 전달 중복 키와 별개로 동작합니다.

## 6. 명시적 저장과 CAS

새 기억을 만들 때는 `--if-revision new`를, 수정할 때는 `memory read`가 돌려준 정확한 blob `revision`을 넘깁니다. 다른 기억 파일에 새 커밋이 쌓였더라도 내가 고치려는 파일의 blob `revision`이 그대로면 수정할 수 있고, 같은 파일이 먼저 바뀌었다면 이전 `revision` 요청은 거부합니다. 저장 명령으로는 기존 기억의 범위를 바꿀 수 없으며, 범위 이동은 `memory promote`를 써야 합니다.

```bash
sniffer memory save \
  --project folder-1 \
  --input edited-memory.md \
  --if-revision ACTUAL_BLOB_REVISION \
  --request-id edit-local-port-01
```

`request_id`는 1~128자의 ASCII 영숫자·점(`.`)·밑줄(`_`)·콜론(`:`)·하이픈(`-`)으로 구성하며 첫 글자는 영숫자여야 합니다. 같은 `request_id`와 같은 입력으로 재요청하면 원래 커밋과 `revision` 결과를 돌려주지만, 같은 ID에 다른 입력을 넣으면 거부합니다. 실패한 요청을 고쳐 다시 보낼 때는 새 `request_id`를 쓰세요. 자동 hook이나 기억 에이전트 응답은 저장 명령을 호출하지 않습니다.

쓰기 트랜잭션은 아래 8단계로 진행합니다.

1. OS `flock`으로 모든 Sniffer writer를 직렬화하고 입력 해시와 `request_id`를 확인합니다.
2. 미완료 저널을 확인한 뒤 커밋된 스냅샷, 대상 `revision`, 범위, ID, 작업 디렉터리 상태를 검사합니다(외부 편집이나 untracked·ignored 파일이 있으면 거부).
3. 원래 커밋, 브랜치 ref, 대상 경로, 변경 전후 바이트, 기록할 임시 파일 이름을 잠금 준비 기록에 저장합니다. 이 기록은 해당 요청이 소유한 `.git/index.lock`이 있을 때만 복구 대상으로 취급합니다.
4. 소유 토큰이 완성된 `.git/index.lock`을 배타적으로 설치한 뒤 준비 기록을 정식 `prepared` 저널로 확정합니다. 다른 Git 작업이 만든 잠금은 지우지 않고, 잠금 획득에 실패한 요청은 새 미완료 저널을 남기지 않습니다. 저널을 확정한 뒤 기억 파일을 같은 디렉터리 안에서 `fsync` 후 `rename`으로 교체합니다.
5. 원래 커밋에서 **별도 비공개 Git 인덱스**를 만들어 이번 작업으로 바뀐 경로만 반영합니다(`git add -A`는 쓰지 않습니다).
6. `commit-tree`로 새 커밋을 생성하고 저널에 커밋 해시와 결과를 적습니다. 커밋 메시지에는 `request_id`, 입력 해시, 결과 trailer를 남깁니다.
7. `update-ref <new> <expected-old>`로 `HEAD`에 마지막 CAS를 적용해 일치할 때만 새 트리를 공개합니다.
8. 소유한 `.git/index.lock`을 `.git/index`로 이름을 바꿔 새 인덱스를 공개합니다. `.git` 디렉터리를 `fsync`해 잠금 해제를 디스크에 반영한 뒤 저널에 `complete`를 기록합니다.

Sniffer writer끼리는 `flock`과 대상 `revision`으로 충돌을 막습니다. 외부 Git 작업은 Sniffer의 `flock`을 따르지 않을 수 있으므로 비공개 인덱스, Git index lock, 마지막 ref CAS까지 함께 사용해 충돌을 감지합니다. 다만 같은 저장소를 외부 편집기나 별도 Git 프로세스와 동시에 갱신하는 환경은 지원하지 않으며, 불일치가 감지되면 임의로 덮어쓰지 않고 오류로 멈춥니다.

## 7. 전체·부분 승격

승격 대상 범위는 현재 범위보다 위쪽의 **상위 범위(현재 범위 제외)**여야 합니다. 같은 범위나 형제 프로젝트로 옮기는 요청은 거부됩니다. `--dry-run` 미리보기에서는 Git이나 저널, 작업 파일을 건드리지 않고 `target_scope`, `changed_paths`, `newly_visible_projects`를 계산해 보여 줍니다.

전체 승격은 ID를 그대로 둔 채 `scope_id`와 파일 경로를 새 범위로 옮깁니다. 같은 커밋 안에서 기존 위치의 파일은 삭제되므로 복제본이 남지 않습니다.

부분 승격은 `--partial input.json` 옵션을 쓰며, 입력 JSON에 새 공유 기억(`new`)과 원본에 남길 본문(`remaining_body`)을 적어야 합니다. 새 기억에는 별도 ID와 대상 범위를 지정해야 하며, 저장 시 아래 순서로 반영됩니다.

- 새 기억의 `derived_from`에 원본 ID와 **승격 직전 blob `revision`**을 기록합니다.
- 원본 기억 본문을 지정된 프로젝트 전용 내용(`remaining_body`)으로 교체합니다.
- 원본 기억 끝에 새로 만든 공유 기억의 ID와 `target_scope` 참조를 덧붙입니다.
- 공유 기억 파일 생성과 원본 기억 수정을 하나의 커밋으로 묶어 저장합니다.

원본 본문을 그대로 `remaining_body`로 재사용하거나 새 공유 본문 전체를 원본에 남겨 두면 거부됩니다. 자연어 문장을 자동으로 쪼개 주지 않으므로 공통 규칙과 프로젝트 전용 내용은 사용자가 직접 나누어야 하며, 새로 분리한 공유 기억은 단독으로 읽어도 적용 조건이 분명하도록 작성하는 것이 좋습니다. 실제 JSON 형식은 `examples/partial-promotion.json`을 참고하세요.

## 8. 실패와 복구

미완료 트랜잭션이 새 쓰기를 막으면 `복구가 필요한 미완료 트랜잭션이 있습니다` 오류에 원래 요청의 `sniffer memory recover --request-id …` 명령이 표시됩니다. 강제 종료로 원래 오류가 출력되지 않았거나 ID를 모르면 먼저 `--list`를 실행하세요.

```bash
sniffer memory recover --list
sniffer memory recover --request-id edit-local-port-01
```

`--list`는 미완료 요청의 `request_id`와 `status`(`prepared` 또는 `ready`)만 담은 JSON 배열을 반환합니다. 완료 또는 롤백된 요청은 제외하며, 목록 조회는 저장소를 초기화하거나 잠금을 잡거나 저널을 바꾸지 않습니다. 쓰기와 동시에 조회하면 진행 중인 요청도 보일 수 있습니다. 저널은 저장소 전체에 쌓이므로 조회와 복구 모두 독립 운영자 작업입니다. `ein run`·`sniffer run`으로 시작했거나 위임으로 프로젝트가 배정된 세션에서는 저널을 열기 전에 거부되니, 그런 세션 밖의 일반 터미널에서 실행하세요.

완료와 롤백 모두 `.git` 디렉터리 동기화에 성공해야 저널 상태를 확정합니다. 동기화가 실패하면 잠금이 이미 보이지 않더라도 저널은 미완료 상태로 남으며, `recover`를 다시 실행하면 동기화를 재시도합니다.

| 확인된 상태 | 복구 동작 |
| --- | --- |
| 저널이 이미 `complete` 또는 `rolled-back` | 원래 결과 또는 롤백 기준 커밋 반환. 이전 버전이 남긴 `index.lock`이 해당 요청의 소유 토큰과 정확히 일치할 때만 그 잠금을 제거하며, 그 외 잠금은 그대로 둠 |
| `HEAD`가 원래 커밋이고 파일이 기록된 변경 전/후 바이트 중 하나와 일치 | 원래 파일 내용 복원, 새로 만든 파일 제거, 소유 `index.lock` 해제 후 `rolled-back` 기록 |
| `HEAD`가 새 커밋이고 파일이 기록된 변경 후 바이트와 일치 | 커밋된 트리 기준으로 인덱스를 마저 갱신하고 `complete` 기록 (커밋 추가 없음) |
| 새 커밋과 `complete` 기록 사이에서 응답 유실 | 같은 저장 요청을 재시도하면 위 완료 복구를 수행하고 기존 결과 반환 |
| `complete` 저널이 유실됐지만 커밋 trailer가 남아 있음 | 동일 `request_id`와 입력 해시를 찾아 기존 결과 반환 |
| 인덱스 갱신 후 완료 기록이 유실되고 그사이 후속 커밋이 생김 | 해당 커밋이 현재 `HEAD`의 조상이고 작업 트리가 깨끗하며 `index.lock`이 없을 때만 파일 변경 없이 완료 기록 보충 |
| `HEAD`가 알 수 없는 다른 커밋으로 바뀜 | 자동 복구 거부 |
| 대상 파일이 기록된 바이트와 다르거나 심볼릭 링크로 바뀜 | 자동 복구 거부 (사용자 편집 보존) |
| `index.lock`이 다른 Git 작업의 것임 | 자동 복구 거부 (외부 lock 보존) |
| 기록된 임시 파일 바이트가 예상값과 다름 | 자동 복구 거부 (임의 삭제 안 함) |

롤백이 끝나면 같은 ID와 입력으로 다시 저장할 수 있습니다. 반면 원본 `revision`이 바뀐 뒤에 새로 수정하려면 새 `request_id`가 필요합니다. `recover`는 `git reset --hard`, 전체 clean, 알 수 없는 파일 삭제를 수행하지 않으므로 무관한 untracked 파일도 그대로 남습니다. 변경 전후 바이트를 대조할 수 없을 만큼 저널이나 파일이 손상됐다면 사용자가 직접 상태를 확인해 정리해야 합니다.

저널은 원래 저장소의 정규화된 절대 경로에 묶여 있으므로, 여러 저장소가 하나의 `state`를 공유하거나 저장소 폴더를 옮겨 기존 저널을 이어 쓸 수 없습니다. `flock` 잠금은 프로세스가 끝나면 OS가 회수하지만 `.git/index.lock`은 저널 복구가 필요할 수 있습니다. 또한 `memory init` 도중 중단된 작업은 일반 저장 저널 범위에 들어가지 않으므로, 미완성으로 남은 새 디렉터리는 확인 후 직접 지워야 합니다.

## 9. 직접 편집과 Git 이력 보관의 한계

저장소 안의 Markdown 파일을 편집기로 열어 내용을 확인하는 것은 가능합니다. 다만 이미 초기화된 저장소 안의 파일을 손으로 고치면, `HEAD`만 읽는 검색에서는 여전히 이전 커밋 버전만 보이고 다음 Sniffer 쓰기 작업도 dirty 상태 때문에 거절됩니다. 내용을 고칠 때는 수정본을 저장소 바깥으로 복사해 `memory save` 입력으로 넘기고, 저장소 작업 트리는 깨끗하게 정리하는 편이 안전합니다. 임의 편집을 자동 검증해 일괄 커밋하는 명령은 제공하지 않습니다.

Git 저장소 특성상 과거 커밋 이력이 그대로 남으므로, 최신 파일에서 문장을 지워도 과거 커밋에서는 완전히 사라지지 않습니다. 원격 저장소 자동 푸시나 과거 이력 자동 삭제 기능은 없으므로, 기억에 실제 인증 토큰이나 비밀번호를 적지 않도록 주의해야 합니다(호스트 CLI 로그인 정보는 각 CLI가 관리하며 기억 저장소로 복사되지 않습니다).

저장 형식과 트랜잭션 복구 테스트는 `internal/model/`과 `internal/store/`에 있습니다. [검증과 데모](../README.md#검증과-출처)
