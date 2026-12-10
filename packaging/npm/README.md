# Ein Bun 설치 패키지

이 디렉터리는 배포용 매니페스트와 명령 연결 스크립트만 포함합니다. 루트 패키지는 배포하지 않습니다. `scripts/package-bun-installer.sh`가 소스의 공통 부트스트랩을 동봉하고 공개 키가 Ein의 업데이트 키와 일치하는지 검사합니다. 설치 패키지에는 공개 키만 포함됩니다.

관리자는 리뷰와 main 반영 후, 신뢰할 수 있는 소스 루트에서 다음을 실행합니다. npm에 로그인한 배포 계정에 `@wintermocha` 범위 게시 권한이 있어야 합니다.

```sh
mkdir -p dist
sh scripts/package-bun-installer.sh dist
npm publish dist/wintermocha-ein-0.1.0.tgz --access public
```

실제 공개 게시 후에는 새 설치 환경에서 `bun add -g --trust @wintermocha/ein`과 `ein --help`를 확인합니다. 설치 패키지는 최신 서명된 Ein 릴리스를 설치하므로 일반 앱 업데이트에는 `ein update`를 사용하고, 부트스트랩이나 공개 키를 바꿀 때만 설치 패키지 버전을 올려 다시 게시합니다. npm에서 패키지를 제거해도 별도 설치된 Ein과 설정은 남습니다.
