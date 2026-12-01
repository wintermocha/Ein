# 검증 기록 — v0.2

## 현재 pane 문맥과 실시간 받아쓰기 · 2026-11-30

- 격리된 Herdr 0.9.5에서 실제 F8 키로 녹음 팝업을 열었습니다. 테스트용 입력창의 `LEFT-|RIGHT` 위치에서 임시 전사 두 개가 차례로 보였고 최종 초안은 `LEFT-QuartzRiver updated.RIGHT`로 남았습니다. 다시 F8로 시작해 Ctrl+C로 취소했을 때 기존 문장과 커서 위치가 복원됐습니다. 녹음기·전사·정리 응답에는 재현 가능한 fixture를 사용했습니다.
- 실제 Codex 0.140 입력창에서도 빈 초안, 기존 문장 중간의 한국어 삽입과 교체, 세 줄로 줄바꿈된 문장, 취소, 외부에서 커서를 움직였을 때의 중단을 확인했습니다.
- 별도 시험에서 실제 SoX 14.4.2와 whisper.cpp 1.9.5에 영어 음성 파일을 녹음 속도로 흘려보냈습니다. WAV 헤더가 확정되기 전에 로컬 Whisper가 여러 임시 문장을 반환했고, 녹음 종료 후 전체 음성을 전사했습니다.
- 정리 단계에 원래 대화·초안과 전사문이 구분돼 들어가는지 확인했습니다. 실제 Codex 정리 모델은 합성 예제에서 발음대로 적힌 이름을 문맥의 `RetryQ`로 복원하고 “다섯 번, 아니 세 번”을 “세 번”으로 정리했습니다. 용어 교정은 모델과 문맥에 따라 달라집니다. 이 시험에는 물리 마이크나 개인 대화를 사용하지 않았습니다.

## Ein Cue 이름 전환 · 2026-11-29

macOS arm64에서 음성 입력과 Herdr 플러그인이 이미 활성화된 구버전 설치본을 `ein update`로 업데이트했습니다. 개인 설정과 기존 플러그인 연결을 유지한 채 팝업 이름이 **Ein Cue**로 바뀌고, F8은 `ein cue record --active-pane`에 한 번만 연결됐습니다. 실행 중인 Herdr에서 F8로 연 팝업이 원래 창에 전사문을 제출하는 것도 확인했습니다. 설치된 CLI에서 `ein cue text`와 기존 `ein voice text`가 같은 입력으로 동일한 초안을 저장했습니다.

## 설치와 현재 창 단축키 · 2026-11-29

macOS arm64 임시 사용자 폴더에서 구버전 Ein 실행 파일로 `ein update`를 실행해 새 테스트 릴리스를 설치했습니다. 실제 PTY에서는 설치 스크립트를 파이프로 전달해도 최초 질문에 답할 수 있었습니다. 거절한 뒤 재설치하면 다시 묻지 않았고, 무인 설치에서 아직 결정하지 않았을 때는 모델 다운로드와 키 등록을 보류했습니다.

- `voice enable`로 공식 다국어 Whisper small 모델 487,601,967바이트를 내려받아 고정된 SHA-256을 검사했습니다. 해당 모델과 실제 whisper.cpp로 JFK 음성 파일을 전사했고, 같은 임시 환경에서 `voice disable`로 단축키를 해제했습니다.
- Herdr 0.9.5 클라이언트에 PTY로 F8 키를 입력했습니다. 팝업의 녹음기 fixture와 실제 Whisper를 거쳐 처음 선택한 Codex 테스트 창에 문장과 Enter가 도착했습니다. 비활성화 후 F8은 원래 터미널로 전달됐습니다. 물리 마이크는 사용하지 않았습니다.
- 별도 음성 설정이 없는 Claude·Codex·agy 창을 각각 검사했습니다. 세 경우 모두 기본 STT는 로컬 Whisper였고 정리 CLI는 해당 창의 제공업체를 따랐습니다. 기존 F8과 충돌하거나 모델 검증에 실패한 경우도 확인했습니다.

최종 `bun test`는 53개 파일에서 **487개 통과, 실패 0개**였으며 루트와 샘플의 타입 검사도 통과했습니다. 앞선 실행에서는 원본 정리 테스트의 500 ms 제한 안에 테스트용 프로세스가 기록 파일을 만들지 못한 사례가 한 번 있었습니다. 같은 테스트가 개별 실행과 최종 전체 실행에서 모두 통과했습니다.

## Ein 통합 검증 · 2026-11-29

macOS arm64, Bun 1.4.2, Herdr TUI 0.9.5에서 확인했습니다. `5445108`은 원본 ZIP의 전체 패치(`ein-herdr-voice.patch`)를 적용한 커밋입니다. 코드, 설정, 문서, 테스트 등 29개 파일이 ZIP과 바이트 단위로 일치합니다. 아래 결과는 원본을 Ein 명령과 설치 패키지에 연결한 뒤의 검사입니다.

| 확인한 경로 | 관찰한 결과 |
| --- | --- |
| 원본 샘플 | 통합 전 `bun test examples/herdr-voice`에서 8개 파일의 테스트 132개, 검증식 424개 통과. 이후 Cue를 루트 프로젝트에 통합하면서 테스트 파일들은 `test/cue/`로 이동했고, 현재는 저장소 루트에서 `bun run test:voice`(`bun test ./test/cue`)로 실행됩니다. |
| 전체 Ein 저장소 | `bun test`에서 50개 파일, **464개 통과, 실패 0개**, 검증식 1,944개. 원본 테스트 132개가 모두 포함됐으며 임시 Unix 소켓·HTTP 서버가 필요한 테스트도 실행했습니다. |
| 타입 검사 | 통합 당시 `bun run typecheck`와 `bun run --cwd examples/herdr-voice typecheck` 통과. 루트 통합 후에는 루트 `bun run typecheck`로 함께 검사합니다. |
| 녹음과 취소 | 두 진입점에서 실제 SoX에 48 kHz 스테레오 합성음을 입력해 16 kHz 모노 PCM16 WAV를 확인. 1초 상한에서 16,000프레임. PTY에서 Enter로 일찍 마치거나 Ctrl+C로 취소할 수 있었고, Enter 직후 파일 마무리 도중 취소해도 전사·저장 없이 종료 코드 130. |
| 로컬 전사 | 컴파일한 `ein voice file`과 실제 whisper.cpp에 JFK 영어 WAV, `ggml-tiny.en-q5_1.bin`을 사용해 두 문장 전사. |
| 실제 Herdr 팝업 | 별도 서버에서 소스·설치형 플러그인을 각각 연결해 열고, 준비한 음성 파일을 주는 녹음기와 실제 Whisper를 사용. 테스트용 Codex 수신 pane에서 전사문과 제출용 Enter를 확인. `text --plugin-target`로 보낸 한국어도 같은 방식으로 수신. |
| 대상 선택·수정 | 실제 PTY와 Herdr 응답 fixture에서 `text --pick --review`로 두 줄을 다시 작성한 뒤 선택한 pane에 한 번 전송. 선택 도중 대상의 native session이 바뀌면 전송 없이 종료. 설정에 다른 세션이 지정된 경우에도 팝업은 시작 세션의 소켓을 사용. |
| 정리·클라우드 전사 | 실제 Claude 2.1.321 및 Codex 0.140·0.171 CLI를 로컬 모의 API와 연결해 최종 응답 추출 확인. Antigravity는 자식 프로세스 fixture로, OpenAI·Gemini 전사의 요청 본문·취소·오류는 로컬 HTTP 서버로 검증. |
| Mac 패키지 설치 | 격리된 빌드에서 `sh scripts/package.sh`와 `sh test/package.sh` 통과. Bun 없는 PATH에서 설치본으로 초안 저장, 개인 음성 설정 보존 및 설치 실패 시 복구 확인. README, VALIDATION, 예제 설정 5개와 설치형 플러그인만 음성 리소스로 포함. |

물리 마이크·마이크 권한, 한국어 실음성 인식 품질, 사용자 계정에 로그인한 클라우드 모델 호출은 이 검사 범위 밖입니다. 실제 Herdr 전송은 격리된 테스트 pane에서 확인했습니다.

## 원본 ZIP 검증 기록 · Linux

확인일: 2026-11-28 (한국 시간)

Ein 기준: `77380ac0924a8d7e7bf214dd08defda4568bb4c4`

환경: Linux x64, Bun 1.4.5, TypeScript 5.9.3. 실제 사용자의 Mac과 별도인 개발 환경입니다.

### 샘플 검증

| 확인 | 결과 |
| --- | --- |
| `bun test examples/herdr-voice` | **132 passed / 0 failed**, 8개 파일, 424 assertions |
| 샘플 `tsc --noEmit -p examples/herdr-voice` | 통과 |
| Ein 루트 `tsc --noEmit` | 통과 |
| `bun voice.ts demo` | API 키·마이크·Herdr 없이 정상 종료 |
| 실제 PTY에서 Enter로 조기 종료 → 로컬 STT → 가벼운 Codex 프로필 → 자동 제출 | 가짜 녹음기/STT/CLI/Herdr 실행 파일로 통과 |
| 실제 PTY에서 Ctrl+C 취소 | 모델 정리·Herdr 전송 없이 종료 및 임시 폴더 삭제 확인 |
| Herdr plugin manifest TOML 파싱 | 통과 |
| diff 공백 오류 검사 | 통과 |

v0.2 PTY 확인에서는 상한 120초를 녹음기에 전달한 뒤 Enter로 일찍 종료했습니다. WAV가 마무리되고, 정리에 `gpt-6-luna` / reasoning `low` / service tier `fast`가 사용되도록 CLI 인자가 전달됐으며, 추가 확인 키 없이 `agent prompt`가 한 번 기록됐습니다. 전송 문자열은 표시된 문장과 일치했고 임시 녹음 파일은 삭제됐습니다. 별도 실행에서 Ctrl+C로 취소하면 문장 정리와 Herdr 호출이 모두 생기지 않는 것도 확인했습니다. 실제 마이크·모델·Herdr 서버로 호출한 것은 아닙니다.

설정별 `agent-prompt`/`pane-send-text`, native cleanup provider 불일치 거절, 세 프로바이더의 로컬 STT 기본 구성, 메모리 모델 기본값·override, native agy의 stdin/stream JSON 계약을 자동 테스트했습니다. 녹음 상한, 정상 SIGINT 마무리, 빈/미완성 WAV, 취소와 하위 프로세스 정리도 검사했습니다.

메모리 프로필을 실제 Ein 구현과 대조하는 테스트 한 개는 전체 Ein 소스가 있을 때 실행됩니다. 독립 ZIP만 푼 환경에서는 그 대조 테스트가 skip되고 나머지 테스트가 실행됩니다.

자동 테스트는 실제 자식 프로세스와 loopback HTTP 서버를 사용했습니다. 명령 인자·stdin, multipart/JSON 형식, 오류/취소, 출력 제한, 프로세스 종료, provider fallback 부재, 대상 변경 감지와 중복 전송 거절을 확인했습니다. API 서버와 CLI 응답은 결정적인 fixture를 사용했습니다.

### 전체 저장소 검사 이력 (v0.1)

확인 시점의 `bun test` 결과는 **354 passed / 1 skipped / 11 failed**였습니다.

실패는 기존 `test/omo-runner.test.ts`의 2개와 `test/herdr-omo.test.ts`의 9개입니다. 이 환경에서 Unix-domain socket을 여는 `Bun.serve`가 `EPERM`으로 거절됐고, 관련 OMO runner 테스트는 시작 timeout/이미 종료된 PID 정리 오류(`ESRCH`)로 실패했습니다. 전체 저장소 테스트가 모두 통과했다고 주장하지 않습니다. 해당 기존 파일들은 이번 샘플 변경 범위에 포함되지 않습니다.

전체 검사는 v0.1에서 한 차례 수행했습니다. 이번 v0.2는 예제 폴더만 변경했으며, 기존 OMO socket 테스트는 반복하지 않았습니다. 이번 최종 상태는 위의 샘플 132개 테스트와 샘플·Ein 루트 타입 검사로 확인했습니다.

### 당시 사용자 환경에서 확인해야 했던 항목

- macOS 마이크 권한과 실제 녹음 장치.
- 선택한 Whisper 모델의 한국어 전사 품질·지연.
- 로그인된 Claude/Codex/Gemini CLI의 모델 권한·버전 호환성.
- 유효한 API 키로 실행하는 실제 클라우드 전사.
- 설치된 Herdr TUI의 agent/process-info 응답 및 실제 pane 삽입.

권장 실행 순서는 README의 **demo → doctor → preview → pane 삽입**입니다. 실제 음성/API/Herdr PTY 호출을 수행한 것으로 위 fixture 검증을 해석하면 안 됩니다.
