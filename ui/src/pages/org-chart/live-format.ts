import type { OrgAvailability, OrgLiveAgent, OrgAgentOperations } from '@paperclipai/shared';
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

/** Explicit agent configuration only: a catalog/host default is not an observed model. */
export function configuredModelLabel(config: Record<string, unknown> | undefined): string {
  const model = config?.model;
  return typeof model === 'string' && model.trim() ? model.trim() : 'Not reported';
}

export function operationLabels(operations: OrgAgentOperations | undefined, stale: boolean) {
  const billingNames: Record<OrgAgentOperations['billing']['kind'], string> = {
    metered_api: 'Token / API', subscription_included: 'Subscription / flat-rate',
    subscription_overage: 'Subscription overage', credits: 'Credits', fixed: 'Fixed', mixed: 'Mixed', unknown: 'Not reported',
  };
  const allowance = operations?.allowance;
  const reported = !stale && allowance?.state === 'reported';
  const percent = allowance?.remainingPercent;
  const remaining = reported
    ? allowance.remainingLabel?.trim() || (typeof percent === 'number' && Number.isFinite(percent) && percent >= 0 && percent <= 100 ? `${percent}%` : 'Not reported')
    : 'Not reported';
  const reset = allowance?.resetsAt;
  return {
    billing: operations?.billing?.basis === 'recorded_run' ? (billingNames[operations.billing.kind] ?? 'Not reported') : 'Not reported',
    remaining,
    resetsAt: !stale && allowance?.state !== 'stale' && typeof reset === 'number' && Number.isFinite(reset) && Math.abs(reset) <= 8.64e15 ? reset : null,
    shared: reported && allowance.shared === true,
    allowanceNote: stale || allowance?.state === 'stale' ? 'Allowance evidence is stale; current allowance is not reported.' : allowance?.reason ?? null,
    idleReason: stale ? null : operations?.idleReason ?? null,
  };
}
