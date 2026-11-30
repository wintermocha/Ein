# Ein Cue · Herdr TUI 음성 입력 샘플 v0.2

**최대 2분 녹음 → 선택한 STT → 같은 제공업체의 가벼운 CLI 모델로 문장 정리 → Herdr에 프롬프트 제출**을 실행하는 Bun/TypeScript 예제입니다. Enter로 녹음을 일찍 끝낼 수 있습니다. 기본 전송은 `herdr agent prompt`이며, config에서 `herdr pane send-text`와 검토창 사용 여부를 선택합니다.

원본 ZIP의 Ein 기준 커밋은 `77380ac0924a8d7e7bf214dd08defda4568bb4c4`입니다. Ein에는 전체 패치를 적용한 뒤 이 폴더의 실행 코드를 `ein cue`에 연결했습니다. 음성 입력은 Sniffer worker를 실행하거나 메모리를 수정하지 않습니다.

## Ein에서 바로 사용하기

Ein 설치 또는 업데이트 시 Ein Cue를 켜면 사용 중인 Herdr 에이전트 창에서 **F8 → 말하기 → Enter**로 받아쓸 수 있습니다. 기본 로컬 Whisper는 녹음 도중 임시 문장을 표시합니다. 녹음을 마치면 현재 pane의 최근 출력과 입력 중인 글을 참고해 정리한 문장이 그 자리에 남습니다. 기본 설정에서는 원래 입력창에서 Enter로 보냅니다. 나중에 켜려면 아래 명령을 실행하세요. 저장소 루트에서는 `ein` 대신 `bun run ein`을 사용합니다. 기본 설정 경로는 `~/.config/ein/voice.json`입니다.

```sh
ein cue enable
```

설치본의 예제 설정과 플러그인은 `${EIN_HOME:-$HOME/.ein}/share/herdr-voice`에 있습니다. 이 폴더를 `herdr plugin link`에 넘기면 팝업에서 설치된 Ein을 실행합니다. 아래 독립 샘플 명령은 소스의 `examples/herdr-voice` 폴더에서 실행하세요.

## 1. API 크레딧 없이 시작하기

API·마이크·Herdr가 필요 없는 데모:

```sh
bun voice.ts demo
```

demo는 미리 작성한 전사·정리 예시입니다. 실제 품질 측정이나 모델 호출은 수행하지 않습니다.

Codex 사용자 설정 시작:

```sh
cp config.codex.example.json voice.local.json
bun voice.ts doctor --config voice.local.json
```

Claude는 `config.example.json`, Antigravity는 `config.agy.example.json`을 복사하세요. 세 기본 예제 모두 **로컬 Whisper 전사 + 해당 CLI로 텍스트 정리**입니다. 공개 STT API 키·크레딧을 요구하지 않습니다. 텍스트 정리는 CLI의 기존 인증 방식을 따릅니다. 제품 계정 로그인이라면 해당 계정 한도가, API 키 인증이라면 해당 API의 과금·한도가 적용됩니다.

### Codex 설정 예

```json
{
  "stt": {
    "kind": "whisper",
    "binary": "whisper-cli",
    "modelPath": "~/models/whisper/ggml-small.bin",
    "language": "ko"
  },
  "cleanup": { "kind": "codex" },
  "recording": { "binary": "rec", "maxSeconds": 120 },
  "herdr": { "delivery": "agent-prompt", "review": false },
  "hints": ["Ein", "아인", "Herdr", "Sniffer"],
  "timeoutMs": 120000
}
```

`doctor`는 실행 파일, 모델 파일, 선택한 API의 키 환경변수 유무와 설정을 확인합니다. 로그인·모델 권한·실제 마이크·API 호출은 검사하지 않습니다. 파일 입력만 쓰면 `rec`, pane 전송을 하지 않으면 `herdr`는 필요하지 않습니다.

## 2. 녹음: 최대 120초, Enter로 종료

```sh
bun voice.ts record --config voice.local.json
```

- **Enter:** 녹음을 마무리하고 전사·정리로 진행합니다.
- **120초 도달:** 자동으로 녹음을 끝내고 처리합니다.
- **Ctrl+C:** 작업을 취소하고 임시 받아쓰기를 걷어냅니다.

이전 v0.1의 8초는 고정 녹음 시간이었습니다. v0.2의 `recording.maxSeconds`는 **상한**이므로 2분 내내 기다릴 필요가 없습니다. 1~120초로 조정할 수 있습니다.

```sh
bun voice.ts record --config voice.local.json --max-seconds 120
bun voice.ts file --config voice.local.json --audio /absolute/path/recording.wav
bun voice.ts text --config voice.local.json --text-file /absolute/path/transcript.txt
```

`text`는 STT를 생략합니다. `cleanup.kind: "none"`이면 정리 모델도 호출하지 않습니다. 이전 `recording.seconds`/`--seconds`는 최대 길이를 지정하는 별칭으로 지원합니다. 새 이름과 동시에 지정하면 오류입니다. 비대화형 실행에는 Enter 조기 종료가 없어 설정 상한까지 녹음합니다. `timeoutMs`는 전사·정리 단계의 실행 상한으로, 녹음 길이와 별개입니다.

## 3. 전달 방식 선택

| `herdr.delivery` | 실행 명령 | 동작 |
| --- | --- | --- |
| **`agent-prompt` (일반 대상 전달 기본)** | `herdr agent prompt` | 텍스트 입력과 Enter 제출까지 처리; 여러 줄 유지 |
| `pane-send-text` | `herdr pane send-text` | 텍스트만 입력; Enter는 사용자 입력 |

```json
"herdr": { "delivery": "agent-prompt", "review": false }
```

F8과 플러그인 녹음은 전달 방식을 생략하면 `pane-send-text`로 동작합니다. 위처럼 `agent-prompt`를 명시하거나 일반 터미널에서 `--target`이나 `--pick`을 사용하면 기본으로 자동 제출합니다. 대상이 없으면 미리보기만 표시합니다.

```sh
herdr agent list
bun voice.ts record --config voice.local.json --target YOUR_PANE_ID
```

검토하려면 `herdr.review: true` 또는 `--review`를 지정하세요. 선택한 delivery에 따라 `s`(제출) 또는 `p`(삽입)가 표시됩니다. `e`는 수정, `q`/빈 응답은 취소입니다. 수정 시 여러 줄을 입력하고 마지막 줄에 `.` 하나를 넣습니다. 검토 모드는 대화형 터미널이 필요합니다.

한 번만 전달 방식을 바꾸려면 `--delivery pane-send-text`를 붙입니다. 이전 `--submit`은 `--delivery agent-prompt`의 별칭입니다. `pane-send-text`는 raw byte 입력이므로 줄바꿈·탭을 공백으로 바꿉니다. 두 방식 모두 제어 문자를 거절하며 `-`로 시작하면 앞에 공백 한 칸을 붙입니다. 표시한 최종 문자열을 전달합니다. `--write-draft PATH`로 새 파일에 저장할 수 있으며 기존 파일은 덮어쓰지 않습니다.

### Herdr popup

이 폴더에 `voice.local.json`을 준비한 뒤:

```sh
herdr plugin link /absolute/path/to/herdr-voice
herdr plugin pane open --plugin ein.voice --entrypoint dictate
```

manifest가 들어 있는 폴더를 link합니다. popup을 열 때 대상 agent pane을 선택하세요. 시작 시 popup을 연 세션과 `HERDR_PLUGIN_CONTEXT_JSON.focused_pane_id`를 고정하고 끝날 때 포커스를 다시 조회하지 않습니다. popup의 Enter는 녹음 종료이며, 대상 pane의 Enter 제출은 선택한 전달 방식이 처리합니다. Herdr 환경의 PATH에서 Bun/CLI를 찾을 수 있어야 합니다. 일반 터미널에서 다른 로컬 session을 쓰려면 `herdr.session`으로 선택합니다. 원격 `--machine`과 global push-to-talk 단축키는 포함하지 않습니다.

## 4. 메모리 에이전트와 같은 가벼운 정리 프로필

| `cleanup.kind` | 기본 모델 | 기본 effort | 기본 service tier |
| --- | --- | --- | --- |
| `claude` | `claude-haiku-5-5` | `medium` | 제품 기본값 |
| `codex` | `gpt-6-luna` | `low` | `fast` |
| `agy` | `gemini-4-hydrogen-low` | 모델명에 low 포함 | 제품 기본값 |

실제 메모리 에이전트 코드와 대조한 **현재 기본값의 복사본**을 `memory-profiles.ts`가 관리합니다. Ein 소스에서 실행하는 테스트는 원본과의 일치를 확인합니다. 실행 중인 메모리 세션을 읽거나 메모리 에이전트에게 정리를 맡기지 않습니다. 향후 메모리 기본값 변경 시 이 복사본도 갱신해야 합니다.

```json
"cleanup": {
  "kind": "codex",
  "model": "gpt-6-luna",
  "effort": "low",
  "serviceTier": "fast"
}
```

`model`/`effort`는 제품에서 지원하는 값으로 바꿀 수 있습니다. `serviceTier`는 Codex만 지원합니다. 생략한 필드는 위 기본값을 사용합니다. 사용 중인 CLI와 계정에서 지원하는 조합을 선택하세요.

`cleanup.kind`는 메인 CLI에 맞게 고릅니다. Claude/Codex/agy pane에 다른 native cleanup provider를 지정하면 모델 호출 전에 중단합니다. OpenCode 내부 provider와 custom command는 자동 추정하지 않습니다.

- **Claude:** 기존 인증을 유지하는 safe-mode print 실행, 도구 차단, 세션 비저장 옵션. 기업의 강제 관리 설정은 제품 정책을 따릅니다.
- **Codex:** `codex exec`, 사용자 설정 분리, ephemeral, read-only sandbox와 기능 제한. 인증은 유지하되 커스텀 provider 설정은 가져오지 않습니다. 커스텀 provider는 command 어댑터로 연결하세요.
- **agy:** 공식 stream-json stdin에 한 턴을 보내고 입력을 닫습니다. 기존 인증, 임시 workspace의 도구 없는 전용 agent를 사용합니다. 전역 hook이나 제품 로그·대화 저장까지 차단하는 safe mode 보장은 아닙니다.

이전 `--ein-config PATH`는 명시적으로 **메인 세션 모델**을 가져오는 override입니다. 가벼운 기본 프로필을 쓰려면 필요하지 않습니다. live pane에서 변경한 모델을 조회하는 기능도 아닙니다.

## 5. 로컬 STT, Whisper, 장비의 관계

STT는 Speech-to-Text, 즉 **음성을 텍스트로 바꾸는 단계**입니다. Whisper는 음성 인식 모델이며, 샘플은 `whisper.cpp`의 `whisper-cli`를 로컬 엔진으로 사용합니다.

로컬은 **내 머신에서 추론한다**는 뜻입니다. OS 기본 받아쓰기 엔진을 자동 선택한다는 뜻은 아닙니다. 실행 파일과 모델을 준비해야 하며 CPU/GPU·메모리·빌드 옵션에 따라 속도가 달라집니다. whisper.cpp는 CPU 추론과 Apple Silicon의 Metal 등의 가속을 지원합니다. 다른 OS 엔진은 command 어댑터로 별도 연결할 수 있습니다.

| 준비할 도구 | 용도 |
| --- | --- |
| Bun | 샘플 실행; 검증 버전 1.4.5 |
| SoX `rec` | 마이크 녹음; macOS: `brew install sox` |
| whisper-cli + 다국어 모델 | 로컬 전사 |
| Claude/Codex/agy CLI | 문장 정리; 평소 사용하는 인증 준비 |
| Herdr TUI | pane 전달; 0.9.5 CLI 응답 형식 호환 필요 |

whisper.cpp 소스 빌드 예시(CMake와 C/C++ 빌드 도구 필요):

```sh
git clone https://github.com/ggml-org/whisper.cpp.git
cd whisper.cpp
cmake -B build
cmake --build build --config Release -j
sh models/download-ggml-model.sh small
```

`stt.binary`를 실제 `build/bin/whisper-cli`, `stt.modelPath`를 다운로드한 `models/ggml-small.bin` 절대 경로로 설정하세요. 예제의 `~/models/whisper/ggml-small.bin`은 자동 생성하지 않습니다. 한국어에는 `.en` 대신 다국어 모델을 사용합니다.

내장 녹음은 16 kHz mono PCM16 WAV입니다. Whisper 입력도 WAV이며 기존 파일 변환은 `sox input.wav -r 16000 -c 1 -b 16 -e signed-integer output.wav`로 할 수 있습니다. macOS에서는 실행하는 터미널/Herdr의 마이크 권한이 필요할 수 있습니다. 원격 서버에서 실행한다고 로컬 Mac 마이크가 자동 연결되지는 않습니다.

로컬 전사 뒤 클라우드 CLI로 정리하면 **텍스트는 해당 서비스로 전달**됩니다. 정리도 로컬이어야 한다면 cleanup을 `none` 또는 로컬 모델 command로 고르세요.

## 6. API 크레딧과 native 음성

**Codex를 쓴다고 OpenAI 전사 API가 필수인 것은 아닙니다. agy도 같습니다.**

| 경로 | 별도 STT API | 조건 |
| --- | --- | --- |
| 기본: Whisper + Claude/Codex/agy 정리 | 없음 | 로컬 엔진 + 동작하는 CLI 인증/한도 |
| `config.openai.example.json` | OpenAI 전사 | OPENAI_API_KEY + API 조직 크레딧/권한 |
| `config.gemini.example.json` | Gemini Developer API | 오디오 모델 선택 + GEMINI_API_KEY + 해당 프로젝트/모델 할당량 |

API 크레딧·할당량이 없거나 요청 제한에 걸리면 오류로 멈춥니다. 자동으로 다른 엔진에 전환하지 않습니다. API를 쓰지 않으려면 `stt.kind: "whisper"`를 선택하세요. 키는 환경변수로 받고 OAuth 토큰을 추출하지 않습니다.

공식 문서상 적격 ChatGPT Pro/Business 구독자는 API 크레딧 혜택을 활성화할 수 있습니다. API 조직 연결·활성화가 필요하며 signed-in Codex 한도와 별개입니다. Gemini API도 일부 모델/프로젝트에 free tier가 있어 API 키가 곧 유료 사용을 뜻하지는 않습니다. 모든 계정·모델의 무료 사용이나 사용자의 잔액을 전제로 하지 않습니다.

제품 자체 음성 기능도 별도 선택지입니다.

- **agy:** `F5`, `/voice dictate`, `/record`가 입력창에 전사문을 넣습니다. interactive TUI가 필요하고 `--print`에서 비활성화됩니다. 계정별 지원 조건이 있습니다.
- **Codex:** 지원되는 빌드/세션의 `/voice` 또는 `F8`은 음성 대화 기능입니다. 확인한 CLI/schema에서 독립 파일 전사 전용 명령은 찾지 못했습니다. experimental Realtime thread는 별도 대화 통합입니다.
- **Claude:** claude.ai 로그인 기반 `/voice` 받아쓰기가 있습니다. 샘플이 이 UI 기능을 독립 STT API로 호출하지는 않습니다.

샘플은 명시적인 파일→텍스트 작업을 로컬 Whisper 또는 공식 API 어댑터로 처리합니다.

## 7. 다른 엔진 연결

STT command는 오디오 경로를 argv로 받고 stdout에 전사 본문만 출력합니다.

```json
"stt": { "kind": "command", "argv": ["/absolute/path/my-transcriber", "--input", "{audio}"] }
```

`{audio}`는 독립된 배열 원소이며 없으면 마지막 인자로 경로를 붙입니다. 힌트는 `EIN_VOICE_HINTS_JSON`으로 전달합니다. cleanup은 stdin의 정리 규칙과 `{transcript,hints}` 자료를 받아 stdout에 본문을 출력합니다. F8과 플러그인 녹음에서는 선택한 pane의 화면 발췌가 `paneContext`에 추가될 수 있습니다. 이를 철자와 지칭 대상의 참고 자료로 쓰고 발화에서 새로 삽입할 부분만 반환하세요.

```json
"cleanup": { "kind": "command", "argv": ["/absolute/path/my-cleanup"], "output": "text" }
```

Gemini CLI JSON의 response를 읽으려면 `output: "gemini-json"`을 선택합니다. shell 없이 argv로 실행하므로 `|`, `$()`, `&&`를 평가하지 않습니다. wrapper의 도구·hook·기록 정책은 해당 실행 파일의 책임입니다. cleanup은 임시 폴더에서 실행하므로 스크립트/설정은 절대 경로를 권장합니다.

## 8. 적용·검증·한계

ZIP을 푼 폴더에서 독립 실행할 수 있습니다. 현재 Ein에는 이미 전체 패치가 반영되어 있습니다. 아래는 원본 ZIP을 당시의 Ein 소스에 적용하는 절차입니다. **패치 하나만** 선택하세요.

- 처음 적용: `ein-herdr-voice.patch` (기준 Ein 커밋에서 적용).
- 앞서 받은 v0.1을 적용한 상태: `update-from-v0.1.patch`.

```sh
git apply --check /absolute/path/ein-herdr-voice-sample/ein-herdr-voice.patch
git apply /absolute/path/ein-herdr-voice-sample/ein-herdr-voice.patch
```

기존 `voice.local.json`은 덮어쓰지 않습니다. 이전 모델/8초를 명시했다면 override로 남으므로 새 기본값을 쓰려면 설정을 갱신하세요. 패치는 ZIP에 포함되며 저장소 예제 폴더에 중복 저장하지 않습니다.

```sh
bun install --frozen-lockfile
bun test
bun run typecheck
```

원본 Linux 샘플과 Ein에 통합한 macOS 버전의 검증 결과는 [VALIDATION.md](VALIDATION.md)에 기록했습니다.

pane 전송은 macOS/native Linux의 idle/done interactive Claude/Codex/agy/OpenCode를 대상으로 합니다. 시작 시 대상·routing을 고정하고 전송 직전 pane/session/foreground process를 재검사합니다. 일반 shell, OMO observer, headless/RPC pane은 제외합니다. OMO는 기존 RPC bridge에 연결해야 합니다. CLI에는 원자적 대상 확인+write가 없어 검사와 쓰기 사이의 변경 가능성을 완전히 제거하지 못합니다. 전송 오류 후 자동 재시도하지 않으므로 일부 입력 여부를 확인하세요.

파일 제한은 25,000,000 bytes(Gemini 14,000,000), preview 텍스트 64 KiB, pane 전달 16 KiB입니다. 임시 녹음/cleanup 폴더는 일반 완료·오류·취소 후 정리합니다. 외부 CLI의 기록·캐시, 강제 종료/전원 중단 때의 정리까지 보장하지 않습니다.

## 공식 자료

- [Herdr TUI CLI](https://herdr.dev/tui/docs/cli-reference/), [플러그인](https://herdr.dev/tui/docs/plugins/)
- [whisper.cpp](https://github.com/ggml-org/whisper.cpp), [SoX](https://formulae.brew.sh/formula/sox)
- [Claude CLI](https://code.claude.com/docs/en/cli-reference), [받아쓰기](https://code.claude.com/docs/en/voice-dictation)
- [Codex 명령](https://learn.chatgpt.com/docs/developer-commands), [설정](https://learn.chatgpt.com/docs/config-file/config-reference)
- [Antigravity headless](https://antigravity.google/docs/cli/headless), [음성](https://antigravity.google/docs/cli/commands/voice/)
- [OpenAI 전사](https://developers.openai.com/api/docs/guides/speech-to-text), [구독자 API 크레딧](https://developers.openai.com/api/docs/guides/chatgpt-api-credits)
- [Gemini billing](https://aistudio.google.com/docs/billing), [generateContent](https://aistudio.google.com/api-reference/generate-content/generate-content)
