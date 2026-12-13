# Ein Desktop 테스트

[CLI와 Herdr Desktop 공통 검증 문서](../docs/live-verification.md)에서 **Desktop** 행을 확인하세요. 기존 항목 ID와 [실행 기록](../docs/live-verification.md#9-실행-기록)은 그대로 유지됩니다. 새 결함과 재검증 결과도 [같은 문서](../docs/live-verification.md#8-결과-기록과-정리)에 기록합니다.

저장소 루트에서 제공자(`codex`, `claude`, `agy`, `omo`)를 지정하면 해당 제공자의 Desktop 실행표가 출력됩니다.

```sh
bun scripts/desktop-checklist.ts claude
```
