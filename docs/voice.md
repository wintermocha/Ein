# Herdr에서 음성으로 개발 지시 보내기

Ein 저장소에서는 아래의 `ein` 대신 `bun run ein`을 사용하세요. 먼저 저장소 루트에서 준비된 예시를 실행해 녹음부터 제출까지의 흐름을 볼 수 있습니다. 이 명령에는 마이크, 계정, Herdr가 필요하지 않습니다.

```sh
bun run ein voice demo
```

## Mac에서 처음 설정하기

1. 로컬 전사용 SoX, whisper.cpp, 한국어를 지원하는 다국어 모델을 준비하세요.

   ```sh
   brew install sox whisper.cpp
   mkdir -p ~/models/whisper
   curl -fL https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.bin \
     -o ~/models/whisper/ggml-small.bin
   ```

2. 여러 종류의 에이전트를 번갈아 쓰면 설정 파일 없이 시작할 수 있습니다. 기본값은 로컬 Whisper로 전사한 뒤 대상 pane과 같은 제공업체의 경량 모델로 정리합니다. 대상을 생략하면 Claude로 정리합니다. 한 제공업체로 고정하려면 예제 설정을 복사하세요. 다음은 Codex용이며 기존 설정이 있으면 보존합니다.

   ```sh
   mkdir -p ~/.config/ein
   cp -n examples/herdr-voice/config.codex.example.json ~/.config/ein/voice.json
   ```

   설치 패키지의 예제 폴더는 `${EIN_HOME:-$HOME/.ein}/share/herdr-voice`입니다. Claude용은 `config.example.json`, Antigravity용은 `config.agy.example.json`입니다. 각 정리 CLI는 기존 로그인을 사용합니다. 원문 그대로 쓰려면 설정에서 `"cleanup": { "kind": "none" }`을 지정하세요.

3. 대상 에이전트를 Herdr에서 실행한 뒤 음성 입력을 시작하세요. Mac이 요청하면 터미널에 마이크 접근을 허용하세요.

   ```sh
   ein voice doctor
   ein voice record --pick --review
   ```

   받을 에이전트 번호를 고르고 말한 뒤 **Enter**를 누르세요. **120초**가 지나면 자동으로 녹음을 마칩니다. 초안이 뜨면 **s**를 입력하고 Enter를 눌러 제출하세요. **e**를 고르면 여러 줄을 다시 쓸 수 있습니다. 마지막 줄에 **.** 하나를 입력하면 수정이 끝납니다. **q**나 빈 응답은 검토를 취소하고, **Ctrl+C**는 진행 중인 작업을 취소합니다. `--review`를 빼면 대상에 바로 제출합니다.

## 파일, 미리보기, pane 삽입

| 원하는 동작 | 명령 |
| --- | --- |
| 녹음 후 초안만 확인 | `ein voice record` |
| WAV를 전사하고 새 파일에 초안 저장 | `ein voice file --audio recording.wav --write-draft draft.txt` |
| 전사된 텍스트로 정리부터 실행 | `ein voice text --text-file transcript.txt` |
| 특정 pane 점검 후 검토하여 제출 | `herdr agent list`에서 ID 확인 → `ein voice doctor --target w1:p2` → `ein voice record --target w1:p2 --review` |
| 제출 전 대상 pane에서 직접 확인 | `ein voice record --pick --delivery pane-send-text --review` |
| 한 번만 녹음 상한 변경 | `ein voice record --max-seconds 30` |

대상을 생략하면 전송하지 않고, 출력을 파이프로 연결하면 표준 출력에 최종 초안만 씁니다. `--write-draft`에는 새 경로를 지정하세요. `agent-prompt`는 여러 줄을 유지해 제출합니다. `pane-send-text`는 줄바꿈·탭을 공백으로 바꾸며, 검토창에서 **p**를 입력하면 대상 pane에 삽입합니다. 실제 제출은 그 pane에서 Enter를 눌러야 합니다.

## Herdr 팝업과 단축키

설치형 Ein은 Herdr에서 `ein`을 찾을 수 있도록 `${EIN_HOME:-$HOME/.ein}/bin`을 PATH에 넣으세요. 플러그인을 한 번 연결한 뒤 받을 에이전트 pane을 선택한 상태에서 팝업을 엽니다.

```sh
herdr plugin link "${EIN_HOME:-$HOME/.ein}/share/herdr-voice"
herdr plugin pane open --plugin ein.voice --entrypoint dictate
```

플러그인은 팝업을 연 Herdr 세션과 그때 선택된 pane을 사용합니다. 일반 터미널에서 이름 있는 세션을 선택할 때는 `HERDR_SESSION` 환경변수나 `herdr.session` 설정을 사용하세요. 대상을 매번 번호로 고르는 단축키는 Herdr의 `config.toml`에 아래 설정을 추가한 뒤 `herdr server reload-config`로 적용하세요.

```toml
[[keys.command]]
key = "prefix+alt+v"
type = "popup"
command = "ein voice record --pick --review"
width = "80%"
height = "55%"
```

## 전사와 정리 설정

`ein voice`는 기본으로 `~/.config/ein/voice.json`을 읽습니다. `--config FILE`로 v0.2 설정 파일을 직접 지정할 수도 있습니다. 직접 지정한 파일에서 `cleanup`을 생략하면 전사 원문을 사용합니다.

| 설정 | 용도 |
| --- | --- |
| `stt.kind` | `whisper`는 로컬 전사, `openai`와 `gemini`는 해당 API로 오디오 전송, `command`는 사용자 지정 실행 파일입니다. 클라우드 예제는 `config.openai.example.json`과 `config.gemini.example.json`입니다. 각 API 키가 필요하며 Gemini 예제에는 사용할 오디오 모델 이름을 입력하세요. |
| `cleanup.kind` | `claude`, `codex`, `agy`는 전사문을 해당 CLI로 정리합니다. 기본 모델은 각각 `claude-haiku-5-5`, `gpt-6-luna`, `gemini-4-hydrogen-low`입니다. `none`은 원문 사용, `command`는 사용자 지정 정리입니다. |
| `--ein-config PATH` | 선택한 정리 제공업체의 모델을 Ein 설정의 `models`에서 읽어, 이번 호출에 사용합니다. |
| `hints` | 음성에 자주 등장하는 프로젝트명·약어·식별자를 등록합니다. |
| `recording.maxSeconds`, `timeoutMs` | 녹음 상한은 1~120초입니다. `timeoutMs`는 전사·정리 단계별 제한입니다. 예전 이름 `recording.seconds`, `--seconds`도 지원합니다. |
| `herdr.review`, `herdr.delivery` | 검토 여부와 전달 방식을 기본 설정으로 저장합니다. |

사용자 지정 명령은 `argv` 배열로 정의합니다. STT는 독립 인자 `{audio}`로 파일 경로를 받고, 정리 명령은 표준 입력으로 지침과 `{transcript,hints}`를 받습니다. 기존 Ein의 `binary`·`args` 설정도 읽으며, 이 형식의 정리 명령은 전사문만 표준 입력으로 받습니다. [설정 예제와 실행 계약](../examples/herdr-voice/README.md) · [검증 환경과 결과](../examples/herdr-voice/VALIDATION.md)
