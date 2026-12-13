# Ein 리뷰 게시 워크플로

리뷰 분석을 하는 외부 실행기가 결과를 넘기면, GitHub Actions가 `ein-reviewer-1[bot]` 이름으로 PR 리뷰 한 건만 게시합니다. 이 작업은 PR 브랜치를 체크아웃하거나 실행하지 않고, 병합하거나 저장소 코드를 수정하지 않습니다.

## 활성화 전 설정

1. 기본 브랜치 `main`에 워크플로가 포함된 뒤 실행할 수 있습니다. 개발 변경은 먼저 `dev`에서 검토합니다.
2. 저장소 Settings → Environments에서 `ein-review-publisher`를 만들고, Deployment branches and tags를 Selected branches and tags로 설정해 **브랜치 `main`만** 허용하세요. 코드의 분기 확인과 독립적인 Secret 보호 장치입니다. 환경이 없다면 개인 키를 넣지 마세요.
3. 그 환경의 Secret에 `EIN_REVIEWER_1_PRIVATE_KEY`를 저장합니다. 소스 파일, 워크플로 입력, 로그나 채팅에 키를 넣지 않습니다. 앱은 Ein에만 설치하며, 게시 토큰은 Ein의 Pull requests write로 다시 좁힙니다.
4. 현재 워크플로는 `wintermocha`가 시작한 실행만 허용합니다. 자동 호출에는 맥과 독립적으로 실행할 수 있는 곳에 **Ein 한정, Actions: write** 호출 자격증명이 별도로 필요합니다. 호출 키에는 앱 개인 키를 공유하지 않습니다. 권한 발급·저장 또는 기존 리뷰 자동화 변경은 이 파일을 배포한다고 자동으로 되지 않습니다.

## 호출 계약

고정 워크플로 `ein-review-publisher.yml`를 `ref: main`으로 실행합니다. 입력은 양의 정수 문자열 `pr`와, `head`, `base`, `event`, `body`, `comments`를 담은 JSON 문자열 `review_json`입니다. 현재 diff의 파일 위치에 해당하는 댓글만 넘기세요. `APPROVE`는 수정할 내용이 없을 때만 댓글 배열을 비워서 전달합니다. `COMMENT`는 정식 변경 요청 없이 일반 리뷰와 인라인 스레드를 올립니다.

워크플로는 열린 비초안 PR의 head/base를 재확인하고, 같은 요청의 중복 게시를 막습니다. 실행 성공 메시지는 봇 이름과 SHA, 게시 링크를 표시합니다. 오류나 타임아웃이 나면 GitHub에서 실제 게시 여부를 확인한 뒤 같은 입력으로만 재시도하세요. 게시 가능 여부와 필수 승인 집계 여부는 별개입니다. 자동 병합 설정은 하지 않습니다.

## ein-reviewer-3

`ein-reviewer-3[bot]`(App ID 6142945, Installation ID 191074990)도 같은 방식으로 동작합니다. 개인 키는 같은 환경의 Secret `EIN_REVIEWER_3_PRIVATE_KEY`에 저장합니다.

- 리뷰 게시: `ein-review-publisher-3.yml`를 `ref: main`으로 실행합니다. 입력 계약은 reviewer-1과 같고, 중복 게시 표식은 `ein-publish-3:`를 씁니다.
- 스레드 답글: `ein-review-replier-3.yml`에 `reply_json`으로 PR, head/base SHA, 스레드, 순서대로 정렬된 댓글 스냅샷(`comments`), 답글 본문을 넘깁니다. 스냅샷 항목은 댓글 ID를 읽을 수 있으면 `{id, updatedAt}`, 읽을 수 없으면 커넥터가 노출하는 `{author, updatedAt}`를 씁니다. 스크립트가 GraphQL 조회와 댓글 수·순서·수정 시각(및 넘긴 ID·작성자)을 대조해 검토 이후 답글이나 수정이 있으면 실행하지 않으며, 열린 비초안 PR·head/base·미해결 상태·루트 댓글 작성자(ein-reviewer-3[bot])도 검증합니다. 댓글 수가 조회 범위(50개)를 넘어 전부 확인할 수 없으면 실행하지 않습니다. 중복 답글 표식은 스냅샷 표현과 무관한 고정 필드로 계산해 같은 요청의 중복 답글을 막습니다.
- 스레드 Resolve: `ein-review-resolver-3.yml`에 `resolve_json`으로 PR, head/base SHA, 스레드, 댓글 스냅샷을 넘깁니다. `comments` 계약은 답글과 같습니다.
- 머지 게이트 `ein/two-reviewer-approvals`는 리뷰 봇 3개 중 2개 이상이 현재 head를 승인하면 통과합니다. 세 봇 모두 고정된 숫자 사용자 ID와 Bot 유형으로 식별합니다. 이 체크는 참고용 표시이며 필수 머지 조건이 아닙니다.
- 위 세 워크플로는 `main`에 포함된 뒤에야 실행할 수 있습니다. `dev`나 작업 브랜치에 있는 동안은 미배포 상태이므로 dispatch로 게시·답글·Resolve를 실행할 수 없습니다.
