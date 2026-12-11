# Ein Cue로 Herdr에서 음성 지시 보내기

**Claude, Codex 또는 Antigravity 입력창에서 글을 넣을 위치에 커서를 놓고 F8을 누르세요.** 녹음 팝업이 열리고, 말하는 동안 로컬 Whisper가 인식한 문장이 갱신됩니다. **Enter**로 녹음을 마치면 방금 말한 부분이 정리된 문장으로 바뀝니다. 기본 설정에서는 팝업이 닫힌 후 원래 입력창에서 이어 쓰거나 **Enter**로 보낼 수 있습니다. Mac에서 F8이 미디어 키로 동작하면 **Fn + F8**을 누르세요.

## 처음 켜기

Ein Cue는 Mac용 Ein 설치와 업데이트에 포함됩니다. 처음 터미널에서 활성화 질문에 `y`로 답하면 다음 작업을 수행합니다.

1. Herdr의 F8 단축키를 쓸 수 있는지 확인합니다.
2. 기본 로컬 전사에 필요한 SoX와 whisper.cpp가 없으면 Homebrew로 설치합니다. 다국어 Whisper 모델을 `~/models/whisper/ggml-small.bin`에 준비합니다. 모델 다운로드는 약 488 MB이며 전체 시간 제한은 없습니다. 1 KiB/s 미만으로 60초 동안 진행되지 않을 때만 중단하고, 받은 부분은 보관하므로 `ein cue enable`을 다시 실행하면 이어서 받습니다. 서버가 이어받기를 거부하면 받은 부분을 버리고 같은 실행에서 한 번만 처음부터 다시 받습니다. 내려받은 파일은 크기와 SHA-256을 확인한 뒤에만 설치합니다.
3. Herdr에 현재 창용 녹음 단축키를 등록합니다. Mac이 요청하면 Herdr를 실행한 터미널에 마이크 접근을 허용하세요.

나중에 사용하려면 질문에 Enter를 누르세요. 자동 설치에서는 설치 스크립트에 `--with-cue` 또는 `--without-cue`를 전달해 선택할 수 있습니다. 업데이트는 이전 선택을 기억합니다. 이미 Ein을 설치했다면 아래 명령으로 켜세요. Herdr는 미리 설치해야 하며, 기본 녹음·전사 도구도 아직 없다면 Homebrew가 필요합니다.

```sh
ein cue enable
```

저장소에서 쓸 때는 루트에서 `bun run ein cue enable`을 실행하세요. `ein cue status`는 설치할 때의 선택을 보여주고, `ein cue setup`은 설치기처럼 활성화 여부를 대화형으로 묻습니다. `ein cue disable`은 Ein이 추가한 단축키를 해제하고 받은 모델은 보관합니다. F8은 켜기 결정이 저장된 뒤에만 녹음을 시작합니다. 결정을 저장하지 못하면 단축키도 이전 상태로 되돌리고, 중단으로 남은 단축키는 다음 `ein cue setup`이 저장된 결정에 맞춰 정리합니다. 설치 여부와 관계없이 저장소에서 `bun run ein cue demo`로 준비된 예시를 볼 수 있습니다. 기존 스크립트의 `ein voice`도 같은 명령으로 동작합니다.

## Claude·Codex·Antigravity에서 쓰기

세 환경 모두 기본 받아쓰기는 **Mac의 Whisper**가 담당합니다. 녹음 중에 보이는 글은 임시 결과이므로 말이 이어지면 달라질 수 있습니다. 녹음이 끝나면 전체 음성을 전사하고 **현재 창과 같은 제공업체의 CLI**가 문장을 정리합니다. Claude 창에서는 Claude, Codex 창에서는 Codex, `agy` 창에서는 Antigravity가 맡습니다.

F8이나 Herdr 플러그인으로 녹음을 시작하면 그 시점의 pane에서 최근 대화와 화면에 보이는 입력 초안을 읽습니다. 정리 모델은 이 발췌를 이름·코드 식별자·지칭 대상을 확인하는 데 사용하고 방금 말한 부분만 반환합니다. 예를 들어 직전에 `Ein Cue`를 이야기했다면 “아인 큐”의 표기를 판단할 단서가 됩니다. 이 문맥은 정리 제공업체에 전달됩니다.

OpenAI·Gemini·사용자 지정 전사는 녹음이 끝난 뒤 완성된 파일로 한 번 실행합니다. 이 경우에도 `whisper-cli`와 기본 로컬 모델(`~/models/whisper/ggml-small.bin`)이 설치돼 있으면 녹음 중에 Whisper의 임시 결과가 보입니다. 로컬 모델이 없으면 녹음 종료 후부터 전사문이 표시됩니다.

기본값을 쓰려면 제공업체별 예제 파일을 복사할 필요가 없습니다. 이전에 Codex 예제를 복사해 뒀고 세 환경을 번갈아 쓰려면 `~/.config/ein/voice.json`에서 `cleanup` 항목만 지우세요. 정리를 생략하고 전사문을 그대로 보내려면 `"cleanup": { "kind": "none" }`으로 설정하세요. 오디오를 OpenAI나 Gemini API로 보내는 전사는 `stt.kind`로 직접 선택할 때만 사용합니다.

녹음 상한은 **120초**이고 **Ctrl+C**로 취소할 수 있습니다. F8으로 녹음이 끝나는 즉시 제출하려면 `"herdr": { "delivery": "agent-prompt" }`를 설정하세요. 기존에 명시한 전달 설정도 적용됩니다. 별도 검토창을 쓰려면 `"review": true`를 추가하세요. 검토창에서 **p**는 초안 삽입, **s**는 제출, **e**는 수정, **q**는 취소입니다.

검토창에서 **t**를 누르면 현재 초안의 용어 하나를 프로젝트에 저장할 수 있습니다. 예를 들어 **e**로 “큐 파일럿”을 `QueuePilot`으로 고친 뒤 **t**에서 `QueuePilot`을 입력하고 **y**로 확인하세요. 이 확인으로 표기가 즉시 저장됩니다. 다음 호출부터 같은 프로젝트의 실시간 Whisper 미리보기, 최종 전사와 문장 정리에 철자 후보로 전달됩니다. 일반 수정은 초안에만 적용됩니다.

Cue는 대상 pane의 foreground 에이전트 작업 폴더를 사용하며, pane이 없는 명령에서는 현재 작업 폴더를 사용합니다. Sniffer에 등록한 프로젝트나 독립 폴더가 우선이며, 미등록 Git 저장소에서는 작업 트리 루트를 사용합니다. 프로젝트를 확인할 수 없으면 **t**가 표시되지 않습니다. 저장한 용어는 `${EIN_HOME:-$HOME/.ein}/cue/terms.sqlite`에 보관합니다. 최근에 확인한 용어부터 설정의 `hints`와 합쳐 최대 64개, 합계 2048자까지 사용합니다.

Herdr가 원래 입력창의 커서를 보여 주면 그 자리에서 임시 문장을 갱신하며 취소할 때는 Cue가 넣은 글자만 지웁니다. 커서 위치를 처음부터 읽을 수 없는 창에서는 녹음 팝업에서 받아쓰기를 보여 주고 마지막에 한 번 삽입합니다. 녹음 중 다른 입력으로 커서나 초안이 바뀌면 Cue가 편집을 멈춥니다. 그때는 입력창에 남은 임시 문장을 확인하세요.

## 파일, 미리보기, pane 삽입

| 원하는 동작 | 명령 |
| --- | --- |
| 녹음 후 초안만 확인 | `ein cue record` |
| WAV를 전사하고 새 파일에 초안 저장 | `ein cue file --audio recording.wav --write-draft draft.txt` |
| 전사된 텍스트로 정리부터 실행 | `ein cue text --text-file transcript.txt` |
| 특정 pane 점검 후 검토하여 제출 | `herdr agent list`에서 ID 확인 → `ein cue doctor --target w1:p2` → `ein cue record --target w1:p2 --review` |
| 제출 전 대상 pane에서 직접 확인 | `ein cue record --pick --delivery pane-send-text --review` |
| 한 번만 녹음 상한 변경 | `ein cue record --max-seconds 30` |

대상을 생략하면 전송하지 않고, 출력을 파이프로 연결하면 표준 출력에 최종 초안만 씁니다. `--write-draft`에는 새 경로를 지정하세요. `agent-prompt`는 여러 줄을 유지해 제출합니다. `pane-send-text`는 줄바꿈·탭을 공백으로 바꾸며, 검토창에서 **p**를 입력하면 대상 pane에 삽입합니다. 실제 제출은 그 pane에서 Enter를 눌러야 합니다.

## 직접 실행하거나 플러그인으로 열기

터미널에서 `ein cue record --pick --review`를 실행하면 한 번 녹음합니다. `--pick`은 다른 터미널에서 열려 있는 에이전트 중 목적지를 고를 때 쓰고, `--review`는 보내기 전 초안을 확인합니다. F8은 누른 창을 목적지로 사용합니다.

설치형 Ein은 Herdr에서 `ein`을 찾을 수 있도록 `${EIN_HOME:-$HOME/.ein}/bin`을 PATH에 넣으세요. 플러그인을 한 번 연결한 뒤 받을 에이전트 pane을 선택한 상태에서 팝업을 엽니다.

```sh
herdr plugin link "${EIN_HOME:-$HOME/.ein}/share/herdr-voice"
herdr plugin pane open --plugin ein.voice --entrypoint dictate
```

플러그인도 팝업을 연 Herdr 세션과 그때 선택된 창을 사용합니다. 일반 터미널에서 이름 있는 세션을 선택할 때는 `HERDR_SESSION` 환경변수나 `herdr.session` 설정을 사용하세요.

## 전사와 정리 설정

`ein cue`는 기본으로 `~/.config/ein/voice.json`을 읽습니다. `--config FILE`로 v0.2 설정 파일을 직접 지정할 수도 있습니다. 직접 지정한 파일에서 `cleanup`을 생략하면 전사 원문을 사용합니다.

| 설정 | 용도 |
| --- | --- |
| `stt.kind` | `whisper`는 로컬 전사, `openai`와 `gemini`는 해당 API로 오디오 전송, `command`는 사용자 지정 실행 파일입니다. 클라우드 예제는 `config.openai.example.json`과 `config.gemini.example.json`입니다. 각 API 키가 필요하며 Gemini 예제에는 사용할 오디오 모델 이름을 입력하세요. |
| `cleanup.kind` | `claude`, `codex`, `agy`는 전사문을 해당 CLI로 정리합니다. 기본 모델은 각각 `claude-haiku-5-5`, `gpt-6-luna`, `gemini-4-hydrogen-low`입니다. `none`은 원문 사용, `command`는 사용자 지정 정리입니다. |
| `--ein-config PATH` | 선택한 정리 제공업체의 모델을 Ein 설정의 `models`에서 읽어, 이번 호출에 사용합니다. |
| `hints` | 음성에 자주 등장하는 프로젝트명·약어·식별자를 등록합니다. |
| `recording.maxSeconds`, `timeoutMs` | 녹음 상한은 1~120초입니다. `timeoutMs`는 전사·정리 단계별 제한입니다. 예전 이름 `recording.seconds`, `--seconds`도 지원합니다. |
| `herdr.review`, `herdr.delivery` | 검토 여부와 전달 방식을 기본 설정으로 저장합니다. |

사용자 지정 명령은 `argv` 배열로 정의합니다. STT는 독립 인자 `{audio}`로 파일 경로를 받고, 정리 명령은 표준 입력으로 지침과 `{transcript,hints}`를 받습니다. 현재 pane에서 시작한 녹음은 참고할 화면 발췌가 있으면 `paneContext`도 포함합니다. 기존 Ein의 `binary`·`args` 정리 명령은 전사문을 표준 입력으로 받고, 용어 힌트는 사용자 지정 STT와 동일하게 `EIN_VOICE_HINTS_JSON` 환경변수로 받습니다. [설정 예제와 실행 계약](../examples/herdr-voice/README.md) · [검증 환경과 결과](../examples/herdr-voice/VALIDATION.md)
