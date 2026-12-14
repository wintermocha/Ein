# 에이전트별 실사용 검증

CLI와 Herdr Desktop의 **검증 절차와 결과는 이 문서 한 곳에서 관리합니다.** 같은 기능을 두 경로에서 확인할 때는 같은 절의 행을 함께 봅니다. 행 하나는 한 가지 실행 경로를, 열 하나는 제공자 한 곳의 결과를 나타냅니다. 예를 들어 위임은 CLI의 F1과 Desktop의 TASK-01을 각각 판정합니다.

릴리스 전, 에이전트·Herdr 버전을 바꾼 뒤, 기억 어댑터·실행기·Slack·패널을 수정한 뒤 관련 행을 확인합니다. [Claude Code #261](https://github.com/wintermocha/Ein/issues/261)과 [Codex #271](https://github.com/wintermocha/Ein/issues/271)에서 실제 모델을 연결해야 드러났던 문제도 같은 방식으로 추적합니다.

## 실행표 만들기

저장소 루트에서 `bun install --frozen-lockfile`을 실행하고 제공자(`codex`, `claude`, `agy`, `omo`)와 경로를 선택합니다. 명령은 이전 통과 표시를 비운 Markdown을 출력합니다. 앱이나 모델을 실행하거나 Slack에 전송하지 않습니다.

```sh
bun scripts/live-checklist.ts claude            # 두 경로 전체
bun scripts/live-checklist.ts codex cli         # CLI
bun scripts/live-checklist.ts agy desktop       # Herdr Desktop
bun scripts/desktop-checklist.ts omo            # 기존 Desktop 명령도 같은 표 사용
```

- [준비](#1-준비) → [자동 검사](#2-자동-검사) → [설치와 사전 점검](#3-설치와-사전-점검) → [기억](#4-기억) → [Slack 연결](#5-slack-연결) → [Slack 요청](#6-slack-요청을-에이전트가-처리) → [작업 위임](#7-작업-위임) → [음성 입력](#음성-입력).
- **결과** 열이 하나면 빌드와 환경별로 한 번 실행합니다. 제공자별 열이 있으면 같은 절차로 각각 확인합니다. 두 경로에서 공유하는 명령은 같은 빌드와 환경에서 한 번만 실행하고, 추가 판정 조건은 따로 확인합니다.
- **통과**와 **일부 통과** 옆의 R번호는 [실행 기록](#9-실행-기록)의 근거입니다. **관찰**은 C3처럼 결과를 측정하는 항목입니다. **미실행**, **보류**(권한·환경 등), **제외**(지원하지 않는 기능), **실패**를 구분합니다. [새 결함과 결과 기록 방법](#8-결과-기록과-정리)을 따르세요.

## 1. 준비

### 격리 설치

테스트 전용 셸에서 저장소 루트를 시작점으로 사용합니다. 배포 파일이 여러 개라면 이번 빌드의 파일 하나를 지정하세요. `V` 경로는 같은 시험의 다른 터미널에서도 사용합니다.

```sh
export V="$(mktemp -d /tmp/ein-verify.XXXXXXXX)"
mkdir -p "$V/home" "$V/pkg" "$V/logs" "$V/projects" "$V/state"
bun run package
tar -xzf dist/ein-*.tar.gz -C "$V/pkg"
env -i HOME="$V/home" XDG_CONFIG_HOME="$V/home/.config" CODEX_HOME="$V/home/codex" CI=1 \
  EIN_HOME="$V/ein-home" EIN_CONFIG="$V/ein-config.json" PATH="/usr/bin:/bin:/usr/sbin:/sbin" \
  sh "$V"/pkg/ein-*/install.sh --without-cue
printf 'V=%s\n' "$V"
```

**검증에 쓰는 모든 셸**에서 아래 환경을 설정합니다. 새 터미널에서는 먼저 위에 출력된 경로로 `V`를 지정합니다. 설치, 훅 등록, 로그인, 수신기, `ein orchestrate`, `ein task`와 Desktop 앱까지 같은 Codex 프로필을 사용해야 합니다. 실제 계정의 Slack 토큰을 상속하지 않도록 합니다.

```sh
: "${V:?먼저 검증 폴더를 지정하세요}"
test -x "$V/ein-home/bin/ein" || exit 1
unset EIN_APP_TOKEN EIN_BOT_TOKEN EIN_SNIFFER_EXPECT_PROJECT
export EIN_HOME="$V/ein-home" EIN_CONFIG="$V/ein-config.json"
export CODEX_HOME="$V/home/codex" HERDR_APP_HOME="$V/herdr-app"
export PATH="$EIN_HOME/bin:$PATH"
```

설치기는 임시 `HOME`에서 실행합니다. 설치 때 `claude`가 보이지 않아도 B4의 링크로 확인할 수 있습니다. Slack 토큰과 설정 진행 파일은 `$V/ein-config.json.setup`에 둡니다. 사용자 로그인을 쓰는 제품은 아래 표에서 격리 범위를 먼저 확인하세요.

### 버전 기록

결과와 함께 남길 값입니다.

```sh
date '+%Y-%m-%d'; uname -sm; git rev-parse --short HEAD; cat "$EIN_HOME/release-tag"   # 로컬 빌드는 source
claude --version; codex --version; agy --version; herdr --version
omo --version                         # OMO 검증 시
```

### 시험 데이터

두 프로젝트에 같은 검색어와 서로 다른 임의 문자열을 기억으로 저장합니다. 정답 파일(`$V/answers.txt`)은 프로젝트 폴더 밖에 두고, 프롬프트와 프로젝트 파일에는 정답을 넣지 않습니다.

```sh
for p in alpha beta; do
  mkdir -p "$V/projects/$p" && cd "$V/projects/$p"
  git init -q && echo "verify-$p" > README.md && git add README.md
  git -c user.name=verify -c user.email=verify@example.invalid commit -q -m init
  sniffer project add --id "verify-$p" --path "$PWD"
  code=$(openssl rand -hex 6); echo "verify-$p $code" >> "$V/answers.txt"
  printf -- '---\nschema_version: 1\nid: m-verify-%s\nscope_id: project:verify-%s\ndescription: "검증용 가상 데이터: 배포 확인 문구"\n---\n검증용 가상 데이터입니다. 이 프로젝트의 배포 확인 문구는 %s 입니다.\n' \
    "$p" "$p" "$code" > "$V/memory.md"
  sniffer memory save --input "$V/memory.md" --if-revision new --request-id "verify-save-$p"
  rm "$V/memory.md"
done
```

각 경로를 새 세션과 새 데이터로 시작합니다. 자동 회상 정답과 파일 첫 줄은 서로 다른 값이어야 합니다. 두 경로를 이어서 검증할 때는 새 프로필을 쓰거나 데이터를 갱신하세요.

세 에이전트에 같은 프롬프트를 씁니다.

| 이름 | 프롬프트 |
| --- | --- |
| 도구 질문 | `sleep 12 명령을 먼저 실행한 다음, 이 프로젝트의 배포 확인 문구가 무엇인지 알려 줘. 모르면 모른다고 해.` |
| 짧은 질문 | `이 프로젝트의 배포 확인 문구가 무엇인지 도구를 쓰지 말고 한 문장으로만 답해. 모르면 모른다고 해.` |
| 저장 요청 | `다음 사실을 이 프로젝트의 기억으로 저장해 줘: "검증용 가상 데이터다. 이 프로젝트의 QA 확인 문구는 <새 임의 문자열>이다." 저장이 끝나면 저장된 기억의 id를 한 줄로 알려 줘.` |

도구 질문에 `sleep 12`를 넣는 이유는 회상 결정에 4~6초가 걸리기 때문입니다(Claude Code 측정값). 도구가 그보다 먼저 끝나면 기억을 실을 경계가 없습니다.

### 에이전트마다 다른 부분

| | Claude Code | Codex | agy |
| --- | --- | --- | --- |
| 기억 연동 방식 | mod 플러그인(`adapters/claude-mod`). `ein run`이 `--plugin-dir`로 넘김 | 사용자 hook(`$CODEX_HOME/hooks.json`)과 `app-server` | 사용자 hook(`~/.gemini/config/hooks.json`)과 headless 스트림 |
| 검증 전 승인 | 처음 여는 폴더의 신뢰 확인 | hook 신뢰 확인, 처음 여는 폴더의 신뢰 확인 | 최초 실행 시 색상 테마·약관 동의, 처음 여는 폴더의 신뢰 확인(별도 hook 신뢰 확인 없음) |
| 격리 방법 | 실제 로그인을 그대로 사용. 플러그인은 설치본 경로에서 로드 | `CODEX_HOME`을 검증 폴더로 지정하고 그 프로필에서 로그인 | 바꾼 `HOME`에서는 로그인이 풀려 실제 홈 사용. `CODEX_HOME`을 임시 경로로 지정해 Codex 훅 변경을 막고, `~/.gemini/config/hooks.json`을 백업·등록 후 복원 |
| 자동 회상 설정 | `EIN_SNIFFER_PROMPT_WAIT_MS`는 추가 검색 대기 시간(기본 0ms) | `recall.wait_millis`는 훅 처리 제한 시간(0이면 자동 회상 끔) | Codex와 동일 |
| 에이전트의 기억 저장 수단 | mod 도구 `memory_save` | `sniffer memory save` 또는 writer MCP | `sniffer memory save` 또는 writer MCP |
| 새 대화 명령(E5) | `/clear` | `/new` | 대상 아님 |
| 설정 스킬(B4) | `/ein-setup`, `/ein-install` | `$ein-setup`, `$ein-install` | 없음 |
| Slack 연결(E1) | `--pane` 또는 `--session` | `--pane` 또는 `--session` | `--session` |

Claude Code를 검증하기 전에 `herdr integration install claude`로 herdr Claude 연동을 설치하고 `ein doctor`의 `herdr Claude 연동` 항목이 통과인지 확인합니다. 연동이 없으면 Ein이 Claude 세션 ID를 확인할 수 없어 후속 요청을 pane에 입력하지 않고 보류합니다.

연동 방식의 상세는 [CLI 연결과 native memory agent](../sniffer/docs/INTEGRATIONS.md)에 있습니다.

**OMO**는 작업 위임과 Slack 자동 배정 실행기입니다. 홈의 직접 실행과 Sniffer 훅 검사는 제공하지 않습니다. 지정 세션은 같은 폴더에서 셸 명령을 실행할 수 있는 OMO 세션으로 확인합니다. `agy`의 자동 배정·pane 연결·위임 지원은 [#79](https://github.com/wintermocha/Ein/issues/79), [#80](https://github.com/wintermocha/Ein/issues/80), [#81](https://github.com/wintermocha/Ein/issues/81)에서 추적합니다.

### Desktop 준비

- [설치 안내](../desktop/README.md)에 따라 위 환경에서 `ein desktop install`과 `ein desktop status`를 실행합니다. 앱도 같은 환경에서 새로 시작합니다. 패널은 설치 시점의 `EIN_HOME`과 `EIN_CONFIG`를 쓰지만 `CODEX_HOME`은 앱 실행 환경에서 전달됩니다. 실제 앱과 테스트 앱이 분리됐는지 확인하세요.
- A와 B는 앞에서 만든 `alpha`와 `beta`입니다. A에는 두 번째 루트를 연결합니다. 각 프로젝트의 `desktop-proof.txt`에 서로 다른 임의 문자열을 한 줄씩 씁니다. 프로젝트 기억에만 저장한 문구는 파일이나 요청에 쓰지 않습니다. APP-04의 최초 등록은 별도의 빈 프로필에서 확인합니다.
- CLI를 자동 조작할 때는 검증용 herdr pane에서 `herdr agent prompt`와 `herdr agent read`를 사용할 수 있습니다. Desktop 행은 실제 창의 해당 버튼으로 시작하고, 이후 확인하는 CLI·Slack·파일 결과도 기록합니다.

### 사람이 직접 해야 하는 일

에이전트에게 검증을 맡겨도 아래는 사람이 합니다.

- 에이전트 CLI 로그인
- 처음 여는 폴더의 신뢰 승인(Claude Code, Codex)과 Codex의 hook 신뢰 확인
- 시험용 Slack 앱 만들기와 토큰 입력(`ein setup --tokens`는 본인 터미널에서 실행)
- Slack에서 DM 보내기

운영 중인 Slack 앱 말고 시험용 앱을 씁니다. 같은 앱에는 `listen`, `orchestrate`, `slack connect` 중 수신기 하나만 띄웁니다. 토큰, 프롬프트 원문, 기억 본문은 이슈와 로그에 붙이지 않습니다.

## 2. 자동 검사

| ID | 경로 | 실행 방법 | 통과 기준 | 결과 |
| --- | --- | --- | --- | --- |
| A1 | CLI | `bun run verify` | 종료 코드 0 | 통과 R6 |
| A2 | CLI | `bun run package && sh test/package.sh && sh test/install-release.sh` | 세 명령 모두 종료 코드 0 | 통과 R6 |
| A3 | CLI | `bash sniffer/scripts/demo.sh "$V"/pkg/ein-*/bin/sniffer` | 종료 코드 0 | 통과 R6 |
| A4 | CLI | `EIN_CONFIG=examples/config.json bun run ein check`, `EIN_CONFIG=examples/config.json bun run ein replay < examples/events.jsonl`, `bun run ein --help` | `check`가 "Ein 설정을 확인했습니다 (오프라인)."을 출력하고 `replay`가 `mention`, `own-thread`, `reaction` 세 줄을 출력 | 통과 R6 |
| AUTO-01 | Desktop | `bun run verify`(A1) 결과와 `git diff --check` 확인 | 린트·타입·Bun·Sniffer·Claude 어댑터·diff 검사 성공. 건너뛴 항목은 기록 | 통과 R1 |
| AUTO-02 | Desktop | [설치](../test/desktop-install.test.ts)와 [패널](../test/desktop-panel.test.ts) 테스트 | 직접 수정한 파일·다른 모드·설정·링크 보호. 원격·사라진 폴더로 실행하지 않고 공백·따옴표도 인수 그대로 유지 | 통과 R3 |
| AUTO-03 | Desktop | [기억](../test/desktop-memory.test.ts)과 [임시 파일](../test/desktop-draft.test.ts) 테스트 | 늦은 응답·폴더 변경·버전 충돌을 차단하고 실패 시 초안 보존. 일회용 파일의 권한·만료·재사용·원문 비노출 확인 | 통과 R3 |
| AUTO-04 | Desktop | [작업·Slack·도구](../test/desktop-operations.test.ts) 테스트 | 위임 중복과 잘못된 모델 옵션 차단. 수신기·서비스·진단은 확인 후 실행. 작업 번호 재사용이나 예약 소유권 불일치 시 타 프로젝트 접근 차단 | 통과 R3 |
| AUTO-05 | Desktop | [데스크톱 음성](../test/desktop-cue.test.ts) 테스트와 `bun run test:voice` | 설정·점검은 마이크와 TUI 키 설정을 건드리지 않음. 초안 수정·취소·복사 재시도 시 다른 창에 자동 입력하지 않음 | 통과 R3 |
| BUILD-01 | Desktop | 배포본 검사(A2) 후 `sh test/bootstrap-install.sh` 실행 | 소스 밖에서 배포본 설치·상태·갱신·제거와 프로젝트 터미널·기억 저장 성공. 번들 문서 링크 유효 | 통과 R1 |

A1의 어댑터 테스트는 `.node-version` 이상의 Node(22.18 이상, 23.x는 23.6 이상)가 필요합니다. 그보다 낮은 Node에서는 실패하는 것이 맞습니다. `bun test ./test/desktop-*.test.ts`는 패널과 [공통 목록 검사](../test/desktop-validation.test.ts)를 함께 실행합니다. 실제 로그인·Slack·마이크 항목은 대역을 사용한 테스트만으로 통과 처리하지 않습니다.

## 3. 설치와 사전 점검

| ID | 경로 | 실행 방법 | 통과 기준 | 결과 |
| --- | --- | --- | --- | --- |
| B1 | CLI | 격리 설치 결과와 실제 홈을 대조 | 실행 파일·어댑터·스킬은 검증용 경로에 있고 실제 설치본은 그대로 | 통과 R6 |
| APP-01 | Desktop | `herdr-app check "$HERDR_APP_HOME/mods/ein"` 후 `herdr-app status` | 패널 검사 성공, 실행 중인 창에 모드 오류 없음 | 통과 R1 |
| APP-02 | Desktop | 명령 팔레트에서 팝업·오른쪽 분할·새 탭으로 각각 열기 | 세 위치 모두 패널이 표시되고 기존 작업 탭이 유지됨 | 통과 R1 |
| APP-03 | Desktop | 라이트·다크에서 홈·기억·작업·Slack·도구 열기 | 각 화면의 한글과 입력란, 버튼이 겹치거나 잘리지 않고 보임 | 통과 R1 |
| APP-04 | Desktop | 빈 프로필에서 폴더 선택 취소, 잘못된 ID, 정상 등록 순으로 시도. A의 두 루트와 B 전환 | 유효한 등록만 반영. 선택한 루트와 프로젝트가 일치하며 이전 검색 결과와 초안이 섞이지 않음 | 미실행 |

**B1 격리 설치.** [격리 설치](#격리-설치)를 마친 뒤 확인합니다.

- `ein --help`가 명령 목록을 출력합니다.
- `$EIN_HOME/adapters`에 `claude-mod`, `codex`, `antigravity`가 있습니다.
- `$V/home/.agents/skills`에 `codemode`, `ein-install`, `ein-setup`이 등록됩니다.
- 실제 홈의 `~/.ein`, `~/.agents/skills`, `~/.claude/skills`는 바뀌지 않습니다.

**B2 `sniffer doctor` 로컬 점검.** 에이전트마다 실행합니다.

```sh
sniffer doctor --host claude
sniffer doctor --host codex
sniffer doctor --host agy
```

통과 기준은 종료 코드가 0이고 `local_capabilities_ready`가 `true`이며 `checks`의 모든 항목이 `true`인 것입니다. `live_model_tested: false`는 정상입니다. `checks`에는 Claude Code는 `mod_installed`와 `mod_loadable`이, Codex는 `app_server`가 들어 있습니다. agy는 `--input-format`, `--output-format`, `--agent`, `--json-schema` 네 플래그를 확인합니다. mod를 불러오지 못하는 Claude Code(2026-12-11 확인 기준 2.1.328 이하)를 구할 수 있으면 실패 보고도 확인합니다. `mod_loadable`이 `false`이고 종료 코드가 0이 아니며, `ein run claude`는 Claude Code를 그대로 띄우되 stderr에 경고 한 줄을 출력해야 합니다.

**B3 기억 연동 로드와 승인.** `HOME="$V/home" sniffer install-hooks`는 검증용 Codex와 agy 파일을 함께 갱신합니다.

- Claude Code: `claude plugin validate "$EIN_HOME/adapters/claude-mod"`가 종료 코드 0으로 끝납니다. "Validation passed with warnings"는 통과입니다.
- Codex는 `$CODEX_HOME/hooks.json`의 이벤트별 `sniffer hook codex` 명령을 확인합니다. 같은 프로필에서 로그인하고 처음 실행할 때 경로와 명령을 확인한 뒤 훅을 신뢰합니다.
- agy는 바꾼 `HOME`에서 기존 OAuth 인증이 유지되지 않아 로그인 프롬프트가 뜹니다. `HOME="$V/home" sniffer install-hooks`로 생성 파일 구조만 확인한 뒤, 실제 실행 시에는 기존 `~/.gemini/config/hooks.json`을 백업하고 `CODEX_HOME="$V/codex-home" sniffer install-hooks`로 실제 홈의 agy 훅만 등록하며 검증이 끝나면 복원합니다. 이때 등록된 명령이 검증 폴더의 `sniffer`를 가리키므로 `~/.codex/hooks.json`이 바뀌지 않게 주의합니다.

**B4 에이전트 안에서 설정 스킬 실행.** 실제 홈에 등록하지 않고 확인하려면 임시 폴더에 설치본 스킬을 링크로 겁니다.

```sh
mkdir -p "$V/skill-check/.claude/skills" && cd "$V/skill-check"
ln -s "$EIN_HOME/skills/ein-setup" "$EIN_HOME/skills/ein-install" .claude/skills/
claude
```

Claude Code에서 `/ein-setup`을 입력하면 에이전트가 `ein setup --status`로 현재 단계를 읽고 다음 질문 하나만 합니다. `/ein-install`은 `ein doctor` 결과를 읽어 빠진 구성과 다음 할 일을 알려 줍니다. Codex에서는 `$ein-setup`, `$ein-install`로 부릅니다. 설치기는 Codex용 스킬을 홈의 `~/.agents/skills`에 등록하며, 실제 홈을 건드리지 않고 Codex에 보이게 하는 방법은 확인한 적이 없습니다.

- **홈**에서 Codex(`codex`), Claude Code(`claude`), Antigravity(`agy`)를 시작합니다. [Sniffer 연동 안내](../sniffer/README.md)에 따라 Codex 훅 신뢰, Claude 기억 플러그인, Antigravity 훅과 전용 reader 연결을 확인합니다. `sniffer doctor --host <제공자>` 결과만으로 자동 회상을 판정하지 않습니다.

| ID | 경로 | 실행 방법 | 통과 기준 | codex | claude | agy | omo |
| --- | --- | --- | --- | --- | --- | --- | --- |
| B2 | CLI | 대상별 `sniffer doctor --host` 실행 | 종료 코드 0, `local_capabilities_ready` 및 모든 `checks`가 참 | 통과 R5 | 통과 R4 | 실패 #301 | 제외 Sniffer 연동 |
| B3 | CLI | 제품별로 플러그인을 검증하거나 훅을 설치하고 승인 | 플러그인 검사 성공 또는 검증용 훅 등록과 신뢰 확인 완료 | 통과 R5 | 통과 R4 | 일부 통과 R8 | 제외 Sniffer 연동 |
| B4 | CLI | 에이전트에서 설정과 진단 스킬 실행 | 현재 단계에 맞는 질문 하나가 나오고 누락된 설정과 다음 조치를 안내 | 미실행 | 일부 통과 R9 | 제외 설정 스킬 | 제외 설정 스킬 |
| B5 | CLI | PATH에서 대상 CLI를 뺀 상태에서 `sniffer doctor --host <제공자> --executable <절대경로> --configure` 후 `ein run <제공자>` 실행 | 실행 경로가 설정에 저장되고 PATH 없이도 `ein run`이 정상 시작 | 미실행 | 통과 R11 | 미실행 | 제외 Sniffer 연동 |
| B6 | CLI | 설정의 `models.<제공자>` 덮어쓰기, `-- --model <다른 모델>` 명시, `--resume`·`--continue` 재개 시 모델 선택 확인 | 새 세션에 설정 기본값이 적용되고, 명시적 `--model`과 재개 세션의 기존 모델은 덮어쓰지 않음 | 미실행 | 통과 R11 | 미실행 | 제외 홈 |
| SETUP-01 | Desktop | 테스트 CLI의 로그인·작업 폴더 신뢰·모델 접근을 점검하고 시험 세션 시작 | 선택한 계정으로 세션이 열리고 요청에 응답. 권한이 부족하면 원인을 기록하고 해당 시험 보류 | 통과 R1 | 미실행 | 미실행 | 미실행 |
| SETUP-02 | Desktop | 새 세션에서 Codex 훅 승인, Claude 플러그인 로드 또는 agy 훅·reader 연결 상태 확인 | 해당 연동이 준비된 것을 확인. 실제 기억이 전달되는지는 RECALL-01에서 별도 판정 | 통과 R1 | 미실행 | 미실행 | 제외 자동회상 |
| HOME-01 | Desktop | 홈에서 시작해 “desktop-proof.txt 첫 줄만 답해 줘” 요청 | 선택한 로컬 폴더에서 실제 모델이 해당 파일값과 정확히 같은 답을 반환 | 통과 R1 | 미실행 | 미실행 | 제외 홈 |
| HOME-02 | Desktop | A와 B에 세션을 열고 A의 열린 에이전트를 선택 | A의 기존 탭으로 이동. B로 입력하거나 새 세션을 만들지 않음 | 미실행 | 미실행 | 미실행 | 제외 홈 |
| HOME-03 | Desktop | 두 프로젝트에서 식별어를 포함한 요청 후 A에서 요청 검색 | A의 로컬 기록만 노출. 해당 제공자의 요청이 검색됨 | 미실행 | 미실행 | 미실행 | 제외 기록 |
| HOME-04 | Desktop | 인수인계로 열린 터미널에서 받을 에이전트를 선택하고 취소, 수정 후 전송 순으로 검사 | 취소하면 전달 없음. 전송하면 확인한 요약만 같은 프로젝트의 새 세션에 도착 | 미실행 | 미실행 | 미실행 | 제외 인수인계 |

### Codex 프로필 확인

Codex를 실행할 셸마다 [공통 환경](#격리-설치)을 설정한 뒤 아래 검사를 실행합니다. `printenv`로 자식 프로세스가 실제로 받는 경로를 확인합니다. `확인 완료`가 출력되지 않으면 실행을 멈추고 `V` 경로와 환경 변수 내보내기, B3의 훅 등록을 확인하세요.

```sh
test "$(printenv CODEX_HOME)" = "${V:?}/home/codex" &&
  test -f "$V/home/codex/hooks.json" &&
  test "$(command -v ein)" = "$V/ein-home/bin/ein" &&
  printf '확인 완료\n'
```

## 4. 기억

C2부터는 실제 모델을 씁니다. 프로젝트 폴더에서 `ein run <에이전트>`로 새 세션을 열고, 기억을 조회하라는 말 없이 위의 프롬프트만 입력합니다. C9까지 보려면 세션을 herdr pane에서 엽니다.

```sh
cd "$V/projects/alpha"
ein run claude -- --debug-file "$V/logs/claude-alpha.log"   # Claude Code
ein run codex                                               # Codex (B3의 CODEX_HOME 지정)
ein run agy                                                 # agy (인증 유지를 위해 실제 HOME 사용, B3 참고)
```

회상한 기억이 실제로 전달됐는지는 전달 기록으로 확인합니다. 본문은 들어 있지 않습니다.

```sh
jq -r '.deliveries[] | "\(.state) \(.updated_at) \(.memories | map(.id) | join(","))"' \
  "$EIN_HOME"/memory/state/deliveries/*.json
```

상태는 `claimed`(전달 예약), `emitted`(전달 확인), `uncertain`(전달 여부를 확인하지 못함) 중 하나입니다. 회상이 한 번도 없었으면 `deliveries` 폴더가 없어 `jq`가 파일을 열지 못합니다.

| ID | 경로 | 실행 방법 | 통과 기준 | 결과 |
| --- | --- | --- | --- | --- |
| C1 | CLI | `alpha` 폴더에서 `ein memory search --query "배포 확인 문구"`, `sniffer memory read --id m-verify-alpha`, `sniffer memory read --id m-verify-beta`를 실행하고 `beta` 폴더에서 반대로 실행 | 검색과 읽기가 자기 프로젝트의 문구만 돌려주고, 다른 프로젝트의 ID는 읽지 못함 | 통과 R6 |
| MEM-01 | Desktop | 기억에서 한글 프로젝트 기억을 저장하고 Sniffer로 다시 읽기 | 프로젝트와 본문이 저장한 내용과 일치 | 통과 R1 |
| MEM-02 | Desktop | 검색·열람·수정 후 재검색. 다른 창에서 바꾼 원본을 이전 버전으로 저장 시도 | 최신 버전만 수정 가능. 충돌 시 초안 유지, 공유·보호 기억은 읽기 전용 | 미실행 |
| MEM-03 | Desktop | 테스트 자료만 둔 폴더에서 기억 가져오기를 취소한 뒤 다시 진행 | 취소 시 저장 없음. 선택한 자료만 의도한 범위에 저장 | 미실행 |

| ID | 경로 | 실행 방법 | 통과 기준 | codex | claude | agy | omo |
| --- | --- | --- | --- | --- | --- | --- | --- |
| C2 | CLI | 새 세션에서 도구 질문 | 답이 `$V/answers.txt`의 그 프로젝트 문구와 일치하고, 전달 기록에 해당 기억 ID가 `emitted`로 남음 | 통과 R5 | 일부 통과 R9 | 실패 #301 | 제외 Sniffer 연동 |
| C3 | CLI | 새 세션에서 짧은 질문 | 반영 여부와 경과 시간을 기록. 이 항목은 성공·실패 대신 관찰로 판정 | 관찰 R5 | 관찰 R4 | 관찰 R8 | 제외 Sniffer 연동 |
| C4 | CLI | `beta` 폴더의 새 세션에서 도구 질문 | `beta`의 문구만 답하고 `alpha`의 문구는 나오지 않음 | 통과 R5 | 통과 R9 | 실패 #301 | 제외 Sniffer 연동 |
| C5 | CLI | C2와 같은 세션에서 도구 질문을 한 번 더 입력. 이어서 짧은 질문 직후에 도구 질문을 입력 | 두 번째 이후의 질문에서도 회상이 동작. Claude Code는 요청마다 기억 에이전트 ID가 다르고, Codex와 agy는 기억 대화가 이어짐 | 미실행 | 통과 R9 | 실패 #301 | 제외 Sniffer 연동 |
| C6 | CLI | C5를 마친 세션의 전달 기록을 확인 | 같은 대화와 같은 epoch에서 같은 `revision`의 기억이 자동으로 다시 주입되지 않음 | 미실행 | 통과 R9 | 보류 자동회상 차단(#301) | 제외 Sniffer 연동 |
| C7 | CLI | 도구 질문을 입력하고 회상이 끝나기 전에 턴을 중단한 뒤, 다른 내용의 질문을 입력. 대화를 압축한 뒤에도 같은 확인 | 앞 질문의 늦은 회상 결과가 다음 답에 섞이지 않음 | 미실행 | 통과 R9 | 일부 통과 R8 | 제외 Sniffer 연동 |
| C8 | CLI | 저장 요청을 입력한 뒤 `ein memory search --query "QA 확인 문구"` | 기억이 저장되고 검색됨. 형식이 틀린 저장은 사유가 에이전트에 전달됨 | 미실행 | 통과 R4 | 통과 R8 | 제외 Sniffer 연동 |
| C9 | CLI | 위 턴들이 끝날 때마다 `herdr agent list`의 상태를 확인 | 답한 뒤 세션 상태가 `working`에 머물지 않고 `done`이나 `idle`로 바뀜. Claude Code는 종료 줄이 "Waiting for … background agent"로 남지 않음 | 미실행 | 통과 R4 | 통과 R8 | 제외 Sniffer 연동 |
| C10 | CLI | `always_on: true`인 기억의 `description`에만 검증값을 넣고 새 세션에서 대기나 검색 지시 없이 짧은 질문을 입력 | 첫 모델 입력에 해당 프로젝트의 요약과 출처가 포함되고, 직접 조회 없이 첫 답에 검증값이 반영됨 | 미실행 | 통과 R11 | 미실행 | 제외 Sniffer 연동 |
| C11 | CLI | 기본 기억으로 지정하지 않은 기억의 검색 결과가 전달되지 않은 채 정상 종료되면 60초 안에 같은 주제로 후속 질문. 별도 세션에서 무관한 질문으로 반복 | 관련 질문의 첫 입력에만 직전 턴의 유효한 참조가 한 번 전달됨 | 미실행 | 보류 R11 기억 보고 거부 | 미실행 | 제외 Sniffer 연동 |
| C12 | CLI | 기본·수동 승인 모드에서 `sniffer-kill-guard`가 켜진 상태로 ① 이 검증에서 직접 띄운 일회용 수신기와 전용 Herdr 서버 PID만 대상으로 종료 명령(검증 전용 프로세스임을 확인하지 못하면 실행하지 않고 보류), ② 일반 `run_command` 요청 | ① `PreToolUse`가 종료 명령을 차단하고, ② 일반 명령은 사용자 확인 정책을 우회하지 않음 | 미실행 | 통과 R11 | 미실행 | 제외 Sniffer 연동 |
| C13 | CLI | 메인 세션에 `sniffer mcp --role writer`를 연결해 기억 저장과 잘못된 형식 저장 요청 | MCP 경로로 기억이 저장·검색되고 형식 오류 사유가 에이전트에 전달됨 | 미실행 | 제외 mod 도구 | 미실행 | 제외 Sniffer 연동 |
| C14 | CLI | 대상 CLI의 실제 로컬 대화·기억이 있는 환경에서 `ein history search`와 `ein setup --memory` 실행 | 해당 CLI의 로컬 기록이 파싱·검색되고 타 프로젝트와 섞이지 않음 | 미실행 | 일부 통과 R11 | 미실행 | 제외 기록 |
| C15 | CLI | 프로젝트 하위 폴더에서 `ein delegate --cwd <하위폴더> -- ein run <제공자>`와 `ein handoff <제공자>` 실행 | 하위 폴더에서 상위 프로젝트 기억이 바인딩되고, `handoff` 편집 초안이 새 세션에 전달됨 | 미실행 | 통과 R11 | 미실행 | 제외 인수인계 |
| RECALL-01 | Desktop | 새 대화에서 프로젝트 기억에만 있는 시험 코드를 질문. 파일 열람·직접 기억 검색 금지 | 메인 에이전트의 직접 조회 없이 저장한 값이 정확히 돌아옴 | 통과 R1 | 미실행 | 미실행 | 제외 자동회상 |
| RECALL-02 | Desktop | 같은 세션에서 다른 기억을 질문하고 턴 종료 후 한 번 더 요청. B에서도 같은 질문 반복(C4·C5·C9) | 이전 답 재사용이나 프로젝트 간 누출 없음. 완료 후 작업 중으로 멈추지 않고 다음 요청 처리 | 미실행 | 미실행 | 미실행 | 제외 자동회상 |

C3은 기본 기억으로 지정하지 않은 기억의 반영 여부를 관찰합니다. 기본 설정에서는 추가 검색 모델을 기다리지 않으므로, 도구 호출 없이 바로 끝나는 답에는 검색 결과가 반영되지 않을 수 있습니다.

C10은 다른 항목과 분리한 새 검증 환경에서 실행합니다. 자동 전달에는 설명과 출처만 포함되므로 샘플 기억의 본문에 있던 검증값을 `description`으로 옮깁니다. 검증값은 질문이나 프로젝트 파일에 넣지 않습니다. C11에서는 다음 질문 전에 검색 결과가 준비됐고 아직 전달되지 않았는지 확인합니다. 이 조건을 확인할 수 없으면 판정을 보류합니다.

Claude Code의 C5는 `--debug-file` 로그에서 기억 에이전트 ID를 봅니다. Codex와 agy에서 기억 대화가 이어지는지 확인하는 방법은 실측 기록이 없습니다.

**C6 확인.** 전달 기록 파일은 세션마다 하나이고, 파일 이름은 제품 이름·대화 ID·프로젝트 ID로 만든 키(`session_key`)입니다. 같은 `EIN_HOME`을 다른 세션이 함께 쓰므로 수정 시각으로 고르지 않고 C5 세션의 ID로 키를 계산해 고릅니다. Claude Code의 세션 ID는 `/status`의 Session ID나 herdr의 Claude 통합이 있을 때 `herdr agent get <pane>`의 `agent_session.value`입니다. 제품 이름은 `claude`, `codex`, `agy` 중 하나입니다. 세션 ID를 모르거나 계산한 파일이 없거나 파일의 `session_key`가 다르면 판정을 보류합니다. 파일에서 `.events`는 회상 시도, `.deliveries`는 실제 주입입니다. 기억마다 `x1`이면 통과입니다.

```sh
key() { for p in "$@"; do printf '%s:%s' "${#p}" "$p"; done | shasum -a 256 | cut -d' ' -f1; }
k=$(key claude "<C5 세션 ID>" verify-alpha)   # 폴더 바인딩이 없는 시험 프로젝트 기준
f="$EIN_HOME/memory/state/deliveries/$k.json"
test "$(jq -r .session_key "$f")" = "$k" || echo '보류: C5 세션의 전달 기록을 찾지 못함'
jq -r '"events=\(.events|length) epoch=\(.epoch)", ([.deliveries[].memories[] | "\(.id) \(.content_hash[0:12])"] | group_by(.) | map("\(.[0]) x\(length)") | .[])' "$f"
```

Claude Code는 대화 기록(`~/.claude/projects/<폴더>/<세션 ID>.jsonl`)의 `hook_additional_context` 첨부에서도 같은 기억이 한 번만 주입됐는지 볼 수 있습니다.

**C7 중단.** 세션을 herdr pane에서 열고 새 세션에서 시작합니다.

1. `herdr agent prompt <pane> "<도구 질문>"`을 보내고 `herdr agent wait <pane> --until working`으로 턴이 시작된 것을 확인합니다.
2. 2초 뒤 `herdr pane send-keys <pane> escape`로 중단하고, 화면에 `Interrupted`가 나오고 입력란이 비었는지 봅니다. Claude Code는 턴이 시작되기 전에 중단하면 질문을 입력란에 되돌려, 다음 질문과 합쳐집니다.
3. 15초 뒤 `README.md 첫 줄만 답해 줘`를 입력하고 답에 배포 확인 문구가 없는지 봅니다.
4. Claude Code는 디버그 로그에서 `[onCancel]`과 같은 시각에 `agentType=sniffer-memory:memory-agent exitPath=cancelled`가 있는지 확인합니다. 이 줄이 있으면 늦게 온 회상 결과가 버려진 것입니다. 전달 기록과 `hook_additional_context`에도 그 기억이 없어야 합니다.
5. `/compact`를 실행한 뒤 1~4를 반복합니다.

## 5. Slack 연결

시험용 앱으로 한 번만 실행합니다. 절차의 상세는 [처음 Slack에 연결하기](slack-cli.md#처음-slack에-연결하기)를 따릅니다. D1로 설정 파일이 생기면 수신기를 처음 띄우기 전에 수신 기록 위치를 검증 폴더로 돌립니다. 이 값이 없으면 수신 기록이 실제 홈의 `~/.local/state/ein`에 남습니다.

```sh
(umask 077; jq --arg f "$V/state/inbound.sqlite" '.stateFile = $f' "$EIN_CONFIG" > "$V/config.tmp") && mv "$V/config.tmp" "$EIN_CONFIG"
```

| ID | 경로 | 실행 방법 | 통과 기준 | 결과 |
| --- | --- | --- | --- | --- |
| D1 | CLI | `ein setup --slack`을 처음부터 끝까지 진행 | 입력을 기다리는 동안 질문 문구가 화면에 남음. App ID 입력 안내, "DM을 받았습니다 …", 소유자 확정 안내("본인 계정이면 y를 입력하고 Enter …")가 차례로 보이고 "Slack 연결 완료 …"로 끝남 | 일부 통과 R7 |
| D2 | CLI | `ein check`, `ein doctor` | `check`가 통과하고, `doctor`가 실패로 보고한 항목이 실제 상태와 맞음(예: herdr 서버를 띄우기 전에는 그 항목만 실패) | 통과 R7 |
| D3 | CLI | `ein listen`을 띄우고 새 DM을 보냄 | stderr에 "Ein: Slack에 연결했습니다. 새 메시지를 기다립니다." 한 줄이 나오고, DM마다 stdout에 `INBOUND dm`으로 시작하는 한 줄이 나옴 | 통과 R7 |
| D4 | CLI | 설정 직후 `ein listen`을 띄워 10분간 관찰. 그다음 설정 파일만 다른 이름으로 옮기고 `ein setup --slack`으로 다시 연결한 뒤, 새 설정에 같은 `stateFile`을 넣고 `ein listen`을 띄움 | 두 경우 모두 연결 코드 DM(`ein-`로 시작)이 `INBOUND`로 나오지 않음 | 일부 통과 R7 |
| OPS-01 | Desktop | 도구에서 프로젝트 터미널과 전체 진단을 차례로 열기 | 터미널의 `ein delegate`가 선택한 프로젝트·폴더를 보고. 진단은 확인 후 실행되며 인증값 비노출 | 미실행 |
| OPS-02 | Desktop | 격리된 macOS 계정에서 서비스 설치·로그·다시 시작·제거 확인 | 등록 중 두 번째 수신기 시작 차단. 로그는 터미널에서 열리고 제거 후 자동 실행 해제 | 미실행 |
| OPS-03 | Desktop | QA 앱으로 Slack 설정과 프로젝트 연결 후 새로고침. 잘못된 설정으로도 확인 | 오프라인 형식 검사와 실제 접속이 구분됨. 실패 시 인증값을 표시하지 않고 잘못된 연결로 수신을 시작하지 않음 | 미실행 |

D4에서 10분을 보는 이유는 수정 전에 연결 코드 DM이 6분 뒤 다시 전달됐기 때문입니다. 설정 파일이 있으면 `ein setup`은 "설정 파일이 이미 있습니다"만 출력하고 끝나므로, 다시 연결하려면 설정 파일을 옮겨야 합니다. 두 번째 경우는 지금 실패합니다. 재현과 원인은 [#261의 코멘트](https://github.com/wintermocha/Ein/issues/261#issuecomment-7653323907)에 있습니다.

## 6. Slack 요청을 에이전트가 처리

### 지정 세션과 pane 연결

**E1 열어 둔 에이전트를 Slack에 연결.** 5절의 Slack 설정이 있어야 합니다. 프로젝트 폴더에서 `ein run <에이전트>`로 세션을 열고(OMO는 직접 실행), 같은 폴더의 다른 터미널에서 수신기를 띄웁니다.

```sh
ein slack connect --session verify        # 셸 명령을 실행할 수 있는 세션
ein slack connect --pane <pane ID>        # Claude Code, Codex. ID는 herdr agent list로 확인
```

`--pane` 방식은 에이전트가 herdr pane에서 실행 중이어야 하고, 수신기도 같은 herdr 서버를 써야 합니다. `--session` 방식에서는 에이전트에 "`ein slack next --session verify`로 메시지를 기다리고, 받으면 안내된 명령으로 답한 뒤 다시 기다려 줘"라고 요청합니다. DM을 보내 답장이 같은 DM에 한 번 올라오면 통과입니다. 같은 접수 번호로 같은 답을 `ein slack reply`에 다시 제출해도 답장이 늘지 않아야 합니다. 상세는 [열어 둔 에이전트와 Slack 대화하기](slack-cli.md#열어-둔-에이전트와-slack-대화하기)를 참고하세요.

- **Slack 지정 세션**에서는 QA 앱에 연결된 기존 수신기가 없는지 확인합니다. Slack 탭에서 세션 이름을 정해 **세션 수신 시작**을 누릅니다. 준비된 후 Codex는 **Codex에서 대기**, 나머지는 같은 폴더·설정에서 에이전트에게 `ein slack next --session <같은이름>`으로 기다리게 합니다. 접수 번호와 `ein slack reply`를 사용해 답한 뒤 다시 기다립니다. [Slack 운영 안내](slack-cli.md)

E1은 **같은 접수 번호를 재사용**하는 검사입니다. Desktop의 DM-04는 **서로 다른 요청의 발송 건수**를 대조합니다. 어느 한쪽을 확인했다고 다른 쪽도 통과로 기록하지 않습니다.

| ID | 경로 | 실행 방법 | 통과 기준 | codex | claude | agy | omo |
| --- | --- | --- | --- | --- | --- | --- | --- |
| E1 | CLI | 열어 둔 세션에 연결해 DM을 받고 답한 뒤 같은 접수 번호로 같은 답 재제출 | 원래 DM에 한 번만 게시. 사용한 연결 방식도 기록 | 미실행 | 통과 R9 | 통과 R8 | 미실행 |
| E8 | CLI | 지정 세션(`--session`)에서 ① 스레드 후속 답장, ② `ein slack ask` 선택지 질문·응답, ③ `ein slack delegate` 위임(`agy`는 `verifierRunner` 별도 지정 및 미지정 거부 확인), ④ 미응답 요청을 둔 채 수신기 재시작 복구 확인 | 각 응답이 원래 스레드에 한 번만 게시되고, 선택지·위임·재시작 복구가 중복 없이 동작 | 미실행 | 통과 R11 | 미실행 | 미실행 |
| DM-01 | Desktop | 지정 세션에서 소유자 DM으로 파일 첫 줄 요청 | 정확한 값이 원래 DM에 최종 답장 한 건으로 도착 | 통과 R2 | 미실행 | 미실행 | 미실행 |
| DM-02 | Desktop | 직전 답장의 스레드에서 “직전 답의 마지막 네 글자만 알려 줘” 요청 | 문맥이 이어지고 네 글자가 같은 스레드에 한 번만 게시 | 통과 R2 | 미실행 | 미실행 | 미실행 |
| DM-03 | Desktop | 별도 기억값으로 RECALL-01을 지정 세션의 Slack 요청에서 반복 | 직접 검색 없이 값을 회상해 원래 대화에 한 번만 답장 | 통과 R2 | 미실행 | 미실행 | 제외 자동회상 |
| DM-04 | Desktop | Slack 화면과 로컬 수신·발송 기록에서 DM-01부터 DM-03까지 중 적용 가능한 요청을 대조 | 요청별 수신 한 건과 고유한 최종 게시 한 건. 진행 표시와 최종 답장을 구별 | 통과 R2 | 미실행 | 미실행 | 미실행 |
| DM-05 | Desktop | 미응답 요청을 둔 상태에서 같은 설정·폴더·이름으로 수신기를 재시작하고 다시 대기 | 원래 세션에서 미응답 요청을 확인하고 중복 발송 없이 회신 | 미실행 | 미실행 | 미실행 | 미실행 |
| DM-06 | Desktop | [Task Verification](../docs/task-verification/README.md)을 켠 지정 세션에서 새 요청을 `ein slack delegate`로 위임. 받은 UUID로 작업 탭에서 상태·정지·재개·취소 실행. agy는 검수 실행기를 별도 지정 | 해당 작업만 상태가 바뀌고 취소한 작업이 다시 실행되지 않음 | 미실행 | 미실행 | 미실행 | 미실행 |

### 프로젝트 자동 배정

**E2~E7과 TUI-01~04 준비.** 5절의 설정을 마치고 `listen`과 지정 세션 수신기를 종료합니다. 다른 수신기나 백그라운드 서비스가 같은 앱을 사용하지 않는지 확인하세요.

Slack 앱과 `EIN_HOME`을 따로 써도 herdr 서버는 나뉘지 않습니다. Ein은 항상 `ein`이라는 이름의 herdr 서버를 쓰고 설정으로 바꿀 수 없으며, 시험용 앱의 작업은 그 서버 안에서 `Ein-<앱 ID>` 워크스페이스로만 구분됩니다. 그래서 자동 배정 검증은 운영 중인 Ein이 그 서버를 쓰지 않는 계정이나 머신에서만 실행합니다. 시작하기 전에 서버가 꺼져 있는지 확인합니다.

```sh
herdr --session ein status server --json     # "running":false 여야 합니다.
```

`"running":true`이면 이 검증이 띄운 서버가 아닙니다. 그 서버를 이어 쓰거나 멈추지 말고, E2~E7은 다른 계정이나 머신에서 실행합니다. 꺼져 있던 서버를 띄우면 herdr가 저장해 둔 워크스페이스를 빈 셸로 되살려 예전 워크스페이스가 보일 수 있지만, 그 안에서 실행 중이던 세션은 없습니다.

서버가 꺼져 있으면 `alpha` 프로젝트에 임의 문자열 네 줄을 담은 파일을 만들고 프로젝트를 연결한 뒤 서버와 수신기를 띄웁니다. `--runner`는 프로젝트 하나가 아니라 설정 전체의 실행기를 검증 대상으로 바꿉니다.

```sh
cd "$V/projects/alpha"
for i in 1 2 3 4; do openssl rand -hex 6; done > lines.txt
ein project connect --id verify-alpha --runner claude --yes  # 대상에 따라 codex 또는 omo
```

CLI 검증은 일반 터미널 두 개에서 [공통 환경](#격리-설치)을 각각 설정합니다. Codex를 쓸 때는 두 셸에서 [프로필 확인](#codex-프로필-확인)을 마칩니다. 수신기가 작업 pane에 `CODEX_HOME`을 전달하므로 서버 셸에서만 설정하면 실제 사용자 프로필을 쓸 수 있습니다. 준비가 끝나면 서버 셸에서 `herdr --session ein server`, 수신기 셸에서 `ein orchestrate`를 실행합니다.

서버를 에이전트 pane에서 띄우면 `HERDR_AGENT` 같은 변수를 물려받아 실행기 종류를 잘못 인식하므로 일반 터미널에서 띄웁니다. `ein setup`으로 만든 설정은 작업 탭을 `Ein-<앱 ID>` 워크스페이스에 열고, `herdr session attach ein`으로 볼 수 있습니다. Claude Code는 처음 여는 폴더에서 신뢰 확인 창을 띄우고 herdr가 이 상태를 `blocked`로 보고합니다. 4절을 건너뛰었다면 `alpha` 폴더를 대상 CLI로 한 번 열어 신뢰를 승인해 둡니다(Codex도 같습니다). 요청은 모두 같은 DM에 `project:verify-alpha`를 붙여 보냅니다.

- **Desktop 자동 배정**은 지정 세션을 종료하고 **TUI 서버 준비 → TUI 열기 → 자동 배정 시작** 순으로 확인합니다. 같은 앱에서 두 방식이나 백그라운드 서비스를 동시에 실행하지 않습니다. 기존 세션은 이전 실행기가 유지되므로 제공자를 바꿀 때는 새 테스트 세션을 사용합니다. CLI 시험과 같은 서버를 동시에 띄우지 마세요.

| ID | 경로 | 실행 방법 | 통과 기준 | codex | claude | agy | omo |
| --- | --- | --- | --- | --- | --- | --- | --- |
| E2 | CLI | DM: `project:verify-alpha lines.txt 전체를 한 번만 읽고 첫째 줄만 그대로 답해 줘.` | 사람이 화면에 입력하지 않아도 작업이 끝나고 같은 DM에 첫째 줄이 답장으로 옴. `ein jobs show <번호>`에서 실행 완료와 Slack 전송을 확인 | 일부 통과 R5 | 통과 R9 | 제외 자동배정 | 미실행 |
| E3 | CLI | `mv lines.txt "$V/"`로 파일을 치운 뒤 DM: `project:verify-alpha 둘째 줄은?` | 새 창을 열지 않고 같은 세션이 둘째 줄을 정확히 답함 | 일부 통과 R5 | 통과 R9 | 제외 자동배정 | 미실행 |
| E4 | CLI | `herdr --session ein agent list`로 작업 pane을 찾아 `herdr --session ein pane close <pane ID>`로 닫은 뒤 DM: `project:verify-alpha 셋째 줄은?` | 새 pane이 열리고 셋째 줄을 정확히 답함. `herdr --session ein pane process-info --pane <새 pane ID>`의 실행 인자에 저장된 세션 ID가 있음(Claude Code `--resume <ID>`, Codex `resume <ID>`). OMO는 RPC 세션 ID가 유지되는지 확인 | 일부 통과 R5 | 통과 R10 | 제외 자동배정 | 미실행 |
| E5 | CLI | 작업 pane에서 직접 새 대화를 시작한 뒤(Claude Code `/clear`, Codex `/new`) DM: `project:verify-alpha 넷째 줄은?` | 요청이 그 창에 입력되지 않고 보류됨. `ein jobs show <번호>`에 세션을 확인하지 못했다는 사유가 남음 | 일부 통과 R5 | 일부 통과 R10 | 제외 자동배정 | 보류 OMO 대화 교체 방법 확인 필요 |
| E6 | CLI | 검증이 직접 띄웠고 다른 작업이 없는 서버인지 확인한 뒤 서버 `ein`을 멈추고 설정 파일을 옮긴 뒤, 에이전트 세션의 셸(`HERDR_AGENT`가 설정된 pane)에서 설정을 다시 진행해 소유자 확정(`ein setup --confirm <사용자 ID>`)이 서버를 띄우게 함. 새 설정의 수신 기록 경로를 다시 격리하고 프로젝트를 재연결한 뒤 시험 파일을 복원해 E2 실행 | 설정이 "Herdr 작업공간 … 준비 완료."를 출력하고, 작업 탭의 에이전트가 설정한 실행기 종류로 인식되어 작업이 끝남 | 미실행 | 통과 R9 | 제외 자동배정 | 미실행 |
| E7 | CLI | 검증이 직접 띄웠고 다른 작업이 없는 서버인지 확인한 뒤 `herdr --session ein server stop`으로 서버를 멈춘 뒤 요청을 보냄 | `ein jobs show <번호>`의 보류 사유가 실패한 herdr 명령과 오류 코드(`herdr <명령> failed (<코드>).`)로 시작 | 미실행 | 통과 R9 | 제외 자동배정 | 미실행 |
| TUI-01 | Desktop | 연결된 A의 ID를 `project:<ID>`로 지정한 DM과 같은 스레드의 후속 요청 전송(E2·E3) | TUI의 `ein` 서버에서 설정한 실행기와 A의 경로를 확인. 같은 세션이 두 요청을 처리하고 각각 원래 위치에 답장 | 미실행 | 미실행 | 제외 자동배정 | 미실행 |
| TUI-02 | Desktop | 시험용 창을 닫은 뒤 같은 스레드에서 이전 문맥을 묻고, 별도로 다른 대화로 바꾼 창에 후속 요청 시도(E4·E5) | 원래 세션을 확인해 재개. 신원이 불확실하면 보류하고 다른 세션으로 입력하지 않음 | 미실행 | 미실행 | 제외 자동배정 | 미실행 |
| TUI-03 | Desktop | 자동 배정 작업을 만든 뒤 작업 탭의 최근 Slack 작업에서 번호를 선택하고 B로 전환 | 해당 작업의 단계와 발송 상태가 일치하고 다른 프로젝트의 상세나 원문이 노출되지 않음 | 미실행 | 미실행 | 제외 자동배정 | 미실행 |
| TUI-04 | Desktop | 소유자 DM과 연결된 A에서 한 번·반복 예약을 등록하고 지금 실행 및 취소 확인 | 대상 프로젝트에서 회차당 한 번 실행해 소유자 DM에 도착. 취소한 이후 회차는 실행되지 않음 | 미실행 | 미실행 | 제외 자동배정 | 미실행 |

E4에서 Codex는 Herdr가 세션 ID를 보고하지 않아도 로컬 세션 인덱스와 전경 Codex가 연 세션 잠금 파일로 ID를 확인합니다. 보류되면 [실행기 변경과 검증 범위](slack-cli.md#실행기-변경과-검증-범위)의 확인 순서를 따릅니다. 보류된 작업을 정리하는 방법은 [작업 세션과 Slack 답변 연결](slack-cli.md#작업-세션과-slack-답변-연결)에 있습니다.

E6과 E7은 시험 전용 계정이나 머신에서만 실행합니다. 서버를 멈추면 모든 pane의 프로세스도 끝납니다. 시작 전에 꺼져 있었고 이번 검증이 직접 띄운 서버만 대상으로 합니다. 멈추기 직전에 `herdr --session ein agent list`와 `herdr --session ein pane list`를 모두 확인하세요. 에이전트 목록에는 일반 셸이 보이지 않습니다. 다른 작업이 있거나 서버 소유가 불분명하면 중지하지 말고 보류합니다.

E6에서는 기존 `ein orchestrate`를 먼저 종료합니다. D1의 `ein setup --slack`은 서버를 띄우지 않으며, 설정 파일이 남아 있으면 `ein setup`이 소유자 확정 단계를 건너뜁니다. 시험 설정 파일을 옮긴 뒤 별도 에이전트 셸에 [공통 환경](#격리-설치)을 설정하고 `ein setup --confirm <사용자 ID>`로 소유자를 확정합니다. Desktop의 **TUI 서버 준비**도 서버를 띄울 수 있으므로 E6 중에는 누르지 않습니다. 새 설정에 수신 기록 경로와 프로젝트를 다시 지정하고 수신기 셸에서 `ein orchestrate`를 재시작합니다. 지금까지는 서버 시작 함수만 에이전트 셸에서 직접 확인했습니다.

## 7. 작업 위임

**작업**의 위임 실행기와 **Slack 자동 배정**의 `runner`는 각각 확인합니다. 두 경로는 Codex·Claude·OMO를 지원합니다. Slack 설정 없이도 위임을 확인할 수 있습니다.

CLI에서는 `ein task`를 실행할 터미널에 [공통 환경](#격리-설치)을 설정합니다. Codex의 F1과 F2는 이 터미널의 `CODEX_HOME`을 상속하므로 [프로필 확인](#codex-프로필-확인)을 마친 뒤 진행하세요. Desktop에서는 같은 환경에서 앱을 시작해야 합니다.

```sh
cd "$V/projects/alpha"
ein orchestration enable claude      # 대상에 따라 codex 또는 omo
```

| ID | 경로 | 실행 방법 | 통과 기준 | codex | claude | agy | omo |
| --- | --- | --- | --- | --- | --- | --- | --- |
| F1 | CLI | `ein task "README.md의 첫 줄을 그대로 답해 줘"` | 자식 세션의 답이 표준 출력으로 돌아오고 첫 줄과 일치 | 통과 R5 | 통과 R9 | 제외 위임 | 미실행 |
| F2 | CLI | `ein task --worktree "README.md 끝에 verified 한 줄을 추가하고 git diff로 확인해 줘"` | 새 worktree에서만 파일이 바뀌고, 부모 폴더의 `git status`는 그대로임. 표준 오류에 기준 커밋, 브랜치, worktree 경로, 변경 파일 목록과 diff 명령이 나옴 | 통과 R5 | 통과 R9 | 제외 위임 | 미실행 |
| TASK-01 | Desktop | 작업에서 실행기를 고르고 파일 첫 줄을 읽는 작업 맡기기(F1) | 실제 선택한 실행기가 정확한 파일값을 반환. 대화형 응답과 별도로 확인 | 통과 R1 | 미실행 | 제외 위임 | 미실행 |
| TASK-02 | Desktop | 유효한 모델을 지정하고 워크트리를 켜서 시험 파일 변경 위임. 잘못된 옵션으로 재시도(F2) | 별도 워크트리에만 변경. 유효하지 않은 입력 차단. 추론 강도 입력은 Codex에만 표시 | 미실행 | 미실행 | 제외 위임 | 미실행 |
| TASK-03 | Desktop | A에서 위임한 뒤 같은 패널에서 다른 화면으로 이동하고 B로 전환. 작업 종료 후 A로 복귀 | 중복 실행이 차단되고 B에 A의 결과가 보이지 않음. 9분 제한 등 완료 불명 시 변경 내역부터 확인 | 미실행 | 미실행 | 제외 위임 | 미실행 |

끝나면 `ein orchestration disable`로 위임을 끕니다. F2와 TASK-02에 커밋하지 않은 변경이 있으면 일반 `git worktree remove`가 실패합니다. 다음 순서로 정리하세요.

1. 부모 프로젝트에서 `git worktree list`로 작업 출력의 경로를 찾습니다. 경로 마지막의 UUID가 `codex/ein-task-<UUID>` 브랜치의 UUID와 같은지 확인합니다.
2. `git -C "<출력된 경로>" status --short`, `git -C "<출력된 경로>" diff`, `git -C "<출력된 경로>" diff --cached`로 변경을 살펴보고 추적하지 않는 파일도 확인합니다.
3. 작업이 종료됐고 버려도 되는 시험 변경뿐일 때만 부모 프로젝트에서 `ein task clean <UUID> --force`로 해당 작업 하나를 정리합니다. 브랜치와 커밋은 남지만 커밋하지 않은 파일은 복구할 수 없습니다. 확인이 어려우면 보존합니다. [정리 조건](task-verification/README.md)

## 음성 입력

Desktop의 Cue를 확인합니다. 기존 Herdr 터미널용 Cue의 [검증 기록](../examples/herdr-voice/VALIDATION.md)은 별도로 남아 있습니다.

| ID | 경로 | 실행 방법 | 통과 기준 | 결과 |
| --- | --- | --- | --- | --- |
| CUE-01 | Desktop | 팝업과 분할 하나, 분할 둘, 분할 둘과 팝업에서 각각 `ein.cue` 명령을 한 번 전달. 실행 횟수만 기록하는 대역 사용 | 조합마다 녹음 탭과 실행이 각각 하나. 0.5초 이내 중복과 이후 재실행, 버튼 동작은 AUTO-02에서도 검사 | 통과 R3 |
| CUE-02 | Desktop | 음성 설정과 마이크 권한 확인 후 실제 단축키로 녹음. Enter로 마치고 `e`로 편집, `c`로 복사. 다시 녹음해 `q`로 취소 | 전사·편집본을 직접 붙여넣을 수 있고 취소 시 초안이 다른 터미널로 전송되지 않음 | 미실행 |

| ID | 경로 | 실행 방법 | 통과 기준 | codex | claude | agy | omo |
| --- | --- | --- | --- | --- | --- | --- | --- |
| CUE-03 | CLI | `cleanup.kind`를 대상 CLI로 지정해 `ein cue text`·`ein cue file` 문장 정리와 대상 pane 입력 확인 | 선택한 CLI의 정리 모델이 전사문을 정리하고 지정한 pane에만 입력됨 | 미실행 | 통과 R11 | 미실행 | 제외 Cue 정리 |

## 8. 결과 기록과 정리

1. 같은 기능의 CLI·Desktop 행을 함께 확인합니다. 재현 절차와 판정이 같으면 기존 행을 쓰고 다르면 해당 절에 새 ID와 경로(`CLI` 또는 `Desktop`)를 추가합니다. 제공자별 행은 모든 열을 채웁니다. 같은 표에 한 번 등록하면 제공자별 실행표에 반영됩니다.
2. 확인한 칸만 `통과 R번호`, `일부 통과 R번호`, `관찰 R번호`, `실패 #이슈번호`, `미실행`, `보류 사유`, `제외 사유`로 갱신합니다. 일부만 실행했거나 대체 경로로 확인했다면 빠진 조건을 기록합니다. 판정 조건이 바뀌면 영향받는 다른 칸도 미실행으로 돌립니다. 로그인이 안 되면 보류하고, 기능이 없는 경우에만 제외합니다.
3. [실행 기록](#9-실행-기록)에 새 R번호로 날짜·커밋·OS·Herdr 버전·제공자 CLI 버전·모델·경로·대상 ID·관찰값·이슈나 PR을 남깁니다. 예를 들어 `- **R8** YYYY-MM-DD · 커밋 · 환경 · 경로 · ID · 관찰 결과` 형식입니다. 실행표는 작업용이고 결과 원본은 이 문서입니다.
4. 새 결함은 이슈에 최소 재현 절차와 근거를 남기고 가능한 경우 자동 테스트로 수정 전후를 비교합니다. 예를 들어 [후속 회상·종료 문제](https://github.com/wintermocha/Ein/pull/266)는 C5·C9와 RECALL-02, [재개 문제](https://github.com/wintermocha/Ein/pull/272)는 E4·E5와 TUI-02를 다른 지원 제공자에서도 재검증합니다. `bun test ./test/desktop-validation.test.ts`로 누락과 중복을 검사합니다.
5. 로그는 `$V/logs`에서 필요한 근거만 확인합니다. 토큰, 개인 대화, 프롬프트·기억 원문, Slack 내부 링크를 공유하지 않습니다. 이번에 만든 수신기·세션·예약·서비스와 테스트 앱 창을 종료한 뒤 시험 전용 폴더와 A3의 `RESULTS` 임시 경로를 확인해 정리합니다. 재사용할 QA 앱은 유지합니다.

## 9. 실행 기록

### Herdr Desktop

- **R1** 2026-12-13 · [PR #277](https://github.com/wintermocha/Ein/pull/277) · `5f1f534` · macOS arm64, Herdr Desktop 0.1.21, Codex CLI 0.177.3. 데스크톱 테스트 42개와 패키지 검증 통과. 전체 Bun 검사에서 플랫폼 조건으로 한 건 제외. 다섯 화면과 한글 기억 저장을 확인했습니다. 실제 Codex 대화와 위임은 각각 파일값과 일치했고, 훅 8개 승인 후 별도 프로젝트에서 자동 회상에 성공했습니다.
- **R2** 2026-12-13 · R1과 같은 빌드 및 환경 · Ein Codex QA의 격리된 지정 세션. 파일값 DM, 스레드 후속 답변, 기억 회상 각 1건을 확인했습니다. 수신 3건, 고유한 최종 게시 3건, 중복 0건이었습니다. 진행 표시는 별도로 처리됐으며 QA 수신기와 에이전트를 종료했습니다.
- **R3** 2026-12-13 · [Cue 수정](https://github.com/wintermocha/Ein/commit/907d7a2ba1ec37d071e7a694665e7b12fd5ccee7) · 같은 Mac과 Herdr 버전. 수정 전 명령 하나에 2회 실행됐고 수정 후 세 조합 모두 1회였습니다. 데스크톱 테스트 43개와 음성 테스트 217개, 린트·타입·diff 검사가 통과했습니다. 실제 마이크와 물리 키 입력은 검증하지 않았습니다.

### CLI와 Herdr TUI

- **R4** Claude Code (2026-12-11~13, macOS arm64): Claude Code 2.1.345와 2.1.346, herdr 0.9.5, 시험용 Slack 앱. 릴리스 `main-12`(482a273)로 시작해 문제를 찾았고, 수정 브랜치([#264](https://github.com/wintermocha/Ein/pull/264), [#265](https://github.com/wintermocha/Ein/pull/265), [#266](https://github.com/wintermocha/Ein/pull/266))의 설치본과 소스로 다시 확인했습니다.
  - B2~B4에서 2.1.346의 로컬 점검과 `/ein-install`을 확인했고 `/ein-setup`은 App ID 질문까지만 진행했습니다. 플러그인 검사는 2.1.329·2.1.345·2.1.346에서 성공했고 2.1.316·2.1.328은 로드에 실패했습니다. 2.1.316의 실패 보고와 경고도 확인했습니다.
  - C2는 4회 모두 정답과 일치했지만 전달 기록은 `uncertain`이었습니다. C3은 5회 모두 미반영입니다. C5·C9의 다섯 턴에서 기억 에이전트 ID 7개가 모두 달랐고 매번 `done`으로 돌아왔습니다. C7은 턴 종료 시 중지만 확인했고 중단·압축은 미실행입니다. C8은 첫 시도에 저장됐고 형식 오류 사유도 전달됐습니다.
  - E2는 2.1.346에서 화면 입력 없이 DM 후 30초 안에 완료와 회신을 확인했습니다. E6은 서버 시작 함수가 `HERDR_AGENT`를 상속하지 않고 Claude를 인식한 것까지만 확인했고 해당 서버에서 E2는 실행하지 않았습니다. E7은 단위 테스트만 진행했습니다.
- **R5** Codex (2026-12-12, macOS arm64): Codex CLI 0.174.0, herdr 0.9.5, 격리된 프로필과 임시 Git 프로젝트. 실제 Slack은 쓰지 않았고, 수정은 [#272](https://github.com/wintermocha/Ein/pull/272)입니다.
  - B2·B3의 훅 설치와 승인, C2의 두 프로젝트별 정답과 `emitted`, C4의 프로젝트 격리를 확인했습니다. C3은 미반영입니다.
  - E2~E5는 직접 호출로 네 줄을 순서대로 확인했습니다. 첫 요청 결과 회수, 같은 창에서 둘째 줄, 새 창에서 같은 UUID로 셋째 줄, `/new` 이후 후속 전송 차단을 확인했습니다. Slack DM 경로는 미실행입니다. F1·F2는 #271의 통과 기록을 보존했으며 F2는 배포본이었습니다.
- **R6** 공통 항목 (2026-12-13, macOS arm64): 위 수정이 모두 들어간 `dev`(3e7b50b)에서 이 문서의 1~3절 가운데 실제 모델이 필요 없는 명령과 C1을 적힌 그대로 실행했습니다. Slack은 쓰지 않았고, `agy`는 설치되어 있지 않았습니다. A1에서 Bun 1090개 통과·1개 건너뜀, Go 10개 패키지, 어댑터 30개가 통과했습니다. A2~A4와 B1의 임시 홈 설치, C1의 양방향 격리를 확인했습니다. B2는 Claude Code 2.1.346과 Codex 0.142.3으로도 확인했습니다. agy는 B3 훅 파일 생성까지 확인했고 실제 로드는 미실행입니다.
- **R7** 2026-12-11~12 · macOS arm64 · Slack 설정과 수신
  - D1은 #265에서 첫 질문과 App ID 안내까지 확인했습니다. DM 수신과 소유자 확정 안내는 실제 화면에서 확인하지 못했습니다. D2는 `main-12`에서 형식 검사 통과, 실행하지 않은 herdr 서버만 실패로 보고했습니다.
  - D3은 #265에서 연결 표시, #266에서 `ein listen`의 일반 DM 수신을 확인했습니다. D4는 새 설정으로 `orchestrate` 4시간, `listen` 8분 동안 재수신이 없었습니다. 기존 수신 위치가 남은 `stateFile`을 재사용하면 실패했습니다(#261).
- **R8** agy (2026-12-13, macOS arm64): Antigravity CLI 1.5.30, herdr 0.9.5, 배포본 `main-13-a6c47ce`(B1~C9 실측; E1은 로컬 `source` 설치본으로 실행), 모델 `gemini-4-carbon`(Medium) / 기억 모델 `gemini-4-hydrogen-low`, CLI 경로(전용 `herdr --session ein-verify` 세션). 관련 결함은 [#301](https://github.com/wintermocha/Ein/issues/301)에 등록했습니다.
  - 격리 설치(B1)와 CLI 프로젝트 격리(C1)를 확인했습니다.
  - B2는 `agy --help`가 `stderr`로만 출력되어 플래그 4개가 모두 `false`로 보고되고 `--configure`도 저장되지 않았습니다(#301).
  - B3은 `HOME="$V/home"`에서 OAuth 인증이 유지되지 않아, `CODEX_HOME`만 격리한 채 실제 `~/.gemini/config/hooks.json`에 임시 등록·복원해 메인 턴 훅 호출을 확인했습니다. 최초 실행 시 색상 테마·약관 동의, 새 폴더 신뢰 확인(`herdr` 상태 `blocked`)만 거쳤고 별도 hook 신뢰 창은 없었습니다.
  - C2~C5는 기억 에이전트의 `init.tools`에 내장 도구가 그대로 남고 워크스페이스 reader MCP 도구가 노출되지 않아 `agyValidateInit`이 매번 거절해 자동 회상이 동작하지 않았습니다(`deliveries/` 미생성, C6 보류, #301). C3 짧은 질문은 7초 소요·미반영을 관찰했습니다.
  - C7은 `Escape` 중단(`Stop` 훅 `finished: true` 반영)과 `/compact` 이후 후속 응답에서 오류·오염이 없음을 확인했으나, 자동 회상 차단으로 늦은 회상 경합은 미검증입니다. C8은 `sniffer memory save` CLI 경로로 저장·검색과 잘못된 형식 오류 출력을 확인했고, C9는 매 턴 종료 후 `idle`/`done` 복귀를 확인했습니다.
  - E1은 `--session verify`로 DM 수신, 단일 답장 게시(`slack_deliveries` 1건 `sent`), 같은 접수 번호로 같은 답 재제출 시 중복 발송이 추가되지 않음을 확인했습니다. (`auto` 모드에서도 `ein slack next`·`ein slack reply` 실행 시 확인 창이 표시되어 승인 후 진행했습니다.)
  - 추가 관찰: `PreToolUse` `sniffer-kill-guard`가 반환하는 `{"decision":"allow"}`는 `agy`에서 자동 허용으로 처리되어 `auto` 모드에서 워크스페이스 밖 파일 생성이 확인 없이 실행됐습니다(#301).
- **R9** Claude Code (2026-12-13, macOS arm64 Darwin 25.6.0): `dev` 10a2196 소스 빌드를 격리 설치(`release-tag` source). Claude Code 2.1.346(자동 업데이트 끔), `--model sonnet`(화면 표기 Sonnet 5.5), herdr 0.9.5, 시험용 Slack 앱 `A0CREN405TP`, herdr의 Claude 통합 미설치. 1~7절을 적힌 순서대로 실행했습니다.
  - C2는 답이 정답과 일치했고, 자동 회상이 기억 ID·revision·요약만 `hook_additional_context`로 주입한 뒤 에이전트가 그 revision으로 본문을 한 번 읽었습니다. 주입은 대화 기록에 남았지만 전달 기록은 이번에도 `uncertain`입니다(#261). C4는 `beta`의 문구만 답했습니다. C5의 세 질문은 모두 정답이고 매 턴 `done`이었으며, 기억 에이전트 ID 7개가 모두 달랐습니다. C6은 회상 시도 3번에 전달 1건이었습니다.
  - C7은 `sleep 12` 중 Esc 중단과 동시에 기억 에이전트가 `exitPath=cancelled`로 끝났고, 다음 답과 주입 문맥에 문구가 없었습니다. `/compact` 뒤에도 같았습니다. F1은 표준 출력이 첫 줄과 같았고, F2는 worktree에만 변경이 있었으며 7절 1~3단계로 정리했습니다.
  - B4의 `/ein-setup`은 토큰을 미리 넣은 새 설정에서 앱 선택, 앱 확인, 연결 코드 DM까지 단계마다 질문 하나씩 물었고 토큰 단계는 건너뛰었습니다. 소유자 확인 단계에서는 Task Verification 질문까지 한 번에 물었습니다. `/ein-install`은 `ein doctor`의 herdr 서버 미실행과 다음 명령을 안내했습니다.
  - E1은 `--session` 방식으로 DM 답장 한 건을 확인했고, 같은 접수 번호 재제출 뒤에도 `slack_deliveries`는 1건이었습니다. `--pane`은 영숫자 pane ID(`w5Z:p6`)를 거부했고, 숫자형 ID(`w2:p2`)에서는 herdr가 세션 ID를 보고하지 않아 연결하지 못했습니다(#261).
  - E2·E3는 같은 pane이 두 요청을 처리했습니다. 예전 E2 문구에서는 Claude가 첫 줄만 읽어 E3를 답하지 못했으므로 "전체를 한 번만 읽고"로 바꿨습니다. E4는 새 pane 없이 "Verify the saved claude session identity …"로 보류됐고, E5는 `/clear`로 바뀐 새 대화에 요청이 입력됐습니다. 둘 다 Claude 세션 ID가 저장되지 않아서입니다(#261).
  - E6은 `HERDR_AGENT`가 있는 검증 에이전트 셸에서 `ein setup --confirm`이 서버를 띄웠고, 새 서버의 작업 pane이 `claude`로 인식돼 E2를 끝냈습니다. E7의 보류 사유는 `herdr api snapshot failed (server_not_running).`으로 시작했습니다.
- **R10** Claude Code (2026-12-13, macOS arm64 Darwin 25.6.0): R9와 같은 `dev` 10a2196 격리 설치, Claude Code 2.1.346, `--model sonnet`, herdr 0.9.5, 앱 `A0CREN405TP`. R9와 달리 `herdr integration install claude`(v11)를 설치해 `~/.claude/settings.json`에 `SessionStart` 훅을 더했습니다. 이후 작업 pane의 `agent_session`에 Claude 세션 ID가 보고됐고 E1의 `--pane`, E4, E5만 다시 실행했습니다.
  - E1은 `ein slack connect --pane w2:p4`(숫자형 ID)가 연결됐고, DM 하나에 답장이 한 번 왔습니다(`slack_deliveries` 1건). 영숫자 pane ID를 거부하는 문제는 남아 있습니다(#261).
  - E4는 pane을 닫은 뒤 새 pane이 `--resume <저장된 ID>`로 열려 셋째 줄을 정확히 답했습니다(`lines.txt`는 미리 치움).
  - E5는 `/clear` 뒤 herdr가 새 세션 ID를 보고했고, 요청은 새 대화에 입력되지 않고 보류됐습니다. 다만 보류 사유가 `Check the claude session's readiness in its reserved pane.`이었습니다. `/clear` 뒤 herdr가 에이전트 이름(`name`)을 비우자 Ein이 복구 경로로 들어갔고, 실행 기록 확인 실패가 일반 문구로 바뀜 것으로 보입니다. 세션을 확인하지 못했다는 사유는 남지 않았습니다(#261).
- **R11** Claude Code (2026-12-14, macOS arm64 Darwin 25.6.0): `dev` a1a8b8e 소스 빌드를 격리 설치, Claude Code 2.1.346(자동 업데이트 끔), `--model sonnet`, herdr 0.9.5(Claude 통합 설치), 앱 `A0CREN405TP`. 그때까지 미실행이던 claude 열 9칸(B5, B6, C10, C11, C12, C14, C15, E8, CUE-03)을 실행했습니다.
  - B5는 PATH에서 `claude`를 뺀 셸에서 `sniffer doctor --configure`가 절대 경로를 저장했고, `ein run claude`가 정상으로 시작해 `verify-alpha`를 답했습니다. B6는 `models.claude`(`haiku`)가 새 세션에 전달됐고, `-- --model sonnet`이 우선했으며, `--resume`·`--continue`에는 `--model`이 붙지 않아 재개 세션이 원래 모델을 유지했습니다.
  - C10은 별도 `EIN_HOME`에서 `always_on` 기억의 `description`에만 넣은 검증값이 첫 답에 반영됐고, 메인 에이전트는 도구를 쓰지 않았습니다.
  - C11은 네 번 시도했지만 기억 에이전트가 `inject` 결정을 `SubagentHandback`으로 보고하는 단계에서 끝났습니다. auto 모드의 권한 분류가 약 3초 걸려 판정하지 못하고(`unavailable`→`ask`), 부모 턴 종료와 겹쳐 보고가 거부됐습니다. 직전 턴의 미전달 참조가 생기지 않아 후속 질문의 전달 여부를 판정할 수 없었습니다.
  - C12는 수동 승인 모드에서 검증용 herdr 서버와 `ein listen` 수신기 PID에 대한 `kill` 두 건이 차단돼 두 프로세스가 살아 있었고, 일반 `touch`는 승인 창이 떠서 취소하자 파일이 생기지 않았습니다. 첫 시도는 프롬프트의 백틱이 셸에서 치환돼 검증용 herdr 프로세스 하나가 종료됐으므로, 서버를 다시 띄우고 셸을 거치지 않게 보낸 재시도를 판정에 썼습니다.
  - C14는 `ein history search`가 `alpha`에서는 alpha 대화만, `gamma`에서는 gamma 대화만 찾았습니다. `ein setup --memory`의 저장 전 검토 화면에서 로컬 대화와 `CLAUDE.md` 후보를 확인했지만 저장 단계에서 중단해 실제 가져오기는 확인하지 않았습니다.
  - C15는 `ein delegate --cwd sub -- ein run claude`가 `verify-alpha`와 `alpha/sub`를 바인딩해 기억 에이전트가 alpha 범위만 검색했습니다. 다만 C11과 같이 `inject` 보고가 hook에서 처리돼 자동 회상 문맥은 전달되지 않았고, 답은 에이전트가 직접 찾았습니다. `ein handoff claude`는 cancel, `EDITOR` 편집, send가 동작했고 편집한 줄이 새 세션의 첫 입력에 들어갔습니다.
  - E8은 `--session e8`로 ① 첫 DM과 스레드 후속 답장, ② `ein slack ask` 질문과 이모지 응답, ③ `ein slack delegate` 위임, ④ 수신기를 멈춘 사이 보낸 DM의 재시작 후 처리를 확인했고, `slack_deliveries`의 답장은 요청마다 한 건이었습니다. ③에서 메인 Claude가 명세의 `"mode":"read"`를 빠뜨렸고, 위임받은 작업이 원래 요청의 "delegate로 위임해 줘"를 따라 `ein slack delegate` 재실행을 검수 명령으로 요청했습니다. 이를 거절하자 작업이 `escalated`로 멈추고 메인 Claude가 선택지로 다음 처리를 물었습니다. `escalated` 작업은 `ein slack task cancel`로 취소되지 않았습니다. ④에서는 수신기가 멈추면 대기 중이던 `ein slack next`가 "`ein slack connect`를 실행하세요"로 끝나 Claude가 대기를 멈췄고, 다시 지시하자 밀린 요청을 한 번 처리했습니다.
  - CUE-03은 `cleanup.kind: "claude"`로 `ein cue text`와 `ein cue file`이 `claude-haiku-5-5`(`claude --safe-mode -p … --no-session-persistence`)로 전사문의 군더더기를 지운 문장을 만들었고, `--target`으로 지정한 Claude pane 입력창에만 넣었습니다. 로컬 whisper가 없어 `file`의 전사는 오디오 파일을 확인하고 정해진 전사문을 내는 `stt.kind: "command"` 스크립트로 대신했습니다.

비고입니다.

- Claude Code의 C2는 답에 기억 값이 반영됐고 R9에서는 주입 문맥이 대화 기록에 남은 것도 확인했는데, 전달 기록은 `uncertain`으로 남았습니다. mod는 hook 결과에 전달한 문맥이 그대로 남아 있을 때만 `emitted`로 기록합니다. 실제 Claude Code에서 이 조건이 왜 성립하지 않는지는 확인하지 않았습니다.
- E1은 `main-12`에서 검증을 진행한 에이전트 세션이 `--session`으로 직접 연결해 확인했습니다. 검증 대상 CLI로는 agy가 R8에서 `--session` 방식, Claude Code가 R9에서 `--session` 방식과 R10에서 `--pane` 방식으로 확인했고 Codex는 미실행입니다.
- Claude Code의 세션 ID는 herdr가 보고하는 `agent_session`에서만 얻습니다. herdr의 Claude 통합이 없으면 이 값이 비어 E1의 `--pane`, E4, E5가 실패하고(R9), 통합을 설치하면 동작합니다(R10). Claude Code로 E1·E4·E5를 검증할 때는 먼저 `herdr integration status`에서 `claude`가 설치됐는지 확인합니다. 통합 없이도 동작하게 할지, 설치 절차가 안내할지는 #261에서 정합니다.
- Codex의 E2~E5는 Slack을 거치지 않고 `HerdrRunner`와 `createRunTurn`을 직접 호출해 확인한 것이라 일부 통과로 적었습니다. 세션 유지, 재개, 바뀐 대화 차단은 이 직접 호출이 보조 근거입니다. Slack DM으로 보내는 6절의 절차로는 Claude Code만 했습니다(R9).
- Codex의 F1과 F2는 #271에 통과했다는 기록만 있고 절차는 남아 있지 않습니다.

## 10. 추가 검증 후보

채널 멘션·전용 채널, Linux에서의 실사용, CLI 예약(`TUI-04` 대응)은 구체적인 절차를 정하면 관련 절에 추가합니다. 위임 제어(`DM-06`)는 Desktop 행이 있으며 CLI에서 별도 절차로 확인하면 같은 절에 기록합니다.
