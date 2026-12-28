import type { OrgAvailability } from '@paperclipai/shared';
import type { RunEvidence } from './metrics.js';

export const FORECAST_MIN_SAMPLES = 5;
export const FORECAST_BASIS = 'Same agent, recorded task type and runner; empirical P25–P75 remaining duration, conditional on elapsed time; minimum 5 surviving samples.';
export interface AvailabilityInput {
  now: number; agentId: string; eligible: boolean | null; eligibilityReason?: string;
  capacity: number | null; queuedCount: number | null; telemetryFresh: boolean;
  active: RunEvidence[]; history: RunEvidence[]; blocker: string | null;
}
function percentile(sorted: number[], p: number): number {
  const at = (sorted.length - 1) * p, lower = Math.floor(at), upper = Math.ceil(at);
  return sorted[lower]! + (sorted[upper]! - sorted[lower]!) * (at - lower);
}
export function forecastAvailability(input: AvailabilityInput): OrgAvailability {
  const result = (kind: OrgAvailability['kind'], reason: string | null, samples = 0, earliest: number | null = null, latest: number | null = null): OrgAvailability => ({
    kind, reason, evaluatedAt: input.now, earliestAt: earliest, latestAt: latest, sampleCount: samples,
    basis: kind === 'now' ? 'Enabled agent with a free slot under the enforced runner capacity policy. Task-specific admission still applies.' : FORECAST_BASIS,
  });
  if (!input.telemetryFresh) return result('unknown', 'Runtime evidence is stale or incomplete');
  if (input.eligible === null) return result('unknown', 'Scheduling eligibility is unknown');
  if (!input.eligible) return result('paused', input.eligibilityReason ?? 'Agent is not eligible for new work');
  if (input.capacity === null || !Number.isFinite(input.capacity) || input.capacity < 1) return result('unknown', 'Runner capacity is unknown');
  if (input.queuedCount === null) return result('unknown', 'Queue behavior is unknown');
  const free = input.capacity - input.active.length;
  // Queued rows start automatically, but dispatch also checks dependencies,
  // priorities, project policy and workspace admission. Do not assume FIFO or
  // turn those rows into a deterministic committed execution schedule.
  if (input.queuedCount > 0) return result('unknown', 'Queued work may occupy the next slot');
  if (free > 0) return result('now', null, 0, input.now, input.now);
  if (input.blocker) return result('blocked', input.blocker);
  const estimates: Array<{ lower: number; upper: number; samples: number }> = [];
  for (const active of input.active) {
    if (!active.taskType || !active.adapterKey || active.startedAt === null || active.startedAt > input.now) return result('unknown', 'Comparable task type, runner or start time is missing');
    const elapsed = input.now - active.startedAt;
    const remaining = input.history.filter(r => r.agentId === input.agentId && r.taskType === active.taskType && r.adapterKey === active.adapterKey
      && !r.retryOfRunId && r.status === 'succeeded' && r.startedAt !== null && r.finishedAt !== null && r.finishedAt <= input.now)
      .map(r => r.finishedAt! - r.startedAt!).filter(d => d >= elapsed && d > 0).map(d => d - elapsed).sort((a, b) => a - b);
    if (remaining.length < FORECAST_MIN_SAMPLES) return result('unknown', 'Insufficient history', remaining.length);
    estimates.push({ lower: percentile(remaining, 0.25), upper: percentile(remaining, 0.75), samples: remaining.length });
  }
  // If observed runs exceed the current cap, more than one completion is needed.
  const index = Math.max(0, input.active.length - input.capacity);
  const lower = estimates.map(e => e.lower).sort((a, b) => a - b)[index]!;
  const upper = estimates.map(e => e.upper).sort((a, b) => a - b)[index]!;
  return result('range', null, Math.min(...estimates.map(e => e.samples)), input.now + lower, input.now + upper);
}
