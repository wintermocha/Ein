# 샘플 기억 데모

세 개의 예시 프로젝트에서 한영 검색, 프로젝트별 공개 범위 격리, 상위 그룹으로의 기억 승격 동작을 확인하는 데모입니다. 실행에는 Git과 Bash가 필요하며, 기존 설정을 건드리지 않고 임시 폴더에 저장소와 프로젝트를 만들어 결과를 남깁니다.

## 실행과 결과 확인

저장소나 압축을 푼 배포본의 `sniffer/examples/` 폴더로 이동해 실행하세요. 배포본 기준 명령은 다음과 같습니다.

```sh
SNIFFER="$PWD/../../bin/sniffer"
bash ../scripts/demo.sh "$SNIFFER"
```

소스 저장소에서는 같은 폴더에서 Go로 바이너리를 먼저 빌드한 뒤 실행합니다.

```sh
SNIFFER="$(mktemp -d)/sniffer"
go build -o "$SNIFFER" ../cmd/sniffer
bash ../scripts/demo.sh "$SNIFFER"
```

실행이 끝나면 터미널에 각 검사 항목의 `PASS` 여부와 `DEMO_ROOT` 경로가 출력됩니다. 아래 첫 줄에 출력된 경로를 넣어 결과 파일을 열어 보세요.

```sh
DEMO_ROOT='/출력된/데모/폴더'
cat "$DEMO_ROOT/results/summary.txt"
cat "$DEMO_ROOT/results/22-sibling-hidden.json" "$DEMO_ROOT/results/23-fixture-visible.json"
cat "$DEMO_ROOT/results/31-partial-preview.json"
```

두 검색 결과 파일에서 같은 검색어 `SAMPLE-B`의 결과를 비교해 보면, `folder-1`에서는 형제 프로젝트 기억이 보이지 않고 `folder-2`에서만 `m-test-fixture`가 나옵니다. 데모 스크립트는 `group add`와 `project add`로 아래 계층 구조를 등록합니다. [범위 계층](scopes.json)

| 기억 ID | 범위 | 샘플 내용 | 읽을 수 있는 프로젝트 |
| --- | --- | --- | --- |
| `m-pref-language` | `global` | 한국어 설명, 원문 코드 식별자 | folder-1, folder-2, folder-3 |
| `m-review-format` | `group:work` | 문제 → 근거 → 수정안 리뷰 | folder-1, folder-2, folder-3 |
| `m-idempotency` | `group:payments` | 결제 재시도 멱등 키 | folder-1, folder-2 |
| `m-local-port` | `project:folder-1` | PORT 규칙과 로컬 포트 4317 | folder-1 |
| `m-test-fixture` | `project:folder-2` | SAMPLE-B fixture | folder-2 |
| `m-theme-color` | `project:folder-3` | darkblue 테마 | folder-3 |

## 부분 승격 검토하기

“부분 승격”은 한 기억 안에서 여러 프로젝트가 함께 쓸 공통 규칙만 상위 그룹으로 옮기고, 프로젝트 고유 정보는 원래 기억에 남기는 작업입니다. 데모 스크립트는 승격 미리보기(`--dry-run`)까지만 실행합니다. 예제 입력은 공통 `PORT` 규칙을 `group:payments`의 새 기억 `m-port-configuration`으로 분리하고, 로컬 포트 `4317` 정보는 `folder-1` 원본에 남깁니다. [부분 승격 입력](partial-promotion.json)

`sniffer/examples/` 폴더에서 아래 명령을 실행해 데모 저장소에 들어 있는 원본 기억의 현재 `revision`을 먼저 조회하세요.

```sh
EIN_HOME="$DEMO_ROOT/sniffer" EIN_CONFIG="$DEMO_ROOT/ein-config.json" \
  "$SNIFFER" memory read --project folder-1 --id m-local-port
```

확인한 값을 아래 `REVISION`에 넣고 미리보기를 실행합니다.

```sh
REVISION='출력된 revision 값'
EIN_HOME="$DEMO_ROOT/sniffer" EIN_CONFIG="$DEMO_ROOT/ein-config.json" \
  "$SNIFFER" memory promote \
    --project folder-1 \
    --id m-local-port \
    --to group:payments \
    --if-revision "$REVISION" \
    --request-id sample-partial-review-01 \
    --partial ./partial-promotion.json \
    --dry-run
```

결과 JSON의 `newly_visible_projects` 항목에서 공통 규칙을 새로 볼 수 있게 되는 `project:folder-2`를 확인할 수 있습니다. 데모 저장소에 실제로 반영해 보려면 같은 `--request-id`를 유지한 채 마지막 옵션만 `--apply`로 바꿔 실행하세요. 새 공유 기억 생성과 원본 기억 수정이 하나의 커밋으로 저장되며, 새 기억의 `derived_from`에는 원본 ID와 revision이, 원본 본문 끝에는 새 기억 ID가 기록됩니다.
