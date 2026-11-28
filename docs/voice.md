# Herdr TUI에서 음성으로 입력하기

`ein voice record`는 마이크에서 받은 한국어·영어 음성을 전사하고 개발 지시로 정리합니다. 말하는 도중 **Enter**를 누르면 바로 처리합니다. **120초**가 지나면 자동으로 녹음을 마치며 **Ctrl+C**를 누르면 취소합니다.

## 처음 실행하기

Mac 터미널에서 SoX와 whisper.cpp를 설치하고 한국어를 지원하는 Whisper 모델을 받습니다. 아래 경로는 기본 설정과 같습니다.

```sh
brew install sox whisper.cpp
mkdir -p ~/models/whisper
curl -fL https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.bin \
  -o ~/models/whisper/ggml-small.bin
```

대상 에이전트가 열린 Herdr 세션에서 다음 명령을 실행하세요. 먼저 `herdr agent list`에서 pane ID를 찾고 예시의 `w1:p2`를 바꿉니다. 이름이 있는 세션을 외부 터미널에서 사용할 때는 같은 셸에서 `export HERDR_SESSION=세션이름`으로 선택하세요.

```sh
herdr agent list
ein voice doctor --target w1:p2
ein voice record --target w1:p2
```

Mac이 요청하면 녹음을 시작한 터미널에 마이크 사용을 허용하세요. 기본값에서는 대상이 Claude·Codex·Antigravity이면 같은 CLI의 메모리 에이전트와 같은 경량 모델로 정리하고, `herdr agent prompt`로 텍스트와 Enter를 한 번에 보냅니다. 녹음 파일과 검토용 임시 파일은 명령이 끝날 때 삭제됩니다.

대상을 생략한 `ein voice record`는 정리된 문장을 표준 출력에 표시합니다. 이때 기본 정리 도구는 Claude입니다. 소스 체크아웃에서는 모든 `ein` 명령을 `bun run ein`으로 실행할 수 있습니다.

## Herdr 단축키

Herdr의 `config.toml`에 아래 항목을 추가하고 같은 세션에서 `herdr server reload-config`를 실행하세요. Herdr의 PATH에 설치한 `ein`이 있어야 합니다. 단축키를 누르면 팝업에서 받을 에이전트 번호를 선택한 뒤 녹음합니다.

```toml
[[keys.command]]
key = "prefix+alt+v"
type = "popup"
command = "ein voice record --pick"
width = "80%"
height = "55%"
```

## 전사·정리·전달 설정

기본 설정 파일은 `~/.config/ein/voice.json`입니다. 다른 파일은 `--config FILE`로 선택합니다. 아래 예시는 로컬에서 한국어를 전사하고 Codex로 정리합니다.

```json
{
  "recording": { "binary": "rec", "maxSeconds": 120 },
  "stt": { "kind": "whisper", "binary": "whisper-cli", "modelPath": "~/models/whisper/ggml-small.bin", "language": "ko" },
  "cleanup": { "kind": "codex" },
  "herdr": { "delivery": "agent-prompt", "review": false },
  "hints": ["Ein", "아인", "Herdr", "Sniffer"],
  "timeoutMs": 120000
}
```

| 설정 | 동작 |
| --- | --- |
| `recording.maxSeconds` | 1~120초. 예전 샘플의 `recording.seconds`도 읽습니다. |
| `hints` | 한국어와 함께 말할 프로젝트 이름, 약어, 식별자를 등록합니다. 기본 Whisper와 문장 정리에 전달합니다. |
| `timeoutMs` | 녹음 후 전사와 정리 각각에 적용하는 시간 제한입니다. |
| `herdr.delivery` | `agent-prompt`는 제출까지 합니다. `pane-send-text`는 줄바꿈과 탭을 공백으로 바꿔 입력하며, 대상 pane에서 직접 Enter를 누릅니다. |
| `herdr.review` | `true`이면 전사 원문과 초안을 보고 `s`로 전달, `e`로 vi 편집, `q` 또는 Enter로 취소합니다. 한 번만 검토하려면 `--review`를 사용하세요. |

`cleanup`을 생략하면 대상 pane을 따릅니다. OpenCode에서는 사용할 정리 도구를 직접 지정하세요. OMO의 출력 전용 pane은 음성 입력 대상에 포함되지 않습니다.

| `cleanup.kind` | 기본 모델 | 옵션 |
| --- | --- | --- |
| `claude` | `claude-haiku-5-5` | `effort: "medium"` |
| `codex` | `gpt-6-luna` | `effort: "low"`, `serviceTier: "fast"` |
| `agy` | `gemini-4-hydrogen-low` | 낮은 추론 강도의 모델 |
| `none` | 원문 사용 | 로컬 Whisper와 함께 쓰면 전사·정리가 모두 로컬에서 끝납니다. |
| `command` | 사용자 지정 | `binary`와 `args`를 지정합니다. 실행기는 표준 입력으로 전사문을 읽고 표준 출력으로 정리문을 반환합니다. |

각 CLI는 기존 인증을 사용합니다. `cleanup.model` 등으로 기본값을 바꿀 수 있습니다. 로컬 Whisper를 쓰면 별도 전사 API 크레딧이 필요하지 않습니다. Claude·Codex·Antigravity로 정리할 때는 **전사문**이 선택한 제공업체로 전달되고 해당 계정의 사용 한도가 적용됩니다.

Codex 정리는 임시 읽기 전용 세션에서 사용자 설정 파일을 제외하고 실행합니다. 사용자 설정의 별도 모델 제공업체가 필요하면 `cleanup.kind`를 `command`로 지정해 해당 실행기를 연결하세요.

클라우드 전사를 원하면 다음 표에 따라 `stt`를 교체하세요. 이 경우 **녹음 파일**을 해당 API에 보내며, API 키와 사용 가능한 할당량이 필요합니다. 선택한 전사가 실패하면 전송을 중단합니다.

| 전사 방식 | `stt` 설정 예 |
| --- | --- |
| OpenAI | `{"kind":"openai","model":"gpt-4o-mini-transcribe","language":"ko"}`, 환경 변수 `OPENAI_API_KEY` |
| Gemini | `{"kind":"gemini","language":"ko"}`, 환경 변수 `GEMINI_API_KEY`. `model`에 계정에서 오디오 입력을 지원하는 모델을 지정할 수 있습니다. |
| 사용자 지정 | `{"kind":"command","binary":"/path/to/transcribe","args":["{audio}"]}`. `{audio}`는 임시 WAV 경로로 치환하고 표준 출력을 전사문으로 읽습니다. |
