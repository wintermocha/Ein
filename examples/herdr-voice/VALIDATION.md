# 검증 기록 — v0.2

확인일: 2026-11-28 (한국 시간)

Ein 기준: `77380ac0924a8d7e7bf214dd08defda4568bb4c4`

환경: Linux x64, Bun 1.4.5, TypeScript 5.9.3. 실제 사용자의 Mac과 별도인 개발 환경입니다.

## 샘플 검증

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

## 전체 저장소 검사 이력 (v0.1)

확인 시점의 `bun test` 결과는 **354 passed / 1 skipped / 11 failed**였습니다.

실패는 기존 `test/omo-runner.test.ts`의 2개와 `test/herdr-omo.test.ts`의 9개입니다. 이 환경에서 Unix-domain socket을 여는 `Bun.serve`가 `EPERM`으로 거절됐고, 관련 OMO runner 테스트는 시작 timeout/이미 종료된 PID 정리 오류(`ESRCH`)로 실패했습니다. 전체 저장소 테스트가 모두 통과했다고 주장하지 않습니다. 해당 기존 파일들은 이번 샘플 변경 범위에 포함되지 않습니다.

전체 검사는 v0.1에서 한 차례 수행했습니다. 이번 v0.2는 예제 폴더만 변경했으며, 기존 OMO socket 테스트는 반복하지 않았습니다. 이번 최종 상태는 위의 샘플 132개 테스트와 샘플·Ein 루트 타입 검사로 확인했습니다.

## 사용자 환경에서 확인해야 하는 항목

- macOS 마이크 권한과 실제 녹음 장치.
- 선택한 Whisper 모델의 한국어 전사 품질·지연.
- 로그인된 Claude/Codex/Gemini CLI의 모델 권한·버전 호환성.
- 유효한 API 키로 실행하는 실제 클라우드 전사.
- 설치된 Herdr TUI의 agent/process-info 응답 및 실제 pane 삽입.

권장 실행 순서는 README의 **demo → doctor → preview → pane 삽입**입니다. 실제 음성/API/Herdr PTY 호출을 수행한 것으로 위 fixture 검증을 해석하면 안 됩니다.
