export async function outlastEscapeTimer() {
  // lint-ratchet: delay-fixture -- absence of a write cannot be signalled, so the 400 ms escape timer must elapse
  await Bun.sleep(600);
}
