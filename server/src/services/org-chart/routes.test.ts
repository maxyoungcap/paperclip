import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { activityLog, agents, costEvents, companyMemberships, completionContracts, heartbeatRuns, issues, issueThreadInteractions, nativeRunResults, statusDecisions, taskReviewDecisions, workAssessments } from '@paperclipai/db';
import { ensureHumanRoleDefaultGrants } from '../principal-access-compatibility.js';
import { orgChartRoutes } from '../../routes/org-chart.js';
import { describeEmbeddedPostgres, useEmbeddedPostgres, seedCompanyWithBoardAccess, routeApp } from '../../__tests__/helpers/route-test-harness.js';

// The real PostgreSQL and authorization boundary is intentional: uniqueness,
// rollback, and task privacy cannot be established with a mocked query builder.
describeEmbeddedPostgres('live org chart API and review evidence', () => {
  const ctx = useEmbeddedPostgres('paperclip-org-chart-');
  const oldPrivacy = process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
  beforeAll(() => { process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = 'enforce'; });
  afterAll(() => { if (oldPrivacy === undefined) delete process.env.PAPERCLIP_ISSUE_PRIVACY_MODE; else process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = oldPrivacy; });
  let company: Awaited<ReturnType<typeof seedCompanyWithBoardAccess>>;
  let foreign: Awaited<ReturnType<typeof seedCompanyWithBoardAccess>>;
  let workerId: string;
  let reviserId: string;
  let taskId: string;
  let runId: string;
  const app = () => routeApp(ctx.db, company.actor, orgChartRoutes);

  beforeAll(async () => {
    company = await seedCompanyWithBoardAccess(ctx.db, 'Live org');
    foreign = await seedCompanyWithBoardAccess(ctx.db, 'Foreign org');
    workerId = randomUUID(); reviserId = randomUUID(); taskId = randomUUID(); runId = randomUUID();
    await ctx.db.insert(agents).values([
      { id: workerId, companyId: company.companyId, name: 'Original submitter', role: 'ceo', status: 'idle', adapterType: 'codex_local', runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } } },
      { id: reviserId, companyId: company.companyId, name: 'Reviser', reportsTo: workerId, role: 'engineer', status: 'idle', adapterType: 'claude_local' },
    ]);
    await ctx.db.insert(issues).values({ id: taskId, companyId: company.companyId, title: 'Reviewed build', status: 'in_review', assigneeAgentId: reviserId, createdByUserId: company.userId, kvLabels: { type: 'build' } });
    await ctx.db.insert(heartbeatRuns).values({ id: runId, companyId: company.companyId, agentId: workerId, issueId: taskId, scopeKind: 'issue', status: 'succeeded', startedAt: new Date(Date.now() - 600_000), finishedAt: new Date(Date.now() - 300_000), driverKind: 'codex' });
  });

  it('reads live data through the company route and uses enforced capacity', async () => {
    const response = await request(app()).get(`/api/companies/${company.companyId}/org-live`).expect(200);
    expect(response.body.agents.find((a: { agentId: string }) => a.agentId === workerId)).toMatchObject({ capacity: 1, activeCount: 0, availability: { kind: 'now' } });
  });

  it('rejects cross-company chart access before returning company data', async () => {
    const response = await request(app()).get(`/api/companies/${foreign.companyId}/org-live`);
    expect([403, 404]).toContain(response.status);
    expect(JSON.stringify(response.body)).not.toContain('Foreign org');
  });

  it('does not resolve a foreign agent through an accessible company path', async () => {
    const id = randomUUID();
    await ctx.db.insert(agents).values({ id, companyId: foreign.companyId, name: 'Foreign worker' });
    await request(app()).get(`/api/companies/${company.companyId}/org-live/${id}`).expect(404);
  });

  it('records the actual submitter, not the current assignee, and repeats idempotently', async () => {
    const url = `/api/companies/${company.companyId}/org-live/reviews/${taskId}`;
    const first = await request(app()).post(url).send({ runId, outcome: 'changes_requested' }).expect(201);
    const repeated = await request(app()).post(url).send({ runId, outcome: 'changes_requested' }).expect(200);
    expect(first.body.submitterAgentId).toBe(workerId);
    expect(repeated.body.id).toBe(first.body.id);
    const records = await ctx.db.select().from(taskReviewDecisions).where(eq(taskReviewDecisions.runId, runId));
    expect(records).toHaveLength(1);
    const audit = await ctx.db.select().from(activityLog).where(and(eq(activityLog.entityId, taskId), eq(activityLog.action, 'issue.org_review_recorded')));
    expect(audit).toHaveLength(1);
    await request(app()).post(url).send({ runId, outcome: 'accepted' }).expect(409);
    const [task] = await ctx.db.select().from(issues).where(eq(issues.id, taskId));
    expect(task?.status).toBe('in_review');
    expect(task?.assigneeAgentId).toBe(reviserId);
  });

  it('counts returns on distinct attempts while exposing task-level decision evidence', async () => {
    const secondRunId = randomUUID();
    await ctx.db.insert(heartbeatRuns).values({ id: secondRunId, companyId: company.companyId, agentId: workerId, issueId: taskId, scopeKind: 'issue', status: 'succeeded', startedAt: new Date(Date.now() - 240_000), finishedAt: new Date(Date.now() - 120_000) });
    await request(app()).post(`/api/companies/${company.companyId}/org-live/reviews/${taskId}`).send({ runId: secondRunId, outcome: 'changes_requested' }).expect(201);
    const response = await request(app()).get(`/api/companies/${company.companyId}/org-live/${workerId}`).expect(200);
    expect(response.body.metrics.reworkCount).toBe(2);
    expect(response.body.reviews.filter((r: { outcome: string }) => r.outcome === 'changes_requested')).toHaveLength(2);
    expect(response.body.metrics.firstPass).toMatchObject({ accepted: 0, reviewed: 1 });
  });

  it('does not accept a review for a different task or an unfinished run', async () => {
    const otherId = randomUUID();
    await ctx.db.insert(issues).values({ id: otherId, companyId: company.companyId, title: 'Other', createdByUserId: company.userId });
    await request(app()).post(`/api/companies/${company.companyId}/org-live/reviews/${otherId}`).send({ runId, outcome: 'accepted' }).expect(422);
    const activeId = randomUUID();
    await ctx.db.insert(heartbeatRuns).values({ id: activeId, companyId: company.companyId, agentId: reviserId, issueId: otherId, scopeKind: 'issue', status: 'running', startedAt: new Date() });
    await request(app()).post(`/api/companies/${company.companyId}/org-live/reviews/${otherId}`).send({ runId: activeId, outcome: 'accepted' }).expect(422);
  });

  it('validates reporting periods rather than silently coercing invalid input', async () => {
    await request(app()).get(`/api/companies/${company.companyId}/org-live?days=nan`).expect(400);
    await request(app()).get(`/api/companies/${company.companyId}/org-live/${workerId}?days=999`).expect(400);
  });
  it('withholds private task/run details from a company owner without task access', async () => {
    const privateId = randomUUID(), privateRun = randomUUID();
    await ctx.db.insert(issues).values({ id: privateId, companyId: company.companyId, title: 'Confidential hidden design',
      visibility: 'private', privacyRootIssueId: privateId, createdByUserId: 'private-owner', responsibleUserId: 'private-owner', status: 'in_progress' });
    await ctx.db.insert(heartbeatRuns).values({ id: privateRun, companyId: company.companyId, agentId: workerId,
      scopeKind: 'issue', issueId: privateId, status: 'running', startedAt: new Date(), driverKind: 'codex' });
    const chart = await request(app()).get(`/api/companies/${company.companyId}/org-live`).expect(200);
    const detail = await request(app()).get(`/api/companies/${company.companyId}/org-live/${workerId}`).expect(200);
    for (const response of [chart, detail]) {
      const body = JSON.stringify(response.body);
      expect(body).not.toContain('Confidential hidden design');
      expect(body).not.toContain(privateId);
      expect(body).not.toContain(privateRun);
    }
    await request(app()).post(`/api/companies/${company.companyId}/org-live/reviews/${privateId}`).send({ runId: privateRun, outcome: 'accepted' }).expect(404);
  });

  it('uses task mutation permissions for review recording, denying read-only viewers', async () => {
    const userId = `viewer-${randomUUID()}`;
    await ctx.db.insert(companyMemberships).values({ companyId: company.companyId, principalType: 'user', principalId: userId, status: 'active', membershipRole: 'viewer' });
    await ensureHumanRoleDefaultGrants(ctx.db, { companyId: company.companyId, principalId: userId, membershipRole: 'viewer', grantedByUserId: null });
    const actor = { ...company.actor, userId, memberships: [{ companyId: company.companyId, membershipRole: 'viewer', status: 'active' }] };
    const viewerApp = routeApp(ctx.db, actor, orgChartRoutes);
    await request(viewerApp).get(`/api/companies/${company.companyId}/org-live`).expect(200);
    await request(viewerApp).post(`/api/companies/${company.companyId}/org-live/reviews/${taskId}`).send({ runId, outcome: 'changes_requested' }).expect(403);
  });

  it('keeps overlapping in-review runtime assignments working and exposes a spare parallel slot', async () => {
    const agentId = randomUUID(), taskA = randomUUID(), taskB = randomUUID();
    await ctx.db.insert(agents).values({ id: agentId, companyId: company.companyId, name: 'Parallel', role: 'engineer', runtimeConfig: { heartbeat: { maxConcurrentRuns: 3 } } });
    await ctx.db.insert(issues).values([
      { id: taskA, companyId: company.companyId, title: 'Live review', status: 'in_review', assigneeAgentId: agentId },
      { id: taskB, companyId: company.companyId, title: 'Live build', status: 'in_progress', assigneeAgentId: agentId },
      { companyId: company.companyId, title: 'Unrelated blocked assignment', status: 'blocked', assigneeAgentId: agentId, unblockDescriptor: { owner: 'board', action: 'A separate approval' } },
    ]);
    await ctx.db.insert(heartbeatRuns).values([taskA, taskB].map(issueId => ({ companyId: company.companyId, agentId, issueId, scopeKind: 'issue' as const, status: 'running', startedAt: new Date(Date.now() - 60_000) })));
    const chart = await request(app()).get(`/api/companies/${company.companyId}/org-live`).expect(200);
    const parallel = chart.body.agents.find((a: { agentId: string }) => a.agentId === agentId);
    expect(parallel).toMatchObject({ status: 'working', activeCount: 2, capacity: 3, availability: { kind: 'now' } });
    expect(parallel.activeTasks).toHaveLength(2);
    const detail = await request(app()).get(`/api/companies/${company.companyId}/org-live/${agentId}`).expect(200);
    expect(detail.body.assignments.filter((a: { status: string }) => a.status === 'running')).toHaveLength(2);
  });

  it('reuses attributable native completion reviews and deduplicates equivalent source attempts', async () => {
    const issueId = randomUUID(), nativeRunId = randomUUID(), contractId = randomUUID(), resultId = randomUUID(), assessmentId = randomUUID(), decisionId = randomUUID();
    const companyId = company.companyId, submittedAt = new Date(Date.now() - 600_000), decidedAt = new Date();
    await ctx.db.insert(issues).values({ id: issueId, companyId, title: 'Native completion', status: 'done', assigneeAgentId: workerId, createdByUserId: company.userId });
    await ctx.db.insert(completionContracts).values({ id: contractId, companyId, issueId, revision: 1, schemaVersion: '1', policyVersion: 'fixture', risk: 'low', completionAuthority: 'human', incompleteCriteriaPolicy: 'review', contractJson: {}, canonicalSha256: 'a'.repeat(64), createdByActorType: 'user', createdByActorId: company.userId });
    await ctx.db.insert(heartbeatRuns).values({ id: nativeRunId, companyId, agentId: workerId, issueId, nativeIssueId: issueId, scopeKind: 'issue', runtimeMode: 'native', completionContractId: contractId, status: 'succeeded', startedAt: new Date(Date.now() - 1_200_000), finishedAt: submittedAt });
    await ctx.db.insert(nativeRunResults).values({ id: resultId, companyId, issueId, runId: nativeRunId, completionContractId: contractId, serverFingerprint: 'fixture', schemaStatus: 'accepted', resultJson: {}, canonicalSha256: 'b'.repeat(64) });
    await ctx.db.insert(workAssessments).values({ id: assessmentId, companyId, issueId, runId: nativeRunId, contractId, resultId, triggerKind: 'completion', triggerActorCompanyId: companyId, priorIssueStatus: 'in_progress', priorStatusVersion: 0, policyVersion: 'fixture', assessmentJson: {}, inputDigest: 'fixture' });
    await ctx.db.insert(statusDecisions).values({ id: decisionId, companyId, issueId, runId: nativeRunId, assessmentId, decisionVersion: 1, policyVersion: 'fixture', fromStatus: 'in_progress', toStatus: 'in_review', reasonCode: 'external_verification_required', decisionJson: {}, decisionDigest: 'fixture', applicationState: 'applied', appliedAt: submittedAt });
    for (let n = 0; n < 2; n++) await ctx.db.insert(issueThreadInteractions).values({ companyId, issueId, kind: 'request_confirmation', status: 'accepted', sourceRunId: nativeRunId, createdByAgentId: workerId, resolvedByAgentId: reviserId, createdAt: submittedAt, resolvedAt: decidedAt,
      payload: { version: 1, prompt: 'Review completion', acceptLabel: 'Approve completion', rejectLabel: 'Continue work', target: { type: 'custom', key: 'native_completion_review', revisionId: decisionId, label: 'Completion decision' } } });
    const detail = await request(app()).get(`/api/companies/${companyId}/org-live/${workerId}`).expect(200);
    expect(detail.body.reviews.filter((review: { taskId: string }) => review.taskId === issueId)).toHaveLength(1);
    expect(detail.body.metrics.firstPass).toMatchObject({ accepted: 1, reviewed: 2 });
    await request(app()).post(`/api/companies/${companyId}/org-live/reviews/${issueId}`).send({ runId: nativeRunId, outcome: 'accepted' }).expect(409);
    // The submission can predate the report period while its review is recent.
    await ctx.db.update(heartbeatRuns).set({ startedAt: new Date(Date.now() - 46 * 86_400_000), finishedAt: new Date(Date.now() - 45 * 86_400_000) }).where(eq(heartbeatRuns.id, nativeRunId));
    await ctx.db.update(issueThreadInteractions).set({ createdAt: new Date(Date.now() - 45 * 86_400_000) }).where(eq(issueThreadInteractions.issueId, issueId));
    await ctx.db.update(issues).set({ assigneeAgentId: reviserId }).where(eq(issues.id, issueId));
    const oldSubmission = await request(app()).get(`/api/companies/${companyId}/org-live/${workerId}`).expect(200);
    expect(oldSubmission.body.metrics.firstPass).toMatchObject({ accepted: 1, reviewed: 2 });
    expect(oldSubmission.body.reviews.filter((review: { taskId: string }) => review.taskId === issueId)).toHaveLength(1);
    const priorRunId = randomUUID();
    await ctx.db.insert(heartbeatRuns).values({ id: priorRunId, companyId, agentId: reviserId, issueId, scopeKind: 'issue', status: 'succeeded', startedAt: new Date(Date.now() - 48 * 86_400_000), finishedAt: new Date(Date.now() - 47 * 86_400_000) });
    await ctx.db.insert(taskReviewDecisions).values({ companyId, issueId, runId: priorRunId, submitterAgentId: reviserId, reviewerType: 'user', reviewerId: company.userId, outcome: 'changes_requested', submittedAt: new Date(Date.now() - 47 * 86_400_000), decidedAt: new Date(Date.now() - 46 * 86_400_000) });
    const historicalCycle = await request(app()).get(`/api/companies/${companyId}/org-live/${workerId}`).expect(200);
    expect(historicalCycle.body.metrics.firstPass).toMatchObject({ accepted: 0, reviewed: 1 });
    const chartCycle = await request(app()).get(`/api/companies/${companyId}/org-live`).expect(200);
    expect(chartCycle.body.agents.find((agent: { agentId: string }) => agent.agentId === workerId).quality.firstPass).toEqual(historicalCycle.body.metrics.firstPass);


    // Bound a native-heavy read just as a manual-heavy read is bounded. Duplicate
    // source receipts are intentional here; dropped later evidence is unknowable.
    const payload = { version: 1, prompt: 'Review completion', target: { type: 'custom', key: 'native_completion_review', revisionId: decisionId, label: 'Completion decision' } } as const;
    for (let offset = 0; offset < 5000; offset += 200) await ctx.db.insert(issueThreadInteractions).values(Array.from({ length: 200 }, () => ({ companyId, issueId, kind: 'request_confirmation', status: 'accepted', sourceRunId: nativeRunId, createdByAgentId: workerId, resolvedByAgentId: reviserId, createdAt: submittedAt, resolvedAt: decidedAt, payload })));
    const capped = await request(app()).get(`/api/companies/${companyId}/org-live/${workerId}`).expect(200);
    expect(capped.body.metrics.firstPass).toBeNull();
    expect(capped.body.metrics.reworkCount).toBeNull();
    expect(capped.body.metrics.reworkCoverage).toBe('incomplete');

  });

  it('reserves a pending native review for its original workflow without recording a manual outcome', async () => {
    const companyId = company.companyId, issueId = randomUUID(), nativeRunId = randomUUID();
    const workerId = randomUUID();
    await ctx.db.insert(agents).values({ id: workerId, companyId, name: 'Pending review submitter' });
    const contractId = randomUUID(), resultId = randomUUID(), assessmentId = randomUUID(), decisionId = randomUUID(), interactionId = randomUUID();
    const submittedAt = new Date(Date.now() - 60_000);
    await ctx.db.insert(issues).values({ id: issueId, companyId, title: 'Pending native review', status: 'in_review', assigneeAgentId: workerId });
    await ctx.db.insert(completionContracts).values({ id: contractId, companyId, issueId, revision: 1, schemaVersion: '1', policyVersion: 'fixture', risk: 'low', completionAuthority: 'human', incompleteCriteriaPolicy: 'review', contractJson: {}, canonicalSha256: 'c'.repeat(64), createdByActorType: 'user', createdByActorId: company.userId });
    await ctx.db.insert(heartbeatRuns).values({ id: nativeRunId, companyId, agentId: workerId, issueId, nativeIssueId: issueId, scopeKind: 'issue', runtimeMode: 'native', completionContractId: contractId, status: 'succeeded', startedAt: new Date(Date.now() - 120_000), finishedAt: submittedAt });
    await ctx.db.insert(nativeRunResults).values({ id: resultId, companyId, issueId, runId: nativeRunId, completionContractId: contractId, serverFingerprint: 'fixture', schemaStatus: 'accepted', resultJson: {}, canonicalSha256: 'd'.repeat(64) });
    await ctx.db.insert(workAssessments).values({ id: assessmentId, companyId, issueId, runId: nativeRunId, contractId, resultId, triggerKind: 'completion', triggerActorCompanyId: companyId, priorIssueStatus: 'in_progress', priorStatusVersion: 0, policyVersion: 'fixture', assessmentJson: {}, inputDigest: 'fixture' });
    await ctx.db.insert(statusDecisions).values({ id: decisionId, companyId, issueId, runId: nativeRunId, assessmentId, decisionVersion: 1, policyVersion: 'fixture', fromStatus: 'in_progress', toStatus: 'in_review', reasonCode: 'external_verification_required', decisionJson: {}, decisionDigest: 'fixture', applicationState: 'applied', appliedAt: submittedAt });
    await ctx.db.insert(issueThreadInteractions).values({ id: interactionId, companyId, issueId, kind: 'request_confirmation', status: 'pending', sourceRunId: nativeRunId, createdByAgentId: workerId, createdAt: submittedAt,
      payload: { version: 1, prompt: 'Review completion', target: { type: 'custom', key: 'native_completion_review', revisionId: decisionId, label: 'Completion decision' } } });
    const response = await request(app()).post(`/api/companies/${companyId}/org-live/reviews/${issueId}`).send({ runId: nativeRunId, outcome: 'accepted' });
    expect(response.status).toBe(409);
    expect(await ctx.db.select().from(taskReviewDecisions).where(eq(taskReviewDecisions.runId, nativeRunId))).toHaveLength(0);
    const [unchanged] = await ctx.db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, interactionId));
    expect(unchanged?.status).toBe('pending');
    const detail = await request(app()).get(`/api/companies/${companyId}/org-live/${workerId}`).expect(200);
    expect(detail.body.assignments.find((a: { runId: string }) => a.runId === nativeRunId).canReview).toBe(false);
    expect(detail.body.reviews.some((r: { runId: string }) => r.runId === nativeRunId)).toBe(false);
    // Read the persisted native rejection without manufacturing a manual decision.
    await ctx.db.update(issueThreadInteractions).set({ status: 'rejected', resolvedByUserId: company.userId, resolvedAt: new Date() }).where(eq(issueThreadInteractions.id, interactionId));
    const decided = await request(app()).get(`/api/companies/${companyId}/org-live/${workerId}`).expect(200);
    expect(decided.body.reviews.find((r: { runId: string }) => r.runId === nativeRunId)).toMatchObject({ outcome: 'changes_requested', source: 'native' });
    // An unrelated confirmation must not prevent the manual fallback on a different attempt.
    const ordinaryRun = randomUUID();
    await ctx.db.insert(heartbeatRuns).values({ id: ordinaryRun, companyId, agentId: workerId, issueId, nativeIssueId: issueId, runtimeMode: 'native', completionContractId: contractId, scopeKind: 'issue', status: 'succeeded', finishedAt: submittedAt });
    await ctx.db.insert(issueThreadInteractions).values({ companyId, issueId, kind: 'request_confirmation', status: 'pending', sourceRunId: ordinaryRun,
      payload: { version: 1, prompt: 'Approve plan', target: { type: 'custom', key: 'plan', label: 'Plan' } } });
    await request(app()).post(`/api/companies/${companyId}/org-live/reviews/${issueId}`).send({ runId: ordinaryRun, outcome: 'accepted' }).expect(201);
    // A native decision materialized later must win in read aggregation, while the manual audit stays immutable.
    const lateResult = randomUUID(), lateAssessment = randomUUID(), lateDecision = randomUUID();
    await ctx.db.insert(nativeRunResults).values({ id: lateResult, companyId, issueId, runId: ordinaryRun, completionContractId: contractId, serverFingerprint: 'fixture', schemaStatus: 'accepted', resultJson: {}, canonicalSha256: 'e'.repeat(64) });
    await ctx.db.insert(workAssessments).values({ id: lateAssessment, companyId, issueId, runId: ordinaryRun, contractId, resultId: lateResult, triggerKind: 'completion', triggerActorCompanyId: companyId, priorIssueStatus: 'in_progress', priorStatusVersion: 0, policyVersion: 'fixture', assessmentJson: {}, inputDigest: 'late fixture' });
    await ctx.db.insert(statusDecisions).values({ id: lateDecision, companyId, issueId, runId: ordinaryRun, assessmentId: lateAssessment, decisionVersion: 2, policyVersion: 'fixture', fromStatus: 'in_progress', toStatus: 'in_review', reasonCode: 'external_verification_required', decisionJson: {}, decisionDigest: 'late fixture', applicationState: 'applied', appliedAt: new Date() });
    await ctx.db.insert(issueThreadInteractions).values({ companyId, issueId, kind: 'request_confirmation', status: 'rejected', sourceRunId: ordinaryRun, createdByAgentId: workerId, createdAt: submittedAt, resolvedAt: new Date(), resolvedByUserId: company.userId,
      payload: { version: 1, prompt: 'Review completion', target: { type: 'custom', key: 'native_completion_review', revisionId: lateDecision, label: 'Completion decision' } } });
    const lateDetail = await request(app()).get(`/api/companies/${companyId}/org-live/${workerId}`).expect(200);
    expect(lateDetail.body.reviews.find((r: { runId: string }) => r.runId === ordinaryRun)).toMatchObject({ outcome: 'changes_requested', source: 'native' });
    expect(lateDetail.body.metrics.reworkCount).toBe(2);
    expect(await ctx.db.select().from(taskReviewDecisions).where(eq(taskReviewDecisions.runId, ordinaryRun))).toMatchObject([{ outcome: 'accepted' }]);
  });

  it('identifies the actual run owner on a filtered timeline including another agent review', async () => {
    const companyId = company.companyId, issueId = randomUUID(), ownRun = randomUUID(), otherRun = randomUUID();
    const workerId = randomUUID();
    await ctx.db.insert(agents).values({ id: workerId, companyId, name: 'Timeline owner' });
    const startedAt = new Date(Date.now() - 120_000), finishedAt = new Date(Date.now() - 60_000);
    await ctx.db.insert(issues).values({ id: issueId, companyId, title: 'Cross-agent timeline', assigneeAgentId: workerId, kvLabels: { type: 'timeline-fixture' } });
    await ctx.db.insert(heartbeatRuns).values([{ id: ownRun, companyId, agentId: workerId, issueId, scopeKind: 'issue', status: 'succeeded', startedAt, finishedAt },
      { id: otherRun, companyId, agentId: reviserId, issueId, scopeKind: 'issue', status: 'succeeded', startedAt, finishedAt }]);
    await request(app()).post(`/api/companies/${companyId}/org-live/reviews/${issueId}`).send({ runId: otherRun, outcome: 'changes_requested' }).expect(201);
    const assignmentId = randomUUID();
    await ctx.db.insert(activityLog).values({ id: assignmentId, companyId, actorType: 'user', actorId: company.userId, action: 'issue.created', entityType: 'issue', entityId: issueId, details: { assigneeAgentId: workerId } });
    const detail = await request(app()).get(`/api/companies/${companyId}/org-live/${workerId}?taskType=timeline-fixture`).expect(200);
    expect(detail.body.timeline.find((e: { id: string }) => e.id === `${ownRun}:start`)).toMatchObject({ runId: ownRun, runAgentId: workerId });
    expect(detail.body.timeline.find((e: { runId: string }) => e.runId === otherRun)).toMatchObject({ runId: otherRun, runAgentId: reviserId });
    expect(detail.body.timeline.find((e: { id: string }) => e.id === assignmentId)).toMatchObject({ runId: null, runAgentId: null });
  });

  it('does not advertise a free slot when an enforced daily admission cap prevents starts', async () => {
    const agentId = randomUUID();
    await ctx.db.insert(agents).values({ id: agentId, companyId: company.companyId, name: 'Daily capped', runtimeConfig: { heartbeat: { maxConcurrentRuns: 2, maxDailyRuns: 0 } } });
    const response = await request(app()).get(`/api/companies/${company.companyId}/org-live`).expect(200);
    expect(response.body.agents.find((a: { agentId: string }) => a.agentId === agentId).availability).toMatchObject({ kind: 'paused' });
  });

  it('keeps all recorded task-type choices available while a metric breakdown is selected', async () => {
    const id = randomUUID();
    await ctx.db.insert(issues).values({ id, companyId: company.companyId, title: 'Documentation sample', kvLabels: { type: 'docs' } });
    await ctx.db.insert(heartbeatRuns).values({ companyId: company.companyId, agentId: workerId, issueId: id, scopeKind: 'issue', status: 'succeeded', startedAt: new Date(Date.now() - 120_000), finishedAt: new Date(Date.now() - 60_000) });
    const response = await request(app()).get(`/api/companies/${company.companyId}/org-live/${workerId}?taskType=build`).expect(200);
    expect(response.body.taskTypes).toEqual(['build', 'docs']);
  });

  it('operations billing excludes private, mismatched, foreign and old receipts while preserving overage', async () => {
    const c = await seedCompanyWithBoardAccess(ctx.db, 'Operations billing');
    const a = randomUUID(), b = randomUUID(), task = randomUUID(), secret = randomUUID(), run = randomUUID(), privateRun = randomUUID(), otherRun = randomUUID();
    await ctx.db.insert(agents).values([{ id: a, companyId: c.companyId, name: 'Visible billing' }, { id: b, companyId: c.companyId, name: 'Overage billing' }]);
    await ctx.db.insert(issues).values([{ id: task, companyId: c.companyId, title: 'Visible operations task', assigneeAgentId: a, status: 'in_progress' },
      { id: secret, companyId: c.companyId, title: 'Secret operations task', visibility: 'private', privacyRootIssueId: secret, createdByUserId: 'another-owner', responsibleUserId: 'another-owner', status: 'in_progress' }]);
    await ctx.db.insert(heartbeatRuns).values([{ id: run, companyId: c.companyId, agentId: a, issueId: task, scopeKind: 'issue', status: 'running', startedAt: new Date(Date.now() - 60_000) },
      { id: privateRun, companyId: c.companyId, agentId: a, issueId: secret, scopeKind: 'issue', status: 'running', startedAt: new Date() },
      { id: otherRun, companyId: c.companyId, agentId: b, issueId: task, scopeKind: 'issue', status: 'succeeded', startedAt: new Date(Date.now() - 60_000), finishedAt: new Date() }]);
    const at = new Date(Date.now() - 1000);
    const receipt = { companyId: c.companyId, agentId: a, provider: 'recorded-provider', model: 'recorded-model', costCents: 98765, occurredAt: at };
    await ctx.db.insert(costEvents).values([
      { ...receipt, heartbeatRunId: run, issueId: task, billingType: 'subscription_included' },
      { ...receipt, heartbeatRunId: privateRun, issueId: secret, billingType: 'metered_api' },
      { ...receipt, heartbeatRunId: run, issueId: secret, billingType: 'credits' },
      { ...receipt, heartbeatRunId: otherRun, issueId: task, billingType: 'fixed' },
      { ...receipt, companyId: foreign.companyId, heartbeatRunId: run, issueId: task, billingType: 'metered_api' },
      { ...receipt, heartbeatRunId: run, issueId: task, billingType: 'metered_api', occurredAt: new Date(Date.now() - 3 * 86_400_000) },
      { ...receipt, agentId: b, heartbeatRunId: otherRun, issueId: task, billingType: 'subscription_overage' },
    ]);
    const get = () => request(routeApp(ctx.db, c.actor, orgChartRoutes)).get(`/api/companies/${c.companyId}/org-live?days=1`);
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Provider access forbidden'));
    try {
      const response = await get().expect(200);
      expect(response.body.agents.find((x: { agentId: string }) => x.agentId === a).operations.billing).toEqual({ kind: 'subscription_included', basis: 'recorded_run', observedAt: at.getTime() });
      expect(response.body.agents.find((x: { agentId: string }) => x.agentId === b).operations.billing.kind).toBe('subscription_overage');
      for (const hidden of ['98765', secret, privateRun]) expect(JSON.stringify(response.body)).not.toContain(hidden);
      expect(fetch).not.toHaveBeenCalled();
      await ctx.db.insert(costEvents).values({ ...receipt, heartbeatRunId: run, issueId: task, billingType: 'subscription_overage' });
      expect((await get().expect(200)).body.agents.find((x: { agentId: string }) => x.agentId === a).operations.billing.kind).toBe('mixed');
    } finally { fetch.mockRestore(); }
  });

  it('operations carry visible queued and assigned tasks, idle reasons and unknown allowance without invented balances', async () => {
    const c = await seedCompanyWithBoardAccess(ctx.db, 'Operations tasks');
    const q = randomUUID(), a = randomUUID(), paused = randomUUID(), empty = randomUUID();
    await ctx.db.insert(agents).values([{ id: q, companyId: c.companyId, name: 'Queued' }, { id: a, companyId: c.companyId, name: 'Assigned' },
      { id: paused, companyId: c.companyId, name: 'Paused', status: 'paused' }, { id: empty, companyId: c.companyId, name: 'Empty' }]);
    const qt = randomUUID(), at = randomUUID();
    await ctx.db.insert(issues).values([{ id: qt, companyId: c.companyId, title: 'Visible queued task', assigneeAgentId: q }, { id: at, companyId: c.companyId, title: 'Visible assigned task', assigneeAgentId: a }]);
    await ctx.db.insert(heartbeatRuns).values({ companyId: c.companyId, agentId: q, issueId: qt, scopeKind: 'issue', status: 'queued' });
    const response = await request(routeApp(ctx.db, c.actor, orgChartRoutes)).get(`/api/companies/${c.companyId}/org-live`).expect(200);
    const ops = (id: string) => response.body.agents.find((x: { agentId: string }) => x.agentId === id).operations;
    expect(ops(q).currentTasks).toMatchObject([{ taskId: qt, status: 'queued' }]);
    expect(ops(q).idleReason).toContain('queued');
    expect(ops(a).currentTasks).toMatchObject([{ taskId: at, runId: null }]);
    expect(ops(a).idleReason).toContain('assigned');
    expect(ops(paused).idleReason).toMatch(/Paused|eligible/);
    expect(ops(empty).idleReason).toContain('visible');
    expect(ops(empty).billing).toEqual({ kind: 'unknown', basis: 'unavailable', observedAt: null });
    expect(ops(empty).allowance).toMatchObject({ state: 'unknown', remainingLabel: null, remainingPercent: null, resetsAt: null, observedAt: null, shared: null });
    expect(ops(empty).allowance.reason).toContain('passive');
    const detail = await request(routeApp(ctx.db, c.actor, orgChartRoutes)).get(`/api/companies/${c.companyId}/org-live/${a}`).expect(200);
    expect(detail.body.agent.operations.currentTasks).toEqual(ops(a).currentTasks);
  });

  it.each(['done', 'cancelled'])('operations omit %s historical assignments without removing their run history', async status => {
    const c = await seedCompanyWithBoardAccess(ctx.db, 'Terminal operations');
    const agentId = randomUUID(), taskId = randomUUID(), runId = randomUUID();
    await ctx.db.insert(agents).values({ id: agentId, companyId: c.companyId, name: 'Historical worker' });
    await ctx.db.insert(issues).values({ id: taskId, companyId: c.companyId, title: 'Historical terminal task', assigneeAgentId: agentId, status });
    await ctx.db.insert(heartbeatRuns).values({ id: runId, companyId: c.companyId, agentId, issueId: taskId, scopeKind: 'issue', status: 'succeeded',
      startedAt: new Date(Date.now() - 120_000), finishedAt: new Date(Date.now() - 60_000) });
    const response = await request(routeApp(ctx.db, c.actor, orgChartRoutes)).get(`/api/companies/${c.companyId}/org-live/${agentId}`).expect(200);
    expect(response.body.agent.operations.currentTasks).toEqual([]);
    expect(response.body.agent.operations.idleReason).toContain('No visible');
    expect(response.body.assignments).toContainEqual(expect.objectContaining({ taskId, runId, status: 'succeeded' }));
  });

});
