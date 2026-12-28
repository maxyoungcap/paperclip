import { z } from 'zod';

const timestamp = z.number().int().min(0).max(8_640_000_000_000_000);
const model = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:+-]{0,119}$/).nullable();
const key = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
export const externalAssignmentSchema = z.object({
  sourceKey: key, projectKey: key, ticketId: z.string().regex(/^[1-9][0-9]{0,19}$/),
  state: z.enum(['assigned', 'active', 'queued', 'blocked']),
}).strict();

export const externalObservationSchema = z.object({
  externalAgentId: z.uuid(), attemptId: z.uuid(), externalSessionId: z.uuid().nullable(),
  reportsToExternalAgentId: z.uuid().nullable(),
  roleKind: z.enum(['manager', 'worker', 'reviewer', 'coordinator']),
  providerKind: z.enum(['claude', 'codex', 'kimi', 'zai', 'synthetic', 'other']),
  configuredModel: model, reportedModel: model,
  state: z.enum(['working', 'coordinating', 'starting', 'returned', 'limited', 'stopped', 'unknown']),
  reasonCode: z.enum(['task_tool_verified', 'coordination_only', 'no_task_evidence', 'process_unverified',
    'evidence_incomplete', 'collector_stale', 'work_evidence_old', 'attempt_returned', 'turn_limit', 'limit_reported', 'attempt_error']),
  configuredBillingRoute: z.object({ kind: z.enum(['subscription_lane', 'api_lane', 'unknown']), basis: z.literal('configured_route') }).strict(),
  recordedBilling: z.object({ kind: z.literal('unknown'), basis: z.literal('unavailable') }).strict(),
  allowance: z.object({ state: z.literal('unknown'), remainingLabel: z.null(), remainingPercent: z.null(),
    resetsAt: z.null(), observedAt: z.null(), shared: z.null(), reason: z.literal('no_authorized_passive_observation') }).strict(),
  assignments: z.array(externalAssignmentSchema).max(32),
  evidence: z.object({
    receiptRef: z.uuid(), parserVersion: z.literal(1), processIdentityMatched: z.boolean(),
    attemptStartedAt: timestamp.nullable(), sessionBound: z.boolean(),
    lastSuccessfulTaskToolAt: timestamp.nullable(),
    lastSuccessfulTaskToolKind: z.enum(['source_read', 'source_write', 'review']).nullable(),
    terminal: z.object({ kind: z.enum(['success', 'max_turns', 'error', 'limit', 'other']), at: timestamp.nullable() }).strict().nullable(),
    sourceObservedAt: timestamp.nullable(), freshness: z.enum(['fresh', 'stale', 'unknown']),
    coverage: z.enum(['complete', 'incomplete']),
  }).strict(),
}).strict();

/** Passive public facts only. No paths, raw logs, commands, account IDs or execution authority. */
export const externalObservationBatchSchema = z.object({
  schemaVersion: z.literal(1), companyId: z.uuid(), sourceId: z.uuid(), collectorEpoch: z.uuid(),
  sequence: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER), collectedAt: timestamp,
  coverage: z.object({ complete: z.boolean(), enrolledCount: z.number().int().min(0).max(100),
    observedCount: z.number().int().min(0).max(100) }).strict(),
  observations: z.array(externalObservationSchema).max(100),
}).strict().superRefine((batch, ctx) => {
  const invalid = (message: string) => ctx.addIssue({ code: 'custom', message });
  if (new TextEncoder().encode(JSON.stringify(batch)).length > 256 * 1024) invalid('Observation batch exceeds 256 KiB');
  if (batch.coverage.observedCount !== batch.observations.length || batch.coverage.enrolledCount < batch.coverage.observedCount
    || (batch.coverage.complete && batch.coverage.enrolledCount !== batch.coverage.observedCount)) invalid('Coverage counts do not match observations');
  const ids = new Set<string>();
  for (const node of batch.observations) {
    if (ids.has(node.externalAgentId) || node.externalAgentId === node.reportsToExternalAgentId) invalid('Invalid logical identity');
    ids.add(node.externalAgentId);
    const e = node.evidence;
    for (const at of [e.attemptStartedAt, e.lastSuccessfulTaskToolAt, e.terminal?.at, e.sourceObservedAt]) {
      if (at != null && at > batch.collectedAt) invalid('Evidence cannot be from the future');
    }
    if ((e.lastSuccessfulTaskToolAt === null) !== (e.lastSuccessfulTaskToolKind === null)) invalid('Task tool kind and time must agree');
    if (e.sessionBound && (!node.externalSessionId || e.attemptStartedAt === null)) invalid('Session requires a valid launch anchor');
    if (e.terminal && (!e.sessionBound || e.attemptStartedAt === null || e.terminal.at === null
      || e.terminal.at < e.attemptStartedAt)) invalid('Terminal must belong to the current launch/session');
    if (e.lastSuccessfulTaskToolAt !== null && (!e.sessionBound || e.attemptStartedAt === null
      || e.lastSuccessfulTaskToolAt < e.attemptStartedAt)) invalid('Task evidence must belong to the current launch/session');
    if (node.state === 'returned' && e.terminal?.kind !== 'success') invalid('Returned requires success evidence');
    if (node.state === 'limited' && e.terminal?.kind !== 'limit') invalid('Limited requires structured limit evidence');
    if (node.state === 'stopped' && (!e.terminal || e.terminal.kind === 'success' || e.terminal.kind === 'limit')) invalid('Stopped requires terminal evidence');
    if (node.state === 'working' && (!e.processIdentityMatched || e.terminal || e.freshness !== 'fresh'
      || e.coverage !== 'complete' || e.lastSuccessfulTaskToolAt === null || !node.assignments.length
      || batch.collectedAt - e.lastSuccessfulTaskToolAt > 120_000 || !node.externalSessionId)) invalid('Working requires current successful task evidence');
  }
  const parents = new Map(batch.observations.map(n => [n.externalAgentId, n.reportsToExternalAgentId]));
  for (const id of ids) {
    const visited = new Set<string>(); let current: string | null | undefined = id;
    while (current && parents.has(current)) {
      if (visited.has(current)) { invalid('Hierarchy cycle'); break; }
      visited.add(current); current = parents.get(current);
    }
  }
});

/** Administrative membership metadata only; no observation/credential authority. */
export const externalObserverRosterAgentSchema = z.object({
  agentKey: key, displayName: z.string().regex(/^[\p{L}\p{N}][\p{L}\p{N} .,'()_-]{0,79}$/u),
  roleKind: externalObservationSchema.shape.roleKind, providerKind: externalObservationSchema.shape.providerKind,
  reportsToAgentKey: key.nullable(),
}).strict();
export const externalObserverRosterReconcileSchema = z.object({
  schemaVersion: z.literal(1), requestId: z.uuid(), expectedRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  agents: z.array(externalObserverRosterAgentSchema).max(100), retireAgentKeys: z.array(key).max(1000),
}).strict().superRefine((value, ctx) => {
  const parents = new Map(value.agents.map(a => [a.agentKey, a.reportsToAgentKey]));
  const retired = new Set(value.retireAgentKeys);
  if (parents.size !== value.agents.length || retired.size !== value.retireAgentKeys.length
    || value.agents.some(a => retired.has(a.agentKey))) ctx.addIssue({ code: 'custom', message: 'Roster keys must be unique and disjoint' });
  for (const node of value.agents) {
    const seen = new Set<string>(); let current: string | null | undefined = node.agentKey;
    while (current) {
      if (!parents.has(current) || seen.has(current)) { ctx.addIssue({ code: 'custom', message: 'Included hierarchy must be acyclic and complete' }); break; }
      seen.add(current); current = parents.get(current);
    }
  }
});
