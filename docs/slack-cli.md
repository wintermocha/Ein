# Ein Slack CLI 운영 가이드

배포본을 설치했다면 터미널에서 `ein` 명령을 사용합니다. 소스에서 직접 실행할 때는 저장소 루트에서 `ein` 대신 `bun run ein`을 사용하세요. [프로젝트 소개와 빠른 시작](../README.md)

아인은 Slack 대화를 열려 있는 에이전트에 연결하거나 프로젝트별 작업 세션에 배정한다. 현재 세션과 대화할 때는 `ein slack connect`를 사용한다. 프로젝트별 세션을 Ein이 배정하는 `ein orchestrate`를 사용할 때는 설정 파일의 `runner`에 `omo`, `claude`, `codex` 중 하나를 지정한다.

[Slack 대화 흐름과 전체 설정표](slack-session-map.html) · [수신기·오케스트레이터·메인 구현 상세와 검증 범위](components.html)

## macOS 로그인 시 백그라운드 실행

Slack 설정의 `appTokenFile`과 `botTokenFile`에 권한이 `600`인 토큰 파일을 지정하고, 실행기와 `herdr`가 현재 `PATH`에 있는지 확인하세요. 서비스는 터미널에만 설정된 토큰 환경 변수를 복사하지 않습니다. 같은 앱의 포그라운드 수신기를 종료한 뒤, macOS에 로그인한 계정에서 `sudo` 없이 실행하세요.

```sh
ein service install
ein service status
ein service logs
ein service restart
ein service uninstall
```

`install`은 `~/Library/LaunchAgents/com.wintermocha.ein.orchestrate.plist`에 사용자 서비스를 설치합니다. `ein orchestrate`는 즉시 시작되고 재부팅 후에는 사용자 로그인 시 다시 시작됩니다. 프로세스가 종료되면 `launchd`가 다시 시작합니다. 에이전트 세션을 쓰려면 [오케스트레이션 시작 절차](#작업-세션과-slack-답변-연결)의 Herdr 서버도 별도로 실행되어 있어야 합니다. 설치 시 기록한 `EIN_CONFIG`, `EIN_HOME`, `PATH` 또는 실행 파일 위치가 바뀌면 제거 후 다시 설치하세요.

`logs`는 `~/Library/Logs/ein/`의 표준 출력·오류 로그 끝부분을 표시합니다. `uninstall`은 서비스를 중지하고 plist를 없애지만 로그와 SQLite 상태는 보존합니다. 서비스 동작은 가짜 `launchctl`로 검증하며 실제 로그인·재부팅이나 키체인 동작은 검증하지 않았습니다.

### SQLite 이력 보관

수신기는 시작 시와 연결이 정상일 때 하루에 한 번씩 오래된 완료 작업, 전송이 확인된 Slack 기록, 비활성 스레드와 그 봇 게시물의 추적 정보를 정리합니다. `config.json`의 `retentionDays`에 양의 정수를 지정하면 기본값인 `30`일을 변경할 수 있습니다. 활성·보류 작업이나 아직 종결하지 않은 미전송 답장이 남은 스레드는 보존합니다. 이전 버전에서 완료·활동 시각을 기록하지 않은 작업과 스레드는 업그레이드 시점부터 한 번의 보관 기간을 보장합니다.

종료된 예약은 마지막 회차 접수 시점부터, 취소된 예약은 취소 시점부터 보관 기간이 지나면 프롬프트만 비웁니다. 예약·회차 기록은 남으며, 정리된 작업 번호는 예약 작업에도 재사용되지 않습니다. 선택지 질문도 응답 확정·취소 시점부터 보관 기간이 지나면 질문과 선택지 본문을 비우되 식별 기록은 남깁니다. 이전 버전에서 종료 시각이 없던 선택지 질문에는 업그레이드 시점부터 보관 기간을 적용합니다.

아직 응답이나 승인을 기다리는 질문, 재개에 필요한 검수 질문, 유효한 명령 승인 등은 복구에 필요한 기록을 보존합니다. 종결한 미전송 답장·질문은 완료 작업이나 비활성 스레드의 정리를 더 이상 막지 않습니다. 채널 스레드의 추적이 만료되면 이전 이벤트를 다시 받아도 추적을 되살리지 않으므로, 대화를 다시 연결하려면 봇을 새로 멘션하세요.

## 토큰 없이 실행해 보기

저장소 루트에서 제공하는 예제 설정과 이벤트 파일을 이용해 토큰 없이도 동작을 확인해 볼 수 있습니다.

```sh
bun install --frozen-lockfile
EIN_CONFIG=examples/config.json bun run ein check
EIN_CONFIG=examples/config.json bun run ein replay < examples/events.jsonl
bun test
bun run typecheck
```

`replay`로 예제 이벤트 5개를 실행하면 멘션 한 줄, 봇이 참여한 스레드의 후속 질문 한 줄, 봇 답글에 달린 이모지 한 줄이 출력됩니다. `replay`는 표준 입력에서 한 줄당 하나의 Slack `event_callback` JSON을 읽어 메모리에서만 처리하며, `check`는 설정 파일의 문법과 필수 필드를 오프라인으로 검사합니다.

Bun 1.4.2의 내장 `undici`에는 Slack SDK 3.2.0이 연결 상태를 확인할 때 쓰는 `ping()`이 빠져 있습니다. 위의 `bun install --frozen-lockfile` 명령은 `package.json`에 등록된 패치를 적용해 SDK가 npm의 `undici`를 쓰도록 맞춰 줍니다. SDK나 Bun 버전을 올릴 때는 `bun test test/sdk-socket-integration.test.ts`로 실제 소켓의 heartbeat와 재연결 동작도 함께 확인하세요.

패치를 유지하는 이유와 제거 조건은 다음과 같습니다. 2026-12-12 기준 npm의 최신 `@slack/socket-mode`는 3.2.0이며, 이 버전도 `require("undici")`로 불러 보스에서는 내장 `undici`가 선택됩니다. 패치와 `patchedDependencies`를 뺀 사본에서 `bun test test/sdk-socket-integration.test.ts test/socket.test.ts`를 실행하면 `SDK heartbeat survives repeated real ping/pong cycles on Bun`이 실패하고(패치를 적용하면 26개 모두 통과), 따라서 패치와 `undici` 버전 고정을 유지합니다. SDK나 Bun의 새 버전이 나오면 아래 순서로 제거 가능 여부를 확인하세요.

1. 작업 브랜치에서 `package.json`의 `@slack/socket-mode` 버전(새 Bun이면 CI의 `bun-version`도)을 올리고 `patchedDependencies` 항목과 `patches/` 파일을 지웁니다.
2. `bun install`로 잠금 파일을 갱신한 뒤 `bun test test/sdk-socket-integration.test.ts test/socket.test.ts`를 실행합니다.
3. heartbeat 테스트를 포함해 모두 통과하면 패치 없이 올립니다. 하나라도 실패하면 새 버전의 `dist/src/SlackWebSocket.js`와 `dist/src/SocketModeClient.js`에 맞춰 패치를 다시 작성하고 버전을 정확히 고정합니다.

## 설치와 연결 진단

`ein doctor`는 현재 `EIN_CONFIG`와 `EIN_HOME`을 기준으로 진단한다. 설정 파일을 열 수 없는 경우에도 실행기와 로컬 도구의 상태를 확인할 수 있다. Slack 토큰이 설정되어 있으면 Slack API에 연결해 확인한다. 실패한 항목의 조치 방법을 따른 뒤 같은 명령을 다시 실행한다. 실패 항목이 있으면 종료 코드는 1이다.

명령을 실행한 위치와 예외 종류가 필요하면 `ein --debug check` 또는 `EIN_DEBUG=1 ein check`를 사용한다. 디버그 정보는 표준 오류로 출력된다.

## 처음 Slack에 연결하기

1. `ein setup`을 실행한다. Sniffer가 설치된 환경에서 처음 실행할 때는 먼저 기존 도구의 기억 가져오기 여부를 묻고 이어서 Slack 연결로 넘어간다(Slack 연결만 바로 진행하려면 `ein setup --slack`을 실행한다). 기본 설정 경로는 `~/.config/ein/config.json`이다. 다른 위치를 쓰려면 `EIN_CONFIG`에 새 설정 파일의 경로를 지정한다. 새 앱이면 CLI가 보여주는 JSON을 Slack의 **Create New App → From a manifest**에 붙여넣는다. 기존 앱이면 필요한 구독과 권한을 확인한다. 앱의 **Basic Information**에서 App ID를 복사해 입력한다.
2. **Basic Information → App-Level Tokens**에서 `connections:write` 앱 토큰을 만든다. **OAuth & Permissions**에서 워크스페이스에 앱을 설치하고 봇 토큰을 복사한다. 터미널의 숨김 입력란에 각각 한 번씩 붙여넣는다. 입력한 토큰은 형식과 Slack 인증(봇 토큰은 `auth.test`, 앱 토큰은 `apps.connections.open`)을 바로 확인한 뒤 길이만 표시하고 저장한다. 두 번 붙여넣었거나 Slack이 거부한 토큰은 저장하지 않고 어느 토큰이 문제인지 알려 준 뒤 다시 묻는다. 기존 `EIN_APP_TOKEN`과 `EIN_BOT_TOKEN`도 쓸 수 있다. 환경변수를 사용하면 이후 실행에도 같은 환경이 필요하다.
3. 터미널에 표시된 링크에서 Ein에게 일회용 코드를 1:1 DM의 새 메시지로 보낸다. CLI에 표시된 사용자 ID가 본인인지 확인하고 승인한다. Ein이 같은 DM에 **“연결됐어요”**라고 답하면 로컬 설정이 완성된다.

소유자 등록을 마치면 아인은 `Ein-<Slack 앱 ID>`를 `herdr` 워크스페이스 이름으로 설정 파일에 저장합니다. `herdr`가 설치되어 있으면 전용 서버 `ein`에 해당 워크스페이스를 미리 만들어 두며, 나중에 `herdr`를 설치하더라도 서버를 띄우고 첫 작업을 보낼 때 같은 이름으로 자동 생성됩니다.

### 중단한 설정 이어가기

- 중간에 멈췄다면 같은 `EIN_CONFIG` 경로로 `ein setup`을 다시 실행하세요. 앱 선택, 토큰 입력, DM 수신까지 마친 지점부터 이어서 진행됩니다. DM을 보내기 전에 중단했다면 새로 발급된 코드를 사용해야 합니다.
- 다음 단계가 궁금할 때는 `ein setup --status`로 현재 진행 상태를 확인합니다.
- 앱 선택 후 설정 파일이 완전히 만들어지기 전까지는 `ein setup --tokens`로 입력한 토큰을 바꿀 수 있습니다. 설정 파일이 이미 만들어졌다면 `ein check`로 이상 여부를 검사하고, 토큰을 교체할 때는 사용 중인 환경변수나 설정의 `appTokenFile`·`botTokenFile`이 가리키는 파일 내용을 직접 수정하세요.
- 확인 답장을 보내는 도중 연결이 끊겼더라도 `ein setup`을 다시 실행하면 됩니다. Ein이 해당 DM에서 이전 답장 전송 기록을 확인한 뒤 설정 저장을 마무리합니다.

설치기가 등록한 스킬로 Claude Code에서 `/ein-setup`, Codex에서 `$ein-setup`을 입력하면 저장소 없이 같은 과정을 대화로 진행할 수 있습니다. 설치 상태 점검은 `/ein-install`(Codex는 `$ein-install`)이 `ein doctor` 결과를 읽어 안내합니다. 토큰 입력만 로컬 터미널에서 직접 진행하면 됩니다. 이렇게 마친 설정은 DM 수신용이므로, `ein listen`으로 동작을 확인한 뒤 채널 멘션도 받으려면 `watchChannels`에 채널 ID를 추가하세요. [온보딩 스킬](../.agents/skills/ein-setup/SKILL.md)

## 열어 둔 에이전트와 Slack 대화하기

처음 연결할 때는 터미널에서 `ein setup --slack`으로 Slack 앱과 소유자 DM을 설정한다. 이미 Slack 설정이 있으면 그대로 사용한다. 같은 앱에는 `listen`, `orchestrate`, `slack connect` 중 한 수신기만 실행한다. `slack connect`는 소유자가 보낸 DM과 감시 채널의 멘션·후속 메시지를 연결된 에이전트에 순서대로 전달한다.

- **herdr의 Codex 또는 Claude Code**. 에이전트와 같은 작업 폴더, 같은 herdr 서버에서 `herdr agent list`로 pane ID를 확인한다. 다른 터미널에서 예를 들어 `ein slack connect --pane w1:p2`를 실행해 둔다. 이름 있는 서버를 쓴다면 두 명령에 같은 `HERDR_SESSION`을 지정한다. 에이전트가 작업 중이면 입력을 받을 수 있을 때까지 기다린다. herdr에서 에이전트의 네이티브 세션 ID를 확인할 수 있어야 한다.
- **셸 명령을 실행할 수 있는 다른 에이전트**. 같은 작업 폴더의 별도 터미널에서 `ein slack connect --session my-agent`를 실행한다. 열어 둔 에이전트에 “`ein slack next --session my-agent`로 기다리고, 메시지를 받으면 안내된 명령으로 답한 뒤 다시 기다려 줘”라고 지시한다. `my-agent`는 해당 세션에서만 쓸 이름이다. 에이전트가 직접 두 명령을 실행하고 같은 `CODEX_THREAD_ID`를 제공하는 환경에서는 이름을 생략할 수 있다.

위임 안내(`slack next`·`slack read`)는 `ein slack delegate RECEIPT --stdin`에 보내는 JSON의 `mode`를 보여 준다. 조사만 하고 파일을 바꾸지 않는 작업은 `{"goal":"...","mode":"read","criteria":["..."]}`처럼 `"mode":"read"`를 지정하고, 생략하면 기본값인 쓰기 모드로 저장된다.

에이전트는 수신한 요청의 접수 번호와 `ein slack reply`를 사용한다. 답변은 최초 DM 또는 스레드로만 돌아간다. 같은 접수 번호로 같은 답변을 다시 제출해도 한 번만 전송한다. 수신기를 재시작할 때는 같은 작업 폴더, `EIN_CONFIG`, 에이전트 세션을 사용한다. 이미 대기 중인 `slack next`는 수신기가 재시작되는 동안 종료하지 않고 같은 세션의 수신기가 다시 연결되길 기다리며, 그 사이 들어온 요청도 한 번만 전달한다. 수신기가 한 번도 실행되지 않은 상태에서 시작한 `slack next`는 바로 실패한다. 연결이 끊겨 `slack next`나 다른 명령이 실패하면 수신기가 다시 연결된 뒤 같은 명령을 다시 실행한다. 입력 전달 여부가 불확실하면 같은 세션에서 `slack next`에 원래의 `--pane` 또는 `--session`을 붙여 미응답 요청을 다시 확인한다.

### 이모지로 질문에 답하기

연결된 에이전트는 `slack next` 또는 `slack read`로 받은 요청의 receipt를 사용해 원래 DM이나 스레드에 선택지 질문을 보낼 수 있습니다.

```sh
echo '{"question":"어느 환경에서 확인할까요?","mode":"single","options":["개발","스테이징","운영"]}' | ein slack ask RECEIPT --stdin
```

- `single`은 2~9개 선택지 중 하나를 번호 이모지로 고르면 바로 응답합니다.
- `multi`는 2~9개 선택지에서 원하는 번호를 고르고 ✅를 누르면 확정합니다. 확정하기 전에는 번호를 다시 눌러 선택을 해제할 수 있습니다.
- `yesno`는 ⭕ 또는 ❌를 누르면 확정합니다. 기본 라벨은 예와 아니오이며 `"options":["진행","보류"]`처럼 두 라벨을 지정할 수 있습니다.

Ein은 질문 게시를 확인한 다음 이모지를 차례로 붙입니다. 질문의 요청자는 이모지 대신 같은 대화에 텍스트로 답할 수도 있습니다. 최상위 DM 질문은 질문 메시지의 스레드에 답해도 됩니다. 연결된 에이전트는 응답을 새 receipt로 받아 이어서 처리합니다. `ein orchestrate`의 담당 에이전트도 같은 형식의 선택지를 질문에 포함할 수 있으며, 요청자가 답하면 대기 중인 작업이 재개됩니다.

선택지·검수 승인·이관 승인 질문의 게시 결과가 불분명해 후속 발송이 보류되면 연결한 폴더에서 `ein slack recheck`를 실행하세요. 이 명령은 원래 DM이나 스레드의 Slack 기록에서 게시 여부만 확인하며, 질문을 다시 보내지 않습니다. 이관은 질문의 게시가 확인된 뒤에만 승인할 수 있습니다. 작업을 취소하면 게시가 확인되지 않은 이관 질문은 더 이상 후속 발송을 막지 않습니다. 연결 중이면 밀린 응답을 바로 처리하며, 연결이 종료된 상태라면 다음 연결에서 처리합니다. 같은 폴더에 보류된 세션이 여러 개라면 연결에 사용한 이름을 `EIN_AGENT_SESSION`으로 지정하세요. 오케스트레이션 질문은 `ein jobs recheck 작업번호`로 확인합니다.

### 답변의 결정을 프로젝트 기억에 저장하기

`ein slack connect` 또는 `ein orchestrate`를 실행한 상태에서 소유자가 아인 답변에 🔖(`:bookmark:`) 반응을 달면, 아인이 그 답변의 스레드에 결정 후보 한 문장을 올린다. `config.json`의 `projects`에 등록된 프로젝트가 하나 이상 있어야 저장할 수 있으며, 프로젝트가 하나뿐이거나 대화·채널에 연결된 프로젝트가 있으면 함께 표시한다. 대상이 모호하면 같은 스레드에서 먼저 프로젝트를 고른다.

예를 들어 북마크 번호가 `3`이면 **미리보기가 올라온 스레드에** `북마크 3 선택 api`를 보내 대상을 지정한다(최상위 1:1 DM 답변에 🔖을 단 경우에도 DM 최상위가 아니라 그 답변의 스레드에서 명령을 보낸다). 표시된 문장과 대상이 맞으면 `북마크 3 확인 api`를 보내고, 저장을 취소하려면 `북마크 3 취소`를 보낸다. 저장한 문장은 같은 프로젝트 폴더의 터미널에서 `ein memory search --query "결정에 나온 단어"`로 찾을 수 있다.

저장 결과가 불확실하다는 안내를 받으면 같은 확인 명령으로 재시도하거나 취소 명령으로 재시도를 끝낼 수 있다. 이때는 첫 요청이 이미 반영됐을 수 있으므로 프로젝트 터미널에서 기억을 검색해 확인한다.

### Slack과 CLI에서 작업 위임하기

현재 에이전트에 `ein orchestration enable codex`를 실행하도록 요청한다. 실행기는 `codex`, `claude`, `omo` 중 선택할 수 있다. 그 폴더에서 `ein task "실패한 테스트의 원인을 찾아 줘"`를 호출하면 선택한 CLI가 새 자식 세션에서 작업하고 마지막 답변을 표준 출력으로 돌려준다. 부모 에이전트는 이 답변을 받아 CLI에서 계속 대화하거나 Slack 요청의 답장에 사용한다.

자식 세션은 부모의 대화를 보지 못하므로 작업 지시만 읽고도 일할 수 있게 쓴다. 목표, 산출물, 범위(건드리지 말 대상과 소유자에게 남길 결정 포함), 확인 방법, 멈출 조건과 필요한 맥락을 담는다. 형식은 안내일 뿐이고, 자유롭게 쓴 지시도 그대로 실행한다.

```sh
ein task <<'EOF'
목표: test/parser.test.ts의 실패 원인을 찾는다.
산출물: 원인이 된 코드 위치(파일:줄)와 근거를 담은 보고.
범위: src/parser/ 읽기와 테스트 실행. 파일은 수정하지 않는다.
소유자가 정할 일: 이전 입력 형식 지원을 유지할지는 정하지 말고 선택지만 보고한다.
확인 방법: bun test test/parser.test.ts 실패 출력과 원인 설명이 일치한다.
멈출 조건: 원인을 하나로 특정하거나, 특정할 수 없는 이유를 확인했을 때.
EOF
```

Claude에서 “이번 분석은 Codex의 Astra 모델로, 추론 강도는 ultra로 해 줘”라고 요청하면 부모는 아래처럼 실행한다. 부모는 선택한 실행기·모델·추론 강도와 작업 결과를 사용자에게 알려 준다.

```sh
ein task --runner codex --model gpt-6.2-astra --effort ultra "실패한 테스트의 원인을 찾아 줘"
```

세 옵션은 이번 호출에만 적용한다. 생략하면 폴더의 실행기, 해당 실행기의 Ein 모델 설정, 실행기 자체의 추론 강도를 사용한다. `--effort`는 Codex에서 지원하며, 실제 모델과 강도의 조합은 설치된 CLI와 계정에서 사용할 수 있어야 한다. 옵션을 지정하면 요청한 설정이 표준 오류에 표시되고, 실행 실패는 종료 코드로 확인할 수 있다. 여러 줄의 작업은 표준 입력으로 보내고, 옵션과 같은 작업 문구는 `ein task -- '--model'`처럼 `--` 뒤에 적는다.

부모의 편집 내용을 보존하면서 수정을 맡기려면 `ein task --worktree "실패한 테스트를 수정해 줘"`를 실행한다. 작업 지시는 표준 입력으로도 전달할 수 있다. 호출할 때의 Git `HEAD`에서 작업마다 새 브랜치와 worktree를 만들며, 부모 폴더의 미커밋 변경은 복사하지 않는다. 저장소의 하위 폴더에서 호출하면 새 worktree의 같은 하위 폴더에서 시작한다. 해당 폴더는 기준 커밋에 있어야 한다.

워커가 성공하거나 실패하거나 실행 중 취소되면 기준 커밋, 브랜치, worktree 경로, 변경 파일 목록과 diff 명령을 표준 오류에 표시한다. `Diff`는 기준 커밋과 현재 추적 파일을 비교하고, `Staged diff`는 스테이징된 내용을, `Untracked diff`는 새로 만든 미추적 파일의 내용을 보여 준다. 작업을 검토할 수 있도록 브랜치와 worktree는 그대로 둔다. 보관할 변경을 커밋한 뒤 부모 저장소에서 `git worktree remove "출력된 경로"`로 작업 폴더를 정리할 수 있다.

위임 설정은 실제 작업 폴더별로 `EIN_HOME`에 저장한다. `ein orchestration status`로 확인하고 `ein orchestration disable`로 끈다. 실행기를 설치하고 로그인하면 Slack 설정과 프로젝트 등록 없이도 CLI에서 사용할 수 있다.

`ein task`는 Codex·OMO에서 진행 이벤트가 15분간 끊기면 경과 시간과 마지막 이벤트를 표준 오류로 한 번 알린다. 새 이벤트가 오면 다음 무응답 구간을 다시 잰다. Claude는 중간 이벤트를 제공하지 않아 15분 뒤 경과 시간만 알린다. 경고 후에도 작업은 계속된다. 기본 최대 실행 시간은 60분이며, 기한을 넘기면 워커 프로세스 그룹을 종료하고 실패를 반환한다. 두 값은 밀리초 단위의 환경변수 `EIN_TASK_SILENCE_MS`와 `EIN_TASK_TIMEOUT_MS`로 조정한다. 예를 들어 최대 두 시간을 허용하려면 `EIN_TASK_TIMEOUT_MS=7200000 ein task "전체 테스트를 실행해 줘"`를 사용한다.

### Task Verification

`ein slack connect`에서 `ein slack delegate`로 위임한 작업과 `ein orchestrate`에서 프로젝트에 배정한 작업에 적용한다. **Task Runner**가 목표와 완료 조건에 따라 파일을 검사하고, 정성 기준이 있으면 읽기 전용 세션에서 검수한다. 보완할 수 있는 실패는 최대 두 번 재작업하며 통과한 답변은 원래 DM이나 스레드에 게시한다. 위임 전후 비교, 명세 전체 필드, 모드별 예시, 검수·이관 규칙과 제약 사항은 [Task Verification 상세 가이드](task-verification/README.md)에서 확인한다.

#### 활성화와 설정

- **새로 연결할 때:** `ein setup` 또는 `ein setup --slack` 진행 중 활성화 여부를 선택한다. 비대화형으로 확정할 때는 `ein setup --confirm <사용자 ID> --task-verification on|off`를 사용한다.
- **기존 설치에서 켤 때:** `EIN_CONFIG` 파일(기본 `~/.config/ein/config.json`)에 아래 설정을 추가한 뒤, 사용 중인 `ein orchestrate` 또는 `ein slack connect`를 다시 시작한다. `slack connect`는 같은 폴더와 세션 이름을 사용한다.

```json
{
  "taskVerification": {
    "enabled": true
  }
}
```

`enabled`의 기본값은 `false`다.

#### 검수 실행기와 모델 선택

- **기본 동작(메인 세션 상속):** `verifierRunner`와 `verifierModel`을 생략하면 업무를 위임한 메인 세션과 같은 실행기·모델로 별도의 읽기 전용 Verifier Session을 연다. 아인이 현재 모델 ID를 알면 `ein slack delegate` 호출에 `--main-session claude 'opus[1m]'`처럼 전달하고, 모델 ID를 알 수 없으면 `models.claude`·`models.codex`·`models.omo` 설정과 해당 실행기의 기본값을 차례로 사용한다.
- `ein orchestrate`는 위임한 세션의 실행기와 그 세션이 알려 준 모델 ID를 사용한다. 모델 ID를 생략하면 위임 당시 해당 실행기의 모델 설정을 따른다.
- **`slack connect`의 메인 실행기 식별 순서:** 연결된 `herdr pane` → 위임 명령을 실행한 에이전트 환경 → `config.runner` → `codex` 순으로 식별하며, 위임 시점의 메인 설정을 저장해 재작업에도 그대로 유지한다.
- **고정 설정:** 특정 검수기를 고정하려면 `taskVerification`에 예를 들어 `"verifierRunner": "claude", "verifierModel": "sonnet"`을 지정한다. `verifierModel`만 단독 지정하면 기존 설정과의 호환을 위해 `codex` 모델 ID로 해석한다. 읽기 전용 검수기는 `codex`, `claude`, `omo`를 지원하며, **Antigravity가 메인 세션이면 `verifierRunner`를 직접 지정해야 한다.**

#### 주요 명령

| 명령 | 용도 |
| --- | --- |
| `ein slack delegate RECEIPT --stdin [--main-session RUNNER MODEL]` | 목표(`goal`)와 완료 조건(`checks`·`criteria`) JSON을 제출하고 작업 ID를 받은 뒤 즉시 다음 요청을 기다린다. 같은 접수 번호와 명세로 다시 호출하면 같은 작업 ID를 돌려준다. |
| `ein jobs show 번호` | `ein orchestrate`로 위임한 작업의 검수와 Slack 발송 상태를 조회한다. |
| `ein slack task cancel ID` | 대기·실행·일시정지된 작업을 취소하고 쓰기용 worktree를 보존한다. |
| `ein slack task pause ID` / `ein slack task resume ID` | 작업을 일시정지하거나 재개 대기열에 넣는다. 일시정지 중에는 다음 작업을 처리한다. |
| `ein slack task status ID` | 시도별 자동 검사·검수 모델의 판정 근거와 Slack 발송 상태(`delivery`)를 조회한다. |

아래는 프로젝트 기억을 조회해 정성 검수까지 요청하는 위임 명세 예시다. `project`를 생략하면 연결한 폴더를 사용한다.

```json
{
  "project": "ein",
  "goal": "지난번에 결정한 배포 방식을 알려줘",
  "memoryQuery": "배포 방식",
  "criteria": ["답변이 밝힌 배포 방식과 결정 근거가 조회한 기억 노트의 결정 내용과 일치한다"]
}
```

#### 동작 요약

- **실행기와 작업 폴더:** 작업 실행기는 대상 폴더의 위임 설정(`ein orchestration`), config의 `runner`, `codex` 순으로 선택한다. 워커는 전용 작업 폴더에서 실행하고 검수 세션은 읽기 전용으로 연다. Task Runner는 임시 검수 폴더에서 프로젝트 소유자가 허용한 명령을 실행하며 새 명령은 원래 Slack 대화에서 승인을 받는다.
- **2단계 검수:** 파일·명령 검사(`checks`)만 있으면 검수 모델 호출 없이 Task Runner가 직접 확인한 사실로 회신한다. 설명이나 정성 판단(`criteria`)이 있으면 자동 검사를 통과한 뒤 읽기 전용 Verifier Session이 근거와 답변을 검수한다.
- **재작업과 이관:** 보완할 수 있으면 실패한 기준을 담아 최대 두 번(총 3회 시도) 재작업을 맡기고, 같은 실패가 반복되거나 상위 판단이 필요하면 `slack connect`는 새 접수 번호로 에이전트 수신함에 돌려보내고, `orchestrate`는 같은 작업에서 메인 세션에 판단을 요청한다. 검수기 실행 오류는 워커를 다시 실행하지 않고 검수만 한 번 더 시도한다.
- 소유자는 원래 DM이나 스레드에서 `작업 취소`, `작업 일시정지`, `작업 재개`에 작업 ID를 붙여 제어할 수 있다. 정체 15분에 경고하고 1시간에 이관 여부를 묻는다. 예산 도달 시에도 실행을 멈추고 승인을 기다린다. [명령 예시와 예산 설정](task-verification/README.md#작업-제어와-이관-승인)
- **발송과 재시작 복구:** 승인된 답변은 원래 DM 또는 스레드의 발송 대기열로 들어가며, `ein slack task status ID`에서 `phase: approved`와 `delivery: sent`로 완료 여부를 확인한다. 수신기가 중단됐다면 같은 폴더와 세션으로 `ein slack connect`를 재시작한다. 실행 중이던 작업은 에이전트가 직접 확인하도록 돌려보내고, 대기 중이던 작업은 설정이 켜져 있으면 이어서 처리한다.

## 수동 설정과 기존 설치 업그레이드

아인은 Bun 환경에서 Slack 공식 `@slack/socket-mode` 클라이언트로 이벤트를 받습니다. 봇 신원 확인, 연결이 끊겼던 구간의 기록 조회, 답글 게시는 봇 토큰으로 Slack Web API를 호출해 처리합니다. `listen`과 `orchestrate` 모두 같은 수신기를 씁니다. [Slack Node SDK](https://docs.slack.dev/tools/node-slack-sdk/)

### 기존 설치 업그레이드

기존 설치본에서 업그레이드할 때는 먼저 수신기를 종료하고 `EIN_CONFIG`에 기존 설정 파일 경로를 지정하세요. 설정 파일에서 `stateFile`을 생략해 썼다면 기존 SQLite 파일의 절대 경로를 명시해 주어야 합니다. 기존 스레드 대화를 끊김 없이 이어가려면 SQLite DB, 바로 옆의 `<stateFile>.orchestration/` 디렉터리, 그리고 등록해 둔 프로젝트 ID와 작업 경로를 그대로 유지하세요. 셸이나 서비스에 토큰을 등록해 두었다면 환경변수 이름을 `EIN_APP_TOKEN`, `EIN_BOT_TOKEN`으로 맞춰 줍니다.

### 수동 설정 절차

1. 새 앱을 만들 때는 [Ein 앱 매니페스트](../examples/slack-manifest.json)를 그대로 사용합니다. 기존 Slack 앱을 계속 쓰려면 현재 매니페스트에 있는 구독과 권한만 추가하세요. 기존 앱을 쓰면 봇 ID와 예전 DM 대화가 그대로 이어지고, 새 앱을 만들면 새 봇 ID와 새 DM이 생깁니다.
2. Socket Mode를 켜고 **Basic Information → App-Level Tokens**에서 `connections:write` 권한의 앱 토큰(`xapp-`)을 발급합니다. 봇 이벤트로는 `app_mention`, `message.im`, `message.channels`, `message.groups`, `reaction_added`를 구독합니다. [Slack Socket Mode](https://docs.slack.dev/apis/events-api/using-socket-mode/)
3. 봇에 `app_mentions:read`, `im:history`, `channels:history`, `groups:history`, `reactions:read`, `reactions:write`, `files:read` 권한을 줍니다. `files:read`는 소유자가 보낸 Slack 음성 클립과 오디오 첨부 파일을 내려받을 때 필요하고, `chat:write`는 오케스트레이터가 원래 대화에 답변을 올리고 진행 상태 메시지를 갱신할 때도 사용합니다. 권한을 바꾼 뒤에는 워크스페이스에 앱을 설치하거나 재설치하고, 감시할 공개·비공개 채널에 봇을 초대하세요. [Slack App Home](https://docs.slack.dev/surfaces/app-home/#using-the-messages-tab)
4. [예제 설정](../examples/config.json)을 `~/.config/ein/config.json`에 복사한 뒤 예시 ID를 실제 값으로 바꿉니다.
   - `team`: 워크스페이스 ID
   - `appId`: 앱 설정의 App ID
   - `botUser`: 봇 사용자 ID
   - `ownerUser`: 소유자 사용자 ID
   - `ownerDm`(선택): 지정해 두면 처음 보는 소유자 DM도 연결 공백 복구 대상에 포함됩니다.
   - `watchChannels`: 멘션을 받을 채널 ID 목록
5. 앱 토큰과 같은 앱의 봇 토큰(`xoxb-`)을 각각 별도 파일에 저장하고 권한을 `600`으로 설정합니다. 파일 대신 환경변수 `EIN_APP_TOKEN`, `EIN_BOT_TOKEN`을 써도 됩니다. 설정 안의 상대 경로는 설정 파일이 있는 위치를 기준으로 해석합니다. 아인은 시작 시 봇 토큰의 팀·사용자 ID와 Socket Mode의 앱 ID가 서로 맞는지 확인합니다.

### 사용자 차단과 응답 빈도 설정

- `blockedUsers`: 차단할 Slack 사용자 ID 목록입니다. 여기에 넣은 사용자의 DM, 멘션, 스레드 답글, 이모지 반응은 모두 무시합니다.
- `otherUserReplyRate`: 채널별로 0~1 사이 숫자를 지정해 소유자 외 사용자의 이벤트에 `REPLY=yes` 또는 `REPLY=no` 힌트를 붙입니다. 수신기만 쓸 때는 외부 리드가 이 값을 참고해 답장 여부를 정하고, 오케스트레이션 모드에서는 소유자 외 사용자가 응답 대상으로 뽑히면 정해진 안내문을 받습니다. 실제로 에이전트에 작업을 맡길 수 있는 사용자는 `ownerUser`뿐입니다.
- `slackVoice`: `enabled: true`로 켜면 감시 대상 DM·스레드에서 소유자(`ownerUser`)가 올린 Slack 음성 클립과 오디오 첨부 파일을 봇 토큰으로 내려받아 로컬 Whisper(`whisper-cli`)로 전사한 뒤 일반 텍스트 요청과 동일하게 전달합니다. `maxBytes`(기본 25 MB), `maxSeconds`(기본 120초), `timeoutMs`, `modelPath`, `binary`, `language`, `voiceConfig`로 상한과 로컬 Whisper 설정을 조정할 수 있으며, 전사 실패 시 원 스레드에 실패 사유를 한 줄로 안내합니다(소유자 외 사용자의 오디오 파일은 무시합니다).

### 일반 Slack 봇과 Slack Agent

기본 매니페스트는 일반 봇 사용자를 가진 Slack 앱을 만듭니다. DM과 멘션을 받아 아인의 로컬 에이전트에 작업을 맡기고 스레드에 답하는 용도라면 이 설정으로 충분합니다.

Slack Agent 기능을 켜면 앱에 Agent 전용 대화 화면과 세션 UI를 붙일 수 있습니다. 두 방식 모두 같은 Socket Mode 연결을 쓰고, Agent 화면에서 보낸 DM 역시 `message.im` 이벤트로 들어옵니다. 새 Agent 앱을 만들 때는 매니페스트의 `features.agent_view`에 `agent_description`을 적고, 봇 권한에 `assistant:write`를 추가하세요(일부 Agent 기능은 유료 Slack 플랜이 필요합니다). [Socket Mode를 쓰는 공식 Agent 예제](https://github.com/slack-samples/bolt-js-starter-agent/blob/main/claude-agent-sdk/manifest.json) · [Slack Agent 설정과 이벤트](https://docs.slack.dev/ai/developing-agents/)

현재 아인이 처리하는 범위는 일반 메시지, 멘션, 반응, 스레드 답글입니다. Agent 화면에서 사용자가 현재 보고 있는 채널을 읽으려면 `app_context_changed` 이벤트를 구독하고 처리하는 코드를 추가해야 하며, 진행 상태 표시나 중지 버튼 역시 `agents.sessions.setStatus` 호출과 `agent_session_stopped` 이벤트를 실제 작업 취소에 연결하는 구현이 필요합니다. [Slack Agent 세션](https://docs.slack.dev/ai/agent-sessions/)

## 수신기 실행

```sh
ein listen
```

아인은 처음 연결된 시점부터 이벤트를 받습니다. 감시 채널의 오래된 스레드라도 새 멘션이 달리면 리드에게 전달합니다. 봇이 원글이나 답글을 쓴 스레드는 자동으로 기록해 두었다가, 이후 멘션이 없는 일반 답글이 달려도 함께 전달합니다. 수신 기록은 기본적으로 `~/.local/state/ein/inbound.sqlite`에 저장됩니다.

리드와 연결할 이벤트 출력은 stdout으로 나가고, 운영 로그와 오류 진단은 stderr로 출력됩니다. 같은 Slack 앱에 Socket Mode 연결을 여러 개 띄우면 Slack이 이벤트를 연결마다 나누어 보내므로 하나만 유지하세요. 사내 Gateway CA 인증서가 필요한 Mac에서는 신뢰할 PEM 파일 경로를 `NODE_EXTRA_CA_CERTS` 환경변수에 지정합니다. 실행 스크립트는 Bun의 `--use-system-ca` 옵션을 사용합니다.

### 작업 수명주기 hook

`config.json`의 `hooks`에 필요한 항목만 넣은 뒤 수신기를 다시 시작하세요.

```json
{
  "hooks": {
    "onTaskDone": ["/usr/bin/osascript", "-e", "display notification \"Ein 작업 완료\""],
    "onTaskReport": ["/절대/경로/기록-도구", "--", "{taskId}", "{project}", "{status}", "{text}"],
    "onSessionLost": ["/절대/경로/알림-도구", "--", "{taskId}", "{text}"],
    "onTaskHeld": ["/절대/경로/알림-도구", "--", "{taskId}", "{text}"]
  }
}
```

- `onTaskDone`: 최종 답변이 발송 큐에 기록될 때 (`done`).
- `onTaskReport`: 실행 또는 검수 단계에 진입할 때 (`running`, `verifying`). Slack 상태 메시지의 경과 시간 갱신이나 재전송은 포함하지 않습니다.
- `onSessionLost`: 오케스트레이션 턴의 세션이 사라졌음을 확인할 때 (`lost`). 이때 작업도 보류되므로 `onTaskHeld`를 함께 설정했다면 두 hook 모두 실행합니다.
- `onTaskHeld`: 오케스트레이션이 작업을 보류하거나 추가 답변을 기다릴 때, 또는 연결된 세션에서 Slack 질문을 등록할 때 (`held`).

`{taskId}`는 작업 번호(연결된 세션에서는 요청 영수증), `{project}`는 배정된 프로젝트 ID(없으면 빈 문자열), `{status}`는 위 상태, `{text}`는 회신·질문·보류 사유·중간 결과(없으면 빈 문자열)입니다. 첫 요소는 고정된 실행 파일이며, 치환은 이후 인수에만 적용합니다. 셸을 거치지 않고 인수 경계를 그대로 보존합니다. 텍스트는 데이터이므로 이를 명령으로 해석하는 스크립트나 옵션에는 연결하지 마세요.

hook은 상태 기록 후 백그라운드에서 실행됩니다. 표준 입출력은 연결하지 않으며, 실행 프로세스는 2초가 지나면 종료합니다. 실패해도 작업 처리와 Slack 발송을 계속하고 재시도하지 않습니다. 상태 DB에 전이별 실행 예약을 기록하므로 같은 전이를 재시작이나 복구 때 반복하지 않습니다. 예약 직후 수신기가 종료되면 해당 hook은 실행되지 않을 수 있습니다.

## 리드 입력 계약

```text
INBOUND <source> <channel> <threadTs> <ts> <user> "<JSON-escaped text>" [REPLY=yes|REPLY=no]
```

| source | 전달 조건 |
| --- | --- |
| `dm`, `dm-thread` | 봇이 받은 1:1 DM의 원글 또는 답글 |
| `mention`, `thread-mention` | 감시 채널의 원글 또는 답글에서 봇을 멘션한 경우 |
| `own-thread` | 봇이 원글이나 답글을 쓴 스레드에 달린 일반 답글 |
| `reaction` | 봇 게시물에 추가된 이모지 (`ts`는 반응 시각, 본문은 `:emoji:` 형태) |

`threadTs`는 스레드 원글의 Slack 타임스탬프입니다. 아인이 실행되기 전에 이미 올라와 있던 봇 답글은 원글 타임스탬프를 모를 수 있어 반응 대상 메시지의 타임스탬프를 대신 넣습니다. 멘션과 참여 스레드 조건이 겹치면 멘션(`mention` 또는 `thread-mention`)으로 우선 분류합니다. 일반 메시지의 중복 판별 키는 채널과 `ts`이며, 이모지 반응은 대상 메시지·사용자·이모지 이름·이벤트 시각을 조합해 구분합니다. 본문 안의 줄바꿈과 따옴표는 JSON 형식으로 이스케이프하고, Slack 토큰이나 Bearer 자격증명 패턴은 마스킹해서 내보냅니다.

## 저장과 복구 범위

- **접수 확인(ACK) 시점**: 아인은 처리할 이벤트의 중복 키와 대기 항목(`listen`의 출력 대기열 또는 `orchestrate`의 작업 큐)을 SQLite 트랜잭션으로 함께 커밋한 뒤에만 SDK의 `ack()`를 호출합니다. 커밋이 실패하면 ACK를 보내지 않습니다. 반대로 커밋 직후 ACK 응답이 유실되어 Slack이 같은 이벤트를 다시 보내더라도, 이미 기록된 중복 키로 걸러냅니다.
- **`listen` 출력 후 정리**: `listen`은 stdout에 한 줄을 출력한 뒤 저장해 둔 본문을 비우고 중복 키만 남깁니다. stdout에 쓴 직후 완료 기록 전에 프로세스가 강제 종료되면 마지막 줄이 한 번 더 출력될 수 있으므로, 외부 작업을 한 번만 실행해야 한다면 리드 쪽에서도 같은 식별자로 중복 처리 여부를 확인하는 것이 안전합니다.
- **연결 공백 복구**: 소켓이 끊기거나 Mac이 잠자기에서 깨어나면 감시 채널, 알려진 DM, 알려진 스레드를 마지막 저장 위치부터 페이지 단위로 다시 읽습니다. 삭제된 스레드는 건너뜁니다. 봇이 채널에서 빠졌거나 채널이 삭제됐거나 읽기 권한이 없어 읽을 수 없는 채널은 복구에서 건너뛰고 수신기 프로세스마다 한 번 stderr에 알리며, 나머지 대상을 모두 읽으면 커서를 넘깁니다. 이렇게 건너뛴 채널의 공백 기간 메시지는 복구되지 않습니다. Slack 서버 오류, 속도 제한, 네트워크 장애처럼 일시적인 오류나 조회 중단이 생기면 커서를 넘기지 않고 다음 주기에 재시도합니다. Slack의 `Retry-After` 헤더를 따르며, 연결·복구 오류가 2분 이상 계속될 때 stderr에 한 번 알립니다. 추적 중인 스레드가 많아질수록 복구 시간도 길어집니다. [conversations.history](https://docs.slack.dev/reference/methods/conversations.history/) · [conversations.replies](https://docs.slack.dev/reference/methods/conversations.replies/)
- **복구 한계**: 연결이 살아 있는 동안에는 스레드가 언제 생성되었든 구독 이벤트를 바로 받습니다. 하지만 오프라인 중에 처음 시작된 미등록 DM, 이전에 관찰한 적 없는 오래된 스레드의 새 답글·멘션, 이모지 추가 내역은 사후 메시지 기록 조회만으로는 전부 복원할 수 없습니다. Slack Events API 자체도 최선형(best effort) 전달을 기본으로 합니다. [Slack Events API](https://docs.slack.dev/apis/events-api/)

## 작업 세션과 Slack 답변 연결

1. Slack 온보딩을 마친 뒤 프로젝트 폴더에서 `ein project connect`를 실행해 폴더 경로와 프로젝트 ID를 확인하고 전체 프로젝트에서 쓸 실행기(`omo`, `claude`, `codex`)를 선택합니다. 전용 채널이 있으면 채널 ID를 입력하고 Ein을 채널에 초대하세요. DM만 쓰려면 채널 입력을 비우면 됩니다. 실행기와 `herdr` 모두 아인을 실행하는 셸의 `PATH`에서 찾을 수 있어야 합니다.
   새 세션에서 쓸 모델은 같은 파일의 `models.claude`, `models.codex`, `models.omo`에 지정합니다. 비워 두면 각각 `claude-opus-5-5`, `gpt-6.2-astra`, OMO 자체 기본값을 씁니다. 설정을 바꾼 뒤 `ein orchestrate`를 재시작하면 다음 새 세션부터 적용되며, 이미 열려 있던 기존 Slack 세션을 재개할 때는 해당 실행기가 저장해 둔 모델 설정을 따릅니다.
2. 연결 명령은 작업 디렉터리를 `projects`에 저장하고 선택한 채널을 `watchChannels`와 프로젝트의 `channels`에 함께 추가합니다. 수동으로 편집할 때도 두 목록을 함께 확인해 주세요. 예제 설정의 `projects.ein.path` 값 `..`는 `examples/` 폴더 기준으로 저장소 루트를 가리키므로, 설정을 복사했다면 실제 저장소 절대 경로로 고쳐 주세요. `channels`에 프로젝트 전용 채널 ID를 넣고, 그 채널에서 멘션도 받으려면 `watchChannels`에도 함께 추가합니다.
   Sniffer가 설치되어 있으면 `ein project connect`는 저장 전에, `ein check`는 오프라인으로 Slack과 Sniffer의 프로젝트 등록을 함께 검사합니다. 상대 경로나 심볼릭 링크를 써도 같은 실제 폴더를 서로 다른 프로젝트 ID로 등록하면 실패하며 설정은 바뀌지 않습니다. 이미 등록된 폴더는 같은 ID로 연결하고, 수동 설정이 충돌하면 ID를 맞춘 뒤 `ein check`를 다시 실행하세요.
3. 온보딩에서 띄운 `herdr` 서버가 이미 켜져 있다면 다음 단계로 넘어갑니다. 수동으로 설치했거나 Mac을 재시작해 서버가 꺼져 있다면 다른 터미널에서 아래 명령으로 서버를 먼저 시작하세요. 작업 탭은 서버의 환경변수를 물려받으므로 Slack 토큰은 서버가 아니라 다음 단계의 Ein 프로세스에 넘겨야 합니다.

```sh
env -u EIN_BOT_TOKEN -u EIN_APP_TOKEN herdr --session ein server
```

예전 설치본에서 만든 세션은 당시의 `hogu` 서버와 pane 이름을 사용합니다. 그 세션을 이어서 재개하려면 기존 `herdr` 서버도 함께 실행해 두세요.

4. Slack에 연결하고 작업을 처리할 터미널에서 아래 명령을 실행합니다. 같은 앱으로 `ein listen`을 동시에 켜 두면 Slack이 이벤트를 두 연결로 나누어 보내므로, 실제로 운영 모드를 바꿀 때는 한쪽만 실행하세요.

```sh
ein orchestrate
```

Slack 답장이 늦어지면 다른 터미널에서 같은 `EIN_CONFIG`로 `ein jobs`를 실행한다. 최근 오케스트레이션 작업 20건이 최신순으로 표시된다. `ein jobs show 42`처럼 목록의 번호를 지정하면 실행 단계와 Slack 전송 상태를 함께 볼 수 있다. 실행 보류 시에는 담당 세션을, 전송 보류 시에는 원래 DM이나 스레드와 봇 권한을 확인한다. 두 명령은 수신기 실행 중에도 읽기 전용으로 동작한다.

**Slack 게시 미확인(전송 보류)**은 게시 요청이 실제로 반영됐는지 알 수 없는 상태다. 같은 대화의 후속 발송이 대기하며, 보류된 전송은 자동으로 다시 보내지 않는다. 봇의 기록 조회 권한을 확인한 뒤 작업 답장이나 질문은 `ein jobs recheck 42`로 재확인한다. 이 명령은 봇 토큰으로 원래 DM이나 스레드에서 전송 식별자가 일치하는 게시물을 찾는다. 확인되면 원본 게시 시각을 기록하고 후속 발송을 재개한다. 찾지 못하면 계속 보류하며, 조회 제한 시간이 표시되면 그 뒤에 같은 명령을 실행한다. 재확인은 게시물을 다시 보내거나 에이전트를 재실행하지 않는다.

**Slack 답장 게시 거부**는 Slack이 `not_in_channel`, `is_archived`, `invalid_auth`, `missing_scope` 같은 영구 오류로 게시 요청 자체를 거절했다는 뜻이다. 답장이 Slack에 올라가지 않은 것이 확실하므로 같은 대화의 다음 답장은 이 답장을 기다리지 않고 전송된다. `ein jobs show 42`가 거부 사유를 보여 주면 봇 초대, 권한, 토큰 등 원인을 고친 뒤 `ein jobs resend-reply 42`로 같은 전송 식별자의 답장을 한 번 다시 보낸다. 다시 보낼 필요가 없으면 `ein jobs drop-reply 42`로 폐기한다. 게시 여부가 불확실한 답장은 이 명령의 대상이 아니며, 중복 게시를 막기 위해 계속 다음 답장을 보류한다.

작업 번호가 없는 전송(북마크 알림, 음성 알림, 열린 세션 답장 등)도 Slack이 게시를 거부하면 같은 방식으로 보류된다. `ein jobs deliveries`로 거부된 전송의 ID, 종류, 대화, 사유, 생성 시각을 조회한 뒤 원인을 고치고 `ein jobs resend-reply --delivery <전송 ID>`로 다시 보내거나 `ein jobs drop-reply --delivery <전송 ID>`로 폐기한다. 이 형식은 `--not-posted`를 받지 않으며, 게시 거부로 기록된 전송에만 적용된다. 게시 여부가 불확실한 전송과 거부 기록이 없는 보류 전송, 작업 질문은 대상이 아니다.

**작업 번호가 없는 게시 미확인 답장·알림**은 `ein jobs deliveries --unconfirmed`에서 찾고 `ein jobs recheck --delivery <전송 ID>`로 게시 기록을 조회한다. 확인되면 같은 대화의 후속 발송이 이어진다. 여전히 미확인이고 원래 대화를 직접 확인한 뒤 **다시 보낼 필요 없이 끝내도 될 때만** `ein jobs dismiss --delivery <전송 ID> --checked`로 종결한다. `--checked`는 운영자가 확인했다는 표시이며, 게시 여부를 판정하거나 Slack 메시지를 삭제하지 않는다. 대화를 확인하지 못했거나 상대가 꼭 받아야 할 답장·알림이라면 종결하지 않는다. 작업 답장과 선택지·승인 질문은 이 명령의 대상이 아니다.

거부 기록이 없는 **작업 답장**에는 예전 버전에서 Slack이 거부해 막혔던 답장도 포함된다. `ein jobs recheck 42`로 찾지 못했고 원래 Slack 대화에서 답장이 올라가지 않은 것을 직접 확인했다면 `ein jobs resend-reply 42 --not-posted`로 다시 보내거나 `ein jobs drop-reply 42 --not-posted`로 폐기한다. 이 옵션은 `전송 보류`에만 적용되며 `게시 확인 대기`·`게시 확인 중`인 답장은 처리하지 않는다.

**게시 미확인 작업 질문**은 `ein jobs recheck 42`로 확인한다. 게시가 확인되면 원래 대화에서 질문에 답하면 작업이 이어진다. 계속 미확인이고 원래 대화를 직접 확인한 뒤 질문과 작업을 모두 포기해도 될 때만 `ein jobs drop-question 42 3 --checked`로 함께 닫는다. `3`은 `ein jobs show 42`에 표시된 현재 시도 번호다. 폐기는 질문 재전송이나 승인이 아니며, 대기하던 후속 요청의 처리를 재개한다. 이미 게시된 질문, 계속 진행해야 할 작업, 확인할 수 없는 대화에는 쓰지 않는다. Slack이 게시를 거부한 질문은 아래의 `drop` 또는 `rerun`으로 처리한다.

**`DELIVERY-AMBIGUOUS`**는 Slack 게시가 아니라 에이전트 입력의 수락 여부를 확인하지 못했다는 뜻이다. 결과를 기다리는 동안에는 같은 시도를 다시 보내지 않는다. 결과 없이 보류되면 같은 세션의 다음 작업도 기다린다. `ein jobs show 42`에서 pane과 시도 번호를 확인한 뒤, 원래 작업이 이미 실행됐는지 확인하고 남은 입력을 **제출하지 말고 지운다**. 화면 기록과 미제출 입력을 구분할 수 없어 Ein은 Enter를 자동으로 누르지 않는다.

예를 들어 보류된 시도가 3이면 `ein jobs drop 42 3 --pane-cleared`로 폐기한다. `--pane-cleared`는 입력을 지우는 옵션이 아니라 운영자가 직접 확인했다는 표시다.

Codex와 Claude는 `ein jobs resend`를 실행해도 입력하지 않고 **원래 시도를 보류**한다. herdr의 `agent prompt`에는 입력 시점의 native 세션 ID를 조건으로 지정할 수 없고, 같은 pane ID에도 다른 세션이 들어올 수 있기 때문이다. OMO는 예약한 pane의 브리지가 같은 프로세스에서 입력 요청의 native 세션 ID를 확인한다. 원래 작업이 실행되지 않았음을 확인했고 OMO pane과 native 세션 ID가 기록되어 있을 때만 `ein jobs resend 42 3 --pane-cleared`로 새 시도를 요청한다.

**그 밖의 실행 보류**도 처리할 때까지 같은 대화의 다음 요청을 막는다. 보류 원인을 확인한 뒤 `--checked`로 폐기하거나 새 시도로 재실행하면, 뒤에 쌓인 요청은 들어온 순서대로 실행된다. `--checked`는 `DELIVERY-AMBIGUOUS`에 쓸 수 없고, `--pane-cleared`는 다른 보류에 쓸 수 없다. 시도 번호는 `ein jobs show 42`에 표시된 값을 그대로 쓴다. 처음 배정되기 전에 보류된 작업은 시도가 0이다.

- 폐기: `ein jobs drop 42 3 --checked`. 작업을 완료로 닫고 Slack에는 답하지 않는다.
- 재실행: `ein jobs rerun 42 3 --checked`. 같은 단계와 세션에서 시도 번호를 하나 올려 다시 실행한다. 원인을 고치지 않았다면 같은 사유로 다시 보류된다.

`ein jobs show`는 보류된 시도가 에이전트에 입력됐는지에 따라 어느 처리가 안전한지 알려 준다.

| 보류 사유 | 입력 여부 | 안전한 처리 |
| --- | --- | --- |
| `Missing executable on PATH: …`, herdr 서버·pane 확인, 세션 신원·준비 상태 확인, OMO 브리지 거부, 전경 에이전트 확인 실패 | 입력 전 | 실행 파일 설치, herdr 서버 시작, pane 복구 등 원인을 고친 뒤 `rerun`. 요청이 더 필요 없으면 `drop` |
| 프로젝트 등록 해제·경로 불일치 등 배정 단계의 보류(실행 단계가 `running/`으로 시작하지 않음) | 입력 전 | 설정을 고친 뒤 `rerun`, 또는 `drop` |
| 세션 유실(`onSessionLost`), 턴 한도, 결과 대기 시간 초과, 잘못된 결정(`Agent returned an invalid decision.`), 결과 파일 오류 | 입력됐을 수 있음 | pane과 결과 파일에서 원래 시도가 실행됐는지 확인한다. 이미 처리됐거나 부수 효과가 남았다면 `drop`, 실행되지 않았거나 다시 해도 되는 작업일 때만 `rerun` |
| `Slack 질문 게시 실패 (…)` | 입력됨 | 봇의 채널 접근과 게시 권한을 복구한 뒤 `rerun`하면 에이전트가 새 시도에서 다시 판단한다. 질문이 더 필요 없으면 `drop` |

재실행은 원래 시도의 결과를 이어받지 않는다. 입력됐을 수 있는 보류를 확인 없이 재실행하면 같은 요청이 두 번 실행될 수 있다.

진행 중인 작업을 보려면 다른 터미널에서 `herdr session attach ein`을 실행한다. `ein setup --status`에 표시된 워크스페이스를 고르면 메인 세션과 Slack 대화·프로젝트 세션이 각각 탭으로 열린다. 새 탭이 생겨도 보고 있던 탭의 포커스는 유지된다. Codex와 Claude Code 탭에는 대화형 CLI가, OMO 탭에는 응답과 도구 실행 상황이 표시된다.

수동으로 설정할 때 워크스페이스 이름을 지정하려면 `herdrWorkspace` 값을 적습니다. 이 필드가 없는 기존 설정은 새 탭을 `Ein` 워크스페이스에 열며, 업그레이드 전부터 실행 중이던 세션은 기존 탭에서 계속 이어집니다.

소유자가 공용 채널에서 봇을 멘션해 `project:ein 테스트 결과를 확인해 줘`라고 보내면 등록된 경로에서 세션이 열립니다. 같은 스레드에 후속 질문을 남기면 기존 담당 세션으로 이어집니다. 전용 채널에서는 `project:ein`을 빼고 말해도 해당 프로젝트로 연결되며, 응답은 스레드 안으로, 일반 1:1 DM은 최상위 DM으로 돌아옵니다. 프로젝트 단서가 서로 충돌하거나 작업 위치가 모호할 때는 메인 세션이 사용자에게 확인 질문을 보냅니다.

### 예약 프롬프트 실행

`ein schedule`로 단회·반복 프롬프트를 예약하면 `ein orchestrate`가 실행 시각에 해당 프로젝트로 작업을 넣고, 결과를 설정 파일의 `ownerDm`으로 받습니다. 예약은 소유자 DM 대화의 작업으로 들어가 예약할 때 지정한 프로젝트로 바로 배정되므로, 같은 DM의 앞선 작업이 끝난 뒤 순서대로 실행됩니다. 예약 프롬프트는 대기 중인 질문의 답변으로 쓰이지 않습니다. 프롬프트 본문에 경로나 `project:` 표기가 있어도 대상 프로젝트는 바뀌지 않습니다.

```sh
ein schedule create --project ein --in 30m -- 배포 상태를 확인해 줘
ein schedule create --project ein --cron "0 9 * * 1-5" -- 어제 실패한 테스트를 요약해 줘
ein schedule create --project ein --every 2h --at 2028-02-29T09:00 -- 이슈 백로그를 점검해 줘
ein schedule list
ein schedule cancel 3
ein schedule run 3
```

- `--at`과 cron 식은 이 컴퓨터의 로컬 시간대를 따릅니다. `--at`은 시간대 표기 없이 `YYYY-MM-DDTHH:mm[:ss]` 형식으로 적습니다. 달력에 없는 날짜나 서머타임 전환으로 건너뛴 시각은 거부됩니다. 기간은 `m`·`h`·`d` 단위로 적습니다.
- 예약 프롬프트에 Slack 토큰, API 키, 비밀번호 등 자격 증명을 넣지 마세요. 감지되면 새 예약은 저장하지 않고, 기존 예약은 해당 회차를 작업 큐에 넣지 않고 실패로 기록하며 재시도하지 않습니다. 기존 반복 예약은 취소하고 자격 증명을 뺀 프롬프트로 다시 등록하세요.
- 회차마다 `<예약 번호>@<회차>` 식별자를 붙입니다. 회차 claim과 다음 회차 재무장, 작업 등록은 한 SQLite 트랜잭션으로 커밋되므로 수신기 재시작이나 `ein schedule run` 동시 실행에도 회차당 한 번만 등록됩니다. 수신기가 멈춰 있는 동안 놓친 반복 회차는 다음 실행 때 한 회차로 합쳐 실행합니다.
- `ein schedule cancel`은 예약을 지우지 않고 취소 기록을 남기며, 이후 회차는 실행하지 않습니다. 이미 작업 큐에 들어간 회차는 `ein jobs`에서 확인합니다.
- `ein schedule run`은 실행 시각이 된 예약을 바로 등록하고, `ein schedule run 3`은 3번 예약의 회차 하나를 지금 실행합니다. 반복 예약의 다음 정기 실행 시각은 그대로 둡니다.
- 프로젝트 등록이 해제됐거나 `ownerDm`이 없어 전달할 수 없는 회차는 실패로 기록하고 재시도하지 않습니다. 실행이 보류된 회차는 `ein schedule list`에 운영자 확인 필요로 표시되며, 표시된 `ein jobs show` 번호로 원인을 확인합니다.

### 진행 중인 작업 정정

`ein orchestrate`로 받은 작업의 대상을 바꾸려면 `ein jobs`에서 번호를 확인하고, 소유자가 원래 Slack 스레드에 `정정 #42 배포 대상은 staging으로 바꿔 줘`처럼 보냅니다. 최상위 DM에서 시작한 작업은 같은 DM 또는 원래 메시지의 답글에서 정정할 수 있습니다. 일반 후속 요청은 기존 순서대로 처리합니다.

Slack에 **반영 대기**가 표시되면 실행기가 다음 입력을 받을 때까지 기다립니다. **전달 확인**은 실행기가 정정을 입력으로 받았다는 뜻입니다. 같은 작업을 다른 세션에 넘길 때도 확인된 정정 내용이 이어집니다.

진행 중인 턴의 수신증을 제공하는 RPC 실행기에서 실시간 전달을 지원합니다. 현재 Codex·Claude 터미널 세션은 **미전달**로 표시되므로 일반 후속 요청으로 보내세요. **전달 미확인**이면 담당 세션에서 먼저 수신 여부를 확인하세요.

### 스레드 문맥 전달

첫 멘션을 받은 담당 세션에는 현재 요청과 함께 그 스레드에서 앞서 오간 대화도 전달합니다. 앞선 대화는 `작성자 ID: 본문` 형식으로 합쳐 줄바꿈 포함 1,000자 이하면 전문을 그대로 넣어 줍니다. 1,000자를 넘기면 원글과 가장 최근 답글 일부만 발췌해 넣고, 필요할 때 전체 대화를 읽어 볼 수 있도록 로컬 JSON 파일 경로를 함께 전달합니다(현재 멘션 본문은 1,000자 계산에서 뺍니다). 이 JSON 파일은 해당 세션의 결과 디렉터리에 소유자 전용 권한으로 저장됩니다.

같은 세션에 다음 요청이 들어오면 직전에 전달한 메시지 이후부터 새 요청 직전까지의 새 메시지만 추려 붙입니다. 이 새 대화만으로도 1,000자를 넘으면 마찬가지로 JSON 파일로 전달합니다. 같은 스레드에 다른 프로젝트 세션이 처음 합류할 때는 그 세션에 스레드 처음부터 문맥을 새로 넘깁니다. 만약 Slack 대화 기록 조회가 실패하면 현재 요청만으로 먼저 작업을 진행하며 필요 시 사용자에게 되묻고, 마지막 전달 위치는 그대로 두어 다음 턴에 빠진 구간을 다시 조회합니다.

### 프로젝트 기억(Sniffer) 연동

Sniffer가 설치되어 있으면 아인은 소유자의 프로젝트 세션을 Herdr에서 `ein run codex` 또는 `ein run claude`로 시작하고 재개합니다. 같은 창에서 후속 요청을 보낼 때는 실행 중인 세션을 그대로 사용합니다. 업데이트 전에 직접 실행한 창은 다음에 세션을 재개할 때부터 새 실행 방식을 사용합니다. OMO와 직접 연결한 창은 기존 실행 방식을 유지합니다.

자동 회상에는 [Codex hook 설치와 신뢰 확인 또는 Claude mod 설정](../sniffer/docs/INTEGRATIONS.md)이 필요합니다. Sniffer는 현재 Slack 질문을 검색어로 사용합니다. 긴 대화 이력을 별도 파일로 전달할 때는 질문 앞부분을 최대 1,024자로 제한해 함께 보냅니다. 회상 훅은 이 파일을 직접 열지 않습니다.

요청을 받을 때와 작업 중 도구를 사용할 때 관련 기억이 전달될 수 있습니다. 짧은 요청에서는 결과 파일에 답을 쓰기로 결정한 뒤에 기억이 도착할 수 있습니다. 정확한 값이 필요하면 명시적으로 기억 조회를 요청할 수도 있습니다.

프로젝트가 확정된 소유자 턴은 `EIN_TURN.memoryScope`로 등록 ID, 루트, 작업 디렉터리와 Sniffer 호출 환경을 받습니다. 에이전트가 전달받은 경로에서 `memory search`와 `memory read`를 호출하면 해당 프로젝트와 허용된 상위 범위의 기억을 읽습니다. 다른 프로젝트로 위임한 턴은 그 프로젝트를 사용하고, 원래 대화로 돌아오면 원래 프로젝트를 사용합니다. 공유 라우팅 세션과 프로젝트 미지정 턴은 프로젝트 기억을 조회하지 않습니다. 터미널에서도 같은 `EIN_CONFIG`와 `EIN_HOME`을 사용하면 별도 등록 없이 이어갈 수 있습니다. [Sniffer 사용법](../sniffer/README.md)

### 실행기 변경과 검증 범위

작업 도중 설정의 실행기를 바꾸고 재시작하더라도 기존 세션은 처음 생성될 때 쓴 실행기와 고유 세션 ID를 그대로 유지합니다. 따라서 SQLite 파일과 그 옆의 `<stateFile>.orchestration/` 디렉터리는 항상 함께 보존해야 합니다. 실행 결과나 Slack 전송 여부가 불분명해 보류된 항목의 상태 확인 방법은 [장애 복구 안내](components.html#recovery)를 참고하세요.

`ein orchestrate`는 결과 파일을 기다리는 동안 60초마다 담당 세션을 확인합니다. 세션이 사라지거나 교체됐고 해당 요청의 결과도 없으면 작업을 즉시 보류하고 표준 오류에 이유를 남깁니다. 세션이 입력 대기나 오류 상태로 10분간 관찰되면 같은 상태가 이어지는 동안 한 번 알리고, 상태 조회에 실패하면 다음 점검에서 재확인합니다. 점검 중에 도착한 결과는 정상 처리하며, 결과 대기 기한은 원래 예약 시각부터 30분입니다.

Codex는 연결할 프로젝트에서 한 번 직접 실행해 로그인과 폴더 신뢰 확인을 마치고, 기억 검색을 쓴다면 Sniffer hook도 확인하세요. Herdr가 세션 ID를 제공하지 않는 경우에도 별도 Herdr 통합 hook 없이 Codex 0.174.0의 로컬 인덱스에서 세션 이름·ID와 작업 폴더를 대조합니다. 창을 닫은 뒤에는 저장한 ID로 `--no-daemon resume <ID>`를 Codex에 전달합니다.

이때 `Native session identity could not be verified`로 보류되면 Ein과 Codex의 `CODEX_HOME`, 프로젝트 경로, 현재 전경 프로세스를 확인하세요. 아인은 전경 Codex가 연 `thread-writer-locks/<ID>.lock` 파일을 macOS에서는 `/usr/sbin/lsof`, Linux에서는 `/proc/<PID>/fd`로 확인합니다. ID를 하나로 특정할 수 없거나 현재 대화가 바뀌면 입력을 중단합니다.

Codex 0.174.0은 실제 모델로 네 번 대화하며 창을 닫은 뒤 같은 세션으로 재개하는 동작을 검증했습니다. OMO 5.1.59와 Codex 0.140.0은 로컬 모델 대역으로 재개와 결과 파일 회수를 확인했습니다. 프로젝트 자동 배정으로 실제 Slack DM을 받아 모델이 답장하는 경로(E2)는 Claude Code 2.1.346에서 확인했습니다. Codex는 자동 배정의 실제 DM 경로가 미실행입니다. Herdr Desktop의 지정 세션에서는 Codex 0.177.3으로 DM, 스레드 후속 답변과 기억 회상을 확인했습니다(DM-01~04). [실행기별 검증 범위](components.html#verification) · [에이전트별 실사용 검증](live-verification.md)

`herdr`는 별도의 Apache-2.0 라이선스 프로젝트입니다. [herdr v0.9.5](https://github.com/herdrdev/herdr/tree/v0.9.5) · [라이선스](https://github.com/herdrdev/herdr/blob/v0.9.5/LICENSE)
