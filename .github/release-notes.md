## Mac에 설치하기

[소스 저장소의 Mac 설치 안내](https://github.com/wintermocha/Ein/blob/main/README.md#mac에-설치하기)를 따르세요. x86_64·arm64 Linux는 [Linux 설치 안내](https://github.com/wintermocha/Ein/blob/main/README.md#linux에-설치하기)를 참고하세요. 별도 경로로 확인한 공개 키로 설치기 서명을 먼저 확인하고, 설치기가 패키지의 SHA-256을 확인한 뒤 설치합니다. 릴리스 자산을 직접 실행하지 마세요.

기존 설치가 서명을 검증하지 않는 버전이면 같은 절차로 한 번 전환하세요. 이후에는 `~/.ein/bin/ein update`로 업데이트하고 `~/.ein/bin/ein setup`으로 Slack에 연결할 수 있습니다.
