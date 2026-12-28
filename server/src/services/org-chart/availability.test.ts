import { describe, expect, it } from 'vitest';
import { forecastAvailability } from './availability.js';
import type { RunEvidence } from './metrics.js';
const minute = 60_000;
const now = 100 * minute;
const historical = (duration: number, id = String(duration)): RunEvidence => ({ id, agentId: 'a', taskId: id, taskType: 'build', adapterKey: 'codex', startedAt: -200 * minute, finishedAt: (duration - 200) * minute, status: 'succeeded' });
const active = { ...historical(10, 'active'), startedAt: now - 10 * minute, finishedAt: null, status: 'running' };
const history = [5, 20, 30, 40, 50, 60].map(n => historical(n));
const base = { now, agentId: 'a', eligible: true, capacity: 1, queuedCount: 0, telemetryFresh: true, active: [active], history, blocker: null };

describe('advisory next assignment availability', () => {
  it('conditions remaining durations on elapsed time, using five surviving comparable samples', () => {
    const result = forecastAvailability(base);
    expect(result).toMatchObject({ kind: 'range', earliestAt: now + 20 * minute, latestAt: now + 40 * minute, sampleCount: 5, evaluatedAt: now });
  });
  it('requires at least five survivors rather than counting short completed runs', () => {
    expect(forecastAvailability({ ...base, active: [{ ...active, startedAt: now - 25 * minute }] })).toMatchObject({ kind: 'unknown', reason: 'Insufficient history', sampleCount: 4 });
  });
  it('does not mix another agent, task type, adapter or technical retries into the cohort', () => {
    const different = [ { ...historical(40), agentId: 'b' }, { ...historical(50), taskType: 'design' }, { ...historical(60), adapterKey: 'claude' }, { ...historical(70), retryOfRunId: 'retry' } ];
    expect(forecastAvailability({ ...base, history: [...history.slice(0, 3), ...different] })).toMatchObject({ kind: 'unknown', sampleCount: 2 });
  });
  it('recognizes a free parallel slot even while another assignment is blocked', () => {
    expect(forecastAvailability({ ...base, capacity: 2, blocker: 'Waiting on approval' })).toMatchObject({ kind: 'now' });
  });
  it('names a blocker when all slots are full', () => {
    expect(forecastAvailability({ ...base, blocker: 'Waiting on security approval' })).toMatchObject({ kind: 'blocked', reason: 'Waiting on security approval' });
  });
  it('does not promise the next slot when queued work may consume it', () => {
    expect(forecastAvailability({ ...base, capacity: 2, queuedCount: 1 })).toMatchObject({ kind: 'unknown', reason: 'Queued work may occupy the next slot' });
  });
  it('does not claim availability from unknown capacity or eligibility or stale telemetry', () => {
    for (const patch of [{ capacity: null }, { eligible: null }, { telemetryFresh: false }, { queuedCount: null }]) {
      expect(forecastAvailability({ ...base, ...patch, active: [] }).kind).toBe('unknown');
    }
  });
  it('shows a paused agent without forecasting a return', () => {
    expect(forecastAvailability({ ...base, eligible: false, eligibilityReason: 'Paused for budget' })).toMatchObject({ kind: 'paused', reason: 'Paused for budget' });
  });
  it('does not regard missing task type or started timestamp as a comparable assignment', () => {
    for (const patch of [{ taskType: null }, { startedAt: null }]) {
      expect(forecastAvailability({ ...base, active: [{ ...active, ...patch }] }).kind).toBe('unknown');
    }
  });
  it('accounts for an over-capacity agent needing multiple completions before accepting work', () => {
    const result = forecastAvailability({ ...base, active: [active, { ...active, id: 'other', taskType: 'design' }], history: [...history, ...[100, 110, 120, 130, 140].map(n => ({ ...historical(n, `design-${n}`), taskType: 'design' }))] });
    expect(result).toMatchObject({ kind: 'range', earliestAt: now + 100 * minute, latestAt: now + 120 * minute });
  });
});
