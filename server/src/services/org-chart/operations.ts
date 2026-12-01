import { and, eq, gte, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { costEvents, heartbeatRuns, issues, type Db } from '@paperclipai/db';
import { BILLING_TYPES, type OrgAgentOperations, type OrgAssignment, type OrgLiveAgent } from '@paperclipai/shared';
import { issueReadSqlCondition, type AuthorizationActor } from '../authorization.js';

type Billing = OrgAgentOperations['billing'];
export const unavailableBilling = (): Billing => ({ kind: 'unknown', basis: 'unavailable', observedAt: null });

/** The org route has already authorized company_scope:read. Never resolve an
 * account, price, credential or provider to enrich a card. Receipt reads are
 * board-only, scoped again to the readable run's actual task and agent. */
export async function readRecordedBilling(db: Db, actor: AuthorizationActor, companyId: string,
  visibleAgentIds: string[], readableTaskRunIds: string[], period: { start: number; end: number }, incomplete: boolean,
): Promise<{ byAgent: Map<string, Billing>; incomplete: boolean }> {
  const byAgent = new Map<string, Billing>();
  if (actor.type !== 'board' || incomplete || !visibleAgentIds.length || !readableTaskRunIds.length) return { byAgent, incomplete };
  const taskId = sql<string>`coalesce(${heartbeatRuns.issueId}::text, ${heartbeatRuns.nativeIssueId}::text,
    case when ${heartbeatRuns.contextSnapshot}->>'issueId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      then ${heartbeatRuns.contextSnapshot}->>'issueId' end)`;
  const rows = await db.select({ agentId: costEvents.agentId, kind: costEvents.billingType,
    observedAt: sql<string>`max(${costEvents.occurredAt})` })
    .from(costEvents).innerJoin(heartbeatRuns, and(eq(heartbeatRuns.id, costEvents.heartbeatRunId),
      eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, costEvents.agentId)))
    .innerJoin(issues, and(sql`${issues.id}::text = ${taskId}`, eq(issues.companyId, companyId)))
    .where(and(eq(costEvents.companyId, companyId), inArray(costEvents.agentId, visibleAgentIds),
      inArray(heartbeatRuns.id, readableTaskRunIds), isNull(issues.hiddenAt), await issueReadSqlCondition(db, actor),
      or(isNull(costEvents.issueId), eq(costEvents.issueId, issues.id)),
      gte(costEvents.occurredAt, new Date(period.start)), lte(costEvents.occurredAt, new Date(period.end))))
    .groupBy(costEvents.agentId, costEvents.billingType).limit(5001);
  if (rows.length > 5000) return { byAgent, incomplete: true };
  const kinds = new Map<string, Set<Billing['kind']>>();
  for (const row of rows) {
    if (!row.agentId) continue;
    const kind: Billing['kind'] = BILLING_TYPES.includes(row.kind as typeof BILLING_TYPES[number]) ? row.kind as Billing['kind'] : 'unknown';
    const seen = kinds.get(row.agentId) ?? new Set<Billing['kind']>(); seen.add(kind); kinds.set(row.agentId, seen);
    const observedAt = Date.parse(row.observedAt);
    const previous = byAgent.get(row.agentId);
    byAgent.set(row.agentId, { kind: seen.size > 1 ? 'mixed' : kind, basis: 'recorded_run',
      observedAt: Number.isFinite(observedAt) ? Math.max(previous?.observedAt ?? 0, observedAt) : previous?.observedAt ?? null });
  }
  return { byAgent, incomplete: false };
}

export function buildOrgAgentOperations(input: {
  billing?: Billing; status: OrgLiveAgent['status']; fresh: boolean;
  active: OrgAssignment[]; queued: OrgAssignment[]; assigned: OrgAssignment[]; schedulingReason: string | null;
}): OrgAgentOperations {
  // Never promote restricted/unavailable run placeholders into task links.
  const currentTasks = [...input.active, ...input.queued].filter(task => !!task.taskId);
  const represented = new Set(currentTasks.map(task => task.taskId));
  for (const task of input.assigned) if (task.taskId && !represented.has(task.taskId)) {
    currentTasks.push(task); represented.add(task.taskId);
  }
  let idleReason: string | null = null;
  if (!input.fresh) idleReason = 'Activity evidence is stale or incomplete; current work is unknown.';
  else if (input.status === 'error') idleReason = 'Agent reports an error; inspect its authorized run details.';
  else if (input.status === 'paused') idleReason = input.schedulingReason ?? 'Paused or not eligible for new work.';
  else if (input.active.some(task => !!task.taskId)) idleReason = null;
  else if (input.queued.some(task => !!task.taskId)) idleReason = 'Visible work is queued; no active run is recorded.';
  else if (input.assigned.some(task => task.status === 'blocked')) idleReason = 'A visible assigned task is blocked.';
  else if (input.assigned.some(task => !!task.taskId)) idleReason = 'Visible work is assigned, but no active run is recorded.';
  else idleReason = 'No visible active or assigned work is recorded.';
  return { billing: input.billing ?? unavailableBilling(), allowance: {
    state: 'unknown', remainingLabel: null, remainingPercent: null, resetsAt: null, observedAt: null,
    reason: 'No authorized passive provider allowance observation is recorded.', shared: null,
  }, idleReason, currentTasks };
}
