# src/cue/ — Cue 음성 입력

## OVERVIEW
녹음 → 전사(STT) → 정리(cleanup) → herdr pane 입력까지 처리하는 음성 입력 도구 `ein cue`(별칭 `voice`). 점수 20, 별도 도메인: 자체 설정(`VoiceConfig`), 독립 실행 진입점, 전용 테스트 디렉터리 `test/cue/`와 CI 잡이 있음.

## WHERE TO LOOK
| 단계 | 파일 | 핵심 심볼 |
| --- | --- | --- |
| CLI 진입 | `command.ts` | `cueCommand` (`setup`/`enable`/`disable`/`status`는 `activation.ts`) |
| 메인 흐름 | `voice.ts` | `main` (`#!/usr/bin/env bun`, 직접 실행 가능) |
| 설정 | `config.ts` | `loadVoiceConfig`, `expandPath`, `useEinModel` |
| 녹음 | `record.ts`, `live-transcription.ts` | `recordAudio`, `recordWithLiveTranscription` |
| 전사 | `stt.ts` | `transcribe`, `MAX_AUDIO_BYTES`, `MAX_GEMINI_AUDIO_BYTES` |
| 전사문 정리 | `cleanup.ts`, `terms.ts`, `memory-profiles.ts` | `cleanupTranscript`, `projectVocabulary` |
| pane 대상·입력 | `herdr.ts`, `pane-frame.ts` | `pickHerdrTarget`, `createHerdrPaneEditor`, `deliverHerdrText` |
| 단축키 | `shortcut.ts`, `activation.ts` | `checkVoiceShortcut`, `setVoiceShortcut` |
| 의존성 설치 | `dependencies.ts` | `prepareVoiceDependencies`, `installWhisperModel` |
| 하위 프로세스 | `process.ts` | `runCommand`, `childEnvironment` |
| 터미널 프롬프트 | `prompt.ts` | `createPrompt` |

사용자 문서: `docs/voice.md`, `examples/herdr-voice/README.md`.

## CONVENTIONS
- STT provider는 `stt.kind`로 `whisper`/`openai`/`gemini`/`command` 중 선택, provider 간 자동 대체 없음. 오디오 크기 한도는 상수.
- 외부 도구(whisper, herdr, Gemini CLI 래퍼)는 `runCommand`로 argv 그대로 실행. 셸을 거치지 않으므로 `|`, `$()`, `&&`는 해석되지 않는다.
- `stt.binary`, `stt.modelPath`는 절대 경로. cleanup은 임시 폴더에서 실행되므로 설정의 스크립트·파일도 절대 경로로 둔다.
- `herdr.ts`는 herdr TUI 계약(파일 상단 주석의 herdr 커밋/버전)에 맞춰 작성됨. herdr 동작을 바꿀 때 그 주석을 함께 갱신한다.
- `src/doctor.ts`가 `expandPath`, `childEnvironment`, `runCommand`를 재사용한다. 시그니처 변경 시 함께 수정.

## ANTI-PATTERNS
- STT 명령 argv를 비워 두지 말 것 (`stt.ts`가 거부).
- 입력 EOF에서 이미 받은 줄을 버리지 말 것 (`prompt.ts`).
- 명시적으로 지정한 세션이 다른 플러그인의 소켓을 이어받게 하지 말 것 (`herdr.ts`).
- 사용자가 pane에 직접 입력하기 시작하면 편집을 멈춘다. 사용자 입력을 덮어쓰지 말 것.
- 전사문·오디오를 로그에 남기지 말 것. provider API 키가 들어갈 수 있는 요청 헤더·URL·fetch 오류도 그대로 출력하지 않는다 (`stt.ts`는 고정 문구로 실패).
