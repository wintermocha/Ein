# src/cue/ — Cue 음성 입력

## 개요

녹음부터 음성 인식(STT), 전사문 정리(cleanup), Herdr pane 입력까지 처리하는 음성 입력 도구 `ein cue`(별칭 `voice`) 모듈이다. 자체 설정(`VoiceConfig`), 독립 실행 진입점, 전용 테스트(`test/cue/`) 및 CI 잡을 가진다. 사용자 문서는 [Ein Cue 가이드](../../docs/voice.md)와 [herdr-voice 예제](../../examples/herdr-voice/README.md)에 있다.

## 구조

```mermaid
flowchart LR
    REC["녹음<br/>(record.ts · live-transcription.ts)"] -->|"오디오"| STT["전사 STT<br/>(stt.ts: whisper · openai · gemini · command)"]
    STT -->|"원문 전사"| CLEAN["전사문 정리<br/>(cleanup.ts · terms.ts · memory-profiles.ts)"]
    CLEAN -->|"정리된 문장"| PANE["pane 입력<br/>(herdr.ts · pane-frame.ts)"]
    USER["사용자 직접 입력 감지"] -.->|"편집 즉시 중단"| PANE
```

## 찾아볼 위치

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

## 관례

- STT provider는 `stt.kind`로 `whisper`·`openai`·`gemini`·`command` 중 하나를 선택하며 provider 간 자동 대체는 없다. 오디오 크기 한도는 상수로 관리한다.
- 외부 도구(`whisper`, `herdr`, Gemini CLI 래퍼)는 `runCommand`로 argv 그대로 실행한다. 셸을 거치지 않으므로 `|`, `$()`, `&&`는 해석되지 않는다.
- `stt.binary`와 `stt.modelPath`는 절대 경로를 사용한다. cleanup은 임시 폴더에서 실행되므로 설정의 스크립트·파일 경로도 절대 경로로 둔다.
- `herdr.ts`는 herdr TUI 계약(파일 상단 주석의 herdr 커밋/버전)에 맞춰 작성한다. herdr 연동 동작을 바꿀 때는 그 주석도 함께 갱신한다.
- `src/doctor.ts`가 `expandPath`, `childEnvironment`, `runCommand`를 재사용하므로 시그니처를 바꿀 때 함께 수정한다.

## 금지 패턴

- STT 명령 argv를 비워 두지 않는다(`stt.ts`가 거부).
- 입력 EOF에서 이미 받은 줄을 버리지 않는다(`prompt.ts`).
- 명시적으로 지정한 세션이 다른 플러그인의 소켓을 이어받게 하지 않는다(`herdr.ts`).
- 사용자가 pane에 직접 입력하기 시작하면 편집을 즉시 멈춘다. 사용자 입력을 덮어쓰지 않는다.
- 전사문과 오디오를 로그에 남기지 않는다. provider API 키가 포함될 수 있는 요청 헤더·URL·fetch 오류도 그대로 출력하지 않는다(`stt.ts`는 고정 문구로 실패).
