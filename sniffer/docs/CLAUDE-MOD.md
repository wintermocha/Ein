# Claude Code 네이티브 메모리 mod

Ein / Sniffer v0.4.0의 Claude Code 연동은 **Claude Code가 직접 관리하는 별도 네이티브 에이전트 대화**를 사용합니다. TypeScript mod가 주 세션의 관찰 내용 전달과 기억 주입을 조정하고, Go `sniffer bridge`가 프로젝트 범위 확인, 기억 검색, Git 저장, 중복 전달 방지를 맡습니다. Claude 경로에는 상주 Go HTTP 워커나 `claude -p` 판단 프로세스를 따로 띄우지 않습니다.

## 먼저 알아둘 지원 범위

이 어댑터는 일반 shell hook만으로 동작하는 플러그인이 아닙니다. 설치된 Claude Code의 **function hook / mod API**에 아래 기능이 모두 들어 있어야 합니다.

| 필요한 API | 사용하는 이유 |
| --- | --- |
| `$.agent.register`, `$.agent.spawn`, `$.agent.list` | 전용 에이전트 정의, 시작, 실제 호스트 소유권 확인 |
| `ui.render`의 `TurnDuration`, `$.ui.resolve` | mod 소유 자식만 기다리는 턴 종료 줄 다시 표시 |
| `agent.report` 및 `{consumed: ...}` | 원시 보고서를 부모에게 넘기기 전에 소비 |
| `prompt.submit`, `turn.start`, `turn.step`, `tool.call`, `tool.run` | 현재 요청 식별, 모델 확인, 도구 권한과 주입 경계 처리 |
| `session.compact`, `session.stop`, `turn.complete`, `session.end` | 취소, 압축, 세션 전환, 종료 처리 |
| `$.tool.register`, `$.tool.call` | reader/writer 도구 등록 및 소유한 백그라운드 작업 중지 |
| `$.process.run`, `$.session.messages`, `$.clock`, `$.env`, `$.fs.exists` | JSON bridge 호출, 대화 관찰, 시간 제한, 실행 파일 탐색 |
| `$.session.usage`, `$.ui.log` | 현재 컨텍스트 창 점유·예상 비용이 임계치를 넘으면 세션당 한 번 `ein handoff` 안내 표시([설정](OPERATIONS.md#설정과-예산)) |

mod API는 early access 단계라 특정 최소 Claude 버전을 고정해 두지 않았습니다. 대신 `sniffer doctor --host claude`와 `sniffer run claude`(`ein run claude`)가 설치된 Claude Code로 `claude plugin validate <mod>`를 실행해 hooks 모듈을 불러올 수 있는지 확인합니다. 검사에 실패하면 `doctor`는 `mod_loadable` 검사를 실패로 보고하고(`ein doctor`에서는 Sniffer 경고), `run`은 Claude를 그대로 띄우되 stderr에 기억 기능이 동작하지 않는다는 경고를 한 줄 출력합니다. 2026-12-11 확인 기준으로 Claude Code 2.1.328 이하는 `tool.offer`, `agent.report` 같은 이벤트를 거부해 hooks 모듈을 불러오지 못했고, 2.1.329부터 통과했습니다. `run`의 검사는 최대 5초로 제한하며, 통과한 결과는 Claude Code 실행 파일이나 mod 파일이 바뀔 때까지 재사용합니다. 시간이 초과되면 판정 없이 실행합니다. 실제 연결 전에는 설치본이 생성하는 TypeScript 타입 정의도 확인하세요. 자동 테스트 환경에서는 실제 Claude 로그인 세션을 띄워 보지 못했으므로, 네이티브 호스트 실동작은 로그인된 Mac 환경에서 직접 확인해야 합니다.

## 설치와 실행

Ein 통합 설치 스크립트가 mod 파일도 함께 설치합니다. [설치와 프로젝트 등록](../README.md)

```text
~/.ein/bin/sniffer
~/.ein/adapters/claude-mod/
~/.ein/memory/store/
```

등록된 프로젝트 디렉터리로 이동해 아래 순서로 확인하고 실행하세요.

```sh
export PATH="$HOME/.ein/bin:$PATH"
claude plugin validate "$HOME/.ein/adapters/claude-mod"
claude --plugin-dir "$HOME/.ein/adapters/claude-mod"
```

직접 빌드한 `sniffer` 바이너리를 쓸 때는 실행 파일 경로를 환경변수로 지정할 수 있습니다.

```sh
export EIN_SNIFFER_BIN="/absolute/path/to/sniffer"
claude --plugin-dir "/absolute/path/to/Ein/sniffer/adapters/claude-mod"
```

기본 설치 경로를 바꿨다면 `EIN_HOME`을 절대 경로로 지정하세요. 실행 파일은 `EIN_SNIFFER_BIN`, `${EIN_HOME}/bin/sniffer`(기본 `~/.ein/bin/sniffer`), `PATH`의 `sniffer` 순서로 찾습니다. 주 세션과 Go bridge는 같은 `EIN_HOME`을 써야 합니다. Codex나 `agy`에서 쓰는 런처 토큰, HTTP 엔드포인트, run ID 환경변수는 Claude mod에서 필요하지 않습니다.

인증은 Claude Code 네이티브 에이전트가 주 세션의 로그인 상태를 그대로 공유합니다. mod가 인증 파일을 읽거나 복사하지 않으며 별도 API 키 설정도 필요 없습니다. 모델 호출에는 해당 계정의 이용 조건과 한도가 적용됩니다.

## 세션 안에서 동작하는 순서

```mermaid
flowchart TD
  Main["Claude 주 세션"] -->|"프롬프트 · 도구 관찰"| Mod["TS mod"]
  Mod -->|"요청마다 spawn"| Child["전용 Native Child<br/>(Haiku 5.5 · 읽기 전용)"]
  Child <-->|"memory_search · read · context"| Bridge["Go JSON Bridge"]
  Bridge <-->|"committed HEAD 읽기"| Store[("Git Markdown 저장소")]
  Child -->|"Decision 보고 (ID + revision)"| Mod
  Mod <-->|"agent.report 소비 후<br/>범위·revision 재검증"| Bridge
  Mod -->|"저장된 설명과 출처 전달<br/>(prompt / tool.run 경계)"| Main
  Main -->|"명시적 save / promote<br/>(권한 확인 후 tool.run)"| Bridge
  Bridge -->|"원자적 Git 커밋"| Store
```

1. 세션이 시작되면 mod가 reader 도구 3개, writer 도구 2개, 비공개 에이전트 타입을 등록합니다. 동시에 `bridge prepare`로 현재 범위의 `always_on: true` 기억 ID와 revision을 준비합니다.
2. 사용자 프롬프트의 `bridge bootstrap`이 현재 범위와 HEAD에서 기본 기억을 다시 확인하고, 유효한 기억의 설명과 출처를 첫 모델 요청의 컨텍스트에 담습니다. 이어서 `bridge begin`과 자식의 추가 검색을 백그라운드에서 시작합니다.
3. 회상 요청마다 `$.agent.spawn`으로 새 자식을 시작합니다. Claude Code 2.1.346에서는 자식을 재개하면 호스트가 요청을 코디네이터 메시지로 감싸 전달했고, 재개한 자식이 정해진 JSON 대신 일반 문장으로 보고해 기억이 주입되지 않는 사례가 있었습니다. 같은 턴에서 새 도구 결과로 다시 회상할 때도 자식을 재사용하지 않습니다.
4. 자식 에이전트는 한국어·영어 검색어를 직접 정해 검색하고, 결과가 부족하면 다른 표현으로 다시 검색하거나 `memory_read`의 `offset`/`limit`으로 긴 본문을 나눠 읽습니다. Go가 먼저 몇 개 후보를 고정해 그 안에서만 고르게 하는 방식은 아닙니다.
5. 자식 에이전트는 `inject` 또는 `none` 결정과 기억 ID·`revision`만 호스트의 보고 도구 `SubagentHandback`으로 보고합니다. mod는 현재 요청을 맡은 자식의 이 호출을 `tool.call` 단계에서 직접 받아 결정을 기록하고 응답합니다. Claude Code 2.1.346의 auto mode에서는 이 보고를 분류기만 허용할 수 있습니다. 분류기가 판정하지 못하면(`unavailable`) 확인 요청으로 넘어가 보고가 거부됐고, hook의 `allow`는 무시됩니다. 그래서 호스트 권한 확인 전에 받습니다. 보고를 받은 자식은 더 이상 모델을 호출하지 않고 끝나며, 이후의 `agent.report`는 모두 소비합니다. 보고 본문은 주 세션에 전달하지 않고 엄격한 JSON에서 ID와 `revision`만 꺼내 Go가 다시 검증하므로, 호스트의 보고 검토를 거치지 않아도 원시 JSON이나 에이전트가 지어낸 문장이 주 세션에 들어가지 않습니다.
6. 다음 안전한 주입 시점에서 `bridge complete`가 프로젝트, 요청, epoch, 기억 `revision`을 다시 검증하고, 통과한 기억의 저장된 설명과 출처를 전달합니다. 세부 내용이 필요하면 주 세션이 [원문 조회 절차](OPERATIONS.md)를 따릅니다.
7. 전달한 컨텍스트가 실제 hook 결과에 남아 있으면 `ack emitted`, 제거되거나 취소·오류로 전달 여부를 확인할 수 없으면 `ack uncertain`을 기록합니다(이는 전달 시도 기록이지 모델이 읽고 이해했다는 뜻은 아닙니다). 프롬프트 제출이 거부되거나 중단된 경우, 전달 직전에 요청이 바뀐 경우, 아래쪽 hook이 컨텍스트를 지운 경우는 `uncertain`이 맞는 결과입니다.

주 세션이 Codex인지 Claude인지에 따라 서로 다른 제품의 인증을 섞지 않습니다. Claude 기억 에이전트는 `claude-haiku-5-5`, effort `medium`을 고정으로 사용합니다. 호스트의 `Agent` 도구는 모델 별칭만 받으므로 `haiku`로 시작하고, mod의 `agent.spawn` hook이 이를 `claude-haiku-5-5`로 고정합니다. 시작 결과와 매 step의 모델·effort를 검사해 다른 모델로 조용히 바뀌지 않도록 막으며, 계정이나 호스트 정책상 이 모델을 쓸 수 없으면 회상을 건너뛰고 주 세션만 계속 진행합니다.

## 주입 시점과 대기 시간

`prompt.submit`에서 자식 보고를 기다리는 기본 시간은 **0ms**입니다. `EIN_SNIFFER_PROMPT_WAIT_MS`에 1~5,000 사이의 정수를 지정하면 해당 시간만큼 기다린 후 준비된 보고를 확인합니다. 생략·0·잘못된 값은 대기를 건너뜁니다. `bridge prepare`와 `bridge bootstrap`의 로컬 호출은 각각 750ms, 나머지 bridge 호출은 각각 2.5초로 제한합니다. 로컬 조회가 실패해도 주 세션은 계속 진행합니다.

추가 검색 결과는 현재 턴의 실제 `tool.run` 결과에 실을 수 있습니다. 정상 답변으로 턴이 끝날 때 이미 보고받았지만 아직 전달하지 못한 참조는 최대 15분 보관합니다. 이 시간은 오래된 참조를 버리기 위한 상한일 뿐입니다. 2.1.346 실측에서 답변 뒤 사용자의 후속 질문까지 113초가 걸려 이전의 60초로는 부족했습니다. 같은 세션·작업 폴더에서 다음 사용자 질문이 들어오면 Go가 범위·epoch·revision·질문 관련성·만료·중복을 다시 검사합니다. 이 처리로 새 턴을 열지는 않습니다.

Claude Code의 REPL(Code Mode) 턴에서는 모델이 직접 호출하는 도구가 `REPL`이고, 스크립트 안의 각 도구 호출도 해당 도구 이름으로 `tool.call`·`tool.run`을 발생시킵니다. 2.1.346에서는 스크립트 내부 호출의 `tool.run`에 붙인 컨텍스트도, `REPL` 자체의 `tool.run`에 붙인 컨텍스트도 모델에 전달되지 않았습니다. `REPL` 호출은 약 3ms 만에 짧은 접수 응답을 돌려주고, 실제 출력은 가상의 내부 도구 결과로 대화에 들어갑니다. 실측 대화에는 `hook_additional_context`가 하나도 생기지 않았고 전달 기록은 `uncertain`으로 남았습니다. 그래서 스크립트를 실행한 턴에서는 어떤 도구 경계에서도 결정을 꺼내지 않습니다. 결정은 턴이 끝날 때 위의 보관 경로로 넘기고, **다음 사용자 질문**의 `prompt.submit` 컨텍스트로 전달합니다. 이 경로가 실제로 모델에 닿는다는 것은 실측에서 확인했습니다. 이때 `prompt.submit`이 돌려준 컨텍스트에 전달문이 그대로 남아 있을 때만 `emitted`로 기록합니다. mod는 `{ tool: "REPL" }` matcher의 `tool.call`로 스크립트 턴을 표시하고 결과를 관찰하기만 합니다. `REPL`의 `tool.run`에는 hook을 걸지 않습니다. 호스트 문서에 따르면 거기에 hook을 걸면 Code Mode가 중지된 결과를 기다리는 동작이 꺼지기 때문입니다. 보관 경로는 사용자가 직접 보낸 질문(`origin.kind`가 `composer`, `bridge`, `sdk`, `slack-ping`)에만 적용합니다.

Code Mode에서 다음 경우는 전달하지 않거나 `uncertain`으로 기록하는 것이 맞습니다.

- 턴이 끝날 때 자식이 아직 보고하지 않았으면 그 회상은 취소되고 보관할 참조가 없습니다.
- 다음 질문이 15분 안에 오지 않거나, 사용자가 아닌 출처(내부·메타 프롬프트)에서 오거나, 그 사이 Stop·압축·세션 전환이 있으면 보관한 참조를 버립니다.
- Go가 새 질문과의 관련성(어휘 검색 일치), epoch, revision을 다시 검사해 탈락시키면 전달하지 않습니다.
- 프롬프트 제출이 거부·중단되거나 아래쪽 hook이 컨텍스트를 지우면 `uncertain`입니다.

새 프롬프트가 기존 턴 뒤에서 대기 중일 때, 새 프롬프트용 기억이 이전 턴의 도구 결과에 잘못 들어가지 않도록 실제 `turn.start`와 연결된 소유 턴이 일치할 때만 도구 경계에서 주입합니다.

## 읽기와 저장 역할 분리

| 실행 주체 | 허용하는 Sniffer 도구 | 제한되는 동작 |
| --- | --- | --- |
| 전용 기억 에이전트 | `memory_search`, `memory_read`, `memory_context` | Bash, 일반 파일 읽기, 웹 검색, 다른 에이전트 생성, 저장, 승격 |
| 주 Claude 모델 | `memory_save`, `memory_promote` | 기억 에이전트 바인딩을 대신한 reader 호출 |
| 다른 자식 에이전트 | 없음 | 주 모델 전용 writer 호출 |

reader 도구는 실제 에이전트 ID와 현재 요청 ID에 묶이므로, 이름이 비슷한 일반 서브에이전트가 기억 에이전트인 척 호출할 수 없습니다. 첫 자식 이벤트가 `spawn` 반환보다 먼저 들어오더라도 Claude가 제공하는 `type`, `spawnedBy`, 고유 launch name을 확인합니다.

writer 도구는 `tool.call`이 아니라 **`tool.run` 단계**에서 실행합니다. `tool.call`에서 바로 실행하면 호스트의 권한 확인 절차를 건너뛸 수 있기 때문이며, `isReadOnly` 표시만 믿고 권한 검사를 생략하지도 않습니다. 또한 TS가 모든 자식 에이전트의 writer 호출을 막고, Go bridge에서도 `role:main`, 빈 `agent_id`, 프로젝트 바인딩을 한 번 더 확인합니다.

저장 도구 입력 형식은 아래와 같습니다. 무엇을 어느 범위에 저장할지는 주 모델이 명시적으로 요청하며, 회상 에이전트가 자동으로 저장하지는 않습니다.

```json
{
  "markdown": "---\nid: fictional-rule\ndescription: 가상 예시\n...\n---\n기억 본문",
  "if_revision": "new",
  "request_id": "a-stable-save-request-id"
}
```

위 Markdown은 필드 관계만 보여 주는 축약 예시이며, 실제 유효한 frontmatter 형식은 샘플 기억과 [STORAGE.md](STORAGE.md)를 따릅니다. 필수 필드는 도구 설명에도 적혀 있고, 형식 검증에 실패하면 모델이 고쳐 다시 시도할 수 있도록 검증기의 사유를 돌려줍니다. 저장소·권한 오류처럼 로컬 경로가 담길 수 있는 실패는 사유를 넘기지 않습니다. `memory_promote`는 `id`, `to`, `if_revision`, `request_id`, `apply`를 받습니다. `apply:false`는 미리보기, `apply:true`는 기억 전체를 상위 범위로 승격해 적용하는 옵션이며, 본문 일부만 떼어 승격할 때는 별도 CLI 절차를 사용합니다.

## 관찰 범위와 세션 생명주기

주 세션의 전체 대화 기록을 매번 복사하지는 않습니다. 최근 메시지 최대 12개를 참고하며 대화 내용 16,000 UTF-8 바이트, 최근 도구 관찰 7,500 바이트, 현재 질문 8,192 바이트로 크기를 제한하고 잘린 부분에는 표시를 남깁니다(최신 내용을 우선 보존).

| 상황 | 처리 방식 |
| --- | --- |
| 정상 보고 완료 후 새 회상 요청 | 끝난 자식은 `TaskStop` 없이 비활성화하고 새 자식 시작 |
| 아직 검색 중인데 새 질문 도착 | 이전 요청을 취소하고 이전 자식을 비활성화한 뒤 새 자식 시작 |
| 도구 없는 마지막 `end_turn` 또는 `turn.complete`의 `answer` | 실행 중인 자식을 중지하고 이미 보고된 미전달 참조만 다음 사용자 요청에 한해 보관 |
| `session.stop`, 중단·오류로 턴 종료 | 자식과 대기 중인 참조 정리 |
| 메인 대화 압축(`session.compact`) 성공 | epoch 초기화, 이전 자식 비활성화, 다음 질문에서 새 자식 시작 |
| `/clear`, resume/branch 전환, 세션 종료 | 기존 바인딩과 대기열 무효화, 해당 자식 정리 |
| mod reload | 이전 자식을 임의로 재연결하지 않고 비활성화 처리 |
| 단일 회상이 45초 초과 | 해당 자식 비활성화 및 요청 취소 |
| `TaskStop` 실패 또는 늦은 보고 도착 | 종료된 에이전트 ID를 계속 기록해 두고 도구 차단 및 보고 소비 유지 |

`TaskStop`은 mod가 시작한 에이전트 ID만 대상으로 하므로 다른 서브에이전트나 주 세션 전체를 멈추지 않습니다. CLI 프로세스가 끝날 때 네이티브 자식을 최종 정리하는 과정은 Claude 호스트의 생명주기에도 의존하며, Go bridge 프로세스는 각 JSON 작업을 마칠 때마다 곧바로 종료됩니다.

Claude Code 2.1.346에서는 턴 종료 시 자식이 아직 실행 중이면 호스트가 턴을 닫지 않아 다음 턴의 소요 시간에 이전 턴의 시간까지 누적될 수 있었습니다. mod는 주 모델의 마지막 단계가 `end_turn`을 반환하고 도구 호출이 없으면, 더 이상 주입할 시점이 없으므로 호스트가 턴을 닫기 전에 해당 회상 요청을 끝내고 실행 중인 자식을 멈춥니다.

중단 등으로 자식이 남은 채 턴이 끝나면, 이후 자식을 멈춰도 mod가 보고서를 소비하므로 종료 줄에 대기 문구가 남을 수 있습니다. 화면을 읽는 herdr가 이를 작업 중으로 판단하지 않도록, `TurnDuration`이 mod 소유 기억 에이전트만 기다릴 때는 mod가 일반 소요 시간 줄을 표시합니다. 다른 에이전트나 워크플로도 기다리는 경우에는 호스트 표시를 그대로 둡니다.

## 테스트 현황과 실환경 확인 순서

2026-12-14 기준 `register.test.mjs`의 **38개 Node 계약 테스트**가 모두 통과했습니다. 가짜 호스트는 Claude Code 2.1.346이 생성한 타입 선언과 실측 로그를 바탕으로 다음 동작을 재현합니다. `Agent` 모델 별칭, 플러그인 도구 결과의 문자열·배열 형태, `SubagentHandback`의 `{ message }` 입력과 `{ success, message }` 결과를 검사합니다. 분류기가 판정하지 못한 보고의 거부, matcher 없는 hook이 `REPL`을 받지 못하는 동작, `REPL`과 스크립트 내부 호출 결과의 컨텍스트 누락과 다음 사용자 질문에서의 전달, `prompt.submit`의 `origin.kind`도 재현합니다. 이 테스트는 요청별 새 자식 시작과 재개 차단, 마지막 모델 단계의 자식 중지와 턴 종료 줄 표시, 전용 모델·도구 제한, 한영 재검색과 본문 페이지 조회, 메인 전용 writer와 호스트 권한 순서, 원시 보고 소비, 안전한 주입과 `uncertain` ACK, 지난 요청·새 프롬프트·압축·종료·시간 초과·잘못된 모델·UTF-8 예산·대기 설정·bridge 실패 처리, 세션당 한 번만 표시하는 `ein handoff` 안내를 검증합니다.

```sh
node --test adapters/claude-mod/hooks/register.test.mjs
```

개발 환경의 Node는 TypeScript type stripping을 기본 지원하는 22.18 이상(23.x는 23.6 이상)이어야 합니다. 지원 범위는 저장소 루트 `package.json`의 `engines`, CI가 쓰는 최소 버전은 `.node-version`에 고정하며, 그보다 오래된 Node에서는 테스트가 원인을 알리는 메시지와 함께 실패합니다. 실제 mod 런타임에서는 Node나 npm 라이브러리를 로드하지 않으며, 테스트 파일의 `node:test`와 타이머는 테스트 하네스에서만 사용합니다.

타입 검사는 Claude Code 2.1.346이 생성한 `.claude-plugin/types/` 선언을 대상으로 TypeScript `strict`, `noUncheckedIndexedAccess`, `lib:ES2023` 옵션을 적용해 통과했습니다(vendor API 선언을 제품 코드에 복사해 넣지는 않습니다). 이 계약 테스트와 타입 검사는 실제 로그인 세션에서의 동작이나 Haiku 5.5 계정 권한, 실제 회상 품질까지 대신 확인해 주지는 않으므로, 설치된 Claude CLI에서는 아래 순서로 직접 확인해 보세요.

1. `claude plugin validate` 명령이 mod의 문법과 API 호출을 통과시키는지 확인합니다.
2. Claude가 생성하는 `.claude-plugin/types/` 타입 선언과 현재 TypeScript 코드를 대조합니다. 특히 `agent.report`와 `consumed`가 빠져 있으면 설치를 진행하지 마세요.
3. 샘플 기억이 들어 있는 등록 프로젝트에서 회상을 실행해 보고, 각 요청에 새 자식 ID가 할당되는지 확인합니다. mod의 자식만 기다리는 턴은 일반 소요 시간 줄로 끝나는지도 확인합니다.
4. 기억 저장을 직접 요청해 메인 writer가 호스트의 권한 확인 절차를 따르는지 확인합니다.
5. Stop, 새 프롬프트 입력, 대화 압축 직후에 이전 요청의 늦은 기억이 뒤늦게 주입되지 않는지 확인합니다.

## 공식 API 참고

- [Claude Code mods API](https://code.claude.com/docs/en/plugins/mods/api)
- [Mod 작성과 runtime 제약](https://code.claude.com/docs/en/plugins/mods/create)
- [Mods reference](https://code.claude.com/docs/en/plugins/mods/reference)
- [공식 현재 TypeScript API 선언](https://github.com/anthropics/claude-code/blob/main/mods/types/claude-code.d.ts)
- [Agent SDK built-in TaskStop 입력](https://code.claude.com/docs/en/agent-sdk/typescript#taskstop)

이 모듈과 Go bridge는 Kibitzer의 코드나 라이선스된 구현을 가져다 쓰지 않고 독립적으로 새로 작성했습니다.
