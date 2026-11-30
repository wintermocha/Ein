# Ein Slack CLI 운영 가이드

배포본을 설치했다면 터미널에서 `ein` 명령을 사용합니다. 소스에서 직접 실행할 때는 저장소 루트에서 `ein` 대신 `bun run ein`을 사용하세요. [프로젝트 소개와 빠른 시작](../README.md)

아인(Ein)은 Slack 대화를 받아 스레드별로 로컬 작업 세션을 배정하는 Bun CLI입니다. 에이전트가 Slack에 답변하게 하려면 `orchestrate`를 시작하기 전에 설정 파일의 `runner` 항목에 `omo`, `claude`, `codex` 중 하나를 지정해야 합니다. 요청 내용만으로 어느 프로젝트인지 바로 알 수 있으면 담당 세션으로 보내고, 판단이 애매한 요청은 Ein 전용 메인 세션이 먼저 정리합니다.

[Slack 대화 흐름과 전체 설정표](slack-session-map.html) · [수신기·오케스트레이터·메인 구현 상세와 검증 범위](components.html)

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

## 처음 Slack에 연결하기

1. `ein setup`을 실행합니다. 기본 설정 경로는 `~/.config/ein/config.json`이며, 다른 경로를 쓰고 싶다면 `EIN_CONFIG`에 원하는 파일 경로를 지정하세요.
   - **새 앱을 만드는 경우**: CLI가 출력하는 JSON을 복사해 Slack의 **Create New App → From a manifest**에 붙여넣습니다.
   - **기존 앱을 쓰는 경우**: 필요한 이벤트 구독과 권한이 들어 있는지 확인합니다. 이후 앱의 **Basic Information** 화면에서 App ID를 복사해 터미널에 입력합니다.
2. **Basic Information → App-Level Tokens**에서 `connections:write` 권한을 가진 앱 토큰(`xapp-`)을 만듭니다. 이어서 **OAuth & Permissions**에서 워크스페이스에 앱을 설치하고 봇 토큰(`xoxb-`)을 복사해 터미널의 숨김 입력란에 각각 붙여넣습니다. 이미 설정한 `EIN_APP_TOKEN`과 `EIN_BOT_TOKEN` 환경변수가 있다면 그대로 사용할 수 있지만, 이후 실행할 때도 같은 환경변수를 유지해야 합니다.
3. 터미널에 나온 링크를 열어 Ein에게 일회용 코드를 1:1 DM의 새 메시지로 보냅니다. CLI가 보여 주는 사용자 ID가 본인 계정이 맞는지 확인하고 승인하면, Ein이 같은 DM에 **“연결됐어요”**라고 답장을 보내며 로컬 설정이 끝납니다.

소유자 등록을 마치면 아인은 `Ein-<Slack 앱 ID>`를 `herdr` 워크스페이스 이름으로 설정 파일에 저장합니다. `herdr`가 설치되어 있으면 전용 서버 `ein`에 해당 워크스페이스를 미리 만들어 두며, 나중에 `herdr`를 설치하더라도 서버를 띄우고 첫 작업을 보낼 때 같은 이름으로 자동 생성됩니다.

### 중단한 설정 이어가기

- 중간에 멈췄다면 같은 `EIN_CONFIG` 경로로 `ein setup`을 다시 실행하세요. 앱 선택, 토큰 입력, DM 수신까지 마친 지점부터 이어서 진행됩니다. DM을 보내기 전에 중단했다면 새로 발급된 코드를 사용해야 합니다.
- 다음 단계가 궁금할 때는 `ein setup --status`로 현재 진행 상태를 확인합니다.
- 앱 선택 후 설정 파일이 완전히 만들어지기 전까지는 `ein setup --tokens`로 입력한 토큰을 바꿀 수 있습니다. 설정 파일이 이미 만들어졌다면 `ein check`로 이상 여부를 검사하고, 토큰을 교체할 때는 사용 중인 환경변수나 설정의 `appTokenFile`·`botTokenFile`이 가리키는 파일 내용을 직접 수정하세요.
- 확인 답장을 보내는 도중 연결이 끊겼더라도 `ein setup`을 다시 실행하면 됩니다. Ein이 해당 DM에서 이전 답장 전송 기록을 확인한 뒤 설정 저장을 마무리합니다.

Codex에서 이 저장소를 열고 `$ein-setup`으로 연결을 요청하면 같은 과정을 대화로 진행할 수 있습니다. 토큰 입력만 로컬 터미널에서 직접 진행하면 됩니다. 이렇게 마친 설정은 DM 수신용이므로, `ein listen`으로 동작을 확인한 뒤 채널 멘션도 받으려면 `watchChannels`에 채널 ID를 추가하세요. [온보딩 스킬](../.agents/skills/ein-setup/SKILL.md)

## 수동 설정과 기존 설치 업그레이드

아인은 Bun 환경에서 Slack 공식 `@slack/socket-mode` 클라이언트로 이벤트를 받습니다. 봇 신원 확인, 연결이 끊겼던 구간의 기록 조회, 답글 게시는 봇 토큰으로 Slack Web API를 호출해 처리합니다. `listen`과 `orchestrate` 모두 같은 수신기를 씁니다. [Slack Node SDK](https://docs.slack.dev/tools/node-slack-sdk/)

### 기존 설치 업그레이드

기존 설치본에서 업그레이드할 때는 먼저 수신기를 종료하고 `EIN_CONFIG`에 기존 설정 파일 경로를 지정하세요. 설정 파일에서 `stateFile`을 생략해 썼다면 기존 SQLite 파일의 절대 경로를 명시해 주어야 합니다. 기존 스레드 대화를 끊김 없이 이어가려면 SQLite DB, 바로 옆의 `<stateFile>.orchestration/` 디렉터리, 그리고 등록해 둔 프로젝트 ID와 작업 경로를 그대로 유지하세요. 셸이나 서비스에 토큰을 등록해 두었다면 환경변수 이름을 `EIN_APP_TOKEN`, `EIN_BOT_TOKEN`으로 맞춰 줍니다.

### 수동 설정 절차

1. 새 앱을 만들 때는 [Ein 앱 매니페스트](../examples/slack-manifest.json)를 그대로 사용합니다. 기존 Slack 앱을 계속 쓰려면 현재 매니페스트에 있는 구독과 권한만 추가하세요. 기존 앱을 쓰면 봇 ID와 예전 DM 대화가 그대로 이어지고, 새 앱을 만들면 새 봇 ID와 새 DM이 생깁니다.
2. Socket Mode를 켜고 **Basic Information → App-Level Tokens**에서 `connections:write` 권한의 앱 토큰(`xapp-`)을 발급합니다. 봇 이벤트로는 `app_mention`, `message.im`, `message.channels`, `message.groups`, `reaction_added`를 구독합니다. [Slack Socket Mode](https://docs.slack.dev/apis/events-api/using-socket-mode/)
3. 봇에 `app_mentions:read`, `im:history`, `channels:history`, `groups:history`, `reactions:read` 권한을 줍니다. `chat:write`는 오케스트레이터가 원래 대화에 답변을 올릴 때도 사용합니다. 권한을 바꾼 뒤에는 워크스페이스에 앱을 설치하거나 재설치하고, 감시할 공개·비공개 채널에 봇을 초대하세요. [Slack App Home](https://docs.slack.dev/surfaces/app-home/#using-the-messages-tab)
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
- **연결 공백 복구**: 소켓이 끊기거나 Mac이 잠자기에서 깨어나면 감시 채널, 알려진 DM, 알려진 스레드를 마지막 저장 위치부터 페이지 단위로 다시 읽습니다. 삭제된 스레드는 건너뛰며, 권한 오류나 조회 중단이 생기면 커서를 넘기지 않고 다음 주기에 재시도합니다. Slack의 `Retry-After` 헤더를 따르며, 연결·복구 오류가 2분 이상 계속될 때 stderr에 한 번 알립니다. 추적 중인 스레드가 많아질수록 복구 시간도 길어집니다. [conversations.history](https://docs.slack.dev/reference/methods/conversations.history/) · [conversations.replies](https://docs.slack.dev/reference/methods/conversations.replies/)
- **복구 한계**: 연결이 살아 있는 동안에는 스레드가 언제 생성되었든 구독 이벤트를 바로 받습니다. 하지만 오프라인 중에 처음 시작된 미등록 DM, 이전에 관찰한 적 없는 오래된 스레드의 새 답글·멘션, 이모지 추가 내역은 사후 메시지 기록 조회만으로는 전부 복원할 수 없습니다. Slack Events API 자체도 최선형(best effort) 전달을 기본으로 합니다. [Slack Events API](https://docs.slack.dev/apis/events-api/)

## 작업 세션과 Slack 답변 연결

1. 설정 파일 최상위의 `runner`에 설치된 실행기(`omo`, `claude`, `codex`) 중 하나를 지정합니다. 실행기와 `herdr` 모두 아인을 실행하는 셸의 `PATH`에서 찾을 수 있어야 합니다.
   새 세션에서 쓸 모델은 같은 파일의 `models.claude`, `models.codex`, `models.omo`에 지정합니다. 비워 두면 각각 `claude-opus-5-5`, `gpt-6.2-astra`, OMO 자체 기본값을 씁니다. 설정을 바꾼 뒤 `ein orchestrate`를 재시작하면 다음 새 세션부터 적용되며, 이미 열려 있던 기존 Slack 세션을 재개할 때는 해당 실행기가 저장해 둔 모델 설정을 따릅니다.
2. `projects` 항목에 작업 디렉터리를 등록합니다. 예제 설정의 `projects.ein.path` 값 `..`는 `examples/` 폴더 기준으로 저장소 루트를 가리키므로, 설정을 복사했다면 실제 저장소 절대 경로로 고쳐 주세요. `channels`에 프로젝트 전용 채널 ID를 넣고, 그 채널에서 멘션도 받으려면 `watchChannels`에도 함께 추가합니다.
3. 온보딩에서 띄운 `herdr` 서버가 이미 켜져 있다면 다음 단계로 넘어갑니다. 수동으로 설치했거나 Mac을 재부팅해 서버가 꺼져 있다면 다른 터미널에서 아래 명령으로 서버를 먼저 시작하세요. 작업 탭은 서버의 환경변수를 물려받으므로 Slack 토큰은 서버가 아니라 다음 단계의 Ein 프로세스에 넘겨야 합니다.

```sh
env -u EIN_BOT_TOKEN -u EIN_APP_TOKEN herdr --session ein server
```

예전 설치본에서 만든 세션은 당시의 `hogu` 서버와 pane 이름을 사용합니다. 그 세션을 이어서 재개하려면 기존 `herdr` 서버도 함께 실행해 두세요.

4. Slack에 연결하고 작업을 처리할 터미널에서 아래 명령을 실행합니다. 같은 앱으로 `ein listen`을 동시에 켜 두면 Slack이 이벤트를 두 연결로 나누어 보내므로, 실제로 운영 모드를 바꿀 때는 한쪽만 실행하세요.

```sh
ein orchestrate
```

진행 중인 작업 화면을 보려면 다른 터미널에서 `herdr session attach ein`을 실행한 뒤, `ein setup --status`에 표시된 워크스페이스를 고르면 됩니다. 메인 세션과 Slack 대화·프로젝트 세션이 각각 탭으로 열리며, 새 탭이 추가되어도 지금 보고 있는 탭의 포커스는 바뀌지 않습니다. Codex와 Claude Code 탭에는 대화형 CLI 화면이, OMO 탭에는 응답과 도구 실행 내역이 표시됩니다.

수동으로 설정할 때 워크스페이스 이름을 지정하려면 `herdrWorkspace` 값을 적습니다. 이 필드가 없는 기존 설정은 새 탭을 `Ein` 워크스페이스에 열며, 업그레이드 전부터 실행 중이던 세션은 기존 탭에서 계속 이어집니다.

소유자가 공용 채널에서 봇을 멘션해 `project:ein 테스트 결과를 확인해 줘`라고 보내면 등록된 경로에서 세션이 열립니다. 같은 스레드에 후속 질문을 남기면 기존 담당 세션으로 이어집니다. 전용 채널에서는 `project:ein`을 빼고 말해도 해당 프로젝트로 연결되며, 응답은 스레드 안으로, 일반 1:1 DM은 최상위 DM으로 돌아옵니다. 프로젝트 단서가 서로 충돌하거나 작업 위치가 모호할 때는 메인 세션이 사용자에게 확인 질문을 보냅니다.

### 스레드 문맥 전달

첫 멘션을 받은 담당 세션에는 현재 요청과 함께 그 스레드에서 앞서 오간 대화도 전달합니다. 앞선 대화는 `작성자 ID: 본문` 형식으로 합쳐 줄바꿈 포함 1,000자 이하면 전문을 그대로 넣어 줍니다. 1,000자를 넘기면 원글과 가장 최근 답글 일부만 발췌해 넣고, 필요할 때 전체 대화를 읽어 볼 수 있도록 로컬 JSON 파일 경로를 함께 전달합니다(현재 멘션 본문은 1,000자 계산에서 뺍니다). 이 JSON 파일은 해당 세션의 결과 디렉터리에 소유자 전용 권한으로 저장됩니다.

같은 세션에 다음 요청이 들어오면 직전에 전달한 메시지 이후부터 새 요청 직전까지의 새 메시지만 추려 붙입니다. 이 새 대화만으로도 1,000자를 넘으면 마찬가지로 JSON 파일로 전달합니다. 같은 스레드에 다른 프로젝트 세션이 처음 합류할 때는 그 세션에 스레드 처음부터 문맥을 새로 넘깁니다. 만약 Slack 대화 기록 조회가 실패하면 현재 요청만으로 먼저 작업을 진행하며 필요 시 사용자에게 되묻고, 마지막 전달 위치는 그대로 두어 다음 턴에 빠진 구간을 다시 조회합니다.

### 프로젝트 기억(Sniffer) 연동

프로젝트가 확정된 소유자 요청은 `EIN_TURN.memoryScope`를 통해 등록 ID, 루트 경로, 작업 디렉터리, Sniffer 실행 환경을 함께 전달받습니다. 에이전트가 전달받은 경로에서 `memory search`와 `memory read`를 호출하면 해당 프로젝트와 허용된 상위 범위의 기억만 읽습니다. 다른 프로젝트로 작업을 위임한 턴에서는 위임받은 프로젝트 범위를 쓰고, 원래 대화로 돌아오면 다시 원래 프로젝트 범위를 씁니다. 공유 라우팅 세션이나 프로젝트가 정해지지 않은 턴에서는 프로젝트 기억을 조회하지 않습니다. 터미널에서도 같은 `EIN_CONFIG`와 `EIN_HOME`을 쓰면 별도 등록 없이 같은 기억을 이어서 사용할 수 있습니다. [Sniffer 사용법](../sniffer/README.md)

### 실행기 변경과 검증 범위

작업 도중 설정의 실행기를 바꾸고 재시작하더라도 기존 세션은 처음 생성될 때 쓴 실행기와 고유 세션 ID를 그대로 유지합니다. 따라서 SQLite 파일과 그 옆의 `<stateFile>.orchestration/` 디렉터리는 항상 함께 보존해야 합니다. 실행 결과나 Slack 전송 여부가 불분명해 보류된 항목의 상태 확인 방법은 [장애 복구 안내](components.html#recovery)를 참고하세요.

OMO 5.1.59와 Codex 0.140.0은 기존 pane을 닫은 뒤 같은 세션 ID로 다시 여는 재개 동작까지 테스트했고, 두 실행기 모두 로컬 모델 대역과 실제 파일 도구로 Ein 결과 파일을 작성·회수하는 검증을 마쳤습니다. Claude 실기동과 실제 운영 Slack·외부 모델 왕복 테스트는 아직 진행하지 않았습니다. [실행기별 검증 범위](components.html#verification)

`herdr`는 별도의 Apache-2.0 라이선스 프로젝트입니다. [herdr v0.9.5](https://github.com/herdrdev/herdr/tree/v0.9.5) · [라이선스](https://github.com/herdrdev/herdr/blob/v0.9.5/LICENSE)
