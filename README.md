<p align="center">
  <img src="docs/assets/ein.png" width="220" height="220" alt="캐릭터 배지가 달린 후드를 입고 노트북 앞에 앉은 코기 아인">
</p>

# project Ein

**project Ein(아인)**은 Claude, Codex, Antigravity를 오가며 개발할 때 필요한 도구를 한곳에 모아 설치할 수 있게 만든 프로젝트입니다. 이름은 《카우보이 비밥》의 코기 아인에서 따왔습니다.

## 지금 쓸 수 있는 도구

**Ein Slack CLI**는 Slack 대화를 로컬 코딩 에이전트에 연결합니다. 채널에서 봇을 멘션해 `project:ein 테스트 결과를 확인해 줘`라고 보내면, 아인이 등록된 프로젝트 폴더에서 작업 세션을 열고 결과를 같은 스레드에 답합니다. 같은 스레드에서 “실패한 테스트만 다시 봐 줘”라고 이어서 물으면 기존 세션이 작업을 이어갑니다. [Slack CLI 운영 가이드](docs/slack-cli.md)

Slack 작업을 맡길 실행기는 설정 파일의 `runner` 항목에서 Claude Code(`claude`), Codex CLI(`codex`), OMO(`omo`) 중 하나로 지정합니다. Antigravity CLI에서 프로젝트 기억을 쓰려면 등록된 폴더의 터미널에서 `ein run agy`를 실행하세요.

새 작업 세션의 기본 모델은 다음과 같습니다.

- **Claude Code**: `claude-opus-5-5`
- **Codex**: `gpt-6.2-astra`
- **Antigravity**: `gemini-4-carbon`
- **OMO**: `models.omo`를 비워 두면 OMO 자체 설정을 사용

기본 모델을 바꾸고 싶은 실행기만 Ein 설정의 `models`에 적어 두면 됩니다. 예를 들어 `"models": { "claude": "sonnet" }`이라고 지정하면 새 Claude 작업을 Sonnet으로 시작합니다. 추론 강도는 각 실행기의 설정을 따릅니다. [전체 설정 예제](examples/config.json)

**Sniffer**는 프로젝트별 장기 기억을 저장하고 검색하는 도구입니다. Slack에서 내린 결정을 같은 프로젝트의 터미널 세션에서 바로 찾아볼 수 있습니다. Slack 없이 먼저 써 보려면 작업 폴더를 등록하고 첫 기억을 저장해 보세요. [Sniffer에서 첫 기억 저장·검색하기](sniffer/README.md#slack-없이-프로젝트-기억-사용하기)

## 에이전트 실행 흐름

![소유자의 Slack 요청은 대화 담당 세션으로 전달됩니다. 프로젝트가 모호하면 메인 세션이 배정을 돕고, 담당 세션은 필요에 따라 Sniffer 기억을 조회하거나 다른 프로젝트 세션에 작업을 맡깁니다. 결과는 원래 DM이나 스레드로 돌아옵니다.](docs/assets/agent-flow.png)

## Mac에 설치하기

터미널에서 아래 명령을 실행하면 현재 Mac(Apple Silicon 또는 Intel)에 맞는 최신 릴리스 패키지를 받아 SHA-256을 검증한 뒤 `~/.ein`에 설치합니다. 이미 설치되어 있다면 같은 명령으로 업데이트할 수 있습니다. 로컬에 Git만 있으면 되며, Bun이나 Go는 따로 설치하지 않아도 됩니다.

```sh
curl -fsSL https://github.com/wintermocha/Ein/releases/latest/download/install-release.sh | sh
```

설치를 마친 뒤에는 아래 순서대로 확인하고 설정하세요.

- **설치 확인**: `~/.ein/bin/ein --help`
- **Slack 연결**: `~/.ein/bin/ein setup`
- **PATH 등록**: 어느 폴더에서나 `ein`을 바로 쓰려면 `~/.zshrc`에 `export PATH="$HOME/.ein/bin:$PATH"`를 추가하고 새 터미널을 여세요.
- **자동 회상 hook 포함 설치**: Codex와 Antigravity CLI의 자동 회상 hook까지 함께 등록하려면 위 설치 명령 끝의 `| sh`를 `| sh -s -- --with-hooks`로 바꿔 실행하세요.

**수동 설치**: [GitHub Releases](https://github.com/wintermocha/Ein/releases)에서 `ein-darwin-arm64.tar.gz`(Apple Silicon) 또는 `ein-darwin-amd64.tar.gz`(Intel)를 직접 내려받아 압축을 푼 뒤, 해당 폴더에서 `sh install.sh`를 실행하면 됩니다. `main` 브랜치가 갱신될 때마다 GitHub Actions가 두 패키지를 빌드하고 설치 테스트를 통과한 결과물을 릴리스합니다.

**소스에서 배포본 만들기**: Git, Bun, Go 1.26 이상이 설치된 Mac에서 저장소 루트로 이동해 `bun run package`를 실행하세요. `dist/` 아래에 현재 Mac CPU에 맞는 압축 파일이 생성되며, 압축을 풀고 위와 같은 방식으로 설치할 수 있습니다.

## 소스에서 첫 Slack 이벤트 받아 보기

Bun이 설치되어 있다면 저장소 루트에서 아래 명령으로 예제를 바로 실행해 볼 수 있습니다. 로컬 예제 파일을 사용하므로 Slack 계정이나 API 토큰이 없어도 동작합니다.

```sh
bun install --frozen-lockfile
EIN_CONFIG=examples/config.json bun run ein check
EIN_CONFIG=examples/config.json bun run ein replay < examples/events.jsonl
```

`check` 명령이 `Ein config OK (offline).`을 출력하면 설정을 정상적으로 읽은 것입니다. `replay`는 예제 이벤트 5건을 읽어 봇 멘션(`mention`), 같은 스레드의 후속 질문(`own-thread`), 답글에 달린 이모지 반응(`reaction`)을 한 줄씩 출력합니다. 배포본으로 설치한 경우에는 압축을 푼 폴더에서 `bun run ein` 대신 `ein`을 입력해 실행할 수 있습니다.

## 내 Slack에 연결하기

아래 명령은 배포본 설치 기준입니다. 소스에서 실행할 때는 저장소 루트에서 `ein` 대신 `bun run ein`을 사용하세요.

```sh
ein setup
```

안내에 따라 Slack 앱을 새로 만들거나 기존 앱을 고른 뒤, 앱 토큰(`xapp-`)과 봇 토큰(`xoxb-`)을 입력하고 Ein에게 확인 코드를 DM으로 보냅니다. 터미널에서 소유자 계정을 확인하면 Ein이 같은 DM에 **“연결됐어요”**라고 답장을 보냅니다. 설정 도중 멈췄다면 `ein setup --status`로 현재 단계를 확인하고 `ein setup`으로 이어서 진행할 수 있습니다.

Codex에서 이 저장소를 열고 **“`$ein-setup`으로 Slack 연결해 줘”**라고 요청해 진행할 수도 있습니다. 에이전트가 단계별로 안내를 해 주며, 토큰은 내 터미널에서 직접 비공개로 입력합니다. [온보딩 스킬](.agents/skills/ein-setup/SKILL.md)

**DM 수신 확인**: `ein listen`을 실행한 상태에서 Ein에게 새 DM을 보내면, 터미널에 `INBOUND dm`으로 시작하는 줄과 메시지 본문이 출력됩니다.

### Slack에서 프로젝트 작업 맡기기

1. Mac에 `herdr`와 사용할 실행기(`claude`, `codex`, `omo` 중 하나)를 설치해 `PATH`에서 찾을 수 있게 준비합니다.
2. 온보딩으로 생성된 `~/.config/ein/config.json`(별도 경로를 쓴다면 `EIN_CONFIG`)에 아래 두 항목을 추가합니다. 아래는 `codex`로 `ein` 프로젝트를 여는 예시이므로, `path`는 실제 프로젝트 폴더의 절대 경로로 바꿔 주세요.

   ```json
   {
     "runner": "codex",
     "projects": {
       "ein": { "path": "/Users/me/work/ein" }
     }
   }
   ```

3. `ein check`로 설정에 오류가 없는지 확인합니다.
   - 온보딩 과정에서 `herdr` 서버 준비를 건너뛰었거나 Mac을 재시작했다면 서버부터 먼저 띄워 주세요. [herdr 서버 시작 방법](docs/slack-cli.md#작업-세션과-slack-답변-연결)
   - `ein listen`이 켜져 있다면 `Ctrl-C`로 끈 뒤 `ein orchestrate`를 실행합니다. 두 명령을 동시에 켜 두면 Slack 이벤트가 두 연결로 나뉘어 전달됩니다.
4. 소유자 계정으로 Ein에게 `project:ein 테스트 결과를 확인해 줘`라고 DM을 보내면 등록된 폴더에서 작업을 시작하고 같은 DM에 결과를 답합니다. 작업 중인 세션 화면을 보려면 다른 터미널에서 `herdr session attach ein`을 실행해 `ein setup --status`에 나온 워크스페이스를 선택하세요.

채널에서 봇 멘션을 받으려면 해당 채널에 봇을 초대한 뒤 채널 ID를 `watchChannels`에 넣고 수신기를 다시 시작하면 됩니다. 특정 프로젝트 전용 채널이라면 같은 채널 ID를 `projects.ein.channels`에도 넣어 두세요. 그러면 매번 `project:ein`을 붙이지 않아도 자동으로 해당 프로젝트로 연결됩니다. [전체 설정 예제](examples/config.json)
