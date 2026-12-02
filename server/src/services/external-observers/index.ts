import { createHash, randomUUID } from 'node:crypto';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { activityLog, companies, externalObserverSources as sources, externalObserverAgents as observerAgents, externalObserverObservations as batches, type Db } from '@paperclipai/db';
import type { ExternalObservation, ExternalObserverAgentProjection, ExternalObserverSourceStatus, ExternalObserverRoster, ExternalObserverRosterReconcileResponse } from '@paperclipai/shared';
import { externalObservationSchema } from '@paperclipai/shared';
import { badRequest, conflict, notFound } from '../../errors.js';
import { publishLiveEvent } from '../live-events.js';
import { canonicalJSON, parseBatch, parseEnrollment, parseRoster } from './validation.js';
export const OBSERVER_LIMITS = Object.freeze({ sourceCount: 20, batches: 4096, bytes: 256 * 1024 * 1024, retentionMs: 7 * 86400_000, freshnessMs: 45_000 });
type Source = typeof sources.$inferSelect;
type Agent = typeof observerAgents.$inferSelect;
type AttemptFence = NonNullable<NonNullable<Agent['latestObservation']>['observerFence']>;
function anchoredFence(node: ExternalObservation): AttemptFence | undefined {
  const evidence = node.evidence;
  if (!evidence.sessionBound || !node.externalSessionId || evidence.attemptStartedAt === null) return undefined;
  return { attemptId: node.attemptId, externalSessionId: node.externalSessionId, attemptStartedAt: evidence.attemptStartedAt, terminal: evidence.terminal };
}
function nextAttemptFence(node: ExternalObservation, previous: Agent['latestObservation']): AttemptFence | undefined {
  // Compatibility for an anchored pre-fence latest fact. Never infer a launch
  // from an unanchored unknown, nor confuse its receipt with a validated launch.
  const known = previous?.observerFence ?? (previous ? anchoredFence(previous) : undefined);
  const candidate = anchoredFence(node);
  if (!known) return candidate;
  if (!candidate) {
    if (node.attemptId === known.attemptId && known.terminal && node.state !== 'unknown') throw conflict('A terminal attempt cannot become active again');
    return known;
  }
  if (candidate.attemptId !== known.attemptId && candidate.attemptStartedAt <= known.attemptStartedAt) {
    if (node.state !== 'unknown') throw conflict('A newer validated launch is required to replace current identity');
    return known;
  }
  if (candidate.attemptId === known.attemptId && (candidate.attemptStartedAt !== known.attemptStartedAt
    || (known.terminal && (!candidate.terminal || candidate.terminal.at! < known.terminal.at!)))) {
    if (node.state !== 'unknown') throw conflict('A validated attempt identity or terminal fact cannot regress');
    return known;
  }
  return candidate;
}
const scope = (companyId: string, sourceId: string) => and(eq(sources.companyId, companyId), eq(sources.id, sourceId));
function ageFresh(collected: Date | null, received: Date | null, now: number): 'fresh' | 'stale' | 'unknown' {
  if (!collected || !received) return 'unknown';
  return now >= collected.getTime() && now >= received.getTime() && now - collected.getTime() <= OBSERVER_LIMITS.freshnessMs && now - received.getTime() <= OBSERVER_LIMITS.freshnessMs ? 'fresh' : 'stale';
}
export function observerStatus(source: Source, now: number): ExternalObserverSourceStatus {
  return { origin: 'external_observation', sourceId: source.id, companyId: source.companyId, displayName: source.displayName, collectorEpoch: source.collectorEpoch,
    lastSequence: source.lastSequence < 0 ? null : source.lastSequence, collectedAt: source.collectedAt?.getTime() ?? null, receivedAt: source.receivedAt?.getTime() ?? null,
    freshness: ageFresh(source.collectedAt, source.receivedAt, now), coverage: source.coverage, retentionDays: 7,
    capacity: { state: source.acceptedBatches >= OBSERVER_LIMITS.batches || source.acceptedBytes >= OBSERVER_LIMITS.bytes ? 'full' : 'available',
      batchLimit: OBSERVER_LIMITS.batches, byteLimit: OBSERVER_LIMITS.bytes, acceptedBatches: source.acceptedBatches, acceptedBytes: source.acceptedBytes } };
}
function projection(agent: Agent, now: number): ExternalObserverAgentProjection {
  const result: ExternalObserverAgentProjection = { origin: 'external_observation', externalAgentId: agent.id, sourceId: agent.sourceId, displayName: agent.displayName,
    roleKind: agent.roleKind, providerKind: agent.providerKind, reportsToExternalAgentId: agent.reportsToExternalAgentId, observation: null };
  if (agent.retiredAt) { result.lifecycle = 'retired'; return result; }
  const stored = agent.latestObservation;
  if (!stored || !agent.collectedAt || !agent.receivedAt || now - agent.receivedAt.getTime() > OBSERVER_LIMITS.retentionMs) return result;
  const { observerFence: _privateFence, ...publicFields } = stored;
  // Strict public parsing also prevents a future private storage field from
  // accidentally becoming part of an API spread.
  const observed = externalObservationSchema.parse(publicFields);
  let freshness = ageFresh(agent.collectedAt, agent.receivedAt, now);
  const e = observed.evidence;
  let state = observed.state, reasonCode = observed.reasonCode;
  if (freshness !== 'fresh') { state = 'unknown'; reasonCode = 'collector_stale'; }
  else if (e.coverage !== 'complete' || e.freshness === 'unknown' || e.sourceObservedAt === null) { freshness = 'unknown'; state = 'unknown'; reasonCode = 'evidence_incomplete'; }
  else if (e.freshness === 'stale' || now - e.sourceObservedAt > OBSERVER_LIMITS.freshnessMs) { freshness = 'stale'; state = 'unknown'; reasonCode = 'work_evidence_old'; }
  else if (state === 'working' && (e.lastSuccessfulTaskToolAt === null || now - e.lastSuccessfulTaskToolAt > 120_000)) { state = 'unknown'; reasonCode = 'work_evidence_old'; }
  result.observation = { ...observed, reportedState: observed.state, state, reasonCode, freshness,
    collectedAt: agent.collectedAt.getTime(), receivedAt: agent.receivedAt.getTime(),
    assignments: observed.assignments.map(assignment => ({ ...assignment, url: `https://desk.capbpm.com/issues/${assignment.ticketId}` })) };
  return result;
}
function rosterProjection(source: Source, agents: Agent[]): ExternalObserverRoster {
  const keys = new Map(agents.map(a => [a.id, a.agentKey]));
  const members = agents.map(a => ({ agentKey: a.agentKey, externalAgentId: a.id, displayName: a.displayName,
    roleKind: a.roleKind, providerKind: a.providerKind, reportsToAgentKey: a.reportsToExternalAgentId ? keys.get(a.reportsToExternalAgentId)! : null,
    lifecycle: a.retiredAt ? 'retired' as const : 'included' as const, retiredAt: a.retiredAt?.getTime() ?? null })).sort((a, b) => a.agentKey.localeCompare(b.agentKey));
  const rosterDigest = createHash('sha256').update(canonicalJSON(members)).digest('hex');
  return { sourceId: source.id, rosterRevision: source.rosterRevision, rosterDigest, collectorEpoch: source.collectorEpoch, members };
}
/** Existing admin authorization is checked in routes before these scoped operations. No provider/network dependency exists. */
export function externalObserverService(db: Db, options: { now?: () => number; publish?: typeof publishLiveEvent } = {}) {
  const now = options.now ?? Date.now, publish = options.publish ?? publishLiveEvent;
  const invalidate = (companyId: string) => publish({ companyId, type: 'activity.logged', payload: { entityType: 'company', entityId: companyId, action: 'company.updated' } });
  async function source(companyId: string, sourceId: string) {
    const [found] = await db.select().from(sources).where(scope(companyId, sourceId));
    if (!found) throw notFound('External source not found');
    return found;
  }
  return {
    async enroll(companyId: string, body: unknown, userId: string) {
      const input = parseEnrollment(body);
      const result = await db.transaction(async tx => {
        const [company] = await tx.select({ id: companies.id }).from(companies).where(eq(companies.id, companyId)).for('update');
        if (!company) throw notFound('Company not found');
        const existing = await tx.select({ id: sources.id, key: sources.sourceKey }).from(sources).where(eq(sources.companyId, companyId));
        if (existing.some(s => s.key === input.sourceKey)) throw conflict('Source already enrolled');
        if (existing.length >= OBSERVER_LIMITS.sourceCount) throw conflict('Source enrollment capacity reached');
        const [created] = await tx.insert(sources).values({ id: randomUUID(), companyId, sourceKey: input.sourceKey, displayName: input.displayName,
          collectorEpoch: randomUUID(), projects: input.projects, enrolledCount: input.agents.length, createdByUserId: userId,
          coverage: { complete: false, enrolledCount: input.agents.length, observedCount: 0 } }).returning();
        const crosswalk = new Map(input.agents.map(a => [a.agentKey, randomUUID()]));
        await tx.insert(observerAgents).values(input.agents.map(agent => ({ id: crosswalk.get(agent.agentKey)!, companyId, sourceId: created!.id,
          agentKey: agent.agentKey, displayName: agent.displayName, roleKind: agent.roleKind, providerKind: agent.providerKind,
          reportsToExternalAgentId: agent.reportsToAgentKey ? crosswalk.get(agent.reportsToAgentKey)! : null })));
        return { source: observerStatus(created!, now()), enrollment: { sourceKey: input.sourceKey, collectorEpoch: created!.collectorEpoch,
          agents: input.agents.map(a => ({ agentKey: a.agentKey, externalAgentId: crosswalk.get(a.agentKey)! })) } };
      });
      invalidate(companyId); return result;
    },
    async list(companyId: string) { return { sources: (await db.select().from(sources).where(eq(sources.companyId, companyId)).orderBy(asc(sources.createdAt)).limit(OBSERVER_LIMITS.sourceCount)).map(s => observerStatus(s, now())) }; },
    async status(companyId: string, sourceId: string) { return observerStatus(await source(companyId, sourceId), now()); },
    async detail(companyId: string, sourceId: string, agentId?: string) {
      // Hold the same source anchor as ingestion so status and node projections
      // cannot straddle two committed generations under READ COMMITTED.
      return db.transaction(async tx => {
        const [found] = await tx.select().from(sources).where(scope(companyId, sourceId)).for('share');
        if (!found) throw notFound('External source not found');
        const base = and(eq(observerAgents.companyId, companyId), eq(observerAgents.sourceId, sourceId));
        const readAt = now();
        if (agentId) {
          const [agent] = await tx.select().from(observerAgents).where(and(base, eq(observerAgents.id, agentId)));
          if (!agent) throw notFound('External agent not found');
          return { source: observerStatus(found, readAt), agent: projection(agent, readAt) };
        }
        const roster = await tx.select().from(observerAgents).where(and(base, isNull(observerAgents.retiredAt))).orderBy(asc(observerAgents.agentKey)).limit(100);
        return { source: observerStatus(found, readAt), agents: roster.map(a => projection(a, readAt)) };
      });
    },
    async roster(companyId: string, sourceId: string) {
      return db.transaction(async tx => {
        const [found] = await tx.select().from(sources).where(scope(companyId, sourceId)).for('share');
        if (!found) throw notFound('External source not found');
        const agents = await tx.select().from(observerAgents).where(and(eq(observerAgents.companyId, companyId), eq(observerAgents.sourceId, sourceId)));
        return rosterProjection(found, agents);
      });
    },
    async reconcile(companyId: string, sourceId: string, body: unknown, raw: Buffer | undefined, userId: string) {
      const input = parseRoster(body, raw), digest = createHash('sha256').update(canonicalJSON(input)).digest('hex');
      const response = await db.transaction(async tx => {
        const [found] = await tx.select().from(sources).where(scope(companyId, sourceId)).for('update');
        if (!found) throw notFound('External source not found');
        if (found.rosterReceipt?.requestId === input.requestId) {
          if (found.rosterReceipt.digest !== digest) throw conflict('Roster request identity has a different payload');
          return { ...found.rosterReceipt.response, replayed: true };
        }
        if (input.expectedRevision !== found.rosterRevision) throw conflict('Roster revision is not current');
        const agentScope = and(eq(observerAgents.companyId, companyId), eq(observerAgents.sourceId, sourceId));
        const previous = await tx.select().from(observerAgents).where(agentScope);
        const existing = new Map(previous.map(a => [a.agentKey, a]));
        const included = new Set(input.agents.map(a => a.agentKey)), retired = new Set(input.retireAgentKeys);
        if (previous.some(a => !a.retiredAt && !included.has(a.agentKey) && !retired.has(a.agentKey))) throw conflict('Every included identity must be retained or explicitly retired');
        if (input.retireAgentKeys.some(key => !existing.has(key))) throw conflict('Cannot retire an unknown identity');
        if (previous.length + input.agents.filter(a => !existing.has(a.agentKey)).length > 1000) throw conflict('Roster lifetime capacity reached');
        for (const agent of input.agents) {
          const old = existing.get(agent.agentKey);
          if (old && (old.roleKind !== agent.roleKind || old.providerKind !== agent.providerKind)) throw conflict('Logical identity cannot be retargeted');
        }
        const crosswalk = new Map(previous.map(a => [a.agentKey, a.id]));
        for (const agent of input.agents) if (!crosswalk.has(agent.agentKey)) crosswalk.set(agent.agentKey, randomUUID());
        const applied = previous.some(a => !a.retiredAt && retired.has(a.agentKey)) || input.agents.some(a => {
          const old = existing.get(a.agentKey);
          return !old || !!old.retiredAt || old.displayName !== a.displayName
            || old.reportsToExternalAgentId !== (a.reportsToAgentKey ? crosswalk.get(a.reportsToAgentKey)! : null);
        });
        let updated = found;
        if (applied) {
          if (found.rosterRevision >= 2147483647) throw conflict('Roster revision capacity reached');
          const at = new Date(now());
          // Preserve immutable observations and private attempt fences across membership epochs.
          await tx.update(observerAgents).set({ collectedAt: null, receivedAt: null }).where(agentScope);
          for (const key of retired) await tx.update(observerAgents).set({ retiredAt: existing.get(key)!.retiredAt ?? at })
            .where(and(agentScope, eq(observerAgents.agentKey, key)));
          for (const agent of input.agents) {
            const values = { displayName: agent.displayName, reportsToExternalAgentId: agent.reportsToAgentKey ? crosswalk.get(agent.reportsToAgentKey)! : null, retiredAt: null };
            if (existing.has(agent.agentKey)) await tx.update(observerAgents).set(values).where(and(agentScope, eq(observerAgents.agentKey, agent.agentKey)));
            else await tx.insert(observerAgents).values({ ...values, id: crosswalk.get(agent.agentKey)!, companyId, sourceId, agentKey: agent.agentKey, roleKind: agent.roleKind, providerKind: agent.providerKind });
          }
          [updated] = await tx.update(sources).set({ rosterRevision: found.rosterRevision + 1, collectorEpoch: randomUUID(), enrolledCount: input.agents.length,
            lastSequence: -1, lastDigest: null, collectedAt: null, receivedAt: null,
            coverage: { complete: false, enrolledCount: input.agents.length, observedCount: 0 } }).where(scope(companyId, sourceId)).returning();
          await tx.insert(activityLog).values({ companyId, actorType: 'user', actorId: userId, action: 'company.updated', entityType: 'company', entityId: companyId });
        }
        const agents = await tx.select().from(observerAgents).where(agentScope);
        const result: ExternalObserverRosterReconcileResponse = { applied, replayed: false, roster: rosterProjection(updated!, agents) };
        await tx.update(sources).set({ rosterReceipt: { requestId: input.requestId, digest, response: result, appliedByUserId: userId, at: now() } }).where(scope(companyId, sourceId));
        return result;
      });
      if (response.applied && !response.replayed) invalidate(companyId);
      return response;
    },
    async ingest(companyId: string, sourceId: string, body: unknown, userId: string) {
      const batch = parseBatch(body), canonical = canonicalJSON(batch), bytes = Buffer.byteLength(canonical), digest = createHash('sha256').update(canonical).digest('hex');
      if (batch.companyId !== companyId || batch.sourceId !== sourceId) throw badRequest('Batch scope does not match enrolled source');
      const result = await db.transaction(async tx => {
        const [found] = await tx.select().from(sources).where(scope(companyId, sourceId)).for('update');
        if (!found) throw notFound('External source not found');
        if (batch.collectorEpoch !== found.collectorEpoch) throw conflict('Collector epoch is not active');
        const [prior] = await tx.select().from(batches).where(and(eq(batches.companyId, companyId), eq(batches.sourceId, sourceId), eq(batches.collectorEpoch, batch.collectorEpoch), eq(batches.sequence, batch.sequence)));
        if (prior) { if (prior.digest !== digest) throw conflict('Batch identity has a different payload'); return { accepted: true as const, replayed: true, source: observerStatus(found, now()) }; }
        if (batch.sequence <= found.lastSequence) throw conflict('Batch sequence is older than current state');
        if (found.collectedAt && batch.collectedAt < found.collectedAt.getTime()) throw conflict('Collector time cannot regress current state');
        if (found.acceptedBatches >= OBSERVER_LIMITS.batches || found.acceptedBytes + bytes > OBSERVER_LIMITS.bytes) throw conflict('Observation storage capacity reached; latest state retained');
        const receivedAt = now();
        if (batch.collectedAt > receivedAt) throw badRequest('Collector time cannot be in the future');
        const roster = await tx.select().from(observerAgents).where(and(eq(observerAgents.companyId, companyId), eq(observerAgents.sourceId, sourceId), isNull(observerAgents.retiredAt)));
        if (batch.coverage.enrolledCount !== roster.length) throw badRequest('Coverage must use enrolled source membership');
        const fences = new Map<string, AttemptFence | undefined>();
        for (const node of batch.observations) {
          const enrolled = roster.find(a => a.id === node.externalAgentId);
          if (!enrolled || enrolled.reportsToExternalAgentId !== node.reportsToExternalAgentId || enrolled.roleKind !== node.roleKind || enrolled.providerKind !== node.providerKind) throw badRequest('Observation does not match enrolled source membership');
          fences.set(node.externalAgentId, nextAttemptFence(node, enrolled.latestObservation));
          if (node.evidence.sourceObservedAt === null && node.state === 'working') throw badRequest('Current work requires a source observation time');
          if (node.evidence.sourceObservedAt !== null && [node.evidence.attemptStartedAt, node.evidence.lastSuccessfulTaskToolAt, node.evidence.terminal?.at]
            .some(at => at != null && at > node.evidence.sourceObservedAt!)) throw badRequest('Source observation cannot precede its evidence');
          for (const assignment of node.assignments) if (!found.projects.some(p => p.sourceKey === assignment.sourceKey && p.projectKey === assignment.projectKey)) throw badRequest('Assignment project is not enrolled');
        }
        await tx.insert(batches).values({ companyId, sourceId, collectorEpoch: batch.collectorEpoch, sequence: batch.sequence, digest, bytes, payload: batch,
          collectedAt: new Date(batch.collectedAt), receivedAt: new Date(receivedAt), expiresAt: new Date(receivedAt + OBSERVER_LIMITS.retentionMs), acceptedByUserId: userId });
        // Omitted actors are not currently observed. Retain their private last
        // fact for terminal/attempt fencing, but null dates withhold projection.
        await tx.update(observerAgents).set({ collectedAt: null, receivedAt: null }).where(and(eq(observerAgents.companyId, companyId), eq(observerAgents.sourceId, sourceId)));
        for (const node of batch.observations) await tx.update(observerAgents).set({ latestObservation: { ...node, ...(fences.get(node.externalAgentId) ? { observerFence: fences.get(node.externalAgentId) } : {}) }, collectedAt: new Date(batch.collectedAt), receivedAt: new Date(receivedAt) })
          .where(and(eq(observerAgents.companyId, companyId), eq(observerAgents.sourceId, sourceId), eq(observerAgents.id, node.externalAgentId)));
        const [updated] = await tx.update(sources).set({ lastSequence: batch.sequence, lastDigest: digest, coverage: batch.coverage,
          collectedAt: new Date(batch.collectedAt), receivedAt: new Date(receivedAt), acceptedBatches: found.acceptedBatches + 1, acceptedBytes: found.acceptedBytes + bytes }).where(scope(companyId, sourceId)).returning();
        return { accepted: true as const, replayed: false, source: observerStatus(updated!, now()) };
      });
      if (!result.replayed) invalidate(companyId);
      return result;
    },
  };
}
