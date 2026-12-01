import type { OrgWorkMetrics } from '@paperclipai/shared';

export interface Interval { start: number; end: number }
export interface RunEvidence {
  id: string; agentId: string; taskId: string | null; taskType: string | null;
  adapterKey: string | null; startedAt: number | null; finishedAt: number | null;
  status: string; retryOfRunId?: string | null;
}
export interface ReviewEvidence {
  id: string; taskId: string; runId: string; submitterAgentId: string;
  source?: 'recorded' | 'native';
  outcome: 'accepted' | 'changes_requested'; submittedAt: number; decidedAt: number;
}

/** Half-open intervals. Never add overlapping execution twice. */
export function mergeObservedIntervals(intervals: Interval[], period: Interval, excluded: Interval[] = []): Interval[] {
  const merged: Interval[] = [];
  const clipped = intervals.filter(i => Number.isFinite(i.start) && Number.isFinite(i.end) && i.end > i.start)
    .map(i => ({ start: Math.max(period.start, i.start), end: Math.min(period.end, i.end) }))
    .filter(i => i.end > i.start).sort((a, b) => a.start - b.start);
  for (const interval of clipped) {
    const last = merged[merged.length - 1];
    if (last && interval.start <= last.end) last.end = Math.max(last.end, interval.end);
    else merged.push({ ...interval });
  }
  const removed = excluded.length ? mergeObservedIntervals(excluded, period) : [];
  return merged.flatMap(interval => {
    let pieces = [interval];
    for (const cut of removed) pieces = pieces.flatMap(piece => {
      if (cut.end <= piece.start || cut.start >= piece.end) return [piece];
      return [
        ...(cut.start > piece.start ? [{ start: piece.start, end: cut.start }] : []),
        ...(cut.end < piece.end ? [{ start: cut.end, end: piece.end }] : []),
      ];
    });
    return pieces;
  });
}
const duration = (intervals: Interval[]) => intervals.reduce((total, i) => total + i.end - i.start, 0);

/** One canonical read outcome per submitted run; stored audit sources remain unchanged. */
export function distinctReviews(reviews: ReviewEvidence[]): ReviewEvidence[] {
  const chronological = (a: ReviewEvidence, b: ReviewEvidence) => a.decidedAt - b.decidedAt || a.id.localeCompare(b.id);
  const attempts = new Map<string, ReviewEvidence>();
  for (const review of [...reviews].filter(r => Number.isFinite(r.submittedAt) && Number.isFinite(r.decidedAt) && r.decidedAt >= r.submittedAt).sort(chronological)) {
    const key = JSON.stringify([review.taskId, review.runId]), previous = attempts.get(key);
    // Native workflow evidence is authoritative for this attempt even if a
    // manual fallback was recorded first. Neither stored source is rewritten.
    if (!previous || review.source === 'native' && previous.source !== 'native') attempts.set(key, review);
  }
  return [...attempts.values()].sort(chronological);
}

export function calculateMetrics(
  agentId: string, runs: RunEvidence[], reviews: ReviewEvidence[], period: Interval,
  eligibleIntervals: Interval[] | null = null, excluded: Interval[] = [],
): OrgWorkMetrics {
  const ownRuns = runs.filter(r => r.agentId === agentId);
  const runInterval = (r: RunEvidence): Interval[] => r.startedAt === null || (r.finishedAt === null && r.status !== 'running')
    ? [] : [{ start: r.startedAt, end: r.finishedAt ?? period.end }];
  const eligibilityExclusions = eligibleIntervals === null ? excluded
    : [...excluded, ...mergeObservedIntervals([period], period, eligibleIntervals)];
  const observedActiveMs = duration(mergeObservedIntervals(ownRuns.flatMap(runInterval), period, eligibilityExclusions));
  const eligibleMs = eligibleIntervals === null ? null : duration(mergeObservedIntervals(eligibleIntervals, period, excluded));
  const decisions = distinctReviews(reviews);
  const byTask = new Map<string, ReviewEvidence[]>();
  for (const decision of decisions) {
    const list = byTask.get(decision.taskId) ?? []; list.push(decision); byTask.set(decision.taskId, list);
  }
  const inPeriod = (at: number) => at >= period.start && at < period.end;
  const firstReviews = [...byTask.values()].map(list => list[0]!)
    .filter(r => r.submitterAgentId === agentId && inPeriod(r.decidedAt));
  const accepted = firstReviews.filter(r => r.outcome === 'accepted').length;
  const taskIds = new Set(ownRuns.flatMap(r => r.taskId ? [r.taskId] : []));
  for (const review of decisions) if (review.submitterAgentId === agentId) taskIds.add(review.taskId);
  const relevantReviews = decisions.filter(r => taskIds.has(r.taskId));
  const hasEvidence = relevantReviews.length > 0;
  const reworkIntervals: Interval[] = [];
  const perTask = new Map<string, Interval[]>();
  let incomplete = ownRuns.some(r => r.taskId === null && r.startedAt !== null && (r.finishedAt ?? period.end) > period.start);
  for (const taskId of taskIds) {
    const taskDecisions = byTask.get(taskId) ?? [];
    const taskRuns = ownRuns.filter(r => r.taskId === taskId);
    const intervals: Interval[] = [];
    taskDecisions.forEach((decision, index) => {
      if (decision.outcome !== 'changes_requested') return;
      const next = taskDecisions[index + 1];
      if (!next && decision.decidedAt < period.end) incomplete = true;
      if (next && next.submittedAt < decision.decidedAt) incomplete = true;
      // Submission is recorded by the next reviewed attempt, not inferred from
      // arbitrary run completion (which may be a retry or intermediate turn).
      const end = next ? Math.min(next.submittedAt, next.decidedAt) : period.end;
      const cycle = { start: Math.max(period.start, decision.decidedAt), end: Math.min(period.end, end) };
      if (cycle.end <= cycle.start) return;
      intervals.push(...mergeObservedIntervals(taskRuns.flatMap(runInterval), cycle, eligibilityExclusions));
    });
    perTask.set(taskId, intervals); reworkIntervals.push(...intervals);
  }
  return {
    observedActiveMs, eligibleMs, utilization: eligibleMs !== null && eligibleMs > 0 ? observedActiveMs / eligibleMs : null,
    firstPass: firstReviews.length ? { accepted, reviewed: firstReviews.length, rate: accepted / firstReviews.length } : null,
    reworkCount: hasEvidence ? decisions.filter(r => r.submitterAgentId === agentId && r.outcome === 'changes_requested' && inPeriod(r.decidedAt)).length : null,
    reworkMs: hasEvidence ? duration(mergeObservedIntervals(reworkIntervals, period)) : null,
    reworkCoverage: !hasEvidence ? 'unknown' : incomplete ? 'incomplete' : 'recorded',
    technicalRetries: ownRuns.filter(r => r.retryOfRunId && r.startedAt !== null && inPeriod(r.startedAt)).length,
    tasks: [...taskIds].map(taskId => ({ taskId,
      activeMs: duration(mergeObservedIntervals(ownRuns.filter(r => r.taskId === taskId).flatMap(runInterval), period, eligibilityExclusions)),
      reworkMs: duration(mergeObservedIntervals(perTask.get(taskId) ?? [], period)),
      runIds: ownRuns.filter(r => r.taskId === taskId && runInterval(r).some(i => i.end > period.start && i.start < period.end)).map(r => r.id),
      reviewIds: (byTask.get(taskId) ?? []).map(r => r.id),
    })),
  };
}
