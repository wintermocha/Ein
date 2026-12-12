---
name: ein-setup
description: 설치한 Ein을 Slack에 연결하고 프로젝트 폴더를 등록하도록 한 단계씩 안내하며, 중단한 초기 설정도 이어간다. 사용자가 Ein 설정, Slack 연결, DM 연결 확인, 프로젝트 연결을 요청할 때 사용한다.
---

# Ein 설정 안내

Ein 저장소가 없어도 설치된 `ein` 명령으로 진행한다. 한 번에 현재 단계의 질문 하나만 하고, 사용자의 답을 받은 뒤 다음 단계로 넘어간다. 안내는 사용자가 쓰는 언어로 하고, 언어를 알 수 없으면 한국어로 한다.

## 명령 정하기

1. `command -v ein`이 경로를 찾으면 `ein`을 쓴다.
2. 찾지 못하면 `${EIN_HOME:-$HOME/.ein}/bin/ein`이 실행 파일인지 확인하고 그 경로를 쓴다. 사용자에게 `~/.zshrc`에 `export PATH="$HOME/.ein/bin:$PATH"`를 추가하면 다음부터 `ein`으로 실행할 수 있다고 알려 준다.
3. 현재 폴더가 Ein 소스 체크아웃(`src/cli.ts`와 `package.json`이 있는 저장소 루트)이고 설치본이 없을 때만 `bun run ein`을 쓴다.
4. 셋 다 없으면 설치가 필요하다고 알리고 `ein-install` 스킬로 넘긴다.

아래의 `ein`은 위에서 정한 명령으로 바꿔 실행한다. 설정이 이어지도록 모든 명령을 같은 `EIN_CONFIG`(기본 `~/.config/ein/config.json`) 환경에서 실행한다.

## 토큰 규칙

Slack 토큰(`xapp-`, `xoxb-`)은 사용자가 자기 터미널의 숨김 입력란에만 입력한다. 대화창에 붙여넣으라고 요청하지 않고, 명령 인수나 환경변수 값으로 받지 않으며, 토큰 파일이나 환경변수 값을 출력하지 않는다. 사용자가 대화에 토큰을 붙여넣으면 사용하지 말고, Slack에서 해당 토큰을 재발급한 뒤 터미널에서 입력하라고 안내한다.

## 진행

먼저 `ein setup --status`를 실행해 현재 단계를 확인하고, 출력에 맞는 단계부터 시작한다.

1. **앱 선택** (`1/3`): 새 앱을 만들지 기존 앱을 쓸지 묻는다. [Slack 앱 관리](https://api.slack.com/apps)로 안내한다. 새 앱이면 `ein setup --manifest`의 JSON을 보여 주고 **Create New App → From a manifest**에서 워크스페이스를 고른 뒤 JSON 탭에 붙여넣게 한다. 기존 앱이면 앱의 App Manifest를 이 JSON과 비교해 Socket Mode, 이벤트 구독, 봇 권한 중 빠진 항목을 추가하고 앱을 다시 설치하게 한다. 이어서 **Basic Information**의 App ID를 묻는다. `A`로 시작하는 대문자·숫자인지 확인하고 `ein setup --app <App ID>`로 저장한다.
2. **토큰** (`2/3`): 상태 출력에 나온 토큰 준비 방법을 전달한다. 앱 토큰은 **Basic Information → App-Level Tokens**에서 `connections:write` 권한으로 만들고, 봇 토큰은 **OAuth & Permissions**에서 워크스페이스에 앱을 설치한 뒤 복사한다. 그다음 사용자가 별도 터미널 창에서 직접 `ein setup --tokens`를 실행해 두 토큰을 붙여넣게 한다(에이전트가 대신 실행하지 않는다). 입력을 마쳤다고 하면 `ein setup --status`로 다시 확인한다.
3. **DM 연결** (`3/3 … DM 연결 확인`): 같은 앱의 `ein listen`, `ein slack connect`, `ein orchestrate`가 실행 중이면 먼저 끄게 한다. `ein setup --pair`를 출력을 계속 읽을 수 있는 실행으로 시작한다. Claude Code에서는 Bash 도구의 백그라운드 실행으로 시작해 출력을 확인하고, Codex에서는 출력이 스트리밍되는 실행 세션을 쓴다. Slack 링크와 `ein-`으로 시작하는 일회용 코드가 출력되면 바로 전달하고, 사용자가 자기 Slack 계정으로 그 링크의 앱에 코드를 새 DM으로 보내게 한다. 프로세스가 끝날 때까지 멈추지 않는다. 시간 초과나 중단으로 끝나면 `ein setup --pair`를 다시 실행해 새 코드를 쓴다.
4. **소유자 확인** (`3/3 DM 수신 완료`): 상태에 표시된 워크스페이스와 소유자 후보 사용자 ID를 보여 주고, 이 계정을 소유자로 등록하고 같은 DM에 확인 답장을 보낼지 묻는다. 다른 계정이면 3단계를 다시 진행한다.
5. **Task Verification**: 등록에 동의하면 Task Verification을 켤지 묻는다. 위임한 작업을 백그라운드 Task Runner가 검수하고 필요하면 보완한 뒤 원래 Slack 대화에 답하는 기능이며, 기본값은 꺼짐이다. 답에 따라 `ein setup --confirm <사용자 ID> --task-verification on` 또는 `off`를 실행한다. 상태가 `확인 답장의 전송 기록과 설정 저장 상태 확인`이면 질문 없이 `ein setup --confirm <사용자 ID>`로 마무리한다. 완료되면 CLI가 출력한 연결 결과, herdr 워크스페이스 이름과 접속 명령을 전달한다.
6. **프로젝트 연결**: 상태가 `설정 파일이 이미 있습니다`이면 Slack 연결이 끝난 것이다. Slack에서 작업을 맡길 프로젝트 폴더가 있는지 묻는다. 없으면 7단계로 넘어간다. 있으면 폴더(기본은 현재 폴더), 프로젝트 ID, 실행기(`codex`, `claude`, `omo` 중 하나), 전용 채널 ID(없으면 DM만 사용)를 한 번에 하나씩 묻는다. 그 폴더에서 `ein project connect --id <ID> --runner <실행기> --yes`를 실행하고, 채널을 쓰면 `--channel <채널 ID>`를 붙인다. 채널을 지정했다면 Ein을 그 채널에 초대하게 한다.
7. **수신 시작**: `ein check`로 설정을 확인한다. 프로젝트 작업을 받으려면 `herdr`와 실행기가 필요하므로 `ein doctor`의 실패 항목이 있으면 `ein-install` 스킬의 안내를 따른다. 사용자가 자기 터미널에서 `ein orchestrate`를 실행하게 하고, 소유자 계정으로 `project:<ID> 테스트 결과를 확인해 줘`처럼 DM을 보내 동작을 확인하게 한다. Slack 연결만 먼저 확인하려면 `ein listen`을 실행하고 Ein에게 DM을 보내 `INBOUND dm` 줄이 출력되는지 보게 한다. 두 명령은 동시에 실행하지 않는다.

기존 도구의 기억을 가져오려면 사용자가 자기 터미널에서 `ein setup --memory`를 실행하게 한다. 이 명령은 대화형 선택이 필요하므로 에이전트가 대신 실행하지 않는다.
