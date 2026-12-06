import { expect, test } from "bun:test";
import { TaskBudget } from "../src/orchestrator/task-budget";

const minute = 60_000;

test("idle thresholds use active time and reset on work progress", () => {
  let now = 0, active = 0;
  const warnings: number[] = [], limits: string[] = [];
  const meter = new TaskBudget(undefined, {}, { activeMs: 0, tokens: 0 }, sample => {
    active += sample.activeMs;
    if (sample.warning !== undefined) warnings.push(sample.warning);
    if (sample.limit) limits.push(sample.limit);
  }, () => now);
  const advance = (ms: number) => { now += ms; meter.check(); };
  meter.start();
  advance(14 * minute);
  expect(warnings).toHaveLength(0);
  advance(minute);
  advance(20 * minute);
  expect(warnings).toEqual([0]);
  meter.progress();
  advance(10 * minute);
  meter.pause();
  advance(24 * 60 * minute);
  expect(active).toBe(45 * minute);
  expect(limits).toBeEmpty();
  meter.start();
  advance(5 * minute);
  expect(warnings).toEqual([0, 1]);
  advance(44 * minute);
  expect(limits).toBeEmpty();
  advance(minute);
  advance(minute);
  expect(limits).toHaveLength(1);
  expect(active).toBe(95 * minute);
});

test("the effective time cap includes active work from previous attempts", () => {
  let now = 0;
  const limits: string[] = [];
  const meter = new TaskBudget({ maxMinutes: 2 }, { maxMinutes: 10 }, { activeMs: minute, tokens: 0 }, sample => {
    if (sample.limit) limits.push(sample.limit);
  }, () => now);
  meter.start();
  now = minute - 1;
  meter.check();
  expect(limits).toBeEmpty();
  now++;
  meter.check();
  expect(limits).toHaveLength(1);
});
