import type { OrgAvailability, OrgLiveAgent } from '@paperclipai/shared';
export const orgStatusLabels: Record<OrgLiveAgent['status'], string> = {
  available: 'Available', working: 'Working', blocked: 'Blocked', paused: 'Paused', error: 'Needs attention', unknown: 'Unknown',
};
export function availabilityLabel(value: OrgAvailability | undefined, now = Date.now(), stale = false): string {
  if (!value || stale) return 'Availability unknown';
  if (value.kind === 'now') return 'Available now';
  if (value.kind === 'paused') return 'Paused';
  if (value.kind === 'blocked') return value.reason ?? 'Waiting on a recorded blocker';
  if (value.kind === 'unknown') return value.reason === 'Insufficient history' ? value.reason : 'Availability unknown';
  if (value.earliestAt === null || value.latestAt === null) return 'Availability unknown';
  if (value.latestAt <= now) return 'Refreshing availability…';
  const lower = Math.max(0, Math.ceil((value.earliestAt - now) / 60_000));
  const upper = Math.max(1, Math.ceil((value.latestAt - now) / 60_000));
  return lower === upper ? `Free in ${upper} min` : `Free in ${lower}–${upper} min`;
}
