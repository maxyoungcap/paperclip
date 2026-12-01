import { expect, it } from 'vitest';
import type { OrgAvailability } from '@paperclipai/shared';
import { availabilityLabel } from './live-format';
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
