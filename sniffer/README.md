# Sniffer

Sniffer는 아인(Ein)의 장기 기억 엔진입니다. 터미널에서 남겨 둔 프로젝트 결정을 다음 Slack 작업에서 바로 찾아볼 수 있고, Slack에서 기록한 인수인계 메모도 같은 프로젝트 폴더에서 이어 읽을 수 있습니다. 기억 파일은 `~/.ein/memory/store/`에 있는 전용 Git 저장소에 YAML frontmatter를 붙인 Markdown으로 보관합니다.

## 한 번에 설치하기

Mac용 Ein 배포 압축 파일을 푼 뒤 그 폴더 안에서 아래 명령을 실행하세요. `ein`, `sniffer`, 제품별 어댑터가 설치되고 기억 저장소도 함께 초기화됩니다.

```sh
sh install.sh --with-hooks
export PATH="$HOME/.ein/bin:$PATH"
sniffer version
```

- `--with-hooks`를 붙이면 Codex와 Antigravity CLI의 사용자 설정에 자동 회상 hook도 함께 등록합니다. 터미널에서 기억만 직접 읽고 쓰거나 Slack 오케스트레이션만 사용할 때는 `sh install.sh`만으로 충분합니다.
- 두 실행 파일은 이미 빌드되어 있어 Bun이나 Go를 따로 설치하지 않아도 됩니다(로컬 Git은 필요합니다).
- 새 터미널에서도 `sniffer`와 `ein`을 바로 쓰려면 `~/.zshrc` 같은 셸 설정에 위 `PATH` 줄을 추가하세요. `EIN_HOME`으로 설치 경로를 따로 정했다면 이후에도 같은 `EIN_HOME`을 유지하고 `$EIN_HOME/bin`을 `PATH`에 넣으면 됩니다.
- 소스에서 배포 파일을 만들려면 저장소 루트에서 `bun run package`를 실행하세요. [Ein 설치 안내](../README.md)

## Slack 없이 프로젝트 기억 사용하기

아래 예제는 프로젝트 폴더에서 검색 인덱스에 관한 결정을 저장하고 다시 찾는 흐름입니다. 처음 쓰는 프로젝트라면 첫 줄로 현재 폴더를 `catalog`로 등록하고, 이미 Ein 설정의 `projects`에 등록해 두었다면 첫 줄은 건너뛴 뒤 `scope_id`의 `catalog`만 등록된 프로젝트 ID로 바꿔 쓰세요.

```sh
ein project add --id catalog --path "$PWD"
ein memory save --input - --if-revision new --request-id catalog-index-001 <<'MEMORY'
---
schema_version: 1
id: search-index-owner
scope_id: project:catalog
description: 상품 검색 인덱스 갱신 담당과 작업 위치
aliases: [검색 인덱스, search index]
---
상품 변경 후 인덱스는 catalog-worker가 갱신한다.
후속 작업은 services/indexer 폴더에서 이어간다.
MEMORY

ein memory list
ein memory search --query "검색 인덱스"
ein memory read --id search-index-owner
```

같은 프로젝트의 하위 폴더에서 실행해도 동일한 기억을 찾습니다. `memory read`는 기본적으로 본문과 현재 `revision`을 JSON으로 출력하며, Markdown 원문이 필요할 때는 `--format markdown` 옵션을 붙입니다.

자동 회상은 짧은 기억도 저장한 설명(`description`)을 요약으로 전달합니다. 설명만으로 판단할 수 있도록 핵심 결론을 적어 두세요. 수치나 예외를 확인할 때는 같은 프로젝트에서 `ein memory read --id <받은 ID> --if-revision <받은 revision>`으로 해당 버전의 전문을 읽습니다. 조회에 실패하면 이전 요약을 근거로 삼지 말고 필요할 때 다시 검색하세요.

- 기존 기억을 고칠 때는 `memory read`로 확인한 `revision`을 `--if-revision`에 넣고 새 `--request-id`를 지정하세요.
- 세션 첫 판단에 필요한 기억은 frontmatter에 `always_on: true`를 넣어 저장하세요. 생략하거나 `false`로 저장한 기억은 일반 검색으로 찾습니다. 기본 기억에도 범위·만료·중복·출력 상한이 적용됩니다. [기억 문서 형식](docs/STORAGE.md#3-기억-문서-형식)
- 같은 저장 작업을 네트워크나 프로세스 중단으로 다시 시도할 때는 처음 썼던 `--request-id`를 그대로 넘겨야 중복 저장을 막습니다.

### 프로젝트와 폴더를 연결하는 규칙

- Slack 프로젝트는 `EIN_CONFIG`가 가리키는 파일에서 읽습니다. 기본값은 `~/.config/ein/config.json`입니다. 상대 프로젝트 경로는 이 파일이 있는 폴더를 기준으로 해석합니다. Slack 토큰 없이도 등록 정보를 사용할 수 있습니다.
- `ein folder bind --path "$PWD"`로 폴더 전용 기억을 시작합니다. 나중에 같은 명령에 `--project shop`을 붙여 프로젝트에 연결해도 기존 폴더 기억의 범위는 유지됩니다. 등록된 폴더에서는 하위 디렉터리도 같은 기억을 씁니다. 하위 폴더에 별도 기억을 두려면 `--exact`로 연결하세요. 대화형 `ein run`과 `ein memory save`도 첫 작업 폴더 연결을 안내합니다.
- 기억을 저장할 때 `scope_id: folder:current`는 현재 폴더 전용, `scope_id: project:shop`은 shop에 연결된 모든 폴더에서 쓸 수 있는 기억입니다. 검색은 현재 폴더, 연결된 프로젝트와 상위 그룹, `global` 순으로 범위를 확인합니다. `memory promote --dry-run`으로 더 넓게 공유할 때의 대상을 확인할 수 있습니다. [기억 형식과 범위](docs/STORAGE.md)

## 다른 에이전트에 작업 인수인계하기

Claude에서 조사 중인 테스트를 Codex에서 이어가려면 현재 세션에 “실패한 테스트와 다음 확인 사항을 인수인계 메모로 남겨 줘”라고 요청하세요. 에이전트는 테스트를 확인한 작업 폴더에서 다음과 같이 기록할 수 있습니다.

```sh
ein handoff prepare --test-result 'bun test test/retry.test.ts — TestRetry 실패, 재시도 2회 관찰' \
  --question '만료된 lease가 중복으로 회수되는가?' --next '두 번째 lease 획득 경로를 추적한다'
```

그 폴더의 터미널에서 `ein handoff codex`를 실행하세요. `ein handoff`만 실행하면 Claude Code(`claude`), Codex(`codex`), Antigravity(`agy`) 중 받을 실행기를 고를 수 있습니다.

- 초안에는 현재 프로젝트·작업 폴더·브랜치, 프로젝트의 Git 변경 파일, 마지막 메모가 표시됩니다. 하위 폴더에서 실행해도 같은 프로젝트와 저장소에 속한 다른 폴더의 변경을 함께 보여 줍니다. 별도로 등록된 하위 폴더는 그 폴더에서 확인하세요. `--test-result`에는 실제로 확인한 결과를 적으세요. 기록이 없는 테스트는 **미확인**으로 표시합니다.
- `send`를 입력하면 같은 프로젝트와 작업 폴더에서 새 세션이 열리고 화면에서 확인한 내용이 첫 입력으로 전달됩니다. `edit`는 `$VISUAL`, `$EDITOR`, `vi` 순서로 편집기를 선택합니다. 편집 후에는 바뀐 요약을 다시 확인합니다. `cancel` 또는 빈 줄은 취소합니다.
- `prepare`는 프로젝트·작업 폴더·브랜치별 메모를 교체합니다. 메모는 `$EIN_HOME/memory/state/handoffs/`에 로컬로 보관합니다. 검토 화면에서 편집한 내용은 이번 전달에만 적용됩니다.

## Slack에서 작업 이어가기

Slack 설정의 `projects.catalog.path`가 위 폴더를 가리킨다면, 소유자가 `ein orchestrate`를 실행 중인 봇에게 “`project:catalog` 상품 인덱스 작업 이어줘”라고 말할 수 있습니다. 프로젝트가 정해지면 아인은 에이전트 턴에 프로젝트 ID, 등록 루트, 작업 디렉터리, Sniffer 실행 파일과 설정 위치를 함께 넘깁니다. 에이전트는 그 범위 안에서 이전 결정과 인수인계 메모를 찾아 읽고, 공유 라우팅·검토 단계나 프로젝트가 정해지지 않은 턴에는 프로젝트 기억을 연결하지 않습니다. [Slack 오케스트레이션](../docs/slack-cli.md)

## 하위 에이전트에 작업 맡기기

부모 에이전트가 현재 작업 폴더에서 `ein delegate`를 실행하면 자식 프로세스가 사용할 프로젝트 ID, 실제 작업 경로, 메모리 환경 변수를 JSON으로 확인합니다. `--` 뒤에 실행 명령과 인자를 붙이면 같은 검증을 거쳐 그 폴더에서 자식 프로세스를 바로 실행합니다.

```sh
ein delegate
ein delegate --cwd services/indexer
ein delegate --cwd services/indexer -- ein run codex
```

`--cwd`는 부모의 현재 폴더 기준으로 해석하며, 심볼릭 링크를 풀었을 때 실제 경로가 다른 프로젝트에 속하면 실행을 멈춥니다. 터미널에서 다른 프로젝트로 작업을 넘길 때는 `ein delegate --project catalog --cwd /work/catalog -- ein run claude`처럼 대상 ID와 경로를 함께 지정하세요. Slack에서는 대화의 프로젝트 배정 절차로 돌아가 대상 프로젝트를 정합니다.

호스트 자체가 제공하는 하위 에이전트 기능을 쓸 때는 `ein delegate`를 명령 없이 실행해 검증한 `workingDirectory`와 `env` 값을 자식 설정에 그대로 넘기면 됩니다. 이때 부모의 기억 에이전트 연결이나 Slack 토큰은 자식에게 전달되지 않습니다. 만약 호스트 제약으로 작업 경로나 메모리 범위를 지정하기 어렵다면, 부모가 필요한 기억만 먼저 조회해 작업 설명에 요약해 넣고 자식의 Sniffer 도구를 끄세요. 자식 프로세스에서는 `EIN_SNIFFER_DELEGATION=none` 환경변수로 Sniffer 명령의 메모리 접근을 막을 수 있으며, 직접 접근을 끌 수 없는 환경이라면 위임하지 않고 부모가 직접 작업을 진행합니다.

`ein run`으로 시작한 Claude Code에는 플러그인이 이 규칙을 자동으로 전달합니다. Codex와 Antigravity에서도 같은 안내를 받으려면 아래 제품별 hook을 설치해 활성화하세요(`ein delegate` 명령 자체는 hook 없이도 동작합니다).

## 터미널 에이전트에서 자동 회상하기

사용할 제품 CLI를 설치하고 로그인한 뒤, 등록된 프로젝트 폴더에서 아래 명령으로 실행하세요. 기본 설치 후 Codex나 Antigravity에 자동 회상을 추가하려면 `sniffer install-hooks`를 한 번 실행하면 됩니다.

| 제품 | 실행 명령 | 자동 회상에 필요한 기능 |
| --- | --- | --- |
| Claude Code | `ein run claude` | 런처가 기억 플러그인을 함께 로드합니다. 네이티브 하위 에이전트를 지원하는 mod API가 필요합니다. |
| Codex | `ein run codex` | hook으로 관찰 내용을 전달하고 `codex app-server`에서 기억을 검색합니다. hook 신뢰 확인 창이 뜨면 경로와 명령을 확인한 뒤 승인하세요. |
| Antigravity CLI | `ein run agy` | hook으로 주 세션과 연결합니다. `agy`에서 스트리밍 대화와 전용 reader MCP를 사용할 수 있어야 합니다. |

새 작업 세션은 Ein 설정의 `models.claude`, `models.codex`, `models.agy` 값을 읽습니다. 기본값은 각각 `claude-opus-5-5`, `gpt-6.2-astra`, `gemini-4-carbon`이며, `ein delegate -- ein run codex`로 위임할 때도 같은 설정을 씁니다. 특정 실행만 모델을 바꾸려면 `ein run claude -- --model sonnet`처럼 넘기세요. 기억 검색 에이전트가 쓰는 모델은 [제품별 연결 설정](docs/INTEGRATIONS.md#1-제품별로-다른-연결부)에 정해져 있습니다.

기본 기억은 세션 시작 시 로컬에서 준비해 첫 모델 판단 전에 전달합니다. 추가 검색은 백그라운드에서 진행하고 주 세션은 기본 설정에서 그 결과를 기다리지 않습니다. [제품별 주입 시점](docs/INTEGRATIONS.md) · [회상 설정](docs/OPERATIONS.md)

`sniffer doctor --host codex`를 실행하면 해당 CLI가 로컬에서 필요한 기능을 지원하는지 점검합니다(`claude`, `agy`도 동일). 로그인 상태, 모델 사용 권한, 실제 회상 결과는 각 제품 세션 안에서 확인하세요.

회상 과정에서는 기억 에이전트가 검색어를 고르고 본문을 읽은 뒤 관련 기억의 ID와 revision만 돌려줍니다. Go 엔진은 요약과 출처를 전달하기 전에 최신 버전과 허용 범위, 이전 전달 여부를 다시 검사합니다. 기억을 새로 저장하거나 상위 범위로 승격하는 작업은 메인 모델이 별도 writer 도구 또는 명시적 CLI 명령으로 처리합니다. 한영 검색어 처리, Git 기반 충돌 감지, 중단된 쓰기 복구는 v0.4.0 공통 엔진이 담당합니다. [제품별 연결](docs/INTEGRATIONS.md) · [엔진 구조](docs/ARCHITECTURE.md) · [운영·복구](docs/OPERATIONS.md)

## 검증과 출처

Mac 배포 압축을 푼 최상위 폴더에서 아래 명령을 실행하면 설치하기 전에도 데모를 돌려볼 수 있습니다. 임시 저장소에 샘플 기억 6개를 넣고 한영 검색, 형제 프로젝트 격리, 승격 범위 미리보기, 저장 재시도를 순서대로 확인합니다. 소스에서 데모를 실행하는 방법과 결과 파일 위치는 예제 안내를 참고하세요. [데모와 샘플 데이터](examples/README.md)

```sh
bash sniffer/scripts/demo.sh ./bin/sniffer
```

소스 저장소에서 Go 엔진과 Claude 어댑터 테스트를 돌리려면 `sniffer/` 폴더에서 아래 명령을 실행하세요. 두 테스트 모두 모델 계정 없이 실행됩니다. Claude 어댑터 테스트는 TypeScript 타입 제거를 기본 지원하는 Node 22.18 이상(23.x는 23.6 이상)이 필요합니다. 지원 범위는 저장소 루트 `package.json`의 `engines`에, CI가 쓰는 최소 버전은 `.node-version`에 고정되어 있습니다.

```sh
go test -race ./...
node --test adapters/claude-mod/hooks/register.test.mjs
```

코드와 어댑터는 초기 프로토타입 아카이브(`ein-sniffer-v0.4.0.zip`)를 바탕으로 정리했습니다. [장기 메모리 프로토타입 대화](https://chatgpt.com/c/6b0506b7-be18-83ec-99ab-229eb00c40b4) · [라이선스와 출처](PROVENANCE.md)
