# 에이전트별 실사용 검증

자동 테스트는 가짜 호스트와 모의 객체로 돌아서, 실제 에이전트 CLI와 붙였을 때만 드러나는 문제를 잡지 못합니다. 2026년 12월에 Claude Code와 Codex를 실제로 붙여 보고서야 기억 회상, 작업 배정, 세션 재개가 동작하지 않는 것을 찾았습니다([#261](https://github.com/wintermocha/Ein/issues/261), [#271](https://github.com/wintermocha/Ein/issues/271)). 이 문서는 그때 에이전트별로 따로 했던 검증을 하나의 목록으로 합친 것입니다. Claude Code, Codex, Antigravity(`agy`)를 같은 항목과 같은 프롬프트로 검증합니다.

다음 경우에 실행합니다.

- 릴리스를 내기 전
- 에이전트 CLI나 herdr 버전을 올린 뒤
- 어댑터(`sniffer/adapters/`), 실행기(`src/herdr/`), Slack 수신과 설정(`src/slack/`, `src/setup/`)을 고친 뒤

검증은 사람이 해도 되고 에이전트에게 맡겨도 됩니다. 맡길 때는 "`docs/live-verification.md`의 항목을 Codex로 검증하고 실행 기록을 갱신해 줘"처럼 대상 에이전트를 정해 줍니다. 검증을 진행하는 에이전트는 대상 CLI를 herdr pane에 띄우고 `herdr agent prompt`와 `herdr agent read`로 입력하고 읽습니다.

## 항목 목록

| 번호 | 확인하는 것 | 대상 |
| --- | --- | --- |
| A1 | 저장소 자동 테스트 | 공통 |
| A2 | 배포 묶음과 설치 스크립트 테스트 | 공통 |
| A3 | Sniffer 샘플 기억 데모 | 공통 |
| A4 | 토큰 없는 오프라인 실행 | 공통 |
| B1 | 격리 설치 | 공통 |
| B2 | `sniffer doctor` 로컬 점검 | 세 에이전트 |
| B3 | 기억 연동 로드와 승인 | 세 에이전트 |
| B4 | 에이전트 안에서 설정 스킬 실행 | Claude Code, Codex |
| C1 | 기억 저장·검색과 프로젝트 격리(CLI) | 공통 |
| C2 | 자동 회상: 도구를 쓰는 턴 | 세 에이전트 |
| C3 | 자동 회상: 도구 없는 짧은 답 | 세 에이전트 |
| C4 | 다른 프로젝트의 기억 제외 | 세 에이전트 |
| C5 | 후속 질문에서도 회상 | 세 에이전트 |
| C6 | 같은 기억의 반복 주입 없음 | 세 에이전트 |
| C7 | 늦은 회상 결과 무시 | 세 에이전트 |
| C8 | 에이전트가 기억 저장 | 세 에이전트 |
| C9 | 답한 뒤 세션이 대기 상태로 복귀 | 세 에이전트 |
| D1 | Slack 설정 마법사 | 공통 |
| D2 | 설정과 연결 진단 | 공통 |
| D3 | DM 수신 | 공통 |
| D4 | 연결 코드 DM이 수신기에 다시 오지 않음 | 공통 |
| E1 | 열어 둔 에이전트를 Slack에 연결 | 세 에이전트 |
| E2 | Slack 요청을 프로젝트 세션에 배정하고 답장 | Claude Code, Codex |
| E3 | 같은 창에서 대화 이어가기 | Claude Code, Codex |
| E4 | 창을 닫은 뒤 같은 세션으로 재개 | Claude Code, Codex |
| E5 | 대화가 바뀐 창에는 보내지 않음 | Claude Code, Codex |
| E6 | 에이전트 셸에서 Ein이 띄운 herdr 서버 | Claude Code, Codex |
| E7 | 보류 사유 표시 | Claude Code, Codex |
| F1 | `ein task` 읽기 위임 | Claude Code, Codex |
| F2 | `ein task --worktree` 수정 위임 | Claude Code, Codex |

"공통"은 에이전트와 무관해 한 번만 실행합니다. `agy`는 자동 배정 실행기, pane 연결, 위임 실행기로 쓸 수 없어 E2~F2의 대상이 아닙니다. 지원이 들어오면([#79](https://github.com/wintermocha/Ein/issues/79), [#80](https://github.com/wintermocha/Ein/issues/80), [#81](https://github.com/wintermocha/Ein/issues/81)) 대상에 넣습니다. `omo` 실행기와 Ein Cue는 이 문서에서 다루지 않습니다. Cue는 [검증 기록](../examples/herdr-voice/VALIDATION.md)이 따로 있습니다.

## 1. 준비

### 격리 설치

실제 설치본과 기억, Slack 수신 기록을 건드리지 않도록 검증 전용 폴더에 설치합니다. 저장소 루트에서 실행합니다.

```sh
export V=/tmp/ein-verify            # 검증 전용 폴더. 끝나면 통째로 지웁니다.
mkdir -p "$V/home" "$V/pkg" "$V/logs" "$V/projects"

bun install --frozen-lockfile
bun run package                     # dist/ein-<OS>-<CPU>.tar.gz 하나가 생깁니다.
tar -xzf dist/ein-*.tar.gz -C "$V/pkg"
env -i HOME="$V/home" XDG_CONFIG_HOME="$V/home/.config" CODEX_HOME="$V/home/codex" CI=1 \
  EIN_HOME="$V/ein-home" EIN_CONFIG="$V/ein-config.json" PATH="/usr/bin:/bin:/usr/sbin:/sbin" \
  sh "$V"/pkg/ein-*/install.sh --without-cue

export EIN_HOME="$V/ein-home" EIN_CONFIG="$V/ein-config.json" PATH="$V/ein-home/bin:$PATH"
```

이후의 모든 명령은 마지막 줄의 세 변수를 설정한 셸에서 실행합니다. 설치기는 임시 `HOME`에서 돌기 때문에 스킬과 hook이 실제 홈에 등록되지 않습니다. 임시 `PATH`에 `claude`가 없어 Claude Code 스킬 폴더에는 등록하지 않았다는 안내가 나오는데, B4에서 링크로 걸기 때문에 그대로 둡니다. Slack 토큰과 설정 진행 파일은 설정 파일 옆의 `ein-config.json.setup` 폴더, 곧 `$V` 안에 저장됩니다.

### 버전 기록

결과와 함께 남길 값입니다.

```sh
date '+%Y-%m-%d'; uname -sm; git rev-parse --short HEAD; cat "$EIN_HOME/release-tag"   # 로컬 빌드는 source
claude --version; codex --version; agy --version; herdr --version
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
| 검증 전 승인 | 처음 여는 폴더의 신뢰 확인 | hook 신뢰 확인, 처음 여는 폴더의 신뢰 확인 | 실측 기록 없음 |
| 격리 방법 | 실제 로그인을 그대로 사용. 플러그인은 설치본 경로에서 로드 | `CODEX_HOME`을 검증 폴더로 지정하고 그 프로필에서 로그인 | 실측 기록 없음 |
| 초기 회상 대기 설정 | `EIN_SNIFFER_PROMPT_WAIT_MS` | `recall.wait_millis` | `recall.wait_millis` |
| 에이전트의 기억 저장 수단 | mod 도구 `memory_save` | `sniffer memory save` 또는 writer MCP | `sniffer memory save` 또는 writer MCP |
| 새 대화 명령(E5) | `/clear` | `/new` | 대상 아님 |
| 설정 스킬(B4) | `/ein-setup`, `/ein-install` | `$ein-setup`, `$ein-install` | 없음 |
| Slack 연결(E1) | `--pane` 또는 `--session` | `--pane` 또는 `--session` | `--session` |

연동 방식의 상세는 [CLI 연결과 native memory agent](../sniffer/docs/INTEGRATIONS.md)에 있습니다. `agy` 칸의 "실측 기록 없음"은 처음 검증할 때 확인해 이 표에 적습니다.

### 사람이 직접 해야 하는 일

에이전트에게 검증을 맡겨도 아래는 사람이 합니다.

- 에이전트 CLI 로그인
- 처음 여는 폴더의 신뢰 승인(Claude Code, Codex)과 Codex의 hook 신뢰 확인
- 시험용 Slack 앱 만들기와 토큰 입력(`ein setup --tokens`는 본인 터미널에서 실행)
- Slack에서 DM 보내기

운영 중인 Slack 앱 말고 시험용 앱을 씁니다. 같은 앱에는 `listen`, `orchestrate`, `slack connect` 중 수신기 하나만 띄웁니다. 토큰, 프롬프트 원문, 기억 본문은 이슈와 로그에 붙이지 않습니다.

## 2. 자동 검사

| 번호 | 실행 | 통과 기준 |
| --- | --- | --- |
| A1 | `bun run verify` | 종료 코드 0 |
| A2 | `bun run package && sh test/package.sh && sh test/install-release.sh` | 세 명령 모두 종료 코드 0 |
| A3 | `bash sniffer/scripts/demo.sh "$V"/pkg/ein-*/bin/sniffer` | 종료 코드 0 |
| A4 | `EIN_CONFIG=examples/config.json bun run ein check`, `EIN_CONFIG=examples/config.json bun run ein replay < examples/events.jsonl`, `bun run ein --help` | `check`가 "Ein 설정을 확인했습니다 (오프라인)."을 출력하고 `replay`가 `mention`, `own-thread`, `reaction` 세 줄을 출력 |

A1의 어댑터 테스트는 `.node-version` 이상의 Node(22.18 이상, 23.x는 23.6 이상)가 필요합니다. 그보다 낮은 Node에서는 실패하는 것이 맞습니다.

## 3. 설치와 사전 점검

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

통과 기준은 종료 코드가 0이고 `local_capabilities_ready`가 `true`이며 `checks`의 모든 항목이 `true`인 것입니다. `live_model_tested: false`는 정상입니다. `checks`에는 Claude Code는 `mod_installed`와 `mod_loadable`이, Codex는 `app_server`가 들어 있습니다. mod를 불러오지 못하는 Claude Code(2026-12-11 확인 기준 2.1.328 이하)를 구할 수 있으면 실패 보고도 확인합니다. `mod_loadable`이 `false`이고 종료 코드가 0이 아니며, `ein run claude`는 Claude Code를 그대로 띄우되 stderr에 경고 한 줄을 출력해야 합니다.

**B3 기억 연동 로드와 승인.**

- Claude Code: `claude plugin validate "$EIN_HOME/adapters/claude-mod"`가 종료 코드 0으로 끝납니다. "Validation passed with warnings"는 통과입니다.
- Codex: 검증용 프로필에 hook을 등록하고 그 프로필로 실행합니다. `HOME="$V/home" CODEX_HOME="$V/codex-home" sniffer install-hooks`를 실행하면 `$V/codex-home/hooks.json`의 이벤트마다 `sniffer hook codex` 명령이 등록됩니다. 이후 Codex 명령에는 같은 `CODEX_HOME`을 지정하고, 처음 실행할 때 뜨는 hook 신뢰 확인을 승인합니다.
- agy: 위 명령이 `$V/home/.gemini/config/hooks.json`에 `sniffer-memory` 그룹도 함께 씁니다. `agy`가 바꾼 `HOME`에서 로그인하고 실행되는지는 확인한 적이 없습니다. 실제 홈의 `~/.gemini/config/hooks.json`에 등록해야 한다면 그 파일을 먼저 백업하고 검증이 끝나면 복원합니다. 등록된 명령이 검증 폴더의 `sniffer`를 가리키기 때문입니다.

**B4 에이전트 안에서 설정 스킬 실행.** 실제 홈에 등록하지 않고 확인하려면 임시 폴더에 설치본 스킬을 링크로 겁니다.

```sh
mkdir -p "$V/skill-check/.claude/skills" && cd "$V/skill-check"
ln -s "$EIN_HOME/skills/ein-setup" "$EIN_HOME/skills/ein-install" .claude/skills/
claude
```

Claude Code에서 `/ein-setup`을 입력하면 에이전트가 `ein setup --status`로 현재 단계를 읽고 다음 질문 하나만 합니다. `/ein-install`은 `ein doctor` 결과를 읽어 빠진 구성과 다음 할 일을 알려 줍니다. Codex에서는 `$ein-setup`, `$ein-install`로 부릅니다. 설치기는 Codex용 스킬을 홈의 `~/.agents/skills`에 등록하며, 실제 홈을 건드리지 않고 Codex에 보이게 하는 방법은 확인한 적이 없습니다.

## 4. 기억

C2부터는 실제 모델을 씁니다. 프로젝트 폴더에서 `ein run <에이전트>`로 새 세션을 열고, 기억을 조회하라는 말 없이 위의 프롬프트만 입력합니다. C9까지 보려면 세션을 herdr pane에서 엽니다.

```sh
cd "$V/projects/alpha"
ein run claude -- --debug-file "$V/logs/claude-alpha.log"   # Claude Code
ein run codex                                               # Codex (B3의 CODEX_HOME 지정)
ein run agy                                                 # agy
```

회상한 기억이 실제로 전달됐는지는 전달 기록으로 확인합니다. 본문은 들어 있지 않습니다.

```sh
jq -r '.deliveries[] | "\(.state) \(.updated_at) \(.memories | map(.id) | join(","))"' \
  "$EIN_HOME"/memory/state/deliveries/*.json
```

상태는 `claimed`(전달 예약), `emitted`(전달 확인), `uncertain`(전달 여부를 확인하지 못함) 중 하나입니다. 회상이 한 번도 없었으면 `deliveries` 폴더가 없어 `jq`가 파일을 열지 못합니다.

| 번호 | 절차 | 통과 기준 |
| --- | --- | --- |
| C1 | `alpha` 폴더에서 `ein memory search --query "배포 확인 문구"`, `sniffer memory read --id m-verify-alpha`, `sniffer memory read --id m-verify-beta`를 실행하고 `beta` 폴더에서 반대로 실행 | 검색과 읽기가 자기 프로젝트의 문구만 돌려주고, 다른 프로젝트의 ID는 읽지 못함 |
| C2 | 새 세션에서 도구 질문 | 답이 `$V/answers.txt`의 그 프로젝트 문구와 일치하고, 전달 기록에 해당 기억 ID가 `emitted`로 남음 |
| C3 | 새 세션에서 짧은 질문 | 통과·실패를 가리지 않고 반영 여부와 걸린 시간을 기록 |
| C4 | `beta` 폴더의 새 세션에서 도구 질문 | `beta`의 문구만 답하고 `alpha`의 문구는 나오지 않음 |
| C5 | C2와 같은 세션에서 도구 질문을 한 번 더 입력. 이어서 짧은 질문 직후에 도구 질문을 입력 | 두 번째 이후의 질문에서도 회상이 동작. Claude Code는 요청마다 기억 에이전트 ID가 다르고, Codex와 agy는 기억 대화가 이어짐 |
| C6 | C5를 마친 세션의 전달 기록을 확인 | 같은 대화에서 같은 `revision`의 기억이 다시 주입되지 않음(같은 기억 ID가 전달 기록에 한 번만 남음) |
| C7 | 도구 질문을 입력하고 회상이 끝나기 전에 턴을 중단한 뒤, 다른 내용의 질문을 입력. 대화를 압축한 뒤에도 같은 확인 | 앞 질문의 늦은 회상 결과가 다음 답에 섞이지 않음 |
| C8 | 저장 요청을 입력한 뒤 `ein memory search --query "QA 확인 문구"` | 기억이 저장되고 검색됨. 형식이 틀린 저장은 사유가 에이전트에 전달됨 |
| C9 | 위 턴들이 끝날 때마다 `herdr agent list`의 상태를 확인 | 답한 뒤 세션 상태가 `working`에 머물지 않고 `done`이나 `idle`로 바뀜. Claude Code는 종료 줄이 "Waiting for … background agent"로 남지 않음 |

C3은 알려진 한계를 추적하는 항목입니다. 초기 회상 대기(기본 1초) 안에 결정이 나오지 않으면 도구 없는 답에는 기억이 실리지 않습니다. 대기 방식은 [#262](https://github.com/wintermocha/Ein/issues/262)의 5번 항목에서 정합니다.

Claude Code의 C5는 `--debug-file` 로그에서 기억 에이전트 ID를 봅니다. Codex와 agy에서 기억 대화가 이어지는지 확인하는 방법은 실측 기록이 없습니다. C6과 C7은 절차를 끝까지 실행해 본 적이 없으므로, 처음 실행할 때 절차를 다듬어 이 문서에 반영합니다.

## 5. Slack 연결

시험용 앱으로 한 번만 실행합니다. 절차의 상세는 [처음 Slack에 연결하기](slack-cli.md#처음-slack에-연결하기)를 따릅니다. D1로 설정 파일이 생기면 수신기를 처음 띄우기 전에 수신 기록 위치를 검증 폴더로 돌립니다. 이 값이 없으면 수신 기록이 실제 홈의 `~/.local/state/ein`에 남습니다.

```sh
(umask 077; jq --arg f "$V/state/inbound.sqlite" '.stateFile = $f' "$EIN_CONFIG" > "$V/config.tmp") && mv "$V/config.tmp" "$EIN_CONFIG"
```

| 번호 | 절차 | 통과 기준 |
| --- | --- | --- |
| D1 | `ein setup --slack`을 처음부터 끝까지 진행 | 입력을 기다리는 동안 질문 문구가 화면에 남음. App ID 입력 안내, "DM을 받았습니다 …", 소유자 확정 안내("본인 계정이면 y를 입력하고 Enter …")가 차례로 보이고 "Slack 연결 완료 …"로 끝남 |
| D2 | `ein check`, `ein doctor` | `check`가 통과하고, `doctor`가 실패로 보고한 항목이 실제 상태와 맞음(예: herdr 서버를 띄우기 전에는 그 항목만 실패) |
| D3 | `ein listen`을 띄우고 새 DM을 보냄 | stderr에 "Ein: Slack에 연결했습니다. 새 메시지를 기다립니다." 한 줄이 나오고, DM마다 stdout에 `INBOUND dm`으로 시작하는 한 줄이 나옴 |
| D4 | 설정 직후 `ein listen`을 띄워 10분간 관찰. 그다음 설정 파일만 다른 이름으로 옮기고 `ein setup --slack`으로 다시 연결한 뒤, 새 설정에 같은 `stateFile`을 넣고 `ein listen`을 띄움 | 두 경우 모두 연결 코드 DM(`ein-`로 시작)이 `INBOUND`로 나오지 않음 |

D4에서 10분을 보는 이유는 수정 전에 연결 코드 DM이 6분 뒤 다시 전달됐기 때문입니다. 설정 파일이 있으면 `ein setup`은 "설정 파일이 이미 있습니다"만 출력하고 끝나므로, 다시 연결하려면 설정 파일을 옮겨야 합니다. 두 번째 경우는 지금 실패합니다. 재현과 원인은 [#261의 코멘트](https://github.com/wintermocha/Ein/issues/261#issuecomment-7653323907)에 있습니다.

## 6. Slack 요청을 에이전트가 처리

**E1 열어 둔 에이전트를 Slack에 연결.** 5절의 Slack 설정이 있어야 합니다. 프로젝트 폴더에서 `ein run <에이전트>`로 세션을 열고, 같은 폴더의 다른 터미널에서 수신기를 띄웁니다.

```sh
ein slack connect --session verify        # 세 에이전트 공통
ein slack connect --pane <pane ID>        # Claude Code, Codex. ID는 herdr agent list로 확인
```

`--pane` 방식은 에이전트가 herdr pane에서 실행 중이어야 하고, 수신기도 같은 herdr 서버를 써야 합니다. `--session` 방식에서는 에이전트에 "`ein slack next --session verify`로 메시지를 기다리고, 받으면 안내된 명령으로 답한 뒤 다시 기다려 줘"라고 요청합니다. DM을 보내 답장이 같은 DM에 한 번 올라오면 통과입니다. 같은 접수 번호로 같은 답을 `ein slack reply`에 다시 제출해도 답장이 늘지 않아야 합니다. 상세는 [열어 둔 에이전트와 Slack 대화하기](slack-cli.md#열어-둔-에이전트와-slack-대화하기)를 참고하세요.

**E2~E7 준비.** 5절의 Slack 설정을 마치고 D3의 수신기를 끈 상태에서 시작합니다.

Slack 앱과 `EIN_HOME`을 따로 써도 herdr 서버는 나뉘지 않습니다. Ein은 항상 `ein`이라는 이름의 herdr 서버를 쓰고 설정으로 바꿀 수 없으며, 시험용 앱의 작업은 그 서버 안에서 `Ein-<앱 ID>` 워크스페이스로만 구분됩니다. 그래서 E2~E7은 운영 중인 Ein이 그 서버를 쓰지 않는 계정이나 머신에서만 실행합니다. 시작하기 전에 서버가 꺼져 있는지 확인합니다.

```sh
herdr --session ein status server --json     # "running":false 여야 합니다.
```

`"running":true`이면 이 검증이 띄운 서버가 아닙니다. 그 서버를 이어 쓰거나 멈추지 말고, E2~E7은 다른 계정이나 머신에서 실행합니다. 꺼져 있던 서버를 띄우면 herdr가 저장해 둔 워크스페이스를 빈 셸로 되살려 예전 워크스페이스가 보일 수 있지만, 그 안에서 실행 중이던 세션은 없습니다.

서버가 꺼져 있으면 `alpha` 프로젝트에 임의 문자열 네 줄을 담은 파일을 만들고 프로젝트를 연결한 뒤 서버와 수신기를 띄웁니다. `--runner`는 프로젝트 하나가 아니라 설정 전체의 실행기를 검증 대상으로 바꿉니다.

```sh
cd "$V/projects/alpha"
for i in 1 2 3 4; do openssl rand -hex 6; done > lines.txt
ein project connect --id verify-alpha --runner claude --yes     # Codex는 --runner codex
env -u EIN_BOT_TOKEN -u EIN_APP_TOKEN herdr --session ein server   # 에이전트 세션이 아닌 일반 터미널에서
ein orchestrate                                                    # 또 다른 터미널에서
```

서버를 에이전트 pane에서 띄우면 `HERDR_AGENT` 같은 변수를 물려받아 실행기 종류를 잘못 인식하므로 일반 터미널에서 띄웁니다. `ein setup`으로 만든 설정은 작업 탭을 `Ein-<앱 ID>` 워크스페이스에 열고, `herdr session attach ein`으로 볼 수 있습니다. Claude Code는 처음 여는 폴더에서 신뢰 확인 창을 띄우고 herdr가 이 상태를 `blocked`로 보고합니다. 4절을 건너뛰었다면 `alpha` 폴더를 대상 CLI로 한 번 열어 신뢰를 승인해 둡니다(Codex도 같습니다). 요청은 모두 같은 DM에 `project:verify-alpha`를 붙여 보냅니다.

| 번호 | 절차 | 통과 기준 |
| --- | --- | --- |
| E2 | DM: `project:verify-alpha lines.txt를 한 번만 읽고 첫째 줄만 그대로 답해 줘.` | 사람이 화면에 입력하지 않아도 작업이 끝나고 같은 DM에 첫째 줄이 답장으로 옴. `ein jobs show <번호>`에서 실행 완료와 Slack 전송을 확인 |
| E3 | `mv lines.txt "$V/"`로 파일을 치운 뒤 DM: `project:verify-alpha 둘째 줄은?` | 새 창을 열지 않고 같은 세션이 둘째 줄을 정확히 답함 |
| E4 | `herdr --session ein agent list`로 작업 pane을 찾아 `herdr --session ein pane close <pane ID>`로 닫은 뒤 DM: `project:verify-alpha 셋째 줄은?` | 새 pane이 열리고 셋째 줄을 정확히 답함. `herdr --session ein pane process-info --pane <새 pane ID>`의 실행 인자에 저장된 세션 ID가 있음(Claude Code `--resume <ID>`, Codex `resume <ID>`) |
| E5 | 작업 pane에서 직접 새 대화를 시작한 뒤(Claude Code `/clear`, Codex `/new`) DM: `project:verify-alpha 넷째 줄은?` | 요청이 그 창에 입력되지 않고 보류됨. `ein jobs show <번호>`에 세션을 확인하지 못했다는 사유가 남음 |
| E6 | 서버 `ein`을 멈추고 설정 파일을 옮긴 뒤, 에이전트 세션의 셸(`HERDR_AGENT`가 설정된 pane)에서 설정을 다시 진행해 소유자 확정(`ein setup --confirm <사용자 ID>`)이 서버를 띄우게 함. 프로젝트를 다시 연결하고 E2를 실행 | 설정이 "Herdr 작업공간 … 준비 완료."를 출력하고, 작업 탭의 에이전트가 설정한 실행기 종류로 인식되어 작업이 끝남 |
| E7 | `herdr --session ein server stop`으로 서버를 멈춘 뒤 요청을 보냄 | `ein jobs show <번호>`의 보류 사유가 실패한 herdr 명령과 오류 코드(`herdr <명령> failed (<코드>).`)로 시작 |

E4에서 Codex는 Herdr가 세션 ID를 보고하지 않아도 로컬 세션 인덱스와 전경 Codex가 연 세션 잠금 파일로 ID를 확인합니다. 보류되면 [실행기 변경과 검증 범위](slack-cli.md#실행기-변경과-검증-범위)의 확인 순서를 따릅니다. 보류된 작업을 정리하는 방법은 [작업 세션과 Slack 답변 연결](slack-cli.md#작업-세션과-slack-답변-연결)에 있습니다.

E6과 E7은 서버 `ein`을 멈추고, 멈추면 그 서버의 pane에서 실행 중이던 프로세스도 끝납니다. 준비 단계에서 꺼져 있는 것을 확인하고 이 검증이 직접 띄운 서버만 멈춥니다. 멈추기 직전에는 `herdr --session ein agent list`로 실행 중인 에이전트가 이 검증의 작업 세션뿐인지 다시 확인하고, 다른 세션이 보이면 멈추지 않습니다. Ein이 서버를 직접 띄우는 곳은 설정의 소유자 확정 단계뿐이고(`/ein-setup` 스킬도 이 명령을 씁니다), 설정 파일이 이미 있으면 이 단계가 실행되지 않습니다. E6의 절차는 그대로 실행해 본 적이 없습니다. 지금까지는 설정이 쓰는 서버 시작 함수를 에이전트 셸에서 직접 실행해 확인했습니다.

## 7. 작업 위임

프로젝트 폴더에서 위임을 켜고 실행합니다. Slack 설정 없이 됩니다.

```sh
cd "$V/projects/alpha"
ein orchestration enable claude      # Codex는 codex
```

| 번호 | 절차 | 통과 기준 |
| --- | --- | --- |
| F1 | `ein task "README.md의 첫 줄을 그대로 답해 줘"` | 자식 세션의 답이 표준 출력으로 돌아오고 첫 줄과 일치 |
| F2 | `ein task --worktree "README.md 끝에 verified 한 줄을 추가하고 git diff로 확인해 줘"` | 새 worktree에서만 파일이 바뀌고, 부모 폴더의 `git status`는 그대로임. 표준 오류에 기준 커밋, 브랜치, worktree 경로, 변경 파일 목록과 diff 명령이 나옴 |

끝나면 `ein orchestration disable`로 끄고, F2가 만든 worktree는 출력된 경로를 `git worktree remove`로 지웁니다. 상세는 [Slack과 CLI에서 작업 위임하기](slack-cli.md#slack과-cli에서-작업-위임하기)를 참고하세요.

## 8. 결과 기록과 정리

- 실행한 항목은 아래 [실행 기록](#9-실행-기록)의 해당 칸을 날짜, 버전, 결과로 고칩니다. 해 보지 않은 항목은 "미실행"으로 둡니다. 통과로 적으려면 적힌 절차대로 실행해 통과 기준을 직접 확인한 것이어야 합니다. 절차의 일부만 실행했거나 다른 방법으로 확인했으면 "일부 통과"로 적고, 확인한 것과 빠진 것을 함께 남깁니다.
- 찾은 문제는 재현 절차와 근거를 붙여 이슈로 등록합니다. 잘게 나누지 않고 버그, 개선점, 추가 기능으로 묶습니다(예: #261, #262, [#263](https://github.com/wintermocha/Ein/issues/263)).
- 로그는 `$V/logs`에 모으고, 이슈에는 필요한 줄만 옮깁니다.
- 끝나면 수신기와 `ein run` 세션을 닫고, herdr의 검증용 탭을 닫은 뒤 `rm -rf "$V"`로 지웁니다. Slack 토큰도 이 폴더에 있어 함께 지워집니다. A3 데모가 `RESULTS=`로 출력한 임시 폴더도 지웁니다. 시험용 Slack 앱은 다음 검증에 다시 씁니다.

## 9. 실행 기록

지금까지의 실행은 다음과 같습니다.

- **Claude Code** (2026-12-11~13, macOS arm64): Claude Code 2.1.345와 2.1.346, herdr 0.9.5, 시험용 Slack 앱. 릴리스 `main-12`(482a273)로 시작해 문제를 찾았고, 수정 브랜치([#264](https://github.com/wintermocha/Ein/pull/264), [#265](https://github.com/wintermocha/Ein/pull/265), [#266](https://github.com/wintermocha/Ein/pull/266))의 설치본과 소스로 다시 확인했습니다.
- **Codex** (2026-12-12, macOS arm64): Codex CLI 0.174.0, herdr 0.9.5, 격리된 프로필과 임시 Git 프로젝트. 실제 Slack은 쓰지 않았고, 수정은 [#272](https://github.com/wintermocha/Ein/pull/272)입니다.
- **공통 항목** (2026-12-13, macOS arm64): 위 수정이 모두 들어간 `dev`(3e7b50b)에서 이 문서의 1~3절 가운데 실제 모델이 필요 없는 명령과 C1을 적힌 그대로 실행했습니다. Slack은 쓰지 않았고, `agy`는 설치되어 있지 않았습니다.
- **agy**: 실행 기록이 없습니다.

### 공통 항목

| 번호 | 결과 | 비고 |
| --- | --- | --- |
| A1 | 통과 | 12-13 `dev`: Bun 1090개 통과·1개 건너뜀, Go 패키지 10개, 어댑터 테스트 30개 통과 |
| A2 | 통과 | 12-13 `dev` |
| A3 | 통과 | 12-13 `dev` |
| A4 | 통과 | 12-13 `dev` |
| B1 | 통과 | 12-13 `dev`: 임시 홈에만 스킬이 등록되고 실제 홈은 그대로 |
| C1 | 통과 | 12-13 `dev`: 두 프로젝트 모두 자기 문구만 검색되고 상대 프로젝트의 ID는 읽지 못함 |
| D1 | 일부 통과 | 12-12 #265: 첫 질문과 App ID 안내는 실제 화면에서 확인. "DM을 받았습니다" 줄과 소유자 확정 안내 줄은 실제 Slack에서 보지 못함 |
| D2 | 통과 | 12-11 `main-12`: `check` 통과, `doctor`는 띄우지 않은 herdr 서버만 실패로 보고 |
| D3 | 통과 | 12-12 #265에서 연결 표시 줄, #266에서 새 `ein listen`의 일반 DM 수신 |
| D4 | 일부 통과 | 12-12 #266: 새 설정에서는 `orchestrate`로 4시간, `listen`으로 8분 동안 다시 오지 않음. 수신 위치가 남은 `stateFile`로 다시 연결하면 실패(#261에 남음) |

### 에이전트별 항목

| 번호 | Claude Code | Codex | agy |
| --- | --- | --- | --- |
| B2 | 통과 (2.1.346, 12-13 `dev`에서도 확인). 2.1.316에서 실패 보고와 경고도 확인 | 통과 (0.174.0. 12-13 `dev`에서 0.142.3도 통과) | 미실행 |
| B3 | 통과 (`plugin validate`가 2.1.329, 2.1.345, 2.1.346에서 통과. 2.1.316과 2.1.328은 로드 실패) | 통과 (0.174.0: hook 설치와 신뢰 승인) | 미실행 (hook 파일 생성만 12-13에 확인) |
| B4 | 일부 통과 (2.1.346: `/ein-setup`은 App ID 질문까지, `/ein-install` 확인) | 미실행 | 대상 아님 |
| C2 | 일부 통과 (2.1.346: 답에 기억 값 반영 4회 중 4회. 전달 기록은 `uncertain`만 남음) | 통과 (두 프로젝트 문구 일치, `emitted` 확인) | 미실행 |
| C3 | 반영 안 됨 (5회 중 5회) | 반영 안 됨 | 미실행 |
| C4 | 미실행 | 통과 | 미실행 |
| C5 | 통과 (다섯 턴에서 기억 에이전트 7건의 ID가 모두 다름) | 미실행 | 미실행 |
| C6 | 미실행 | 미실행 | 미실행 |
| C7 | 일부 통과 (턴이 끝날 때 실행 중이던 기억 에이전트를 멈춤. 중단과 압축 뒤는 미실행) | 미실행 | 미실행 |
| C8 | 통과 (첫 시도에 저장, 형식 오류 사유 전달) | 미실행 | 미실행 |
| C9 | 통과 (다섯 턴 모두 herdr 상태 `done`) | 미실행 | 미실행 |
| E1 | 미실행 | 미실행 | 미실행 |
| E2 | 통과 (2.1.346: DM 뒤 30초 안에 완료와 답장, 화면 입력 없음) | 일부 통과 (실행기 직접 호출: 첫 요청의 결과 회수. Slack DM 경로는 미실행) | 대상 아님 |
| E3 | 미실행 | 일부 통과 (실행기 직접 호출: 같은 창에서 둘째 줄 확인. Slack DM 경로는 미실행) | 대상 아님 |
| E4 | 미실행 | 일부 통과 (실행기 직접 호출: 새 창에서 같은 UUID로 재개해 셋째 줄 확인. Slack DM 경로는 미실행) | 대상 아님 |
| E5 | 미실행 | 일부 통과 (실행기 직접 호출: `/new` 뒤 후속 요청 차단 확인. Slack DM 경로는 미실행) | 대상 아님 |
| E6 | 일부 통과 (Ein이 띄운 서버가 `HERDR_AGENT`를 물려받지 않고 `claude`로 인식. 그 서버에서 E2는 미실행) | 미실행 | 대상 아님 |
| E7 | 미실행 (단위 테스트로만 확인) | 미실행 | 대상 아님 |
| F1 | 미실행 | 통과 | 대상 아님 |
| F2 | 미실행 | 통과 (배포본) | 대상 아님 |

비고입니다.

- Claude Code의 C2는 답에 기억 값이 반영됐는데도 전달 기록이 `uncertain`으로 남았습니다. mod는 hook 결과에 전달한 문맥이 그대로 남아 있을 때만 `emitted`로 기록합니다. 실제 Claude Code에서 이 조건이 왜 성립하지 않는지는 확인하지 않았습니다.
- E1은 `main-12`에서 검증을 진행한 에이전트 세션이 `--session`으로 직접 연결해 수신, 답장 한 번, 같은 답의 재제출 무시를 확인했습니다. 검증 대상 CLI로는 아직 해 보지 않았습니다.
- Codex의 E2~E5는 Slack을 거치지 않고 `HerdrRunner`와 `createRunTurn`을 직접 호출해 확인한 것이라 일부 통과로 적었습니다. 세션 유지, 재개, 바뀐 대화 차단은 이 직접 호출이 보조 근거입니다. Slack DM으로 보내는 6절의 절차로는 어느 에이전트도 E3~E5를 해 보지 않았습니다.
- Codex의 F1과 F2는 #271에 통과했다는 기록만 있고 절차는 남아 있지 않습니다.

## 10. 아직 목록에 없는 것

지금까지의 검증에서 해 보지 못해 항목으로 넣지 않은 것입니다. 검증하게 되면 항목으로 올립니다.

- 채널 멘션과 전용 채널에서의 작업 요청
- [Task Verification](task-verification/README.md)을 켠 위임과 검수
- 기본 권한 모드에서 기억 저장 확인 창
- Linux에서의 실행기 동작
- `ein handoff`와 예약 프롬프트(`ein schedule`)
