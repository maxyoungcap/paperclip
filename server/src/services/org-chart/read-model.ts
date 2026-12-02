import { and, asc, desc, eq, getTableColumns, gte, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { activityLog, agents, companies, costEvents, heartbeatRuns, issues, taskReviewDecisions, type Db } from '@paperclipai/db';
import { getAgentWorkEligibility, type OrgAgentDetail, type OrgAssignment, type OrgLiveAgent, type OrgLiveChart, type OrgReview } from '@paperclipai/shared';
import { authorizationService, issueReadSqlCondition, type AuthorizationActor } from '../authorization.js';
import { getHeartbeatRunReadDecisions } from '../heartbeat-run-privacy.js';
import { heartbeatDailyCapFromTotals, heartbeatTimerPolicyIsWellFormed, parseHeartbeatPolicy } from '../heartbeat/timer-policy.js';
import { isProcessRunAdmissionClosed } from '../heartbeat/run-admission.js';
import { isTruthyRuntimeEnvValue } from '../instance-settings.js';
import { worktreeExecutionCutoff } from '../heartbeat/queued-run-line.js';
import { readTaskDrain } from '../task-admission.js';
import { notFound } from '../../errors.js';
import { calculateMetrics, distinctReviews, type RunEvidence } from './metrics.js';
import { forecastAvailability } from './availability.js';
import { buildOrgAgentOperations, readRecordedBilling } from './operations.js';
import { nativeReviews, nativeReviewRunIds } from './reviews.js';

const MAX_RUNS = 5000;
const MAX_TASKS = 5000;
const DAY = 86_400_000;
const millis = (value: Date | null) => value?.getTime() ?? null;
const taskType = (labels: Record<string, string>) => labels.type?.trim() || labels.task_type?.trim() || null;
const runTaskId = sql<string | null>`coalesce(${heartbeatRuns.issueId}::text, ${heartbeatRuns.nativeIssueId}::text,
  case when ${heartbeatRuns.contextSnapshot}->>'issueId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  then ${heartbeatRuns.contextSnapshot}->>'issueId' end)`;
const runFields = {
  id: heartbeatRuns.id, companyId: heartbeatRuns.companyId, agentId: heartbeatRuns.agentId, issueId: runTaskId,
  createdAt: heartbeatRuns.createdAt, scopeKind: heartbeatRuns.scopeKind, status: heartbeatRuns.status, startedAt: heartbeatRuns.startedAt, finishedAt: heartbeatRuns.finishedAt,
  retryOfRunId: heartbeatRuns.retryOfRunId, runtimeMode: heartbeatRuns.runtimeMode, driverKind: heartbeatRuns.driverKind,
  controllerLeaseExpiresAt: heartbeatRuns.controllerLeaseExpiresAt,
};

const taskFields = { id: issues.id, identifier: issues.identifier, title: issues.title, status: issues.status,
  assigneeAgentId: issues.assigneeAgentId, projectId: issues.projectId, parentId: issues.parentId,
  assigneeUserId: issues.assigneeUserId, kvLabels: issues.kvLabels, unblockDescriptor: issues.unblockDescriptor };

export async function readOrgChart(db: Db, actor: AuthorizationActor, companyId: string, days: number, selectedId?: string, filterType?: string): Promise<OrgLiveChart | OrgAgentDetail> {
  const now = Date.now(), period = { start: now - days * DAY, end: now };
  const access = authorizationService(db);
  const [allAgents, runRows, companyRows] = await Promise.all([
    db.select().from(agents).where(eq(agents.companyId, companyId)),
    db.select(runFields).from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId),
      or(inArray(heartbeatRuns.status, ['running', 'queued']), gte(heartbeatRuns.finishedAt, new Date(now - 30 * DAY)), gte(heartbeatRuns.startedAt, new Date(now - 30 * DAY)))))
      .orderBy(sql`case when ${heartbeatRuns.status} = 'running' then 0 when ${heartbeatRuns.status} = 'queued' then 1 else 2 end`, desc(heartbeatRuns.startedAt)).limit(MAX_RUNS + 1),
    db.select({ status: companies.status }).from(companies).where(eq(companies.id, companyId)),
  ]);
  const today = new Date(now);
  const dayStart = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  const costLimitedIds = allAgents.filter(agent => parseHeartbeatPolicy(agent).maxDailyCostCents !== null).map(agent => agent.id);
  const costTotals = costLimitedIds.length ? await db.select({ agentId: costEvents.agentId, total: sql<string>`coalesce(sum(${costEvents.costCents}), 0)::text` })
    .from(costEvents).where(and(eq(costEvents.companyId, companyId), inArray(costEvents.agentId, costLimitedIds),
      gte(costEvents.occurredAt, new Date(dayStart)), lt(costEvents.occurredAt, new Date(dayStart + DAY)))).groupBy(costEvents.agentId) : [];
  const costByAgent = new Map(costTotals.map(row => [row.agentId, row.total]));
  const worktree = isTruthyRuntimeEnvValue(process.env.PAPERCLIP_IN_WORKTREE);
  const cutoff = worktree ? await worktreeExecutionCutoff(db) : null;
  const decisions = await Promise.all(allAgents.map(agent => access.decide({ actor, action: 'agent:read', resource: { type: 'agent', companyId, agentId: agent.id } })));
  const visibleAgents = allAgents.filter((_, i) => decisions[i]?.allowed);
  const agentById = new Map(visibleAgents.map(agent => [agent.id, agent]));
  if (selectedId && !agentById.has(selectedId)) throw notFound('Agent not found');
  const rawRuns = runRows.slice(0, MAX_RUNS);
  const bindings = rawRuns.map(run => ({ companyId, scopeKind: run.issueId ? 'issue' as const : run.scopeKind, issueId: run.issueId }));
  const runAllowed = await getHeartbeatRunReadDecisions(db, access, actor, bindings);
  const runIds = [...new Set(rawRuns.flatMap((run, index) => runAllowed[index] && run.issueId ? [run.issueId] : []))];
  const taskRows = await db.select(taskFields).from(issues).where(and(eq(issues.companyId, companyId), isNull(issues.hiddenAt), await issueReadSqlCondition(db, actor),
    or(runIds.length ? inArray(issues.id, runIds) : undefined,
      and(inArray(issues.status, ['backlog', 'todo', 'in_progress', 'in_review', 'blocked']),
        selectedId ? eq(issues.assigneeAgentId, selectedId) : inArray(issues.assigneeAgentId, [...agentById.keys()])))))
    .limit(MAX_TASKS + 1);
  const tasks = taskRows.slice(0, MAX_TASKS), taskById = new Map(tasks.map(task => [task.id, task]));
  const coverage: string[] = ['Advisory availability: project, workspace, connection and budget admission can still delay a new task.',
    'Eligible-time history is not recorded completely; utilization shows observed active time instead of a percentage.',
    'Review metrics include explicit recorded outcomes and attributable native completion reviews. Older decisions without submission evidence remain unknown.'];
  const truncated = runRows.length > MAX_RUNS || taskRows.length > MAX_TASKS;
  if (truncated) coverage.push('Evidence limit reached (5,000 runs/tasks in the last 30 days); forecasts and metrics are incomplete.');
  if (runAllowed.some(allowed => !allowed)) coverage.push('Some task/run evidence is restricted. Historical metrics cover readable evidence only.');
  const normalized = new Map<string, RunEvidence>();
  rawRuns.forEach((run, index) => {
    if (!runAllowed[index]) return;
    const task = run.issueId ? taskById.get(run.issueId) : undefined;
    normalized.set(run.id, { id: run.id, agentId: run.agentId, taskId: task?.id ?? null, taskType: task ? taskType(task.kvLabels) : null,
      adapterKey: run.driverKind ? `${run.runtimeMode}:${run.driverKind}` : null, status: run.status,
      startedAt: millis(run.startedAt), finishedAt: millis(run.finishedAt), retryOfRunId: run.retryOfRunId });
  });
  const assignment = (run: typeof rawRuns[number]): OrgAssignment => {
    const visible = normalized.has(run.id), task = visible && run.issueId ? taskById.get(run.issueId) : undefined;
    return { runId: visible ? run.id : null, taskId: task?.id ?? null, identifier: task?.identifier ?? null,
      title: task?.title ?? (visible && !run.issueId ? 'Unscoped run' : 'Restricted or unavailable task'),
      taskType: task ? taskType(task.kvLabels) : null, status: run.status,
      startedAt: visible ? millis(run.startedAt) : null, finishedAt: visible ? millis(run.finishedAt) : null,
      blocker: task?.status === 'blocked' ? task.unblockDescriptor?.action ?? 'Recorded task blocker' : null, canReview: false };
  };
  const runsByAgent = new Map<string, typeof rawRuns>();
  for (const run of rawRuns) { const list = runsByAgent.get(run.agentId) ?? []; list.push(run); runsByAgent.set(run.agentId, list); }
  const assignedByAgent = new Map<string, typeof tasks>();
  for (const task of tasks) if (task.assigneeAgentId) { const list = assignedByAgent.get(task.assigneeAgentId) ?? []; list.push(task); assignedByAgent.set(task.assigneeAgentId, list); }
  const billing = await readRecordedBilling(db, actor, companyId, [...agentById.keys()],
    rawRuns.filter(run => agentById.has(run.agentId) && !!normalized.get(run.id)?.taskId).map(run => run.id), period, truncated);
  if (billing.incomplete) coverage.push('Recorded billing evidence is incomplete and has been withheld.');
  coverage.push('Billing describes readable recorded runs in the selected period, not a current subscription plan. Provider allowance has no authorized passive observation.');
  const startsHeld = isProcessRunAdmissionClosed() || readTaskDrain(new Date(now)) !== null || (worktree && !cutoff)
    || isTruthyRuntimeEnvValue(process.env.PAPERCLIP_DATABASE_RESTORE_IN_PROGRESS) || isTruthyRuntimeEnvValue(process.env.PAPERCLIP_RESTORE_IN_PROGRESS);
  const chartAgents: OrgLiveAgent[] = visibleAgents.map(agent => {
    const ownRuns = runsByAgent.get(agent.id) ?? [], active = ownRuns.filter(run => run.status === 'running'), queued = ownRuns.filter(run => run.status === 'queued' && (!cutoff || run.createdAt >= cutoff));
    const assigned = assignedByAgent.get(agent.id) ?? [];
    const eligibility = getAgentWorkEligibility({ agent, agents: allAgents });
    const policy = parseHeartbeatPolicy(agent), capacity = heartbeatTimerPolicyIsWellFormed(agent) ? policy.maxConcurrentRuns : null;
    const dailyCap = heartbeatDailyCapFromTotals(policy, { runs: ownRuns.filter(run => run.startedAt && run.startedAt.getTime() >= dayStart && run.startedAt.getTime() < dayStart + DAY && !['queued', 'scheduled_retry'].includes(run.status)).length, cost: costByAgent.get(agent.id) ?? '0' });
    const eligible = !dailyCap && eligibility.invokable && agent.lifecycleState === 'ready' && policy.wakeOnDemand && agent.status !== 'error' && !startsHeld && companyRows[0]?.status === 'active';
    const eligibilityReason = agent.pauseReason || agent.errorReason || (dailyCap ? dailyCap.reason === 'heartbeat.daily_run_limit' ? 'Daily run limit reached' : 'Daily cost limit reached' : null) || (startsHeld ? 'Run starts are temporarily held' : !policy.wakeOnDemand ? 'On-demand work is disabled' : agent.lifecycleState !== 'ready' ? `Agent setup: ${agent.lifecycleState}` : eligibility.invokabilityReason !== 'eligible' ? eligibility.invokabilityReason.replaceAll('_', ' ') : 'Organization or agent is not eligible for new work');
    const activeTasks = active.map(assignment);
    const blockedAssignment = assigned.find(task => task.status === 'blocked');
    const blocker = activeTasks.find(task => task.blocker)?.blocker ?? (!active.length && blockedAssignment ? blockedAssignment.unblockDescriptor?.action ?? 'Recorded task blocker' : null);
    const fresh = !truncated && active.every(run => normalized.has(run.id) && (!run.controllerLeaseExpiresAt || run.controllerLeaseExpiresAt.getTime() >= now));
    const availability = forecastAvailability({ now, agentId: agent.id, eligible, eligibilityReason, capacity, queuedCount: queued.length, telemetryFresh: fresh,
      active: active.flatMap(run => normalized.has(run.id) ? [normalized.get(run.id)!] : []), history: ownRuns.flatMap(run => normalized.has(run.id) ? [normalized.get(run.id)!] : []), blocker });
    const status: OrgLiveAgent['status'] = agent.status === 'error' ? 'error' : !eligible ? 'paused' : blocker ? 'blocked' : active.length ? 'working' : availability.kind === 'now' ? 'available' : 'unknown';
    // A blocked assignment can have no executing run; still show its recorded context.
    if (!activeTasks.length) {
      const blocked = assigned.find(task => task.status === 'blocked');
      if (blocked) activeTasks.push({ runId: null, taskId: blocked.id, identifier: blocked.identifier, title: blocked.title,
        taskType: taskType(blocked.kvLabels), status: 'blocked', startedAt: null, finishedAt: null,
        blocker: blocked.unblockDescriptor?.action ?? 'Recorded task blocker', canReview: false });
    }
    const operations = buildOrgAgentOperations({ billing: billing.byAgent.get(agent.id), status, fresh,
      active: active.map(assignment), queued: queued.map(assignment),
      assigned: assigned.filter(task => ['backlog', 'todo', 'in_progress', 'in_review', 'blocked'].includes(task.status)).map(task => ({ runId: null, taskId: task.id, identifier: task.identifier, title: task.title,
        taskType: taskType(task.kvLabels), status: task.status === 'blocked' ? 'blocked' : `${task.status} (assigned, not queued)`,
        startedAt: null, finishedAt: null, blocker: task.status === 'blocked' ? task.unblockDescriptor?.action ?? 'Recorded task blocker' : null, canReview: false })),
      // Raw error/pause text may contain private diagnostics. Use only controlled policy reasons here.
      schedulingReason: startsHeld ? 'Run starts are temporarily held.' : dailyCap ? 'A recorded daily admission limit prevents starts.'
        : !policy.wakeOnDemand ? 'On-demand work is disabled.' : null,
    });
    return { agentId: agent.id, status, capacity, activeCount: active.length, queuedCount: queued.length, activeTasks, availability, operations };
  });
  if (!selectedId) {
    // Cards receive only aggregate quality, never review histories. Both sources
    // are read once for the company, behind the same task privacy predicate.
    const readable = await issueReadSqlCondition(db, actor);
    const [manual, native] = await Promise.all([
      db.select({ id: taskReviewDecisions.id, taskId: taskReviewDecisions.issueId, runId: taskReviewDecisions.runId,
        submitterAgentId: taskReviewDecisions.submitterAgentId, outcome: taskReviewDecisions.outcome,
        submittedAt: taskReviewDecisions.submittedAt, decidedAt: taskReviewDecisions.decidedAt })
        .from(taskReviewDecisions).innerJoin(issues, and(eq(issues.id, taskReviewDecisions.issueId), eq(issues.companyId, companyId)))
        .where(and(eq(taskReviewDecisions.companyId, companyId), readable, isNull(issues.hiddenAt)))
        .orderBy(asc(taskReviewDecisions.decidedAt)).limit(MAX_RUNS + 1),
      nativeReviews(db, companyId, [], and(readable, isNull(issues.hiddenAt))),
    ]);
    const reviews = [...manual.slice(0, MAX_RUNS).map(row => ({ ...row, submittedAt: row.submittedAt.getTime(), decidedAt: row.decidedAt.getTime() })), ...native.slice(0, MAX_RUNS)];
    const incomplete = manual.length > MAX_RUNS || native.length > MAX_RUNS;
    if (incomplete) coverage.push('Review limit reached; card quality totals are withheld.');
    for (const agent of chartAgents) {
      const metrics = calculateMetrics(agent.agentId, [...normalized.values()], reviews, period);
      agent.quality = { firstPass: incomplete ? null : metrics.firstPass, reworkCount: incomplete ? null : metrics.reworkCount };
    }
    return { evaluatedAt: now, agents: chartAgents, coverage };
  }

  const ownRuns = runsByAgent.get(selectedId) ?? [];
  const relevantIds = new Set(ownRuns.flatMap(run => normalized.get(run.id)?.taskId ? [normalized.get(run.id)!.taskId!] : []));
  for (const task of assignedByAgent.get(selectedId) ?? []) relevantIds.add(task.id);
  const readableReviewTasks = and(await issueReadSqlCondition(db, actor), isNull(issues.hiddenAt));
  const readManual = (scope: ReturnType<typeof and>) => db.select(getTableColumns(taskReviewDecisions)).from(taskReviewDecisions)
    .innerJoin(issues, and(eq(issues.id, taskReviewDecisions.issueId), eq(issues.companyId, companyId)))
    .where(and(eq(taskReviewDecisions.companyId, companyId), readableReviewTasks, scope))
    .orderBy(asc(taskReviewDecisions.decidedAt)).limit(MAX_RUNS + 1);
  const manualDiscovery = await readManual(or(eq(taskReviewDecisions.submitterAgentId, selectedId), relevantIds.size ? inArray(taskReviewDecisions.issueId, [...relevantIds]) : undefined));
  for (const review of manualDiscovery) relevantIds.add(review.issueId);
  // Discover old submissions independently of current assignment/run windows,
  // then reload both sources for every agent on those tasks. A native revision
  // can follow an older explicit return (or the reverse); neither is a first
  // review merely because the earlier source was absent from the discovery read.
  const nativeOwn = await nativeReviews(db, companyId, [], and(readableReviewTasks, eq(heartbeatRuns.agentId, selectedId)));
  for (const review of nativeOwn) relevantIds.add(review.taskId);
  const [manual, native] = await Promise.all([
    readManual(inArray(taskReviewDecisions.issueId, [...relevantIds])),
    relevantIds.size ? nativeReviews(db, companyId, [], and(readableReviewTasks, inArray(issues.id, [...relevantIds]))) : Promise.resolve([] as OrgReview[]),
  ]);
  const missingTaskIds = [...relevantIds].filter(id => !taskById.has(id));
  if (missingTaskIds.length) {
    const olderTasks = await db.select(taskFields).from(issues).where(and(eq(issues.companyId, companyId), readableReviewTasks, inArray(issues.id, missingTaskIds))).limit(MAX_TASKS);
    for (const task of olderTasks) taskById.set(task.id, task);
  }
  const reviews: OrgReview[] = [
    ...manual.slice(0, MAX_RUNS).map(review => ({ id: review.id, taskId: review.issueId, runId: review.runId,
      submitterAgentId: review.submitterAgentId, reviewerId: review.reviewerId, outcome: review.outcome,
      submittedAt: review.submittedAt.getTime(), decidedAt: review.decidedAt.getTime(), source: 'recorded' as const })), ...native.slice(0, MAX_RUNS),
  ].map(review => ({ ...review, submitterName: agentById.get(review.submitterAgentId)?.name, reviewerName: agentById.get(review.reviewerId)?.name ?? (review.reviewerId === 'local-board' ? 'Board' : undefined) }));
  const unique = distinctReviews(reviews), reviewById = new Map(reviews.map(review => [review.id, review]));
  const filteredReviews = unique.filter(review => !filterType || taskById.get(review.taskId) && taskType(taskById.get(review.taskId)!.kvLabels) === filterType);
  const filteredRuns = [...normalized.values()].filter(run => !filterType || run.taskType === filterType);
  const selectedAgent = agentById.get(selectedId)!;
  const excluded = selectedAgent.status === 'paused' && selectedAgent.pausedAt ? [{ start: selectedAgent.pausedAt.getTime(), end: now }] : [];
  const metrics = calculateMetrics(selectedId, filteredRuns, filteredReviews, period, null, excluded);
  if (truncated || manualDiscovery.length > MAX_RUNS || manual.length > MAX_RUNS || native.length > MAX_RUNS || nativeOwn.length > MAX_RUNS) {
    metrics.firstPass = null; metrics.reworkCount = null; metrics.reworkMs = null; metrics.reworkCoverage = 'incomplete';
    coverage.push('Review sample limit reached; acceptance and rework totals are withheld rather than reported as complete.');
  }
  const assignments = ownRuns.filter(run => !filterType || normalized.get(run.id)?.taskType === filterType).map(assignment);
  const representedRuns = new Set(assignments.flatMap(item => item.runId ? [item.runId] : []));
  for (const review of filteredReviews) if (review.submitterAgentId === selectedId && !representedRuns.has(review.runId)) {
    const task = taskById.get(review.taskId);
    if (task) assignments.push({ runId: review.runId, taskId: task.id, identifier: task.identifier, title: task.title, taskType: taskType(task.kvLabels),
      status: 'reviewed submission', startedAt: null, finishedAt: review.submittedAt, blocker: null, canReview: false });
  }
  const represented = new Set(assignments.flatMap(a => a.taskId ? [a.taskId] : []));
  for (const task of assignedByAgent.get(selectedId) ?? []) if (!represented.has(task.id) && (!filterType || taskType(task.kvLabels) === filterType)) assignments.push({
    runId: null, taskId: task.id, identifier: task.identifier, title: task.title, taskType: taskType(task.kvLabels),
    status: `${task.status} (assigned, not queued)`, startedAt: null, finishedAt: null, blocker: task.unblockDescriptor?.action ?? null, canReview: false,
  });
  const writeDecisions = await Promise.all([...new Set(assignments.flatMap(a => a.taskId ? [a.taskId] : []))].map(async id => {
    const task = taskById.get(id)!;
    const decision = await access.decide({ actor, action: 'issue:mutate', resource: { type: 'issue', companyId, issueId: id,
      projectId: task.projectId, parentIssueId: task.parentId, assigneeAgentId: task.assigneeAgentId, assigneeUserId: task.assigneeUserId, status: task.status } });
    return [id, decision.allowed] as const;
  }));
  const nativeAttempts = await nativeReviewRunIds(db, companyId, assignments.flatMap(item => item.runId ? [item.runId] : []));
  const canWrite = new Map(writeDecisions), reviewedRuns = new Set([...reviews.map(r => r.runId), ...nativeAttempts]);
  for (const item of assignments) item.canReview = !!item.taskId && !!item.runId && item.status === 'succeeded' && !reviewedRuns.has(item.runId) && canWrite.get(item.taskId) === true;
  const audit = relevantIds.size ? await db.select({ id: activityLog.id, at: activityLog.createdAt, taskId: activityLog.entityId, action: activityLog.action, details: activityLog.details })
    .from(activityLog).where(and(eq(activityLog.companyId, companyId), eq(activityLog.entityType, 'issue'), inArray(activityLog.entityId, [...relevantIds]), gte(activityLog.createdAt, new Date(period.start))))
    .orderBy(desc(activityLog.createdAt)).limit(200) : [];
  const timeline: OrgAgentDetail['timeline'] = [];
  for (const run of ownRuns) if (normalized.has(run.id)) {
    const taskId = normalized.get(run.id)!.taskId;
    if (run.startedAt && run.startedAt.getTime() >= period.start) timeline.push({ id: `${run.id}:start`, at: run.startedAt.getTime(), label: 'Run started', taskId, runId: run.id, runAgentId: run.agentId });
    if (run.finishedAt && run.finishedAt.getTime() >= period.start) timeline.push({ id: `${run.id}:finish`, at: run.finishedAt.getTime(), label: `Run ${run.status}${run.retryOfRunId ? ' (technical retry)' : ''}`, taskId, runId: run.id, runAgentId: run.agentId });
  }
  for (const review of unique) if (review.decidedAt >= period.start) timeline.push({ id: review.id, at: review.decidedAt, label: `${review.outcome === 'accepted' ? 'Accepted' : 'Changes requested'} · submitted by ${agentById.get(review.submitterAgentId)?.name ?? 'agent'} · reviewer ${reviewById.get(review.id)?.reviewerName ?? reviewById.get(review.id)?.reviewerId ?? 'recorded'}`, taskId: review.taskId, runId: review.runId, runAgentId: review.submitterAgentId });
  for (const row of audit) {
    if (!taskById.has(row.taskId)) continue;
    if (row.action === 'issue.created' && typeof row.details?.assigneeAgentId === 'string') {
      const name = agentById.get(row.details.assigneeAgentId)?.name;
      if (name) timeline.push({ id: row.id, at: row.at.getTime(), taskId: row.taskId, runId: null, runAgentId: null, label: `Task assigned to ${name}` });
    }
    const changes = row.details?.changes as Record<string, { from?: unknown; to?: unknown }> | undefined;
    const transfer = changes?.assigneeAgentId;
    if (!transfer || transfer.from === transfer.to) continue;
    const from = typeof transfer.from === 'string' ? agentById.get(transfer.from)?.name : null;
    const to = typeof transfer.to === 'string' ? agentById.get(transfer.to)?.name : null;
    timeline.push({ id: row.id, at: row.at.getTime(), taskId: row.taskId, runId: null, runAgentId: null,
      label: from && to ? `Task handoff: ${from} → ${to}` : to ? `Task assigned to ${to}` : 'Task assignment changed' });
  }
  if (audit.length >= 200) coverage.push('Activity timeline shows the latest 200 assignment records; run and review evidence remains separately available.');
  return { agent: chartAgents.find(agent => agent.agentId === selectedId)!, period, metrics,
    assignments, reviews: filteredReviews.map(review => reviewById.get(review.id)!), timeline: timeline.sort((a, b) => b.at - a.at),
    taskTypes: [...new Set([
      ...ownRuns.flatMap(run => normalized.get(run.id)?.taskType ? [normalized.get(run.id)!.taskType!] : []),
      ...(assignedByAgent.get(selectedId) ?? []).flatMap(task => taskType(task.kvLabels) ? [taskType(task.kvLabels)!] : []),
      ...unique.filter(review => review.submitterAgentId === selectedId).flatMap(review => { const task = taskById.get(review.taskId); return task && taskType(task.kvLabels) ? [taskType(task.kvLabels)!] : []; }),
    ])].sort(), coverage };
}
