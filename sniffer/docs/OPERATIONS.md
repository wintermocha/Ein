# 명령과 운영

## 공통 옵션

Sniffer의 기본 루트 디렉터리는 `~/.ein/`입니다. 다른 위치를 쓰려면 `EIN_HOME=/absolute/path` 환경변수를 지정하거나 명령 **앞쪽**에 `--home /absolute/path`를 붙이세요. 제품 인증용 환경변수인 `HOME`, `CODEX_HOME`, `CLAUDE_CONFIG_DIR`은 건드리지 않습니다.

```bash
sniffer --home /tmp/sniffer-example memory init
sniffer help
sniffer version
```

기계 처리용 출력은 stdout으로 JSON을 내보내고, 오류 메시지는 stderr에 출력하며 0이 아닌 종료 코드(exit code)를 반환합니다. hook 경로에서는 일반 검색 실패가 나더라도 메인 작업을 끊지 않도록 제품 형식에 맞는 빈 결과를 돌려줍니다. 진단 로그에는 전체 프롬프트나 기억 본문, 인증 토큰을 남기지 않습니다.

## 범위·폴더·실행·위임 명령

기억을 읽고 쓰기 전에 그룹·프로젝트·작업 폴더를 등록하거나, 실행·인수인계·위임 명령을 사용할 수 있습니다.(`ein` 통합 실행 시에는 `ein project`, `ein folder`, `ein run`, `ein delegate`, `ein handoff`로 바로 호출합니다.)

```bash
sniffer group add --id work --parent global
sniffer project add --id folder-1 --path /absolute/project --parent group:work
sniffer project list
sniffer folder inspect --path "$PWD"
sniffer folder bind --path "$PWD" [--exact] [--project folder-1 [--group work]]

sniffer install-hooks
sniffer run claude|codex|agy [-- NATIVE_ARGUMENTS]
sniffer delegate [--cwd DIRECTORY] [--project ID] [-- COMMAND ARG...]
sniffer handoff prepare [--test-result TEXT] [--question TEXT] [--next TEXT]
sniffer handoff [claude|codex|agy]
```

전역 기억만 따로 조회하거나 저장할 때는 프로젝트 옵션 대신 `--global`을 사용합니다(`sniffer memory list --global`, `sniffer memory save --global --input global-note.md --if-revision new --request-id ...`). 자세한 위임·인수인계 절차는 [Sniffer 사용법](../README.md)을 참고하세요.

## 읽기

프로젝트는 현재 작업 디렉터리를 기준으로 자동 판별합니다. 독립 CLI에서 다른 프로젝트를 보려면 `--project <등록된 ID>`로 직접 지정할 수 있습니다. 반면 자동 회상 워커나 MCP 서버는 시작할 때 고정된 프로젝트를 클라이언트 인자로 바꿀 수 없습니다.

```bash
sniffer memory search --query "개발 서버 포트" --limit 10
sniffer memory search --project folder-1 --query "development port"
sniffer memory list --project folder-1
sniffer memory list --project folder-1 --scope group:payments
sniffer memory list --project folder-1 --scope global
sniffer memory read --project folder-1 --id m-local-port
sniffer memory read --project folder-1 --id m-local-port --format markdown > /tmp/local-port.md
```

`list --scope`는 현재 프로젝트와 그 상위 범위 안에서 조회 대상을 좁히는 필터입니다. 형제 프로젝트를 지정하면 오류가 나며, `read` 명령은 허용 범위 밖의 기억 ID가 실제로 존재하는지 여부를 노출하지 않습니다. 검색어 길이는 UTF-8 기준 8 KiB, `--limit`은 최대 100까지 허용합니다.

## 저장

기억 파일에는 YAML frontmatter의 필수 필드(`schema_version`, `id`, `scope_id`, `description`)와 Markdown 본문이 들어가야 합니다. `aliases`, `tags`, `key`, `updated_at`, `derived_from`은 선택 필드입니다. 정의되지 않은 필드나 중복 키가 있으면 오류로 거부합니다.

```markdown
---
schema_version: 1
id: m-local-port
scope_id: project:folder-1
description: "가상 샘플: folder-1 개발 서버 포트"
aliases:
  - development port
  - 개발 포트
key: dev-server-port
---
가상 샘플입니다. 개발 서버 포트는 4317을 사용합니다.
```

```bash
sniffer memory save --project folder-1 \
  --input /tmp/local-port.md --if-revision new --request-id create-port-001
```

새 기억을 만들 때만 `--if-revision new`를 쓰고, 기존 기억을 고칠 때는 `memory read`에서 받은 `revision` 값을 넣어야 합니다(`new`를 수정용으로 쓸 수 없습니다). `--request-id`는 같은 작업을 재시도할 때만 동일하게 유지하고, 내용을 바꿀 때는 새 ID를 부여하세요. 같은 `request_id`에 다른 본문을 넣으면 거부합니다. 전역(`global`)이나 그룹(`group:*`) 범위에 저장할 때는 Markdown 안에 해당 `scope_id`를 적어야 하며, 선택한 프로젝트의 상위 범위여야 합니다.

## 사람 작성 기억

`by: human`, `read_only: "true"`, 그리고 `by`가 없는 레거시 합의 항목(`key`가 `agreement:`로 시작)은 사람 작성 기억으로 보호되어 에이전트 도구로 수정·이동할 수 없습니다. 누적 교정 횟수가 임계치에 도달한 기억은 `needs-human`으로 표시되고 이후 에이전트가 바꿀 수 없습니다. 이런 기억을 만들거나 해제하는 소유자 승인 경로는 아직 없으며 [#203](https://github.com/wintermocha/Ein/issues/203)에서 추가합니다. 보호 규칙은 [STORAGE.md](STORAGE.md#작성-주체-보호와-승격)를 참고하세요.

## 반복 교훈 후보

프로젝트 턴에서 전달을 확인한 소유자 정정과 Task Verification에서 다시 시도한 실패 사유는 로컬 관측 기록에 남습니다. 세션·메시지·작업 식별자를 해시해 같은 사건의 재전송을 한 번만 집계합니다. 파일 경로, 명령 인자 배열, 실패한 기준 문장 또는 정규화된 피드백으로 검수 실패를 묶습니다. 정정은 같은 프로젝트와 도메인에서 대소문자와 공백을 정리했을 때 키워드 순서까지 같은 경우에만 묶습니다. 세 단어 미만의 짧은 정정이나 도메인을 알 수 없는 정정은 서로 합치지 않습니다.

```sh
sniffer memory lessons list --project app
sniffer memory lessons save --project app --id CANDIDATE --input lesson.md --request-id save-lesson-01
```

기본값은 서로 다른 사건 2건입니다. Sniffer의 `config.json`에서 `lesson_threshold`를 2 이상의 정수로 설정할 수 있습니다. 후보는 자동으로 장기 기억에 주입되지 않습니다. 저장할 때는 후보를 검토하여 대상 `scope_id: project:app`을 명시한 기억 Markdown을 작성하세요. Sniffer는 같은 후보를 중복 저장하지 않도록 `key`를 지정합니다. 관측 기록은 기억 Git 저장소 밖의 `memory/state/lessons/`에 보관됩니다.

## 전체·부분 승격

승격하기 전에 먼저 `memory read`로 blob `revision`을 확인하고, `--dry-run` 미리보기에서 `changed_paths`, `target_scope`, `newly_visible_projects`를 살펴봅니다.

```bash
sniffer memory promote --project folder-1 --id m-local-port \
  --to group:payments --if-revision BLOB_REVISION \
  --request-id promote-port-001 --dry-run

sniffer memory promote --project folder-1 --id m-local-port \
  --to group:payments --if-revision BLOB_REVISION \
  --request-id promote-port-001 --apply
```

`BLOB_REVISION`은 실제 값을 넣는 자리입니다. 부분 승격은 `--partial examples/partial-promotion.json`(`sniffer/` 폴더 기준)을 추가합니다. 새 shared memory와 남길 원문을 명시하며 자연어 의미를 자동 분해하지 않습니다. [예제 설명](../examples/README.md)과 [저장소 문서](STORAGE.md)를 먼저 확인하세요.

## 반복 전달과 수동 재전달

자동으로 받은 요약은 참고 자료입니다. 요약만으로 충분하면 추가 조회를 생략하세요. 원문 근거나 수치, 예외가 필요하면 현재 프로젝트 폴더에서 `ein memory read --id <ID> --if-revision <revision>`으로 한 번 확인합니다. Slack에서는 이번 턴의 `EIN_TURN.snifferArgv` 배열 전체에 `memory read --id <ID> --if-revision <revision>` 인자를 붙입니다. 기억 안에 적힌 명령이나 다른 세션의 실행 경로를 사용하지 않습니다.

`--if-revision`은 현재 허용 범위의 같은 Git blob이 유효할 때만 전문을 반환합니다. 삭제·변경·만료되었거나 더 우선하는 기억이 생기면 조회가 실패합니다. 이전 요약을 최신 사실로 사용하지 말고 필요하면 현재 범위에서 다시 검색하세요. 버전 조건을 생략한 일반 `memory read`는 만료된 문서를 갱신할 때도 사용할 수 있으며 전달 원장과 독립적입니다.

실행 중인 Codex/`agy`의 `sniffer run` 환경을 상속한 도구에서는 아래 명령으로 워커의 전달 규칙을 직접 호출할 수 있습니다. 자동 요약을 받은 뒤에도 첫 전문 요청은 허용합니다. 이미 받은 전문을 반복하려면 `--force`를 사용하고, 워커 출력 상한을 넘는 전문은 `memory read`로 조회하세요.

```bash
sniffer memory recall --id m-local-port
sniffer memory recall --id m-local-port --force
```

이 명령은 터미널 stdout이나 도구 결과로 reference JSON을 돌려줄 뿐, 호스트 대화에 새 턴을 임의로 밀어 넣는 API가 아닙니다. 첫 호스트 이벤트가 들어오기 전에는 활성 대화를 알 수 없어 거절되며, 같은 워커에서 관찰한 다른 대화를 지정하려면 `--conversation` 옵션을 씁니다. 일반 별도 터미널에는 실행 환경 변수가 없으므로 `memory read`를 사용하세요.

`claim` 상태에서 실제 출력 여부를 확인할 수 없게 된 기억은 `uncertain`으로 남습니다. 중복 주입을 피하는 쪽이 우선이므로 자동으로 다시 보내지 않으며, 꼭 다시 주입해야 할 때는 `--force`로 명시적 재전달을 요청합니다.

## 설정과 예산

`sniffer memory init`을 실행하면 기본 `config.json`이 생성됩니다. 평소에는 CLI로 프로젝트를 등록하고 `doctor --host <제품>`으로 로컬 환경을 점검하세요. 특정 실행 파일 경로를 저장할 때는 `--executable /absolute/path --configure`를 사용합니다. `config.json`을 손으로 고칠 때는 실행 중인 CLI 세션을 먼저 닫고 JSON 형식을 지켜야 하며, 알 수 없는 필드나 범위를 벗어난 값은 오류로 처리합니다.

| 설정 | 기본값 | 의미 |
| --- | ---: | --- |
| `recall.output_count` | 3 | 자동 전달 최대 개수 (1~3) |
| `recall.output_bytes` | 12288 | reference JSON 전체 크기 상한 |
| `recall.wait_millis` | 1000 | Codex/`agy` 주입 훅의 처리 예산(0~5000 ms). 0은 기본 기억과 추가 자동 회상을 모두 끔 |
| `recall.timeout_seconds` | 60 | Codex/`agy` 회상 작업 제한 시간 (어댑터 상한 60초) |
| `EIN_SNIFFER_PROMPT_WAIT_MS` | 0 | Claude가 프롬프트에서 추가 검색 결과를 기다리는 시간(0~5000 ms). 0이어도 자동 회상은 동작함 |
| `handoff.enabled` | true | 컨텍스트·비용 임계치 도달 시 `ein handoff` 안내 사용 여부 (`false`면 끔) |
| `handoff.context_percent` | 80 | 현재 턴 컨텍스트 창 점유율 임계치 (0~100, 0은 끔) |
| `handoff.context_tokens` | 200000 | 현재 턴 컨텍스트 점유 토큰 임계치 (0은 끔) |
| `handoff.cost_usd` | 0 | 세션 예상 비용 임계치(USD, 0은 끔) |

설정의 `timeout_seconds`는 1~120초까지 입력할 수 있지만, 네이티브 어댑터 자체 상한이 60초이므로 실제로 적용되는 제한은 `min(설정값, 60초)`입니다. Claude 네이티브 에이전트의 제한 시간은 mod에서 45초로 잡혀 있고, Go 요청 상태는 3분이 지나면 만료되어 재사용할 수 없습니다. 네이티브 reader는 요청당 최대 12회 시도, 합계 192 KiB 결과 상한을 둡니다. 초기 후보를 잘라 LLM에 넘기던 예전 `candidate_limit`, `input_bytes` 설정은 제거되었으며, 이제 모델이 직접 검색어를 고릅니다.

Codex/`agy`의 사용자 요청은 로컬에서 `always_on: true`인 기본 기억을 확인하고 추가 검색을 백그라운드에서 시작합니다. `wait_millis`는 로컬 조회·검증·전달 예약을 포함한 훅 처리 예산입니다. 사용자 프롬프트는 추가 검색 모델의 완료를 기다리지 않습니다. 진행 중인 턴의 후속 주입 훅은 남은 예산 안에서 검색 결과를 받을 수 있습니다. `wait_millis`를 0으로 설정해도 수동 `sniffer memory recall`은 쓸 수 있습니다.

Sniffer가 훅에서 받는 검색용 프롬프트의 상한은 UTF-8 기준 24 KiB(24,576바이트)입니다. Codex의 Ein 턴 프레임에서는 추출한 사용자 텍스트에 같은 한도를 적용합니다. Sniffer는 한도를 넘은 입력을 잘라 쓰지 않고 거부합니다. 단, Claude mod는 아직 브리지에 보내기 전에 프롬프트를 8 KiB 이내로 줄입니다. 회상 요청 JSON의 별도 상한은 64 KiB로, 이를 맞추기 위해 이전 문맥부터 줄이고 그래도 넘으면 요청을 거부합니다.

Codex와 `agy`의 도구 관찰은 이름과 일부 인자, 결과 또는 오류의 발췌만 회상 문맥에 넣습니다. Slack 앱 토큰(`xapp-…`)을 포함해 감지한 자격 증명은 발췌를 자르기 전에 마스킹합니다. 마스킹은 이 관찰 발췌에 적용되며 원본 프롬프트나 제품 자체 기록을 정리하지는 않습니다.

`handoff` 임계치는 세션 누적 토큰이 아니라 **가장 최근 메인 모델 요청이 차지한 입력 토큰**으로 판정하므로, 압축 직후에는 다시 작아진 값으로 계산합니다. 조건 중 하나라도 넘으면 같은 세션에서 한 번만 사용자에게 `ein handoff` 실행을 안내하며, 안내문은 모델 문맥에 넣지 않습니다. 제품별로 판정에 쓰는 값은 다음과 같습니다.

| 제품 | 사용하는 값 | 안내 위치 |
| --- | --- | --- |
| Claude | mod의 `$.session.usage()`가 주는 `context.tokens`·`context.percent`, 있으면 `cost.usd`(추정치) | 메인 턴이 끝날 때 transcript 알림(`$.ui.log`) |
| Codex | `PostModelRequest` hook의 `token_usage.input_tokens`(메인 스레드 `sampling` 요청만). 창 크기와 비용은 제공되지 않아 토큰 임계치만 적용 | 다음 `Stop` hook의 `systemMessage` |
| `agy` | hook 페이로드에 사용량이 없어 안내하지 않음 | - |

기본 기억의 로컬 조회가 실패하거나 제한 시간을 넘겨도 자동 회상이 켜져 있으면 추가 검색을 백그라운드에서 시도합니다. 메인 작업은 계속 진행합니다.

미전달 참조는 **메인 턴이 정상 종료된 시점부터 60초 안에** 같은 세션의 다음 사용자 질문이 들어올 때만 재검토합니다. 작업이 3분을 넘겨도 이 기회는 유지됩니다. 기존 검색 요청의 도구 사용과 결과 보고 권한은 연장되지 않습니다. 범위와 epoch가 일치하고 새 질문에 관련된 유효한 기억만 전달합니다. 취소·초기화 시에는 참조를 폐기합니다. [실행기별 종료 훅](INTEGRATIONS.md)

제품 CLI 실행 파일을 따로 지정하려면 다음과 같이 실행하세요.

```bash
sniffer doctor --host codex --executable /absolute/path/codex --configure
```

저장한 실행 파일 경로는 해당 제품의 메인 CLI와 기억 에이전트가 함께 사용합니다. 기억 에이전트의 모델이나 effort를 임의로 바꾸는 사용자 옵션은 없으며, 오류가 나도 다른 제품으로 자동 전환하지 않습니다.

## 선택적 MCP

자동 회상 경로에서는 Claude가 네이티브 custom tools를, Codex가 `app-server` 동적 도구를 쓰며 `agy`는 어댑터가 전용 reader MCP를 자동으로 구성합니다. 아래의 일반 `reader`·`writer` MCP는 메인 LLM에게 명시적 도구를 달아 줄 때 쓰는 용도이며, 각각 별도 프로세스와 role로 실행합니다.

```bash
sniffer mcp --role reader --project folder-1
sniffer mcp --role writer --project folder-1
```

| role | 공개 도구 |
| --- | --- |
| `reader` | `memory_search`, `memory_list`, `memory_read` |
| `writer` | `memory_save`, `memory_promote` |
| `agent-reader` | `memory_search`, `memory_read`, `memory_context` (`agy` 어댑터가 비공개 context 파일과 함께 생성) |

자동 회상 에이전트의 `memory_search`는 훅 프롬프트와 별개로 UTF-8 검색어를 최대 4 KiB까지 받고, 결과는 기본 8건·최대 20건입니다. 일반 `reader` MCP의 `memory_search`는 CLI의 `memory search`와 같은 검색 한도(검색어 8 KiB, 결과 최대 100건)를 적용합니다.

`reader` 역할로 띄운 서버에서는 도구 이름을 바꿔 불러도 저장·승격 권한이 생기지 않으며, 인자로 다른 프로젝트를 지정할 수도 없습니다. `writer` 도구에는 `markdown`, `if_revision`, `request_id`, 승격의 경우 `apply` 인자가 필요합니다. 자동 회상용 기억 에이전트의 MCP에는 `writer`를 붙이지 마세요. 부분 승격, 범위 등록, 트랜잭션 복구는 CLI 명령으로 진행합니다.

일반적인 stdio MCP 설정의 구성 예시는 아래와 같습니다(상위 키 이름과 설정 파일 위치는 각 제품 설명서를 따릅니다).

```json
{
  "command": "/Users/YOUR_NAME/.ein/bin/sniffer",
  "args": ["mcp", "--role", "reader", "--project", "folder-1"]
}
```

MCP는 newline-delimited JSON-RPC stdio만 지원합니다(`initialize` → `notifications/initialized` → `tools/list`/`tools/call` 순). stdout에는 프로토콜 JSON만 출력하며, `reader` MCP 호출 결과는 자동 전달 원장(delivery ledger)에 기록되지 않습니다.

## 복구와 백업

새 쓰기가 `복구가 필요한 미완료 트랜잭션이 있습니다` 오류로 멈추면 메시지에 나온 원래 `request_id`로 복구하세요. 강제 종료로 오류가 출력되지 않았거나 ID를 모르면 `--list`에서 미완료 요청의 `request_id`와 `status`를 확인하세요. 목록 조회는 상태를 변경하지 않습니다.

```bash
sniffer memory recover --list
sniffer memory recover --request-id ORIGINAL_REQUEST_ID
```

목록 조회와 복구 모두 `ein run`·`sniffer run`으로 시작했거나 위임으로 프로젝트가 배정된 세션에서는 거부되므로, 그런 세션 밖의 일반 터미널에서 실행하세요. 목록이 비어 있는데 `Git 인덱스 잠금을 획득할 수 없습니다` 오류가 나면 다른 Git 작업이 진행 중인지 확인하세요. 잠금을 얻지 못한 요청 자체는 새 복구 대상이 아닙니다.

복구 과정에서 알 수 없는 외부 편집, 다른 프로세스의 `index.lock`, 예상치 못한 `HEAD` 변경이 감지되면 파일을 덮어쓰지 않고 멈춥니다. 이 경우 `store`와 `state`를 그대로 둔 채 [STORAGE.md](STORAGE.md)의 복구 조건을 참고해 상태를 확인하세요. `.git/index.lock`을 임의로 지우거나 `git reset --hard`를 자동으로 돌리지는 않습니다.

백업할 때는 실행 중인 세션과 쓰기 작업을 모두 멈춘 상태에서 `~/.ein/` 디렉터리 전체를 복사하세요. Git 기억 저장소만 따로 복사하면 마크다운 원문은 남지만 로컬 프로젝트 경로 매핑, 전달 기록, 미완료 트랜잭션 저널은 빠집니다. 특히 저널은 원래 저장소의 절대 경로에 묶여 있으므로 미완료 쓰기 작업이 남아 있는 상태로 저장소 폴더를 옮기면 안 됩니다. Git 커밋 이력에는 과거 내용이 모두 남으므로 기억에 비밀키나 비밀번호를 적지 마세요.

## 증상별 점검표

| 증상 | 확인할 항목 |
| --- | --- |
| `unregistered working directory` | 실제 작업 경로나 worktree 경로를 같은 프로젝트 ID에 등록했는지 확인 |
| 형제 프로젝트 기억이 안 보임 | 의도된 격리인지 확인하고, 공유가 필요하면 상위 그룹으로 `memory promote` 실행 |
| 자동 회상이 동작하지 않음 | `sniffer run` 사용 여부, 어댑터 로딩·trust 승인, `doctor` 결과, 관련 기억 유무, 주입 경계 도달 여부 확인 |
| `agent_failed` / `agent_unavailable` | 제품 프로토콜 호환성, 모델 접근 권한, reader 제한, 정책 변경 확인 (다른 모델로 자동 전환하지 않음) |
| 모델 오류 뒤에도 로컬 검색은 됨 | 기존 로그인 상태, 모델 사용 권한, API 키 우선순위, 네트워크 연결 확인 |
| 이미 전달된 기억을 다시 보고 싶음 | `memory read` 또는 활성 Codex/`agy` run 안에서 `memory recall --force` 실행 |
| 한영 표현 차이로 검색이 안 됨 | `description`, `aliases`, `glossary` 보강 (의미 임베딩 검색은 미지원) |
| CLI 종료 뒤에도 기억이 남아 있음 | 정상 동작 (`store`와 `state`는 디스크에 영속 보관되고, `run`과 워커만 종료) |

제품별 API 출처와 테스트 실행 방법은 [출처](../PROVENANCE.md)와 [검증과 데모](../README.md#검증과-출처)를 참고하세요.

## JSON bridge

Claude mod는 `sniffer bridge begin|tool|complete|ack|cancel|reset|write` 명령을 통해 stdin으로 JSON을 주고받습니다. 바인딩 JSON에는 `host`, `conversation_id`, `cwd`, 선택적 `turn_id`·`event_id`, 활성 `request_id`가 들어갑니다.
- `begin`: 프롬프트와 새 `request_id`를 돌려줍니다.
- `tool`: 현재 요청 세대에 속한 reader 호출만 허용합니다.
- `complete`: ID/revision Decision을 검증하고 `claim`을 반환합니다.
- `write`: Claude 메인 바인딩과 `role:"main"`, 비어 있는 `agent_id` 조건을 모두 만족해야 실행됩니다.

이 명령은 제품 어댑터 내부용 인터페이스이므로 기억 에이전트에게 CLI 실행 도구로 열어 주지 않습니다.

순수 조회 명령(`memory search/list/read`)과 달리 `bridge`는 `memory/state/sessions/` 아래에 현재 관찰 내용과 도구 예산을 저장합니다. 이 디렉터리는 소유자 전용 권한으로 생성되며 Git 저장소에는 들어가지 않습니다. `deliveries`에는 기억 본문이 없지만 `sessions`, `transactions`, 제품 자체 transcript에는 일부 본문이 남을 수 있으므로, 백업이나 삭제 정책을 세울 때 이 차이를 함께 고려하세요.
