# 출처와 라이선스 범위

## 독립 구현

Ein의 Sniffer는 Go로 새로 작성한 개인용 장기 기억 엔진입니다. 참고 프로젝트의 소스 코드나 프롬프트, 테스트를 복사·번역해 쓰지 않았습니다. 데이터 스키마와 검색 점수 계산, 프로세스 구조, IPC, 트랜잭션 저널, 전달 중복 키, 테스트 픽스처 모두 Sniffer에서 독자적으로 설계했고, 참조 프로젝트의 모듈이나 npm 패키지를 가져와 쓰지도 않습니다.

다만 커밋된 기억만 조회하기, `description` 중심 탐색, 읽기 전용 회상과 명시적 저장 분리, 중복 전달 억제라는 핵심 동작 원칙은 아래 저장소에서 아이디어를 참고했습니다.

- 저장소: https://github.com/code-yeongyu/oh-my-openagent
- 고정 커밋: `615362696c6717908d0aafa540ce9d3ec71daeb1`
- [Kibitzer AGENTS.md](https://github.com/code-yeongyu/oh-my-openagent/blob/615362696c6717908d0aafa540ce9d3ec71daeb1/packages/omo-senpi/src/components/memory/kibitzer/AGENTS.md)
- [Kibitzer tools/memory.ts](https://github.com/code-yeongyu/oh-my-openagent/blob/615362696c6717908d0aafa540ce9d3ec71daeb1/packages/omo-senpi/src/components/memory/kibitzer/tools/memory.ts)
- [memory-core frontmatter.ts](https://github.com/code-yeongyu/oh-my-openagent/blob/615362696c6717908d0aafa540ce9d3ec71daeb1/packages/memory-core/src/memfs/frontmatter.ts)
- [고정 커밋의 LICENSE.md](https://github.com/code-yeongyu/oh-my-openagent/blob/615362696c6717908d0aafa540ce9d3ec71daeb1/LICENSE.md)

참조 저장소는 해당 커밋에서 Sustainable Use License를 따릅니다. Sniffer는 독립적으로 새로 작성한 코드로 MIT LICENSE를 적용하며, 아래 외부 의존성은 각자의 라이선스를 따릅니다. (원본 코드를 참고한 뒤 새로 구현한 형태이므로 별도의 정식 clean-room 절차나 법률 검토를 거친 것은 아닙니다.)

## 외부 의존성

| 의존성 | 고정 버전 | 용도와 라이선스 |
|---|---|---|
| `go.yaml.in/yaml/v3` | v3.0.6 | YAML parser. Apache-2.0 / MIT, vendor 내 고지 참조 |
| `golang.org/x/text` | v0.44.0 | Unicode NFC·case folding. BSD-3-Clause, vendor 내 LICENSE/PATENTS 참조 |
| Go | `go.mod` 최소 1.26.0 (v0.4.0 원본 빌드 toolchain 1.27.4) | Go BSD-style 라이선스, 바이너리에 포함된 표준 라이브러리 고지는 THIRD-PARTY-NOTICES.txt 참조 |
| Git | 사용자의 설치본 | 별도 실행 프로그램. 이 패키지에 Git 바이너리를 배포하지 않음 |

의존성 버전과 무결성은 `go.mod`, `go.sum`, `vendor/modules.txt`에 고정되어 있으며, 참고한 upstream Kibitzer 파일은 `vendor/`나 배포본에 들어 있지 않습니다.

## 연결 API의 공식 자료

아래 문서를 확인한 기준일은 **2026-11-26 KST**입니다. 각 CLI가 업데이트되면서 명세가 바뀔 수 있으므로, 실제 실행 전에는 설치된 CLI의 기능 지원 여부(`sniffer doctor`)를 함께 확인합니다.

### Claude Code

- https://code.claude.com/docs/en/plugins/mods/overview
- https://code.claude.com/docs/en/plugins/mods/events
- https://code.claude.com/docs/en/plugins/mods/api
- https://code.claude.com/docs/en/plugins/mods/reference
- https://code.claude.com/docs/en/cli-reference
- https://code.claude.com/docs/en/authentication

### Codex

- https://learn.chatgpt.com/docs/hooks
- https://learn.chatgpt.com/docs/app-server
- https://learn.chatgpt.com/docs/auth
- https://learn.chatgpt.com/docs/config-file/config-reference
- https://learn.chatgpt.com/docs/agent-configuration/speed

로컬 문서 확인에 사용한 Codex 버전은 `0.172.0-alpha.2`입니다(특정 최소 지원 버전을 뜻하지는 않습니다).

### Antigravity CLI

- https://antigravity.google/docs/hooks
- https://antigravity.google/docs/cli/headless/
- https://antigravity.google/docs/cli/reference
- https://antigravity.google/docs/models
- https://antigravity.google/docs/subagents
- https://antigravity.google/docs/install

### MCP와 빌드

- https://modelcontextprotocol.io/specification/2025-11-25/basic/transports
- https://modelcontextprotocol.io/specification/2025-11-25/server/tools
- https://go.dev/dl/
- https://pkg.go.dev/go.yaml.in/yaml/v3
- https://pkg.go.dev/golang.org/x/text

MCP 전송은 newline-delimited JSON-RPC stdio 방식만 구현되어 있으며, Streamable HTTP MCP 서버나 기타 확장은 지원하지 않습니다. 워커(worker)가 쓰는 loopback HTTP는 Sniffer 내부 통신용 프로토콜입니다.
