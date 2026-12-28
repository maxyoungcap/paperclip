import { describe, expect, it } from 'vitest';
import { calculateMetrics, mergeObservedIntervals, type RunEvidence, type ReviewEvidence } from './metrics.js';

const minute = 60_000;
const period = { start: 0, end: 120 * minute };
const run = (id: string, agentId: string, taskId: string | null, start: number, end: number | null, extra: Partial<RunEvidence> = {}): RunEvidence => ({
  id, agentId, taskId, taskType: 'build', adapterKey: 'codex', startedAt: start * minute,
  finishedAt: end === null ? null : end * minute, status: end === null ? 'running' : 'succeeded', ...extra,
});
const review = (id: string, taskId: string, runId: string, submitterAgentId: string, outcome: ReviewEvidence['outcome'], submittedAt: number, decidedAt: number): ReviewEvidence => ({
  id, taskId, runId, submitterAgentId, outcome, submittedAt: submittedAt * minute, decidedAt: decidedAt * minute,
});

describe('observed execution intervals', () => {
  it('clips to the period, merges overlapping runs and removes known ineligible time', () => {
    expect(mergeObservedIntervals([{ start: -10, end: 30 }, { start: 20, end: 70 }, { start: 90, end: 130 }], { start: 0, end: 100 }, [{ start: 25, end: 40 }]))
      .toEqual([{ start: 0, end: 25 }, { start: 40, end: 70 }, { start: 90, end: 100 }]);
  });
  it('does not turn missing eligibility into a utilization percentage', () => {
    const metrics = calculateMetrics('a', [run('one', 'a', 'task', 0, 30), run('two', 'a', 'other', 20, 50)], [], period);
    expect(metrics.observedActiveMs).toBe(50 * minute);
    expect(metrics.utilization).toBeNull();
    expect(metrics.firstPass).toBeNull();
    expect(metrics.reworkCount).toBeNull();
    expect(metrics.reworkMs).toBeNull();
  });
  it('uses recorded eligible intervals as both the execution filter and denominator', () => {
    const metrics = calculateMetrics('a', [run('one', 'a', 'task', 0, 100)], [], period, [{ start: 20 * minute, end: 80 * minute }], [{ start: 40 * minute, end: 50 * minute }]);
    expect(metrics.observedActiveMs).toBe(50 * minute);
    expect(metrics.eligibleMs).toBe(50 * minute);
    expect(metrics.utilization).toBe(1);
  });
  it('uses the reporting end for an ongoing run and ignores invalid timestamps', () => {
    const metrics = calculateMetrics('a', [run('active', 'a', 'task', 110, null), run('invalid', 'a', 'bad', 90, 80), run('foreign', 'b', 'task', 0, 120)], [], period);
    expect(metrics.observedActiveMs).toBe(10 * minute);
  });
});

describe('recorded reviews and revision execution', () => {
  const reviews = [
    review('first-ok', 'accepted', 'accepted-run', 'a', 'accepted', 10, 12),
    review('return-one', 'revision', 'attempt-one', 'a', 'changes_requested', 20, 25),
    review('return-two', 'revision', 'attempt-two', 'b', 'changes_requested', 45, 50),
    review('revision-ok', 'revision', 'attempt-three', 'b', 'accepted', 80, 85),
  ];
  const runs = [
    run('accepted-run', 'a', 'accepted', 0, 10), run('attempt-one', 'a', 'revision', 10, 20),
    run('revision-work', 'b', 'revision', 30, 42), run('attempt-two', 'b', 'revision', 35, 45),
    run('technical-retry', 'b', 'revision', 55, 65, { retryOfRunId: 'revision-work', status: 'failed' }),
    run('attempt-three', 'b', 'revision', 60, 80),
  ];
  it('uses the native decision for one attempt without deleting manual audit or changing other attempts', () => {
    const manual = { ...review('manual-accepted', 'same-attempt', 'one', 'a', 'accepted', 10, 12), source: 'recorded' as const };
    const native = { ...review('native-return', 'same-attempt', 'one', 'a', 'changes_requested', 10, 15), source: 'native' as const };
    const laterAccepted = { ...review('later-accepted', 'same-attempt', 'two', 'a', 'accepted', 20, 25), source: 'recorded' as const };
    for (const evidence of [[manual, native, laterAccepted], [native, manual, laterAccepted]]) {
      const result = calculateMetrics('a', [], evidence, period);
      expect(result.firstPass).toEqual({ accepted: 0, reviewed: 1, rate: 0 });
      expect(result.reworkCount).toBe(1);
      expect(result.tasks[0]?.reviewIds).toEqual(['native-return', 'later-accepted']);
      expect(evidence).toHaveLength(3);
    }
  });
  it('counts first decisions by assignment and attributes them to the submitting agent', () => {
    expect(calculateMetrics('a', runs, reviews, period).firstPass).toEqual({ accepted: 1, reviewed: 2, rate: 0.5 });
    expect(calculateMetrics('b', runs, reviews, period).firstPass).toBeNull();
  });
  it('counts two returns on distinct attempts and ignores repeat event delivery', () => {
    expect(calculateMetrics('a', runs, [...reviews, reviews[1]!], period).reworkCount).toBe(1);
    expect(calculateMetrics('b', runs, [...reviews, reviews[2]!], period).reworkCount).toBe(1);
  });
  it('attributes revision time to the actual reviser and merges overlapping runs in each cycle', () => {
    const original = calculateMetrics('a', runs, reviews, period);
    const reviser = calculateMetrics('b', runs, reviews, period);
    expect(original.reworkMs).toBe(0);
    expect(reviser.reworkMs).toBe(40 * minute);
    expect(reviser.tasks.find(task => task.taskId === 'revision')?.reworkMs).toBe(40 * minute);
    expect(reviser.technicalRetries).toBe(1);
  });
  it('does not treat a failed run, retry or reopened task as review-driven rework', () => {
    const metrics = calculateMetrics('b', runs, [], period);
    expect(metrics.reworkCount).toBeNull();
    expect(metrics.reworkMs).toBeNull();
    expect(metrics.technicalRetries).toBe(1);
  });
  it('does not count a later accepted revision as first-pass acceptance in a later period', () => {
    const metrics = calculateMetrics('b', runs, reviews, { start: 60 * minute, end: 120 * minute });
    expect(metrics.firstPass).toBeNull();
    expect(metrics.reworkMs).toBe(20 * minute);
    expect(metrics.reworkCount).toBe(0);
  });
  it('clips revision time at resubmission, before a delayed reviewer decides', () => {
    const records = [reviews[1]!, review('later', 'revision', 'attempt-two', 'b', 'accepted', 45, 100)];
    const metrics = calculateMetrics('b', [...runs, run('post-submission', 'b', 'revision', 50, 70)], records, period);
    expect(metrics.reworkMs).toBe(15 * minute);
  });
  it('marks open review cycles as incomplete instead of inventing a resubmission', () => {
    const metrics = calculateMetrics('b', runs, [reviews[1]!], period);
    expect(metrics.reworkCoverage).toBe('incomplete');
    expect(metrics.reworkMs).toBe(40 * minute);
  });
});
