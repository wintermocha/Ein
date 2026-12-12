<p align="center">
  <img src="docs/assets/ein.png" width="220" height="220" alt="캐릭터 배지가 달린 후드를 입고 노트북 앞에 앉은 코기 아인">
</p>

# project Ein

**project Ein(아인)**은 Claude, Codex, Antigravity를 오가며 개발할 때 필요한 도구를 한곳에 모아 설치할 수 있게 만든 프로젝트입니다. 이름은 《카우보이 비밥》의 코기 아인에서 따왔습니다. [시스템 설계 운영 원칙](docs/OPERATING-PRINCIPLES.md) · [아인의 행동 원칙](docs/AGENT-PRINCIPLES.md)

## 지금 쓸 수 있는 도구

**Ein Desktop**은 Herdr Desktop 안에서 프로젝트별 에이전트를 열고 기억과 작업을 관리하는 패널입니다. Ein 설치 후 `ein desktop install`을 실행하고 Herdr에서 **⌘⇧P → Ein 열기**를 선택하세요. 오른쪽 분할 창이나 별도 탭으로 열 수도 있습니다. [데스크톱 설치 및 사용법](desktop/README.md)

**Ein Cue**는 대화 중인 Herdr 창에서 음성으로 글을 씁니다. Claude·Codex·Antigravity 입력창에서 **F8**을 누르고 말하면 Mac의 Whisper가 받아쓰는 내용이 보입니다. **Enter**로 녹음을 마치면 최근 대화와 작성 중이던 글을 참고해 방금 말한 부분을 다듬습니다. 기본 설정에서는 같은 입력창에서 결과를 확인하고 **Enter**로 보냅니다. 설치할 때 켜거나 나중에 `ein cue enable`을 실행하세요. [설치와 사용법](docs/voice.md) · [샘플 설명서](examples/herdr-voice/README.md) · [검증 기록](examples/herdr-voice/VALIDATION.md)

**Ein Slack CLI**는 Slack 대화를 로컬 코딩 에이전트에 연결합니다. 소유자가 채널에서 봇을 멘션해 `project:ein 테스트 결과를 확인해 줘`라고 보내면, 아인이 등록된 프로젝트 폴더에서 작업 세션을 열고 결과를 같은 스레드에 답합니다. 그 스레드에서 “실패한 테스트만 다시 봐 줘”라고 하면 같은 세션이 작업을 이어갑니다. [Slack CLI 운영 가이드](docs/slack-cli.md)

이미 열어 둔 에이전트와 대화하려면 `ein slack connect`를 사용하세요. Slack 연결과 서브 에이전트 위임은 독립적으로 켤 수 있습니다. 기존 `ein orchestrate`로 Slack 요청을 프로젝트별 세션에 자동 배정할 때는 설정의 `runner`에서 Claude Code(`claude`)와 Codex CLI(`codex`) 중 하나를 고릅니다. Antigravity CLI는 자동 배정 실행기로 고를 수 없습니다. 등록한 폴더의 터미널에서 `ein run agy`로 시작하면 프로젝트 기억을 사용합니다. 이 세션을 Slack에 연결하려면 같은 폴더의 다른 터미널에서 `ein slack connect --session my-agent`를 실행하고, Antigravity 세션에는 같은 이름으로 `ein slack next --session my-agent`를 실행해 메시지를 기다리게 하세요.

새 작업 세션의 기본 모델은 다음과 같습니다.

- **Claude Code**: `claude-opus-5-5`
- **Codex**: `gpt-6.2-astra`
- **Antigravity**: `gemini-4-carbon`

기본 모델을 바꾸고 싶은 실행기만 Ein 설정의 `models`에 적어 두면 됩니다. 예를 들어 `"models": { "claude": "sonnet" }`이라고 지정하면 새 Claude 작업을 Sonnet으로 시작합니다. 추론 강도는 각 실행기의 설정을 따릅니다. [전체 설정 예제](examples/config.json)

**Sniffer**는 프로젝트별 장기 기억을 저장하고 검색하는 도구입니다. Slack에서 내린 결정을 같은 프로젝트의 터미널 세션에서 바로 찾아볼 수 있습니다. Slack 없이 먼저 써 보려면 작업 폴더를 등록하고 첫 기억을 저장해 보세요. [Sniffer에서 첫 기억 저장·검색하기](sniffer/README.md#slack-없이-프로젝트-기억-사용하기)

진행 중인 조사를 다른 에이전트에서 이어가려면 같은 작업 폴더에서 `ein handoff`를 실행하세요. 브랜치, 변경 파일, 이전 세션이 기록한 테스트 결과와 다음 작업을 검토한 뒤 Claude Code·Codex·Antigravity 중 고른 새 세션에 전달할 수 있습니다. [인수인계 사용법](sniffer/README.md#다른-에이전트에-작업-인수인계하기)

**Ein Code Mode**는 여러 조회를 묶고 결과를 집계하는 스킬입니다. Mac 설치기가 `~/.agents/skills/codemode`에 등록하므로, 설치 후 어느 프로젝트에서든 새 Codex 세션을 열고 “설정 파일마다 타임아웃 값을 찾아 비교해 줘”라고 요청하면 작업에 맞춰 선택할 수 있습니다. 직접 지정하려면 `$codemode`를 사용하세요. Codex CLI에서 `code_mode` 기능이 꺼져 있으면 설치기가 `codex features enable code_mode`를 안내합니다. [Code Mode 스킬](.agents/skills/codemode/SKILL.md)

## 에이전트 실행 흐름

아인이 직접 진행할 일과 사용자에게 확인할 기준, 지출이나 되돌리기 어려운 작업을 실행하기 전에 지킬 규칙은 [아인의 행동 원칙](docs/AGENT-PRINCIPLES.md)에 정리했습니다.

### 열려 있는 아인에 연결하기 · `ein slack connect`

Task Verification을 켜면 아인(메인 세션)은 목표와 완료 조건을 정해 업무를 위임합니다. 수신기가 작업을 접수하는 순간 아인은 다음 요청을 받을 수 있습니다. 프로젝트 워커가 답변을 작성하고 Task Runner가 검수를 마치면 Slack 발송기가 원래 대화에 답합니다.

```mermaid
flowchart TD
    S["Slack 요청자<br/>(DM 또는 스레드)"] -->|"요청 전달"| R["Slack 수신기"]
    R -->|"접수 번호 전달"| M["아인 (메인 세션)"]
    M -->|"ein slack delegate<br/>목표·완료 조건 제출"| Q["수신기 · SQLite<br/>(작업 저장 · 수신 슬롯 해제)"]
    Q -.->|"작업 ID 반환<br/>다음 요청 즉시 수신"| M
    Q -->|"대기 작업 꺼냄"| T["Task Runner<br/>(백그라운드 실행·검수)"]
    T <-->|"memoryQuery 지정 시 조회"| G[("Sniffer<br/>프로젝트 기억")]
    T -->|"read / write worktree 실행"| W["프로젝트 워커<br/>(작업 수행 · 답변 작성)"]
    W -->|"산출물·답변 제출"| T
    T -->|"criteria(정성 기준) 있을 때"| V["Verifier Session<br/>(읽기 전용 검수 · 기본 메인 모델)"]
    V -->|"통과 / 보완 / 이관 판정"| T
    T -.->|"보완 실패(최대 2회) 또는<br/>상위 판단 필요 시 이관"| M
    T -->|"검수 통과 답변 등록"| D["Slack 발송기"]
    D -->|"원래 DM 또는 스레드 게시"| S
```

[위임 전후 비교와 검수·재작업 상세 흐름](docs/task-verification/README.md) · [활성화와 모델 설정](docs/slack-cli.md#task-verification)

### 프로젝트별 세션에 배정하기 · `ein orchestrate`

```mermaid
flowchart TD
    S["Slack 소유자<br/>(DM 또는 채널 멘션)"] -->|"요청 수신"| O["오케스트레이터<br/>(프로젝트·전용 채널 확인)"]
    O -->|"프로젝트 확정"| C["대화 담당 세션<br/>(등록 폴더 · 설정된 실행기)"]
    O -->|"배정이 모호할 때"| M["메인 세션<br/>(문맥 판단 · 필요 시 소유자 질문)"]
    M -->|"프로젝트 배정"| C
    C <-->|"필요 시 이전 결정·인수인계 조회"| G[("Sniffer<br/>프로젝트 기억")]
    C <-->|"다른 프로젝트 작업 위임·결과 수신"| P["다른 프로젝트 세션"]
    C -->|"답변 제출"| D["Slack 발송기"]
    D -->|"원래 DM 또는 스레드 게시"| S
```

같은 스레드에서 “실패한 테스트만 다시 봐 줘”처럼 후속 질문을 보내면 저장된 대화 담당 세션이 작업을 이어갑니다.

## Mac에 설치하기

macOS에서 처음 설치하거나 서명 검증이 없던 구버전에서 전환할 때는 아래 두 방식 중 하나를 쓰세요. 둘 다 동일한 서명된 릴리스와 설치 폴더를 사용합니다. Bun·Go가 없는 Mac은 `curl` 방식을 선택하세요.

```sh
bun add -g --trust @wintermocha/ein
```

Bun 명령은 npm에 `@wintermocha/ein` 설치 패키지가 게시된 뒤 사용할 수 있습니다. [설치 패키지 배포 절차](packaging/npm/README.md)를 참고하세요. `--trust`는 이 패키지의 설치 단계를 허용합니다. 이후 `ein` 명령은 Bun의 전역 bin 경로에서 잡힙니다.

```sh
( installer=$(mktemp "${TMPDIR:-/tmp}/ein-bootstrap.XXXXXXXX") || exit; trap 'rm -f "$installer"' EXIT; trap 'exit 1' HUP INT TERM; curl --disable -fsSL --proto '=https' --proto-redir '=https' --output "$installer" https://raw.githubusercontent.com/wintermocha/Ein/main/scripts/bootstrap-install.sh && /bin/bash "$installer" )
```

`curl` 방식은 GitHub의 Ein `main`에서 공개 키가 내장된 부트스트랩을 임시 파일로 내려받고, 다운로드가 성공했을 때만 실행합니다. 이 첫 스크립트 자체는 HTTPS와 소스 저장소를 신뢰하는 방식입니다. 부트스트랩은 설치기와 서명 파일을 받은 뒤 서명이 맞을 때만 설치기를 실행합니다. 부트스트랩을 실행하기 전에 독립적으로 확인한 공개 키를 쓰려면 아래 수동 절차를 선택하세요.

선택 사항을 처음부터 지정하려면 `curl` 방식의 마지막 `/bin/bash "$installer"`를 `/bin/bash "$installer" --with-hooks` 또는 `/bin/bash "$installer" --with-cue`로 바꾸세요.

### 설치한 뒤 에이전트에서 설정하기

설치기는 `ein-install`과 `ein-setup` 스킬을 `~/.agents/skills`(Codex)에 등록하고, Claude Code가 있으면 `~/.claude/skills`에도 등록합니다. 같은 이름의 스킬이 이미 있으면 덮어쓰지 않고 설치 출력에 표시합니다. 설치를 마치면 어느 폴더에서든 에이전트를 열고 한 줄로 설정을 시작하세요.

```sh
claude    # Claude Code를 연 뒤 /ein-setup 입력
codex     # Codex를 연 뒤 $ein-setup 입력
```

에이전트가 `ein setup --status`로 현재 단계를 확인하고 Slack 앱 만들기, App ID 저장, DM 연결, 소유자 확인, 프로젝트 연결을 한 단계씩 안내합니다. 토큰은 에이전트가 안내할 때 내 터미널에서 `ein setup --tokens`로 직접 입력합니다. 설치가 제대로 됐는지 먼저 보려면 `/ein-install`(Codex는 `$ein-install`)을 입력하세요. `ein doctor` 결과에서 빠진 구성과 다음 할 일을 알려 준 뒤 설정으로 넘어갑니다. [설정 스킬](.agents/skills/ein-setup/SKILL.md) · [설치 점검 스킬](.agents/skills/ein-install/SKILL.md)

### 공개 키를 별도로 확인하는 수동 설치

**최초 설치와 구버전에서의 전환:** 먼저 배포자가 별도 경로로 알려 준 공개 키를 `~/.config/ein/release-public-key.pem`에 저장하세요. 공개 키 원본은 소스 저장소의 [`src/release-public-key.txt`](src/release-public-key.txt)입니다. 릴리스 자산에서 키를 가져오지 마세요. 파일 내용이 `UNCONFIGURED_EIN_RELEASE_PUBLIC_KEY`이거나 배포자가 확인해 준 키가 없으면 설치하지 마세요.

Mac 터미널에서 아래 블록을 실행하세요. 기본 제공 OpenSSL로 설치기 서명을 먼저 확인하고, 인증된 설치기가 CPU에 맞는 패키지의 SHA-256을 확인한 뒤 `~/.ein`에 설치합니다. 로컬 Git이 필요하며, Bun과 Go는 따로 설치할 필요가 없습니다.

```sh
(
  set -eu
  tmp=$(mktemp -d "${TMPDIR:-/tmp}/ein-bootstrap.XXXXXXXX")
  trap 'rm -rf "$tmp"' EXIT
  trap 'exit 1' HUP INT TERM
  base=https://github.com/wintermocha/Ein/releases/latest/download
  for asset in install-release.sh install-release.sh.sig; do
    curl --disable --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
      --output "$tmp/$asset" "$base/$asset" || exit 1
  done
  /usr/bin/openssl dgst -sha256 -verify "$HOME/.config/ein/release-public-key.pem" \
    -signature "$tmp/install-release.sh.sig" "$tmp/install-release.sh" || exit 1
  /bin/sh "$tmp/install-release.sh"
)
```

설치를 마친 뒤에는 `~/.ein/bin/ein --help`로 동작을 확인하고, 에이전트에서 `/ein-setup`(Codex는 `$ein-setup`)을 입력하거나 터미널에서 `~/.ein/bin/ein setup`을 실행해 Slack에 연결하세요. 어느 폴더에서든 `ein`으로 실행하려면 `~/.zshrc`에 `export PATH="$HOME/.ein/bin:$PATH"`를 추가하고 새 터미널을 열면 됩니다. Codex·Antigravity CLI의 자동 회상 hook까지 함께 등록하려면 위 블록 마지막 `/bin/sh "$tmp/install-release.sh"` 명령에 `--with-hooks`를 추가하세요.

Ein Cue도 함께 설치됩니다. 터미널에 처음 표시되는 활성화 질문에 `y`로 답하면 Herdr 단축키와 로컬 전사를 준비하며, 나중에 쓰려면 Enter를 누르세요. 자동 설치에서는 `--with-cue`로 켜거나 `--without-cue`로 끌 수 있고(`--with-hooks`와 함께 사용 가능), 구버전에서 업데이트할 때도 처음 한 번만 선택하면 이후 업데이트에서는 기존 선택을 유지합니다.

**서명 검증을 지원하는 버전을 설치한 뒤에는 `ein update`를 실행하세요.** 바이너리에 내장된 공개 키로 설치기를 검증합니다. `EIN_HOME`을 지정해 설치했다면 업데이트할 때도 같은 값을 사용하세요. 서명 검증이 없던 구버전은 `ein update` 대신 위 설치 절차 중 하나로 한 번 전환해야 합니다.

업데이트가 성공하면 교체된 파일(직접 수정한 파일 포함)의 백업을 `$EIN_HOME/backups/`에 남깁니다. 새 백업이 생기면 설치 프로그램이 표시해 둔 이전 백업만 삭제하며, 표시가 없는 구버전 백업은 그대로 둡니다.

**특정 릴리스**: 위 블록의 `base` 끝을 `latest/download`에서 `download/<릴리스 태그>`로 바꿔 같은 검증을 거치세요. 서명이 없는 과거 릴리스는 설치할 수 없습니다. 릴리스에서 받은 스크립트나 압축 파일을 직접 실행하지 마세요.

**소스에서 배포본 만들기**: Git, Bun, Go 1.26 이상이 설치된 Mac에서 신뢰하는 소스 체크아웃의 루트로 이동해 `bun run package`를 실행하세요. `dist/` 아래에 직접 빌드한 압축 파일이 생성됩니다. 이 파일의 압축을 푼 폴더에서 `sh install.sh`로 설치할 수 있습니다.

## Linux에 설치하기

원격 개발 서버나 WSL 같은 x86_64·arm64 Linux(glibc 기반 배포판)에도 같은 서명된 릴리스로 설치할 수 있습니다. 위 [Mac에 설치하기](#mac에-설치하기)의 `curl` 방식이나 공개 키를 별도로 확인하는 수동 설치를 그대로 쓰면 설치기가 OS와 CPU를 감지해 `ein-linux-x64` 또는 `ein-linux-arm64` 패키지를 내려받고 SHA-256을 확인합니다. Linux 패키지는 이 변경이 들어간 뒤 `main`에서 발행한 릴리스부터 포함됩니다. `bun add -g` 설치 패키지는 아직 macOS에서만 설치됩니다.

- 필요한 도구: `bash`, `curl`, `/usr/bin/openssl`, Git, 그리고 동시 설치를 막는 `flock`(`util-linux`)과 패키지 검증에 쓰는 `sha256sum`(`coreutils`)입니다. Debian·Ubuntu에서는 `sudo apt-get install -y curl git openssl util-linux`로 준비할 수 있습니다.
- 설치 후 확인: `~/.ein/bin/ein --help`와 `~/.ein/bin/ein check`를 실행하세요. 어느 폴더에서나 쓰려면 `~/.bashrc` 등 셀 설정에 `export PATH="$HOME/.ein/bin:$PATH"`를 추가하세요.
- 서버처럼 음성 입력이 필요 없는 환경에서는 설치 명령에 `--without-cue`를 추가해 Ein Cue 활성화 질문을 건너뛰세요.
- 소스에서 배포본 만들기: Git, Bun, Go 1.26 이상이 있는 Linux에서 `bun run package`를 실행하면 `dist/ein-linux-x64.tar.gz` 또는 `dist/ein-linux-arm64.tar.gz`가 생깁니다. 압축을 푼 폴더에서 `sh install.sh`로 설치하세요. 패키지는 빌드한 OS와 CPU에서만 설치됩니다.

## 처음 설치한 뒤 기억 가져오기

터미널에서 `ein setup`을 열면 Codex·Claude Code·Antigravity 중 가져올 도구를 고를 수 있습니다. 기억만 가져오거나 나중에 다시 검토하려면 `ein setup --memory`를 실행하세요. 추가로 살펴볼 작업 폴더도 지정할 수 있습니다.

```sh
ein setup --memory ~/work/shop-api ~/work/shop-web
```

아인은 선택한 도구의 로컬 기억 파일과 사용자 발화를 읽습니다. 대화에서는 한국어·영어로 명시한 선호, 이유가 있는 결정, 확인된 반복 문제의 해결책을 찾아 원문과 출처를 보여줍니다. 설치돼 있어도 읽을 자료가 없는 도구는 후보가 생기지 않습니다.

폴더마다 기존 또는 새 프로젝트 ID를 입력하세요. 두 폴더에서 같은 ID를 선택하면 프로젝트 기억을 공유합니다. Enter를 누르면 폴더 전용으로 쓸 수 있습니다. `shop@commerce`는 새 프로젝트 `shop`을 `commerce` 그룹 아래에 만듭니다.

마지막 화면에서 저장할 번호를 한 번에 선택합니다. `기본`은 폴더에 둘 기존 기억을 선택하고, `기본 +2,5`는 두 후보를 추가합니다. `보기 2`로 본문을 펼치거나 `범위 2 group:commerce`로 저장 범위를 바꾼 뒤 선택할 수 있습니다. Enter로 취소하면 폴더 연결과 기억을 저장하지 않습니다.

등록된 프로젝트 폴더에서 `ein history search --query "배포 순서"`를 실행하면 Codex, Claude, Antigravity(`agy`)에 남긴 현재 프로젝트의 사용자 요청을 함께 검색합니다. 각 결과에는 요청 원문과 실행기, 원본 파일의 줄 번호 또는 대화·턴 식별자가 표시됩니다. 기억으로 저장한 적이 없는 질문도 찾을 수 있습니다.

Antigravity는 읽을 수 있고 프로젝트 폴더를 확인할 수 있는 사용자 요청만 검색합니다. 암호화된 이력이나 사용자 요청 원문 없이 미리보기만 있는 색인은 건너뛰며, 같은 프로필에 읽을 수 있는 대화 로그가 있으면 계속 검색합니다.

## 소스에서 첫 Slack 이벤트 받아 보기

Bun이 설치되어 있다면 저장소 루트에서 아래 명령으로 예제를 바로 실행해 볼 수 있습니다. 로컬 예제 파일을 사용하므로 Slack 계정이나 API 토큰이 없어도 동작합니다.

```sh
bun install --frozen-lockfile
EIN_CONFIG=examples/config.json bun run ein check
EIN_CONFIG=examples/config.json bun run ein replay < examples/events.jsonl
```

`check` 명령이 `Ein 설정을 확인했습니다 (오프라인).`을 출력하면 설정을 정상적으로 읽은 것입니다. `replay`는 예제 이벤트 5건을 읽어 봇 멘션(`mention`), 같은 스레드의 후속 질문(`own-thread`), 답글에 달린 이모지 반응(`reaction`)을 한 줄씩 출력합니다. 배포본으로 설치한 경우에는 압축을 푼 폴더에서 `bun run ein` 대신 `ein`을 입력해 실행할 수 있습니다.

## 내 Slack에 연결하기

이미 설치한 환경에서 연결이 끊기거나 작업이 시작되지 않으면 `ein doctor`를 실행하세요. 설정과 권한, Slack 연결, Herdr 서버, 실행기, Sniffer, Cue를 항목별로 점검하고 필요한 조치를 표시합니다. 명령이 실패한 위치를 확인하려면 `ein --debug check`처럼 명령 앞에 `--debug`를 붙이세요. [진단 결과 읽기](docs/slack-cli.md#설치와-연결-진단)

아래 명령은 배포본 설치 기준입니다. 소스에서 실행할 때는 저장소 루트에서 `ein` 대신 `bun run ein`을 사용하세요.

```sh
ein setup
```

안내에 따라 Slack 앱을 새로 만들거나 기존 앱을 고른 뒤, 앱 토큰(`xapp-`)과 봇 토큰(`xoxb-`)을 입력하고 Ein에게 확인 코드를 DM으로 보냅니다. 터미널에서 소유자 계정을 확인하면 Ein이 같은 DM에 **“연결됐어요”**라고 답장을 보냅니다. 설정 도중 멈췄다면 `ein setup --status`로 현재 단계를 확인하고 `ein setup`으로 이어서 진행할 수 있습니다.

Claude Code에서 `/ein-setup`, Codex에서 `$ein-setup`을 입력해 진행할 수도 있습니다. 저장소 없이 어느 폴더에서든 동작하고, 에이전트가 단계별로 안내하며, 토큰은 내 터미널에서 직접 비공개로 입력합니다. [온보딩 스킬](.agents/skills/ein-setup/SKILL.md)

**DM 수신 확인**: `ein listen`을 실행한 상태에서 Ein에게 새 DM을 보내면, 터미널에 `INBOUND dm`으로 시작하는 줄과 메시지 본문이 출력됩니다.

### 지금 열어 둔 에이전트와 대화하기

| 원하는 사용 방식 | 시작 방법 |
| --- | --- |
| Slack에서 현재 에이전트와 대화 | 처음 한 번 `ein setup --slack`으로 Slack을 연결합니다. 에이전트와 같은 작업 폴더의 다른 터미널에서 `ein slack connect --pane w1:p2`를 실행하세요. `w1:p2`는 `herdr agent list`에 나온 실제 Codex 또는 Claude Code pane ID로 바꿉니다. Antigravity는 pane 연결을 지원하지 않으므로 `ein run agy`로 시작한 세션에서 아래 `--session` 방식으로 연결하세요. |
| CLI에서 서브 에이전트에 위임 | 현재 에이전트에 “이 폴더에서 `ein orchestration enable codex`를 실행하고, 앞으로 나눌 수 있는 작업은 위임해 줘”라고 요청하세요. Slack 설정 없이 쓸 수 있습니다. |
| Slack 대화 중에도 위임 | 같은 작업 폴더에서 위 두 기능을 켜세요. 연결된 에이전트가 `ein task "테스트 실패 원인을 조사해 줘"`로 자식 에이전트의 결과를 받아 원래 DM이나 스레드에 답합니다. |

herdr 밖에서도 연결할 수 있습니다. 같은 작업 폴더에서 `ein slack connect --session my-agent`를 실행해 둔 뒤, 열려 있는 에이전트에 “`ein slack next --session my-agent`로 메시지를 기다리고 답한 뒤 다시 기다려 줘”라고 요청하세요. 폴더의 위임 설정은 `ein orchestration status`로 확인하고 `ein orchestration disable`로 끕니다. [세션 연결 및 재시작 방법](docs/slack-cli.md#열어-둔-에이전트와-slack-대화하기)

위임한 작업이 끝날 때까지 메인 에이전트가 기다리지 않고 바로 다음 Slack 요청을 받으려면 온보딩이나 설정에서 **Task Verification**을 켜세요. 연결된 에이전트가 `ein slack delegate`로 목표와 완료 조건을 넘기면, 백그라운드의 Task Runner가 작업 실행·완료 조건 검수·필요 시 보완 재작업을 마친 뒤 원래 DM이나 스레드에 대신 답장합니다. Antigravity가 메인 세션이면 Ein 설정의 `taskVerification.verifierRunner`를 `codex`나 `claude`로 지정하세요. Antigravity는 읽기 전용 검수기로 실행할 수 없습니다. [Task Verification 상세 가이드](docs/task-verification/README.md) · [활성화와 모델 설정](docs/slack-cli.md#task-verification)

### Slack에서 프로젝트 작업 맡기기

1. Mac에 `herdr`와 사용할 실행기(`claude`, `codex` 중 하나)를 설치해 `PATH`에서 찾을 수 있게 준비합니다.
2. `ein setup`을 마친 뒤 작업할 프로젝트 폴더에서 `ein project connect`를 실행합니다. 실제 경로와 프로젝트 ID를 확인하고 Slack 전체에서 사용할 실행기를 고르세요. DM만 쓰려면 전용 채널 질문에서 Enter를 누르면 됩니다. 채널에서도 작업하려면 채널 상세 정보의 ID를 입력하고 Ein을 채널에 초대하세요. 아래 명령은 같은 선택을 질문 없이 저장합니다.

   ```sh
   ein project connect --id ein --runner codex --channel C0123456789 --yes
   ```

   `--channel`을 생략하면 채널을 추가하지 않으며, 기존 프로젝트의 전용 채널은 그대로 유지됩니다.
3. `ein check`로 설정에 오류가 없는지 확인합니다.
   - 온보딩 과정에서 `herdr` 서버 준비를 건너뛰었거나 Mac을 재시작했다면 서버부터 먼저 띄워 주세요. [herdr 서버 시작 방법](docs/slack-cli.md#작업-세션과-slack-답변-연결)
   - `ein listen`이 켜져 있다면 `Ctrl-C`로 끈 뒤 `ein orchestrate`를 실행합니다. 두 명령을 동시에 켜 두면 Slack 이벤트가 두 연결로 나뉘어 전달됩니다.
4. 소유자 계정으로 Ein에게 `project:ein 테스트 결과를 확인해 줘`라고 DM을 보내면 등록된 폴더에서 작업을 시작하고 같은 DM에 결과를 답합니다. 작업 중인 세션 화면을 보려면 다른 터미널에서 `herdr session attach ein`을 실행해 `ein setup --status`에 나온 워크스페이스를 선택하세요.

Task Verification을 켜고 `ein orchestrate`를 다시 시작하면 프로젝트에 위임한 작업도 파일 검사와 정성 기준에 따른 독립 검수를 거칩니다. 보완이 필요하면 최대 두 번 재작업하고 원래 DM이나 스레드에 결과를 답합니다. [검수 설정과 동작](docs/task-verification/README.md)

연결한 전용 채널에서는 Ein을 멘션하기만 하면 `project:ein` 지정을 생략할 수 있습니다. [전체 설정 예제](examples/config.json)
