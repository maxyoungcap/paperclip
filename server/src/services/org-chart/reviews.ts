import { and, asc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { heartbeatRuns, issueThreadInteractions, issues, statusDecisions, taskReviewDecisions, type Db } from '@paperclipai/db';
import type { OrgReview } from '@paperclipai/shared';
import { conflict, notFound, unprocessable } from '../../errors.js';
import { logActivity, publishActivity, type ActivityPublication, type LogActivityInput } from '../activity-log.js';

/** Only the native completion confirmation has the semantics of a work review. */
export async function nativeReviews(db: Db, companyId: string, taskIds: string[], readableCompany?: SQL): Promise<OrgReview[]> {
  if (!taskIds.length && !readableCompany) return [];
  const rows = await db.select({
    id: issueThreadInteractions.id, taskId: issues.id, runId: heartbeatRuns.id,
    submitterAgentId: heartbeatRuns.agentId, status: issueThreadInteractions.status,
    reviewerAgentId: issueThreadInteractions.resolvedByAgentId, reviewerUserId: issueThreadInteractions.resolvedByUserId,
    submittedAt: issueThreadInteractions.createdAt, decidedAt: issueThreadInteractions.resolvedAt,
  }).from(issueThreadInteractions)
    .innerJoin(issues, and(eq(issues.id, issueThreadInteractions.issueId), eq(issues.companyId, companyId)))
    .innerJoin(statusDecisions, and(eq(statusDecisions.companyId, companyId), eq(statusDecisions.issueId, issues.id),
      eq(statusDecisions.runId, issueThreadInteractions.sourceRunId), eq(statusDecisions.applicationState, 'applied'),
      sql`${statusDecisions.id}::text = ${issueThreadInteractions.payload}->'target'->>'revisionId'`))
    .innerJoin(heartbeatRuns, and(eq(heartbeatRuns.id, issueThreadInteractions.sourceRunId), eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.nativeIssueId, issues.id)))
    .where(and(eq(issueThreadInteractions.companyId, companyId), readableCompany ?? inArray(issues.id, taskIds),
      eq(issueThreadInteractions.kind, 'request_confirmation'), inArray(issueThreadInteractions.status, ['accepted', 'rejected']),
      sql`${issueThreadInteractions.payload}->'target'->>'type' = 'custom'`,
      sql`${issueThreadInteractions.payload}->'target'->>'key' = 'native_completion_review'`))
    .orderBy(asc(issueThreadInteractions.resolvedAt)).limit(5001);
  return rows.flatMap(row => row.decidedAt && (row.reviewerAgentId || row.reviewerUserId) ? [{
    id: row.id, taskId: row.taskId, runId: row.runId, submitterAgentId: row.submitterAgentId,
    reviewerId: row.reviewerAgentId ?? row.reviewerUserId!, outcome: row.status === 'accepted' ? 'accepted' : 'changes_requested',
    submittedAt: row.submittedAt.getTime(), decidedAt: row.decidedAt.getTime(), source: 'native' as const,
  }] : []);
}

/** Attempts owned by an applicable native review, including decisions still pending. */
export async function nativeReviewRunIds(db: Db, companyId: string, runIds: string[]): Promise<string[]> {
  if (!runIds.length) return [];
  const rows = await db.selectDistinct({ runId: heartbeatRuns.id }).from(issueThreadInteractions)
    .innerJoin(heartbeatRuns, and(eq(heartbeatRuns.id, issueThreadInteractions.sourceRunId), eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.nativeIssueId, issueThreadInteractions.issueId)))
    .innerJoin(statusDecisions, and(eq(statusDecisions.companyId, companyId), eq(statusDecisions.issueId, issueThreadInteractions.issueId),
      eq(statusDecisions.runId, heartbeatRuns.id), eq(statusDecisions.applicationState, 'applied'),
      sql`${statusDecisions.id}::text = ${issueThreadInteractions.payload}->'target'->>'revisionId'`))
    .where(and(eq(issueThreadInteractions.companyId, companyId), inArray(heartbeatRuns.id, runIds),
      eq(issueThreadInteractions.kind, 'request_confirmation'), inArray(issueThreadInteractions.status, ['pending', 'accepted', 'rejected']),
      sql`${issueThreadInteractions.payload}->'target'->>'type' = 'custom'`,
      sql`${issueThreadInteractions.payload}->'target'->>'key' = 'native_completion_review'`));
  return rows.map(row => row.runId);
}

export async function recordReview(
  db: Db, companyId: string, issueId: string,
  input: { runId: string; outcome: 'accepted' | 'changes_requested' },
  actor: Pick<LogActivityInput, 'actorType' | 'actorId' | 'agentId'>,
) {
  const publications: ActivityPublication[] = [];
  const result = await db.transaction(async tx => {
    // The task lock serializes recording with task deletion and other review writes.
    const [task] = await tx.select({ id: issues.id }).from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.id, issueId))).for('update');
    if (!task) throw notFound('Task not found');
    const [run] = await tx.select({ id: heartbeatRuns.id, companyId: heartbeatRuns.companyId, agentId: heartbeatRuns.agentId,
      issueId: sql<string | null>`coalesce(${heartbeatRuns.issueId}::text, ${heartbeatRuns.nativeIssueId}::text, ${heartbeatRuns.contextSnapshot}->>'issueId')`,
      status: heartbeatRuns.status, finishedAt: heartbeatRuns.finishedAt,
    }).from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.id, input.runId)));
    if (!run) throw notFound('Run not found');
    if (run.issueId !== issueId || run.status !== 'succeeded' || !run.finishedAt || run.finishedAt.getTime() > Date.now()) {
      throw unprocessable('Choose a completed successful run belonging to this task');
    }
    const [existing] = await tx.select().from(taskReviewDecisions)
      .where(and(eq(taskReviewDecisions.companyId, companyId), eq(taskReviewDecisions.issueId, issueId), eq(taskReviewDecisions.runId, input.runId)));
    if (existing) {
      if (existing.outcome !== input.outcome) throw conflict('This attempt already has a different recorded review outcome');
      return { review: existing, created: false };
    }
    const native = await nativeReviewRunIds(tx as unknown as Db, companyId, [input.runId]);
    if (native.length) throw conflict('This attempt already has a native completion review; inspect it on the task');
    const [review] = await tx.insert(taskReviewDecisions).values({
      companyId, issueId, runId: run.id, submitterAgentId: run.agentId,
      reviewerType: actor.actorType, reviewerId: actor.actorId, outcome: input.outcome,
      submittedAt: run.finishedAt,
    }).returning();
    await logActivity(tx as unknown as Db, {
      ...actor, companyId, action: 'issue.org_review_recorded', entityType: 'issue', entityId: issueId,
      details: { reviewId: review!.id, submittedRunId: run.id, submitterAgentId: run.agentId, outcome: input.outcome },
    }, publications);
    return { review: review!, created: true };
  });
  for (const publication of publications) publishActivity(publication);
  return result;
}
