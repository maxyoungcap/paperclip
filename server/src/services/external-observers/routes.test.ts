import { randomUUID } from 'node:crypto';
import request from 'supertest';
import express from 'express';
import { errorHandler } from '../../middleware/index.js';
import { DEFAULT_JSON_BODY_LIMIT } from '../../http/body-limits.js';
import { beforeAll, expect, it } from 'vitest';
import { activityLog, agents, heartbeatRuns, taskReviewDecisions } from '@paperclipai/db';
import { and, eq, sql } from 'drizzle-orm';
import { externalObserverSources, externalObserverObservations, externalObserverAgents } from '@paperclipai/db';
import { externalObserverService, OBSERVER_LIMITS } from './index.js';
import { externalObserverRoutes } from '../../routes/external-observers.js';
import { describeEmbeddedPostgres, useEmbeddedPostgres, seedCompanyWithBoardAccess } from '../../__tests__/helpers/route-test-harness.js';
import { subscribeCompanyLiveEvents } from '../live-events.js';

const input = () => ({ schemaVersion: 1, sourceKey: `fleet-${randomUUID()}`, displayName: 'Approved local fleet',
  projects: [{ sourceKey: 'redmine', projectKey: 'buildme' }], agents: [
    { agentKey: 'manager', displayName: 'Mary the Manager', roleKind: 'manager', providerKind: 'claude', reportsToAgentKey: null },
    { agentKey: 'worker', displayName: 'Cody the Coder', roleKind: 'worker', providerKind: 'codex', reportsToAgentKey: 'manager' },
  ] });
function batch(enrolled: any, sequence = 0, now = Date.now()) {
  const ids = Object.fromEntries(enrolled.enrollment.agents.map((agent: any) => [agent.agentKey, agent.externalAgentId]));
  return { schemaVersion: 1, companyId: enrolled.source.companyId, sourceId: enrolled.source.sourceId,
    collectorEpoch: enrolled.enrollment.collectorEpoch, sequence, collectedAt: now,
    coverage: { complete: true, enrolledCount: 2, observedCount: 2 }, observations: ['manager', 'worker'].map(key => ({
      externalAgentId: ids[key], attemptId: randomUUID(), externalSessionId: randomUUID(), reportsToExternalAgentId: key === 'manager' ? null : ids.manager,
      roleKind: key === 'manager' ? 'manager' : 'worker', providerKind: key === 'manager' ? 'claude' : 'codex', configuredModel: 'test-model', reportedModel: null,
      state: 'working', reasonCode: 'task_tool_verified', configuredBillingRoute: { kind: 'subscription_lane', basis: 'configured_route' },
      recordedBilling: { kind: 'unknown', basis: 'unavailable' }, allowance: { state: 'unknown', remainingLabel: null, remainingPercent: null, resetsAt: null, observedAt: null, shared: null, reason: 'no_authorized_passive_observation' },
      assignments: [{ sourceKey: 'redmine', projectKey: 'buildme', ticketId: '9148', state: 'active' }],
      evidence: { receiptRef: randomUUID(), parserVersion: 1, processIdentityMatched: true, attemptStartedAt: now - 5000, sessionBound: true,
        lastSuccessfulTaskToolAt: now - 1000, lastSuccessfulTaskToolKind: 'source_read', terminal: null, sourceObservedAt: now,
        freshness: 'fresh', coverage: 'complete' },
    })) };
}

describeEmbeddedPostgres('external observer enrollment, persistence and privacy', () => {
  const ctx = useEmbeddedPostgres('paperclip-external-observer-');
  let company: Awaited<ReturnType<typeof seedCompanyWithBoardAccess>>;
  let foreign: Awaited<ReturnType<typeof seedCompanyWithBoardAccess>>;
  beforeAll(async () => { company = await seedCompanyWithBoardAccess(ctx.db, 'Observer'); foreign = await seedCompanyWithBoardAccess(ctx.db, 'Other'); });
  const base = () => `/api/companies/${company.companyId}/org-observers`;
  const app = (actor?: any) => {
    const api = express();
    // Match production body parsing: the generic route harness defaults to
    // 100KiB and would reject before the observer's explicit 256KiB boundary.
    api.use(express.json({ limit: DEFAULT_JSON_BODY_LIMIT, verify: (req, _res, bytes) => { (req as typeof req & { rawBody: Buffer }).rawBody = bytes; } }));
    api.use((req, _res, next) => { req.actor = actor ?? { ...company.actor, isInstanceAdmin: true }; next(); });
    api.use('/api', externalObserverRoutes(ctx.db));
    api.use(errorHandler);
    return api;
  };
  const enroll = async () => { const r = await request(app()).post(base()).send(input()); expect(r.status).toBe(201); return r.body; };

  it('denies ordinary board and native actors before revealing source IDs or counts on every observer endpoint', async () => {
    const paths = [base(), `${base()}/${randomUUID()}`, `${base()}/${randomUUID()}/status`, `${base()}/${randomUUID()}/agents/${randomUUID()}`];
    for (const actor of [company.actor, { type: 'agent', companyId: company.companyId, agentId: randomUUID(), source: 'agent_key' }]) {
      for (const path of paths) expect((await request(app(actor)).get(path)).status).toBe(403);
      expect((await request(app(actor)).post(base()).send(input())).status).toBe(403);
      expect((await request(app(actor)).post(`${base()}/${randomUUID()}/batches`).send({})).status).toBe(403);
    }
  });
  it('enrolls server-owned identities without touching native agents/runs/reviews and validates aliases and parentage', async () => {
    const enrolled = await enroll();
    expect(enrolled.source).toMatchObject({ origin: 'external_observation', lastSequence: null, freshness: 'unknown' });
    expect(enrolled.enrollment.agents).toHaveLength(2);
    expect(enrolled.source.sourceId).not.toBe(enrolled.enrollment.collectorEpoch);
    for (const table of [agents, heartbeatRuns, taskReviewDecisions]) expect(await ctx.db.select().from(table).where(eq(table.companyId, company.companyId))).toHaveLength(0);
    const invalid = input(); invalid.agents[0]!.reportsToAgentKey = 'worker';
    expect((await request(app()).post(base()).send(invalid)).status).toBe(400);
    expect((await request(app()).post(base()).send({ ...input(), collectorEpoch: randomUUID(), url: 'https://example.org' })).status).toBe(400);
  });
  it('serializes identical retries, rejects divergent/older/foreign batches and preserves latest without leaking event metadata', async () => {
    const enrolled = await enroll(), value = batch(enrolled), endpoint = `${base()}/${enrolled.source.sourceId}/batches`;
    const events: unknown[] = []; const unsubscribe = subscribeCompanyLiveEvents(company.companyId, event => events.push(event));
    try {
      const results = await Promise.all([request(app()).post(endpoint).send(value), request(app()).post(endpoint).send(value)]);
      expect(results.map(r => r.status).sort()).toEqual([200, 201]);
      expect(events).toHaveLength(1);
      expect(JSON.stringify(events)).not.toContain(enrolled.source.sourceId);
      expect(JSON.stringify(events)).not.toMatch(/observer|sequence|Mary|Cody|9148|sourceKey/);
      expect((await request(app()).post(endpoint).send({ ...value, coverage: { ...value.coverage, complete: false } })).status).toBe(409);
      expect((await request(app()).post(endpoint).send({ ...value, collectorEpoch: randomUUID() })).status).toBe(409);
      const next = { ...value, sequence: 2 };
      expect((await request(app()).post(endpoint).send(next)).status).toBe(201);
      expect((await request(app()).post(endpoint).send({ ...value, sequence: 1 })).status).toBe(409);
      expect((await request(app()).post(endpoint).send({ ...value, sequence: 3, companyId: foreign.companyId })).status).toBe(400);
      const current = await request(app()).get(`${base()}/${enrolled.source.sourceId}`);
      expect(current.status).toBe(200); expect(current.headers['cache-control']).toBe('no-store');
      expect(current.body.source.lastSequence).toBe(2);
      expect(current.body.agents[1].observation.allowance).toMatchObject({ state: 'unknown', remainingPercent: null });
      expect(current.body.agents.flatMap((agent: any) => agent.observation.assignments).every((assignment: any) => assignment.url === 'https://desk.capbpm.com/issues/9148')).toBe(true);
    } finally { unsubscribe(); }
  });
  it('rejects impossible evidence order before inserting or advancing any source state', async () => {
    const enrolled = await enroll(), value = batch(enrolled), endpoint = `${base()}/${enrolled.source.sourceId}/batches`;
    value.observations[1]!.evidence.sourceObservedAt = value.observations[1]!.evidence.lastSuccessfulTaskToolAt! - 1;
    expect((await request(app()).post(endpoint).send(value)).status).toBe(400);
    expect((await request(app()).get(`${base()}/${enrolled.source.sourceId}/status`)).body.lastSequence).toBeNull();
  });
  it('recomputes collector and work age without freshening old receipts or inventing quota, and expires reads only', async () => {
    const enrolled = await enroll(), time = Date.now(), value = batch(enrolled, 0, time);
    value.observations.forEach(node => { node.evidence.lastSuccessfulTaskToolAt = time - 110000; node.evidence.attemptStartedAt = time - 120000; });
    let clock = time;
    const service = externalObserverService(ctx.db, { now: () => clock });
    await service.ingest(company.companyId, enrolled.source.sourceId, value, company.userId);
    clock = time + 30000;
    const oldWork = await service.detail(company.companyId, enrolled.source.sourceId) as any;
    expect(oldWork.source.freshness).toBe('fresh');
    expect(oldWork.agents[0].observation).toMatchObject({ state: 'unknown', reportedState: 'working', reasonCode: 'work_evidence_old', receivedAt: time });
    expect(oldWork.agents[0].observation.allowance).toMatchObject({ state: 'unknown', remainingLabel: null, remainingPercent: null, resetsAt: null });
    clock = time + 45001;
    const replay = await service.ingest(company.companyId, enrolled.source.sourceId, value, company.userId);
    expect(replay).toMatchObject({ replayed: true, source: { receivedAt: time, freshness: 'stale' } });
    clock = time + OBSERVER_LIMITS.retentionMs + 1;
    const expired = await service.detail(company.companyId, enrolled.source.sourceId) as any;
    expect(expired.agents.every((a: any) => a.observation === null)).toBe(true);
    expect(await ctx.db.select().from(externalObserverObservations).where(eq(externalObserverObservations.sourceId, enrolled.source.sourceId))).toHaveLength(1);
  });
  it('refuses forged membership, hierarchy, project, clock, or native mapping without writes; a partial batch clears omitted current nodes', async () => {
    const enrolled = await enroll(), valid = batch(enrolled), endpoint = `${base()}/${enrolled.source.sourceId}/batches`;
    for (const alter of [
      (b: any) => { b.observations[1].externalAgentId = randomUUID(); },
      (b: any) => { b.observations[1].reportsToExternalAgentId = null; },
      (b: any) => { b.observations[1].assignments[0].projectKey = 'private'; },
      (b: any) => { b.collectedAt = Date.now() + 60000; },
      (b: any) => { b.observations[1].assignments[0].nativeIssueId = randomUUID(); },
    ]) {
      const altered = structuredClone(valid); alter(altered);
      expect((await request(app()).post(endpoint).send(altered)).status).toBe(400);
    }
    expect((await request(app()).get(`${base()}/${enrolled.source.sourceId}/status`)).body.lastSequence).toBeNull();
    expect((await request(app()).post(endpoint).send(valid)).status).toBe(201);
    const partial = { ...valid, sequence: 1, observations: [valid.observations[0]], coverage: { complete: false, enrolledCount: 2, observedCount: 1 } };
    expect((await request(app()).post(endpoint).send(partial)).status).toBe(201);
    const detail = await request(app()).get(`${base()}/${enrolled.source.sourceId}`);
    expect(detail.body.agents[1].observation).toBeNull();
    expect((await request(app()).get(`/api/companies/${foreign.companyId}/org-observers/${enrolled.source.sourceId}`)).status).toBe(403);
    const bothCompanies = { ...company.actor, isInstanceAdmin: true, companyIds: [company.companyId, foreign.companyId] };
    expect((await request(app(bothCompanies)).get(`/api/companies/${foreign.companyId}/org-observers/${enrolled.source.sourceId}`)).status).toBe(404);
    expect((await request(app(company.actor)).get(`${base()}/${enrolled.source.sourceId}`)).status).toBe(403);
    expect((await request(app({ ...company.actor, source: 'board_key' })).get(base())).status).toBe(403);
  });
  it('retains latest and replay records when finite capacity refuses new observations', async () => {
    const enrolled = await enroll(), value = batch(enrolled), endpoint = `${base()}/${enrolled.source.sourceId}/batches`;
    expect((await request(app()).post(endpoint).send(value)).status).toBe(201);
    await ctx.db.update(externalObserverSources).set({ acceptedBatches: OBSERVER_LIMITS.batches }).where(eq(externalObserverSources.id, enrolled.source.sourceId));
    expect((await request(app()).post(endpoint).send({ ...value, sequence: 1 })).status).toBe(409);
    expect((await request(app()).post(endpoint).send(value)).status).toBe(200);
    const current = await request(app()).get(`${base()}/${enrolled.source.sourceId}`);
    expect(current.body.source).toMatchObject({ lastSequence: 0, capacity: { state: 'full' } });
    expect(current.body.agents.every((a: any) => a.observation !== null)).toBe(true);
    expect(await ctx.db.select().from(externalObserverObservations).where(eq(externalObserverObservations.sourceId, enrolled.source.sourceId))).toHaveLength(1);
  });
  it('rolls back accepted batch/latest updates and publishes nothing when the database refuses a batch', async () => {
    const enrolled = await enroll(), events: unknown[] = [], unsubscribe = subscribeCompanyLiveEvents(company.companyId, event => events.push(event));
    await ctx.db.execute(sql`CREATE FUNCTION observer_test_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'isolated fixture refusal'; END $$`);
    await ctx.db.execute(sql`CREATE TRIGGER observer_test_refuse BEFORE INSERT ON external_observer_observations FOR EACH ROW EXECUTE FUNCTION observer_test_refuse()`);
    try {
      expect((await request(app()).post(`${base()}/${enrolled.source.sourceId}/batches`).send(batch(enrolled))).status).toBe(500);
      expect(events).toHaveLength(0);
      expect((await request(app()).get(`${base()}/${enrolled.source.sourceId}/status`)).body.lastSequence).toBeNull();
      const rows = await ctx.db.select().from(externalObserverAgents).where(and(eq(externalObserverAgents.companyId, company.companyId), eq(externalObserverAgents.sourceId, enrolled.source.sourceId)));
      expect(rows.every(row => row.latestObservation === null)).toBe(true);
    } finally {
      unsubscribe();
      await ctx.db.execute(sql`DROP TRIGGER observer_test_refuse ON external_observer_observations`);
      await ctx.db.execute(sql`DROP FUNCTION observer_test_refuse()`);
    }
  });

  it('cannot resurrect a completed attempt after partial coverage or regress collector time under a newer sequence', async () => {
    const enrolled = await enroll(), value = batch(enrolled), endpoint = `${base()}/${enrolled.source.sourceId}/batches`;
    value.observations[0]!.state = 'returned'; value.observations[0]!.reasonCode = 'attempt_returned';
    value.observations[0]!.evidence.terminal = { kind: 'success', at: value.collectedAt } as any;
    expect((await request(app()).post(endpoint).send(value)).status).toBe(201);
    const partial = { ...value, sequence: 1, observations: [value.observations[1]], coverage: { complete: false, enrolledCount: 2, observedCount: 1 } };
    expect((await request(app()).post(endpoint).send(partial)).status).toBe(201);
    const resurrect = structuredClone(value); resurrect.sequence = 2;
    resurrect.observations[0]!.state = 'working'; resurrect.observations[0]!.reasonCode = 'task_tool_verified'; resurrect.observations[0]!.evidence.terminal = null;
    expect((await request(app()).post(endpoint).send(resurrect)).status).toBe(409);
    const olderClock = { ...value, sequence: 3, collectedAt: value.collectedAt - 10000, observations: [], coverage: { complete: false, enrolledCount: 2, observedCount: 0 } };
    expect((await request(app()).post(endpoint).send(olderClock)).status).toBe(409);
  });

  it('accepts a genuinely new launch after a terminal attempt while retaining terminal identity across omission', async () => {
    const enrolled = await enroll(); let clock = 1800000000000;
    const service = externalObserverService(ctx.db, { now: () => clock });
    const value = batch(enrolled, 0, clock);
    value.observations[0]!.state = 'returned'; value.observations[0]!.reasonCode = 'attempt_returned';
    value.observations[0]!.evidence.terminal = { kind: 'success', at: clock } as any;
    await service.ingest(company.companyId, enrolled.source.sourceId, value, company.userId);
    clock += 10000;
    const continuation = structuredClone(value); continuation.sequence = 1; continuation.collectedAt = clock;
    continuation.observations.forEach(node => { node.attemptId = randomUUID(); node.externalSessionId = randomUUID(); node.state = 'working'; node.reasonCode = 'task_tool_verified';
      node.evidence = { ...node.evidence, attemptStartedAt: clock - 5000, lastSuccessfulTaskToolAt: clock - 1000, terminal: null, sourceObservedAt: clock }; });
    expect(await service.ingest(company.companyId, enrolled.source.sourceId, continuation, company.userId)).toMatchObject({ replayed: false, source: { lastSequence: 1 } });
    const detail = await service.detail(company.companyId, enrolled.source.sourceId) as any;
    expect(detail.agents[0]).toMatchObject({ externalAgentId: value.observations[0]!.externalAgentId, observation: { state: 'working', attemptId: continuation.observations[0]!.attemptId } });
  });
  it('bounds payload size and byte admission, serializes duplicate enrollment, and leaves the public activity feed untouched', async () => {
    const enrollment = input();
    const concurrent = await Promise.all([request(app()).post(base()).send(enrollment), request(app()).post(base()).send(enrollment)]);
    expect(concurrent.map(r => r.status).sort()).toEqual([201, 409]);
    const enrolled = concurrent.find(r => r.status === 201)!.body;
    const value = batch(enrolled), endpoint = `${base()}/${enrolled.source.sourceId}/batches`;
    expect((await request(app()).post(endpoint).send({ ...value, padding: 'x'.repeat(300000) })).status).toBe(413);
    await ctx.db.update(externalObserverSources).set({ acceptedBytes: OBSERVER_LIMITS.bytes - 1 }).where(eq(externalObserverSources.id, enrolled.source.sourceId));
    expect((await request(app()).post(endpoint).send(value)).status).toBe(409);
    expect((await request(app()).get(`${base()}/${enrolled.source.sourceId}/status`)).body.lastSequence).toBeNull();
    expect(await ctx.db.select().from(externalObserverObservations).where(eq(externalObserverObservations.sourceId, enrolled.source.sourceId))).toHaveLength(0);
    expect(await ctx.db.select().from(activityLog).where(eq(activityLog.companyId, company.companyId))).toHaveLength(0);
    expect((await request(app({ type: 'none' })).get(base())).status).toBe(401);
  });

  it('keeps incomplete node evidence distinct from an actually stale collector', async () => {
    const enrolled = await enroll(), value = batch(enrolled);
    value.observations[0]!.state = 'unknown'; value.observations[0]!.reasonCode = 'evidence_incomplete';
    value.observations[0]!.evidence.coverage = 'incomplete';
    expect((await request(app()).post(`${base()}/${enrolled.source.sourceId}/batches`).send(value)).status).toBe(201);
    const detail = await request(app()).get(`${base()}/${enrolled.source.sourceId}`);
    expect(detail.body.source.freshness).toBe('fresh');
    expect(detail.body.agents[0].observation).toMatchObject({ state: 'unknown', freshness: 'unknown', reasonCode: 'evidence_incomplete' });
  });

  it('honors authoritative local-implicit board administration without membership snapshot guesses, while preserving other actor restrictions', async () => {
    const local = { type: 'board', source: 'local_implicit', userId: 'local-board', isInstanceAdmin: true };
    expect((await request(app(local)).get(base())).status).toBe(200);
    expect((await request(app({ ...local, isInstanceAdmin: false })).get(base())).status).toBe(200);
    expect((await request(app({ ...local, source: 'session', isInstanceAdmin: false })).get(base())).status).toBe(403);
    expect((await request(app({ ...local, source: 'board_key', keyCompanyId: foreign.companyId, companyIds: [company.companyId] })).get(base())).status).toBe(403);
    expect((await request(app({ ...local, type: 'agent', agentId: randomUUID(), companyId: company.companyId })).get(base())).status).toBe(403);
  });

  it('retains a validated terminal fence through an included unanchored unknown attempt, without hiding honest unknown coverage or rejecting a newer launch', async () => {
    const enrolled = await enroll(), terminal = batch(enrolled), endpoint = `${base()}/${enrolled.source.sourceId}/batches`;
    terminal.observations[0]!.state = 'returned'; terminal.observations[0]!.reasonCode = 'attempt_returned';
    terminal.observations[0]!.evidence.terminal = { kind: 'success', at: terminal.collectedAt } as any;
    expect((await request(app()).post(endpoint).send(terminal)).status).toBe(201);
    const unknown = structuredClone(terminal); unknown.sequence = 1;
    Object.assign(unknown.observations[0]!, { attemptId: randomUUID(), externalSessionId: null, state: 'unknown', reasonCode: 'evidence_incomplete' });
    Object.assign(unknown.observations[0]!.evidence, { sessionBound: false, attemptStartedAt: null, lastSuccessfulTaskToolAt: null,
      lastSuccessfulTaskToolKind: null, terminal: null, freshness: 'unknown', coverage: 'incomplete' });
    expect((await request(app()).post(endpoint).send(unknown)).status).toBe(201);
    const current = await request(app()).get(`${base()}/${enrolled.source.sourceId}`);
    expect(current.body.agents[0].observation).toMatchObject({ state: 'unknown', reportedState: 'unknown', attemptId: unknown.observations[0]!.attemptId });
    expect(JSON.stringify(current.body)).not.toContain('observerFence');
    const resurrect = structuredClone(terminal); resurrect.sequence = 2;
    resurrect.observations[0]!.state = 'working'; resurrect.observations[0]!.reasonCode = 'task_tool_verified'; resurrect.observations[0]!.evidence.terminal = null;
    expect((await request(app()).post(endpoint).send(resurrect)).status).toBe(409);
    expect((await request(app()).get(`${base()}/${enrolled.source.sourceId}/status`)).body.lastSequence).toBe(1);
    const newer = structuredClone(resurrect); newer.sequence = 3; newer.collectedAt = Date.now();
    Object.assign(newer.observations[0]!, { attemptId: randomUUID(), externalSessionId: randomUUID() });
    Object.assign(newer.observations[0]!.evidence, { attemptStartedAt: newer.collectedAt - 2, lastSuccessfulTaskToolAt: newer.collectedAt - 1, sourceObservedAt: newer.collectedAt });
    expect((await request(app()).post(endpoint).send(newer)).status).toBe(201);
    const forged = structuredClone(newer) as any; forged.sequence = 4; forged.observations[0].observerFence = { terminal: null };
    expect((await request(app()).post(endpoint).send(forged)).status).toBe(400);
    const final = await request(app()).get(`${base()}/${enrolled.source.sourceId}`);
    expect(final.body.source.lastSequence).toBe(3);
    expect(final.body.agents[0].observation).toMatchObject({ state: 'working', attemptId: newer.observations[0]!.attemptId });
    expect(JSON.stringify(final.body)).not.toContain('observerFence');
  });

});
