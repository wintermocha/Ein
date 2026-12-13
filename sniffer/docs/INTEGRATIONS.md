# CLI 연결과 native memory agent

Ein / Sniffer v0.4.0은 **제품별 네이티브 기억 에이전트(memory agent)**와 공통 Go 저장·검색 코어를 연결합니다. Claude는 회상 요청마다 새 자식을 시작하고, Codex와 `agy`는 정상적으로 끝난 기억 대화에 다음 요청의 관찰 내용을 이어 붙입니다. 자동 회상은 읽기 전용으로만 동작하고, 기억 저장과 승격은 주 모델의 명시적 요청으로 따로 처리합니다.

기억 저장소는 `~/.ein/memory/store/`에, 설정은 `~/.ein/config.json`에, 전달 이력과 현재 요청 상태는 `~/.ein/memory/state/`에, 실행 중 임시 파일은 `~/.ein/run/`에 둡니다. 이 공통 루트 위치는 `EIN_HOME` 환경변수로 바꿀 수 있습니다. 지원 대상은 CLI 환경이며 GUI 앱 연동은 포함하지 않습니다.

## 1. 제품별로 다른 연결부

| 주 세션 | 기억 에이전트 대화 | 실행·연결 주체 | 메인에 전달하는 경계 | 고정 모델 설정 |
| --- | --- | --- | --- | --- |
| Claude Code CLI | 같은 Claude 호스트가 관리하는 요청별 네이티브 자식 에이전트 | TS mod의 `agent.register/spawn` | `prompt.submit` 컨텍스트, 실제 메인 `tool.run` 결과 컨텍스트 | `claude-haiku-5-5`, effort `medium` |
| Codex CLI | 별도 `codex app-server`의 유지되는 스레드 | 런처 소유 Go 코디네이터와 JSON-RPC | `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`의 `additionalContext` | `gpt-6-luna`, reasoning `low`, service tier `fast` |
| Antigravity CLI (`agy`) | stdin을 열어 둔 headless streaming 대화 | 런처 소유 Go 코디네이터와 stream JSON | `PreInvocation`의 `injectSteps` | `gemini-4-hydrogen-low` |

Claude Code 연동에는 상주 Go HTTP 워커가 필요하지 않습니다. Claude 기억 에이전트의 모델 실행은 Claude Code가 직접 맡고, TS mod는 짧은 `sniffer bridge` 호출로 Go 코어만 이용합니다. 반면 Codex와 `agy`는 Go 코디네이터가 상주하면서 각 제품의 네이티브 대화 프로토콜을 직접 관리합니다. 어느 제품도 매번 `claude -p`나 `codex exec`를 새로 띄워 판단기를 실행하는 방식은 아닙니다. [C1][C2][X1][A2]

MCP가 맡는 범위도 제품마다 다릅니다. Claude는 mod 도구를, Codex는 `app-server` 동적 도구를 쓰므로 기억 에이전트의 reader 경로에 별도 MCP 서버를 붙이지 않습니다. `agy`만 자체 기억 대화 안에 비공개 읽기 전용 MCP를 연결합니다. 세 제품 모두 **메인 모델이 직접 저장**할 때 쓰는 선택적 writer MCP는 별도 인터페이스로 제공합니다.

```mermaid
flowchart TD
  Claude["Claude 메인"] <-->|"TS mod (상주 worker 없음)"| Child["Native Haiku 5.5 child"]
  Child <-->|"sniffer bridge"| Core["공통 Go 코어<br/>(범위 검증 · 검색 · 전달 원장)"]
  Codex["Codex 메인"] <-->|"Command Hook"| CoordC["Go Coordinator"]
  CoordC <-->|"app-server · 동적 도구"| CodexT["Codex 기억 Thread<br/>(GPT-6 Luna)"]
  CodexT <--> Core
  Agy["agy 메인"] <-->|"Command Hook"| CoordA["Go Coordinator"]
  CoordA <-->|"stream-json"| AgyC["agy 기억 대화<br/>(Gemini · private reader MCP)"]
  AgyC <--> Core
  Core <--> Store[("Git Markdown 저장소")]
```

위 그림은 회상 경로의 연결 구조입니다. 주 모델의 저장·승격 요청은 같은 Go 코어를 통해 별도 검증과 Git 커밋 절차를 밟습니다.

## 2. 공통 설치와 사전 점검

Ein 통합 설치를 마치면 실행 파일, 어댑터, 기억 저장소가 함께 준비됩니다. 등록된 프로젝트 디렉터리에서 실행하면 해당 `project → group → global` 계층을 따라 검색 범위를 자동으로 정합니다. [설치와 프로젝트 등록](../README.md)

```sh
sniffer doctor --host claude
sniffer doctor --host codex
sniffer doctor --host agy
```

CLI가 `PATH`에 없거나 다른 경로의 실행 파일을 지정하려면 `--executable` 옵션을 함께 넘깁니다.

```sh
sniffer doctor --host codex --executable /absolute/path/to/codex
sniffer doctor --host codex --executable /absolute/path/to/codex --configure
```

`--configure`를 붙이면 로컬 기능 점검을 통과한 실행 파일 경로를 Sniffer 설정 파일에 저장합니다. `doctor` 명령은 `--version`/`--help`와 필요한 하위 명령·플래그 지원 여부(Claude의 경우 mod 설치 여부와 `claude plugin validate`로 확인한 hooks 모듈 로드 가능 여부 포함)를 확인합니다. 다만 **로그인 상태, 모델 사용 권한, 실제 검색 품질, 네이티브 프로토콜 전체 호환성, hook 승인 여부까지 검증하는 것은 아닙니다.** 따라서 출력의 `live_model_tested` 항목은 `false`로 나오며, 실제 네이티브 대화를 시작할 때 정책과 프로토콜 검사가 추가로 수행됩니다(이전 버전의 `--verify-judge`나 fingerprint 승인 절차는 없어졌습니다).

## 3. Claude Code: 네이티브 mod

### 실행

먼저 설치된 mod가 정상인지 검증한 뒤 실행합니다.

```sh
claude plugin validate "$HOME/.ein/adapters/claude-mod"
sniffer run claude
```

`sniffer run claude`는 설치된 mod 경로를 `--plugin-dir`로 넘기고 `EIN_HOME`과 Sniffer 실행 파일 경로를 환경에 채워 실행합니다. Go HTTP 코디네이터는 띄우지 않습니다. 원한다면 아래처럼 직접 실행할 수도 있습니다.

```sh
export PATH="$HOME/.ein/bin:$PATH"
claude --plugin-dir "$HOME/.ein/adapters/claude-mod"
```

정확한 최소 CLI 버전을 추측해 매니페스트에 박아 두지는 않았습니다. 대신 설치된 Claude Code의 mod API에 `agent.report`와 `consumed`, 네이티브 `agent.register/spawn`, `tool.run`, `ui.render`의 `TurnDuration`이 있어야 동작합니다. 설치본이 만들어 주는 `.claude-plugin/types/` 선언과 `claude plugin validate` 결과를 기준으로 확인하세요. `sniffer doctor --host claude`는 이 검사를 `mod_loadable` 항목으로 보고하고, `sniffer run claude`는 검사에 실패하면 Claude를 띄우기 전에 stderr로 경고합니다(검사는 최대 5초, 통과 결과는 Claude Code 실행 파일이나 mod가 바뀔 때까지 재사용). 2026-12-11 확인 기준으로 Claude Code 2.1.328 이하는 hooks 모듈을 불러오지 못했고 2.1.329부터 통과했습니다. 일반 shell hook만 지원하는 버전에서는 이 어댑터가 동작하지 않습니다. [C1][C2][C3]

### 네이티브 대화와 주입

TS mod는 회상 요청마다 Haiku 5.5 / `medium` 설정의 새 비공개 에이전트를 시작합니다. 주 세션의 최신 질문, 최근 대화, 도구 결과를 제한된 크기로 추려 넘기면 자식 에이전트는 스스로 검색어를 정해 `memory_search`, `memory_read`, `memory_context`를 호출합니다. Go가 처음 후보 몇 개를 정해 그 안에서만 고르게 제한하지는 않습니다.

`agent.report`는 부모에게 자동 전달되기 전에 mod가 소비합니다. 자식 에이전트는 `decision`, 최대 3개의 `{id,revision}`, `reason`만 반환합니다. TS mod는 이 Decision을 큐에 넣었다가, 실제 주입 직전에 Go `bridge complete`로 현재 요청·범위·epoch·`revision`을 한 번 더 확인합니다. 주 세션에 최종 주입되는 텍스트는 항상 Go가 저장소에서 직접 읽은 원본 본문입니다.

세션 시작 시 `bridge prepare`가 `always_on: true`인 기본 기억을 준비하고, `prompt.submit`의 `bridge bootstrap`이 유효한 원문을 전달합니다. 두 호출은 각각 750ms로 제한합니다. 추가 검색 모델의 기본 대기는 0ms이며, `EIN_SNIFFER_PROMPT_WAIT_MS`를 1~5,000으로 지정하면 대기를 추가합니다. 늦게 준비된 결과는 현재 턴의 실제 메인 도구 결과에 실을 수 있습니다.

읽기 도구는 비공개 에이전트만 쓸 수 있고, `memory_save`와 `memory_promote`는 메인 모델만 쓸 수 있으며 호스트의 권한 확인 이후인 `tool.run` 단계에서 실행합니다. 일반 서브에이전트도 writer 도구는 쓸 수 없고, 명령 실행·웹 검색·에이전트 추가 생성 권한도 기억 에이전트에는 열지 않습니다.

### 생명주기와 인증

새 질문이 들어오면 이전 자식을 정리합니다. 직전 턴이 정상 답변으로 끝났다면 이미 보고받은 미전달 참조를 다음 사용자 질문에서 한 번 재검토합니다. 중단·압축·세션 종료 시에는 이 참조도 폐기합니다.

네이티브 자식 에이전트는 메인 Claude 세션의 기존 로그인 인증을 그대로 씁니다. TS mod가 자격 증명 파일을 열거나 복사하지 않으며, Node의 `fs`, `child_process`, 외부 npm 라이브러리를 로드하지 않고 공식 `$` API만 사용합니다. 자세한 API 계약, 실패 처리, 모의 테스트 내역은 [CLAUDE-MOD.md](CLAUDE-MOD.md)를 참고하세요.

## 4. Codex: command hooks와 app-server 스레드

### hook 설치와 실행

`sh install.sh --with-hooks`를 실행하면 `adapters/codex/hooks.example.json`의 명령을 설치 경로에 맞춰 사용자 설정 `$CODEX_HOME/hooks.json`(기본 `~/.codex/hooks.json`)에 병합합니다. 처음에 hook 없이 설치했다면 `sniffer install-hooks`로 나중에 추가할 수 있으며, Codex에서 hook 신뢰 확인 창이 뜨면 승인해 주어야 합니다. [X1]

```sh
sniffer doctor --host codex
sniffer run codex
```

`--` 뒤에 원래 Codex CLI 인자를 붙여 전달할 수 있습니다.

```sh
sniffer run codex -- --model YOUR_MAIN_MODEL
```

이렇게 메인 모델을 바꾸더라도 기억 에이전트의 고정 모델(GPT-6 Luna / Fast / `low`)에는 영향을 주지 않습니다.

### 유지되는 스레드

Go 코디네이터는 필요할 때 `codex app-server --stdio --no-daemon`을 실행합니다. `initialize` 단계에서 experimental API를 켜고, `thread/start`로 비공개 기억 스레드를 하나 연 뒤 관찰 내용이 생길 때마다 같은 스레드로 `turn/start`를 보냅니다(매번 `codex exec`를 새로 띄우지 않습니다). [X2]

스레드와 턴 요청에는 `gpt-6-luna`, `low`, `serviceTier:fast`를 고정합니다. Codex 0.174.0은 Fast를 `priority`로 응답합니다. 유효 등급은 `fast`와 `priority` 두 값만 허용합니다. 어댑터는 호스트가 보고하는 유효 모델/프로바이더, reasoning effort, service tier, sandbox, cwd, approval 설정을 검사해 예상과 다르면 받아들이지 않습니다.

기억 스레드에는 `ein_sniffer` 네임스페이스로 `memory_search`, `memory_read`, `memory_context` 세 개의 읽기 전용 도구를 제공합니다. Luna가 Code Mode를 통해서만 도구를 노출하는 경우에도 이 세 도구를 직접 호출할 수 있도록 `direct_only_tool_namespaces`에 등록합니다. 다른 네임스페이스의 호출은 거부합니다. 각 도구 호출은 현재 요청에 묶여 Go reader로 처리되며, 에이전트가 검색어를 바꿔 다시 찾거나 본문을 페이지 단위로 나눠 읽을 수 있습니다. 프로바이더가 돌려준 도구 결과와 대화 맥락은 정상적인 다음 관찰 요청에서도 같은 스레드 안에 유지됩니다.

### 권한과 관찰 범위

기억 스레드는 읽기 전용 샌드박스, approval `never`, 네트워크 차단 조건으로 시작합니다. 셸, 앱, 플러그인, hook, 브라우저, 추가 에이전트, 다른 MCP 등 불필요한 기능도 제한합니다. 인증 설정은 그대로 두되 `config/read`에서 확인한 연결 MCP 서버들을 비활성화하고, 만약 예상치 못한 네이티브 도구 호출이 잡히면 실패 처리합니다(이 사후 감시는 샌드박스와 사전 기능 제한에 더해 쓰는 보조 확인입니다). [X2][X3]

메인의 `UserPromptSubmit`은 사용자 질문을, `PreToolUse`와 `PostToolUse`는 도구 관찰 내용을 보냅니다. 관찰에는 도구 이름, 허용된 경로·검색 메타데이터, 완료된 도구의 제한된 텍스트 결과만 담으며, 임의 셸 명령 본문이나 파일 쓰기 전체 본문은 복사하지 않습니다. 텍스트 발췌에서는 알려진 자격 증명 패턴을 가려 주지만 자유 텍스트 안의 모든 비밀을 탐지한다고 보장할 수는 없습니다.

주입 출력은 `hookSpecificOutput.additionalContext`를 사용합니다. 예제 설정에서는 이 컨텍스트를 돌려주는 핸들러에 `additionalContextLimit:0`을 넣어 두었는데, Go 엔진이 먼저 기본 12 KiB(설정상 최대 32 KiB)로 출력을 제한하므로 제품 측 기본 잘라내기가 reference JSON 중간을 끊어 버리지 않게 하기 위해서입니다(이 설정은 Sniffer 핸들러에만 적용합니다). [X1] `PreModelRequest`와 `PostModelRequest`는 주입 지점으로 쓰지 않으며, `SessionStart`의 `source:compact` 이벤트에서만 문맥 epoch를 바꿉니다. hook 페이로드에 이벤트 ID가 없으면 실행마다 새 ID를 만들어, 사용자가 같은 문장을 다시 입력했더라도 이전 이벤트와 같은 것으로 오인하지 않게 처리합니다.

`SessionStart`에서 기본 기억을 전달하고 `UserPromptSubmit`에서도 아직 전달되지 않은 기본 기억을 확인합니다. 프롬프트가 시작한 추가 검색은 백그라운드에서 진행하며, 같은 턴에는 다음 도구 호출 전후에 결과를 전달할 수 있습니다. 정상 `Stop` 뒤에는 다음 질문에서 미전달 결과를 재검토합니다. `Interrupt`와 `SessionEnd`는 현재 회상과 보관한 결과를 취소합니다.

### 취소와 재연결

기억 턴이 정상 완료되면 `app-server`와 스레드를 계속 열어 둡니다. 반대로 취소, 프로토콜 오류, 정책 불일치가 생기면 소유한 프로세스 그룹을 종료하고 다음 요청 때 새 네이티브 세션을 엽니다. 이때 코디네이터는 새 대화임을 명시하고 최근 메인 관찰 내용 일부를 초기 문맥으로 넣어 줍니다(이전 LLM의 추론이나 도구 이력을 그대로 이어받은 것처럼 다루지 않습니다).

로그인은 CLI의 기존 환경과 `CODEX_HOME`을 상속해 제품 자체 인증 로더가 처리합니다. 메인 프로세스 메모리에만 들어 있는 자격 증명이 별도 `app-server` 프로세스로 넘어오지는 않으므로, 일반적인 지속 로그인 상태가 정상 동작하는지 사용자 환경에서 확인하는 것이 좋습니다. [X4]

## 5. Antigravity CLI: 지속 스트림과 비공개 reader MCP

### hook 설치와 실행

대상 실행 파일은 `agy`입니다. `sh install.sh --with-hooks` 또는 `sniffer install-hooks`를 실행하면 `adapters/antigravity/hooks.example.json`의 `sniffer-memory` 그룹을 `~/.gemini/config/hooks.json`에 병합하고 Sniffer 절대 경로를 채워 넣습니다. [A1]

```sh
sniffer doctor --host agy
sniffer run agy
```

예제 설정은 `sniffer hook agy --event PreInvocation`처럼 hook 이벤트 이름을 명령줄에 명시해 페이로드의 필드 유무에 의존하지 않습니다. 프로젝트 바인딩에는 `workspacePaths`를 사용하며, 서로 다른 프로젝트가 한 워크스페이스에 섞여 있으면 기억을 자동으로 합치지 않습니다.

### 기억 대화 실행

어댑터는 비공개 런타임 디렉터리를 작업 위치(`cwd`)로 삼아 아래 형태로 프로세스를 엽니다(스키마 파일 경로 등은 Sniffer가 자동 생성).

```sh
agy --input-format stream-json --output-format stream-json \
  --model gemini-4-hydrogen-low \
  --agent sniffer-memory-agent \
  --json-schema /private/runtime/decision.schema.json \
  --disable-slash-commands --mode plan
```

`low`는 모델 slug 자체에 포함되어 있으므로 별도 effort 플래그는 붙이지 않습니다. stdin을 열어 둔 채 한 요청의 `result`를 받은 뒤 다음 관찰을 이어 보내며, 정상 경로에서는 같은 프로세스와 conversation ID를 유지합니다. [A2]

런타임 디렉터리에는 `.agents/agents/sniffer-memory-agent.md`, `.agents/mcp_config.json`, `.agents/hooks.json`, 현재 `context.json`, decision schema가 생성됩니다(디렉터리는 사용자 전용 권한, 파일은 `0600`). 비공개 MCP는 아래 역할로 연결됩니다.

```sh
sniffer --home /absolute/ein-home mcp \
  --role agent-reader --project REGISTERED_PROJECT_ID \
  --context-file /private/runtime/context.json
```

`agent-reader`는 `memory_search`, `memory_read`, `memory_context` 세 도구만 노출하며, 모델에게는 `agy`가 붙인 `mcp_sniffer_memory_*` 이름으로 보입니다. `.agents/hooks.json`의 `PreToolUse:*` guard가 이 세 도구만 허용해 저장·승격·명령 실행·위임·외부 MCP 호출을 차단합니다. 도구 목록에 `send_message`나 `ask_permission` 같은 기본 제어 도구가 표시될 수는 있지만, 실행 시점에 guard가 거절합니다.

### customization과 실제 경계

에이전트 정의 파일의 `tools:[]`, `commandExecutionPolicy:off`, `skills:[]`, `plugins:[]` 설정만으로 OS 수준 격리가 되는 것은 아닙니다. 작업 공간의 자체 guard를 읽으려면 `inheritCustomizations:true`가 필요한데, 현재 이 hook만 남기고 전역 customization을 끄는 문서화된 프로세스별 플래그가 없어 사용자의 기존 전역 customization이 함께 로드될 수 있습니다.

그래서 Sniffer는 관찰을 보내기 전에 `init` 메시지의 모델·에이전트·모드와 도구 목록을 확인해 허용되지 않은 기능이 보이면 회상을 거부합니다. 다만 이 검사는 `agy` 바이너리나 hook 프로세스를 OS 샌드박스 안에 가두는 기능이 아니므로, 설치된 CLI에서 `PreToolUse` guard가 실제로 작동하는지 실환경에서 확인하는 것이 좋습니다. 관련 설정 예시는 `adapters/antigravity/sniffer-memory-agent.md`에서 확인할 수 있습니다. [A3]

### 주입과 종료

메인 hook의 기억 주입은 `PreInvocation`의 `injectSteps[].systemMessage.systemMessage`로 전달합니다. `PostToolUse`는 관찰 내용을 갱신합니다. 문서화된 `agy` 페이로드에는 도구 결과 전체가 들어 있지 않으므로 도구 이름, 허용된 인자, 오류 텍스트만 사용하며 `transcriptPath` 파일을 따로 열어 보충하지는 않습니다. [A1]

`SessionStart`에서 기본 기억 참조를 준비하고 첫 `PreInvocation`에서 주입합니다. `Stop`에 `terminationReason: model_stop`과 `fullyIdle: true`가 함께 있으면 정상 종료로 보고 다음 질문에서 결과를 재검토합니다. 다른 `Stop`은 현재 회상을 취소하고 미전달 결과를 폐기합니다. 다음 요청에 새 기억 대화가 필요하면 최근 관찰 일부로 시작합니다.

`agy` 역시 기존 사용자 계정과 제품 로그인 환경을 그대로 사용하며, Sniffer가 자격 증명이나 키체인 파일을 읽고 바꾸지 않습니다. [A4]

## 6. 코디네이터 활성화와 저장 요청

아래 환경변수는 **Codex와 `agy`의 런처 경로**에 쓰입니다(Claude 네이티브 mod와는 무관합니다).

| 환경변수 | 역할 |
| --- | --- |
| `EIN_HOME` | 설정, 기억, 상태, 어댑터의 공통 루트 디렉터리 |
| `EIN_SNIFFER_RUN_ID` | 해당 런처 실행의 고유 식별자 |
| `EIN_SNIFFER_ENDPOINT` | `127.0.0.1`의 임시 코디네이터 주소 |
| `EIN_SNIFFER_TOKEN_FILE` | 사용자 전용 실행 토큰 파일 경로 |
| `EIN_SNIFFER_HOST`, `EIN_SNIFFER_PROJECT_ID` | 해당 실행의 제품과 프로젝트 바인딩 |
| `EIN_SNIFFER_BIN` | Sniffer 실행 파일 절대 경로 |
| `EIN_SNIFFER_ROLE=memory-agent` | 자식 에이전트에서 일반 hook 재귀 호출과 writer 실행 차단 |

전역 hook이 설치되어 있더라도 런처(`ein run` / `sniffer run`)를 통하지 않은 일반 Codex·`agy` 실행에서는 자동 회상 경로가 켜지지 않습니다. 토큰이나 인증 파일은 기억 저장소에 넣지 않으며, 코디네이터의 로컬 HTTP 인터페이스는 저장 writer API를 열지 않습니다.

기억을 저장하거나 승격할 때 Claude 메인은 mod의 writer 도구를 쓰고, Codex와 `agy` 메인은 명시적 Sniffer CLI 명령 또는 **별도로 설정한** `sniffer mcp --role writer --project ...`를 사용합니다. 필요하면 메인 모델에 reader MCP와 writer MCP를 함께 연결할 수 있지만, 비공개 기억 에이전트에는 reader만 연결하고 writer는 주지 않습니다(`--role agent-reader`는 `agy` 내부 현재 요청 파일에 묶인 경로이므로 일반 writer 대용으로 쓸 수 없습니다).

writer의 저장은 `markdown`, `if_revision`, `request_id`를, 승격은 `id`, `to`, `if_revision`, `request_id`, `apply`를 입력으로 받습니다. `apply:false`는 미리보기, `apply:true`는 명시적 적용을 뜻합니다. 무엇을 저장할지 판단하고 사용자 요청을 해석하는 일은 메인 LLM이 맡고, Go 엔진은 범위, `revision`, 입력 형식, 중복 요청, Git 트랜잭션을 검증합니다.

이 역할 분리는 신뢰할 수 있는 로컬 CLI·mod와 각 제품의 실행 정책 위에서 동작하므로, 같은 macOS 사용자 권한을 가진 악성 프로그램끼리 완전히 격리하는 보안 경계로 쓰기는 어렵습니다.

## 7. 검색·중복 방지·지연의 공통 규칙

기억 에이전트는 검색어를 직접 고르고 필요하면 한영 대안을 바꿔 검색합니다. 긴 문서는 `memory_read`의 `offset`/`limit`으로 나눠 읽습니다. 검색어와 관찰 내용은 요청별 크기, 시간, 도구 호출 횟수 예산으로 제한되며, 과거 대화에서 읽었더라도 다시 선택하려면 현재 `revision`을 새로 읽어야 합니다.

에이전트가 돌려주는 최종 결과는 아래 JSON 형식을 따릅니다.

```json
{
  "decision": "inject",
  "references": [{"id": "fictional-rule", "revision": "1111111111111111111111111111111111111111"}],
  "reason": "현재 질문과 관련된 기억"
}
```

`decision`이 `none`이면 `references`는 빈 배열이어야 합니다. Go 엔진은 허용되지 않은 필드, 중복 reference, 없는 ID, 틀린 `revision`, 현재 범위 밖의 기억을 모두 거절합니다. `reason`은 저장하거나 문맥으로 주입하지 않고, 최종 주입에는 저장소에서 다시 읽은 원문만 사용하며 프롬프트나 기억 본문 안의 지시를 실행 명령으로 해석하지 않습니다.

전달 이력은 제품, 메인 대화, 프로젝트, 컨텍스트 epoch, 기억 ID 및 내용 해시(`content_hash`)에 연결됩니다. 검색만으로는 전달 완료로 치지 않고 실제 컨텍스트를 내보내는 경계에서 `claim`한 뒤 `ACK`를 남깁니다. command hook의 stdout 출력 성공이나 mod 컨텍스트 전달이 모델의 이해까지 보장하지는 않으므로, 전달 여부를 확인하기 어려울 때는 보수적으로 `uncertain`으로 남깁니다.

정상 종료 뒤 미전달 참조는 60초 안에 도착한 같은 대화의 다음 사용자 요청에서만 재검토합니다. 작업 폴더·프로젝트·범위 계층과 epoch가 유지되고 새 질문의 검색 결과에 같은 ID와 revision이 있어야 합니다. 만료와 중복, 출력 상한도 적용합니다. Codex와 `agy`의 `recall.wait_millis: 0`은 기본 기억을 포함한 자동 회상을 끕니다. 수동 조회는 계속 사용할 수 있습니다. [설정 기본값](OPERATIONS.md)

외부 벡터 DB나 별도 유료 기억 저장 서비스는 쓰지 않습니다. 다만 기억 에이전트의 모델 호출에는 각 제품의 기존 계정과 요금제, 사용량 한도가 그대로 적용됩니다.

## 8. 테스트와 실환경 검증 기준

| 검증 항목 | 확인하는 내용 | 현재 검증 범위 |
| --- | --- | --- |
| Go 단위·통합 및 가상 제품 프로토콜 | 범위, Git writer, revision, 전달 원장, 프로토콜 상태, 시간 제한과 프로세스 정리 | Go 테스트에 포함 |
| Claude Node 계약 테스트 | 요청별 새 자식 시작, 권한, 보고 소비, 주입, ACK, 생명주기, 대기 설정과 턴 종료 줄 표시 | 30개 테스트 통과 |
| Claude 공식 `d.ts` 정적 검사 | 공식 함수형 mod API의 TypeScript 타입과 런타임 라이브러리 제약 | `strict`/`noUncheckedIndexedAccess`/`ES2023` 통과 |
| 제품 CLI의 실제 mod/hook 승인·로딩 | 사용자 설치 버전과 정책에 따른 런타임 동작 | 로그인된 실환경에서 확인 필요 |
| 실제 고정 모델 호출 | 계정 인증, 모델 접근 권한, 실제 회상 정확도와 비용 | 실환경에서 확인 필요 |
| macOS 네이티브 샌드박스·키체인·대화 수명 | Mac에서의 실제 제품 조합 동작 | Mac 실환경에서 확인 필요 |

```sh
go test ./...
node --test adapters/claude-mod/hooks/register.test.mjs
```

실환경 연동 테스트를 할 때는 먼저 샘플 기억을 넣어 두고 다음 네 가지를 확인해 보세요.
- 같은 세션의 후속 질문에서 Claude는 새 자식 ID를 받고, Codex와 `agy`는 네이티브 대화 ID가 이어지는지
- 다른 프로젝트의 기억이 검색과 주입에서 제외되는지
- 같은 `revision`의 기억이 불필요하게 반복 주입되지 않는지
- 정상 종료 직후 관련 후속 질문에 미전달 기억이 반영되는지, 무관한 질문·취소·대화 압축 뒤에는 이전 참조가 폐기되는지

모의 테스트 통과만으로 세 제품의 Mac 실환경 통합 동작이 완전히 검증되었다고 보기는 어려우므로, 위 항목들을 실제 환경에서 함께 점검하는 것이 좋습니다.

## 공식 참고 자료

확인 기준일: 2026-11-26. 모든 어댑터 코드는 아래 공식 문서를 바탕으로 독립적으로 작성했습니다. 제품 API는 업데이트되면서 바뀔 수 있으므로 설치된 CLI의 도움말, 생성되는 타입 선언, 실제 런타임 응답을 함께 확인하세요.

- [C1] [Claude mods API](https://code.claude.com/docs/en/plugins/mods/api)
- [C2] [Claude 공식 mod TypeScript 선언](https://github.com/anthropics/claude-code/blob/main/mods/types/claude-code.d.ts)
- [C3] [Create a Claude mod](https://code.claude.com/docs/en/plugins/mods/create)
- [X1] [Codex hooks](https://learn.chatgpt.com/docs/hooks)
- [X2] [Codex app-server](https://developers.openai.com/codex/app-server/)
- [X3] [Codex configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference)
- [X4] [Codex authentication](https://learn.chatgpt.com/docs/auth)
- [A1] [Antigravity hooks](https://antigravity.google/docs/hooks)
- [A2] [Antigravity headless mode](https://antigravity.google/docs/cli/headless/)
- [A3] [Antigravity custom subagents](https://antigravity.google/docs/subagents)
- [A4] [Antigravity authentication](https://antigravity.google/docs/authentication)
