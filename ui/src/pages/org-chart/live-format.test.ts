import { expect, it } from 'vitest';
import type { OrgAvailability } from '@paperclipai/shared';
import { availabilityLabel, operationLabels, configuredModelLabel } from './live-format';
const base: OrgAvailability = { kind: 'range', reason: null, evaluatedAt: 0, earliestAt: 600_000, latestAt: 1_200_000, sampleCount: 5, basis: 'recorded' };
it('renders a remaining range without claiming an assignment will finish exactly then', () => {
  expect(availabilityLabel(base, 0)).toBe('Free in 10–20 min');
  expect(availabilityLabel(base, 300_000)).toBe('Free in 5–15 min');
});
it('does not turn an expired forecast or failed refresh into Available now', () => {
  expect(availabilityLabel(base, 1_300_000)).toBe('Refreshing availability…');
  expect(availabilityLabel({ ...base, kind: 'now' }, 0, true)).toBe('Availability unknown');
});
it('keeps missing history and a named dependency distinct from zero', () => {
  expect(availabilityLabel({ ...base, kind: 'unknown', reason: 'Insufficient history' }, 0)).toBe('Insufficient history');
  expect(availabilityLabel({ ...base, kind: 'blocked', reason: 'Waiting on security' }, 0)).toBe('Waiting on security');
});

it('does not turn catalog defaults or non-string model settings into recorded models', () => {
  expect(configuredModelLabel(undefined)).toBe('Not reported');
  expect(configuredModelLabel({ model: 123, env: { UNRELATED_SECRET: 'hidden' } })).toBe('Not reported');
  expect(configuredModelLabel({ model: ' explicit-model ' })).toBe('explicit-model');
});
it('preserves native billing distinctions and never fills missing allowance from runtime facts', () => {
  const empty = { allowance: { state: 'unknown' as const, remainingLabel: null, remainingPercent: null, resetsAt: null, observedAt: null, reason: null, shared: null }, idleReason: null, currentTasks: [] };
  const overage = operationLabels({ ...empty, billing: { kind: 'subscription_overage', basis: 'recorded_run', observedAt: 1 } }, false);
  expect(overage.billing).toBe('Subscription overage');
  expect(overage.remaining).toBe('Not reported');
  expect(overage.resetsAt).toBeNull();
  expect(operationLabels(undefined, false).billing).toBe('Not reported');
  const stale = operationLabels({ ...empty, billing: { kind: 'credits', basis: 'recorded_run', observedAt: 1 }, allowance: { ...empty.allowance, state: 'stale', remainingPercent: 75, resetsAt: 3_000 } }, false);
  expect(stale.remaining).toBe('Not reported');
  expect(stale.resetsAt).toBeNull();
});
