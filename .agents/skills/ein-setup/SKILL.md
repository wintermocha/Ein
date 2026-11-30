---
name: ein-setup
description: Ein 저장소에서 Slack 앱 설치와 소유자 DM 연결을 대화로 안내하거나 중단한 초기 설정을 이어간다. 사용자가 Ein에 Slack을 처음 연결하거나 DM 연결 확인을 요청할 때 사용한다.
---

# Ein Slack 연결

먼저 Ein 저장소 루트에서 `bun run ein setup --status`를 실행한다. 설정이 이어지도록 모든 명령은 같은 `EIN_CONFIG`와 작업 디렉터리에서 실행한다. 이미 설정 파일이 있다면 상태에 표시된 `herdr` 워크스페이스 이름과 접속 명령을 알려 주고 초기 설정을 마친다. 안내할 때는 한 번에 현재 단계에 해당하는 질문 하나만 한다.

1. **Slack 앱 선택**: 앱을 골라야 하는 단계라면 새 앱을 만들지 기존 앱을 쓸지 묻고, [Slack 앱 관리](https://api.slack.com/apps) 화면을 안내한다.
   - 새 앱이면 `bun run ein setup --manifest`로 출력한 JSON을 **Create New App → From a manifest**에 붙여넣도록 보여 준다.
   - 기존 앱이면 매니페스트의 Socket Mode, 이벤트 구독, 봇 권한과 비교해 빠진 항목을 추가하도록 안내한다.
   - 사용자가 **Basic Information**의 App ID를 알려 주면 `^A[A-Z0-9]+$` 형식인지 확인한 뒤 `bun run ein setup --app <App ID>`로 저장한다.
2. **토큰 입력**: 토큰이 필요하면 Slack의 **Basic Information → App-Level Tokens**에서 `connections:write` 권한의 앱 토큰을 만들고, **OAuth & Permissions**에서 앱을 설치한 뒤 봇 토큰을 복사하도록 안내한다. 사용자가 직접 저장소 루트의 로컬 터미널에서 `bun run ein setup --tokens`를 실행해 숨김 입력란에 붙여넣게 한다. 토큰을 채팅이나 명령 인수로 받지 않고, 파일이나 환경변수 값도 출력하지 않는다. 이미 설정된 토큰은 CLI가 읽으므로 사용자가 입력을 마치면 `--status`로 상태를 다시 확인한다.
3. **DM 코드 전송**: DM 확인 단계에서는 출력이 스트리밍되는 세션으로 `bun run ein setup --pair`를 실행한다. 소켓이 준비되면 출력된 Slack 링크와 일회용 코드를 바로 전달하고, 사용자 본인 Slack 계정에서 해당 앱으로 코드를 DM 전송하도록 안내한다. 수신이 끝날 때까지 같은 프로세스를 유지하며, 시간 초과나 중단이 발생하면 CLI가 새로 발급한 코드로 다시 시도한다.
4. **소유자 확정**: 이미 DM을 받은 상태라면 이 단계부터 진행한다. CLI가 표시한 워크스페이스와 사용자 ID를 보여 주고, **이 계정을 소유자로 등록하고 같은 DM에 확인 답장을 보낼지** 묻는다. 사용자가 동의하면 `bun run ein setup --confirm <표시된 사용자 ID>`를 실행하고, 다른 계정이라면 새 코드로 다시 연결한다. 확인 명령이 성공하면 연결 완료 안내와 함께 `herdr` 워크스페이스 이름, 준비 상태, 작업 탭을 확인하는 접속 명령을 전달한다.
