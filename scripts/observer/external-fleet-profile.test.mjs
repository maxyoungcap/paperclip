import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as profileModule from './external-fleet-profile.ts';
import { resolveOfflineProfile } from './external-fleet-profile.ts';

// Sanitized structural metadata: fixed IDs preserve equality, not real identities.
// Retained original/resumed timestamps and missing terminal timestamps mirror the
// recorded metadata inventory. No raw command, prompt, result or provider fields.
const company = '11111111-1111-4111-8111-111111111111';
const source = '22222222-2222-4222-8222-222222222222';
const epoch = '33333333-3333-4333-8333-333333333333';
const agent = '44444444-4444-4444-8444-444444444444';
const sid = '55555555-5555-4555-8555-555555555555';
const firstId = '66666666-6666-4666-8666-666666666666';
const secondId = '77777777-7777-4777-8777-777777777777';
const now = 1_800_000_000_000;
const stamp = n => new Date(n).toISOString();
function input() {
  return {
    now,
    profile: { profileVersion: 1, adapter: 'managed-pool-claude-jsonl-v1',
      binding: { companyId: company, sourceId: source, sourceKey: 'managed-local-fleet', collectorEpoch: epoch },
      approvedRoot: '/approved/metadata', registryPath: 'control/workers.json',
      agents: [{ agentKey: 'bp-author', externalAgentId: agent, reportsToAgentKey: null, roleKind: 'worker', providerKind: 'kimi',
        approvedLaneAliases: ['bp-author', 'bp-author2'], approvedAttemptPaths: [
          { lane: 'bp-author', receiptSource: 'registry-row', receiptPath: null, workerReceiptPath: 'workers/bp-author/receipt.json', logPath: 'workers/bp-author/worker.jsonl' },
          { lane: 'bp-author2', receiptSource: 'registry-row', receiptPath: null, workerReceiptPath: 'workers/bp-author2/receipt.json', logPath: 'workers/bp-author2/worker.jsonl' },
        ], configuredModel: null, reportedModels: ['kimi-k3'], configuredBillingRoute: 'subscription_lane', taskTools: [],
        assignments: [{ sourceKey: 'redmine', projectKey: 'buildme', ticketId: '9192', state: 'assigned' }] }],
    },
    enrollment: { companyId: company, sourceId: source, sourceKey: 'managed-local-fleet', collectorEpoch: epoch,
      projects: [{ sourceKey: 'redmine', projectKey: 'buildme' }],
      agents: [{ agentKey: 'bp-author', externalAgentId: agent, reportsToExternalAgentId: null, roleKind: 'worker', providerKind: 'kimi' }],
    },
    metadata: [{ lane: 'bp-author', receiptSource: 'registry-row', receiptPath: null,
      logPath: 'workers/bp-author/worker.jsonl', pid: 123, startedUTC: stamp(now - 10000),
      sessionId: null, observedAt: now, fileBytes: 2464892, latestInitWindowBytes: 2464642,
      toolNames: ['Bash'], terminal: { kind: 'success', at: null } }],
    processes: [{ pid: 123, startedAt: now - 10000, identityMatched: true }], attempts: [],
  };
}
const resolve = (x, id = firstId) => resolveOfflineProfile(x, () => id);

test('server identity and explicit assignment survive resolution without claiming activity or exporting paths', () => {
  const x = input(), out = resolve(x);
  assert.equal(out.kind, 'offline_profile_resolution'); assert.equal(out.activationEligible, false);
  assert.equal(out.nodes[0].externalAgentId, agent); assert.equal(out.nodes[0].attemptId, firstId);
  assert.deepEqual(out.nodes[0].assignments, x.profile.agents[0].assignments);
  assert.equal(out.nodes[0].activity, 'not_evaluated');
  assert.ok(out.nodes[0].diagnostics.includes('UNCLASSIFIED_TOOLS'));
  assert.ok(out.nodes[0].diagnostics.includes('TERMINAL_TIME_UNAVAILABLE'));
  assert.doesNotMatch(JSON.stringify(out), /approvedRoot|receiptPath|logPath|\/approved|kimi-k3|subscription_lane/);
  assert.deepEqual(x.attempts, []); assert.equal(x.metadata[0].sessionId, null);
});
test('null-to-known session, PID change and restart never rekey the same immutable launch', () => {
  const x = input(), a = resolve(x); x.attempts = a.nextAttempts;
  x.metadata[0].sessionId = sid;
  const b = resolveOfflineProfile(x, () => { throw new Error('Must reuse attempt'); });
  assert.equal(b.nodes[0].attemptId, firstId); assert.equal(b.nodes[0].sessionId, sid);
  x.metadata[0].pid = 456;
  assert.equal(resolve(x, secondId).nodes[0].attemptId, firstId);
  assert.equal(resolve(x, secondId).nextAttempts.length, 1);
});
test('explicit continuation is one logical agent with a new launch attempt, not a new server agent', () => {
  const x = input(), first = resolve(x); x.attempts = first.nextAttempts;
  Object.assign(x.metadata[0], { lane: 'bp-author2', logPath: 'workers/bp-author2/worker.jsonl', startedUTC: stamp(now - 1000) });
  x.processes[0].startedAt = now - 1000;
  const next = resolve(x, secondId);
  assert.equal(next.nodes.length, 1); assert.equal(next.nodes[0].externalAgentId, agent);
  assert.equal(next.nodes[0].attemptId, secondId); assert.equal(next.nextAttempts.length, 2);
});
test('ambiguous simultaneous launches and unmapped lanes stay explicit without minting attempts', () => {
  const x = input();
  x.metadata.push({ ...x.metadata[0], lane: 'bp-author2', logPath: 'workers/bp-author2/worker.jsonl', pid: 456 });
  x.processes.push({ ...x.processes[0], pid: 456 });
  x.metadata.push({ ...x.metadata[0], lane: 'unapproved', logPath: 'workers/unapproved/worker.jsonl' });
  const out = resolveOfflineProfile(x, () => { throw new Error('No ambiguity allocation'); });
  assert.equal(out.nodes[0].attemptId, null); assert.ok(out.nodes[0].diagnostics.includes('AMBIGUOUS_ATTEMPT'));
  assert.ok(out.diagnostics.includes('UNENROLLED_LANE')); assert.equal(out.nextAttempts.length, 0);
});
test('resume uses the actual explicit current launch and does not allocate before a valid anchor', () => {
  const x = input(); Object.assign(x.metadata[0], { startedUTC: stamp(now - 60000000), resumedUTC: stamp(now - 10000), resumed_session: sid, sessionId: sid });
  assert.equal(resolve(x).nodes[0].attemptStartedAt, now - 10000);
  x.metadata[0].resumedUTC = 'not-a-date';
  const out = resolveOfflineProfile(x, () => { throw new Error('No invalid launch allocation'); });
  assert.equal(out.nodes[0].attemptId, null); assert.ok(out.nodes[0].diagnostics.includes('LAUNCH_UNVERIFIED'));
});
test('stale, oversized real-shape streams and unknown process evidence never imply connected or working', () => {
  const x = input(); Object.assign(x.metadata[0], { fileBytes: 14539542, latestInitWindowBytes: 9214768, observedAt: now - 46000 });
  x.processes = []; const out = resolve(x);
  for (const code of ['STREAM_LIMIT', 'STALE_METADATA', 'PROCESS_UNVERIFIED']) assert.ok(out.nodes[0].diagnostics.includes(code));
  assert.equal(out.nodes[0].activity, 'not_evaluated'); assert.equal(out.activationEligible, false);
});
test('foreign/mismatched enrollment, aliases, explicit assignments and paths fail closed', () => {
  for (const mutate of [
    x => { x.enrollment.companyId = sid; }, x => { x.enrollment.sourceId = sid; },
    x => { x.enrollment.collectorEpoch = sid; }, x => { x.enrollment.agents[0].externalAgentId = sid; },
    x => { x.enrollment.agents[0].reportsToExternalAgentId = sid; },
    x => { x.profile.agents[0].assignments[0].projectKey = 'private'; },
    x => { x.profile.agents[0].approvedAttemptPaths[0].logPath = '../secret'; },
    x => { x.metadata[0].logPath = 'workers/bp-author2/worker.jsonl'; },
  ]) { const x = input(); mutate(x); assert.throws(() => resolve(x), /INVALID_PROFILE|BINDING_MISMATCH|INVALID_METADATA/); }
});
test('strict inputs and invalid durable maps cannot leak secret-bearing values through errors', () => {
  for (const mutate of [
    x => { x.profile.cookie = 'SECRET'; }, x => { x.metadata[0].command = 'SECRET'; },
    x => { x.attempts = [{ externalAgentId: agent, lane: 'bp-author', launchAt: now - 10000, attemptId: firstId }, { externalAgentId: agent, lane: 'bp-author', launchAt: now - 10000, attemptId: secondId }]; },
  ]) { const x = input(); mutate(x); assert.throws(() => resolve(x), error => /INVALID_/.test(error.message) && !error.message.includes('SECRET')); }
});

test('JSON-only snapshots reject sparse/extended arrays and accessors without reading private getters', () => {
  const extra = input(); extra.metadata.privateNote = 'SECRET';
  assert.throws(() => resolve(extra), /INVALID_METADATA/);
  const sparse = input(); sparse.metadata.length = 2;
  assert.throws(() => resolve(sparse), /INVALID_METADATA/);
  const access = input(); let reads = 0;
  Object.defineProperty(access.profile.agents[0].assignments[0], 'ticketId', { enumerable: true, get() { reads++; return '9192'; } });
  assert.throws(() => resolve(access), /INVALID_PROFILE/);
  assert.equal(reads, 0);
});

test('missing receipts preserve enrolled unknown nodes and future metadata is not current activity', () => {
  const x = input(); x.metadata = [];
  const absent = resolveOfflineProfile(x, () => { throw new Error('No receipt allocation'); });
  assert.equal(absent.nodes.length, 1); assert.equal(absent.nodes[0].externalAgentId, agent);
  assert.equal(absent.nodes[0].attemptId, null); assert.ok(absent.nodes[0].diagnostics.includes('NO_RECEIPT_METADATA'));
  const future = input(); future.metadata[0].observedAt++;
  const out = resolve(future); assert.ok(out.nodes[0].diagnostics.includes('FUTURE_METADATA'));
  assert.equal(out.nodes[0].activity, 'not_evaluated'); assert.equal(out.activationEligible, false);
});
test('duplicate aliases, server roles, cycles and duplicate durable attempt IDs are refused', () => {
  for (const mutate of [
    x => { x.profile.agents[0].approvedLaneAliases[1] = 'bp-author'; },
    x => { x.enrollment.agents[0].roleKind = 'manager'; },
    x => { x.profile.agents[0].reportsToAgentKey = 'bp-author'; x.enrollment.agents[0].reportsToExternalAgentId = agent; },
    x => { x.attempts = [{ externalAgentId: agent, lane: 'bp-author', launchAt: now - 10000, attemptId: firstId }, { externalAgentId: agent, lane: 'bp-author2', launchAt: now - 1000, attemptId: firstId }]; },
  ]) { const x = input(); mutate(x); assert.throws(() => resolve(x), /INVALID_PROFILE|BINDING_MISMATCH|INVALID_ATTEMPTS/); }
});

test('coercible or timezone-free launch strings cannot mint durable attempt identities', () => {
  for (const startedUTC of ['0', '2026-12-01', '2026-12-01T20:30:45']) {
    const x = input(); x.metadata[0].startedUTC = startedUTC;
    const out = resolve(x); assert.equal(out.nodes[0].attemptId, null);
    assert.ok(out.nodes[0].diagnostics.includes('LAUNCH_UNVERIFIED')); assert.equal(out.nextAttempts.length, 0);
  }
});

for (const [name, change] of [
  ['nonenumerable toJSON', (row, touch) => Object.defineProperty(row, 'toJSON', { value: touch, enumerable: false })],
  ['symbol data', (row, touch) => Object.defineProperty(row, Symbol('private'), { value: touch })],
  ['nonenumerable accessor', (row, touch) => Object.defineProperty(row, 'observedAt', { get: touch, enumerable: false })],
  ['array nonenumerable toJSON', (row, touch) => Object.defineProperty(row.toolNames, 'toJSON', { value: touch, enumerable: false })],
  ['array symbol accessor', (row, touch) => Object.defineProperty(row.toolNames, Symbol('private'), { get: touch })],
]) test(`${name} is rejected without invocation`, () => {
  const x = input(); let calls = 0;
  const row = structuredClone(x.metadata[0]);
  change(row, () => { calls++; throw new Error('EXECUTED'); });
  x.metadata.push(row);
  assert.throws(() => resolve(x), error => error.message === 'INVALID_METADATA');
  assert.equal(calls, 0);
});

test('same-launch snapshots collapse across session discovery, observed time and property order', () => {
  for (const reverse of [false, true]) {
    const x = input();
    const discovered = Object.fromEntries(Object.entries({ ...x.metadata[0], sessionId: sid, observedAt: now }).reverse());
    x.metadata[0].observedAt = now - 100;
    x.metadata.push(discovered);
    if (reverse) x.metadata.reverse();
    let allocated = 0;
    const a = resolveOfflineProfile(x, () => { allocated++; return firstId; });
    assert.equal(a.nodes[0].attemptId, firstId);
    assert.equal(a.nodes[0].sessionId, sid);
    assert.equal(a.nodes[0].processIdentityMatched, true);
    assert.equal(a.nodes[0].diagnostics.includes('AMBIGUOUS_ATTEMPT'), false);
    assert.equal(allocated, 1); assert.equal(a.nextAttempts.length, 1);
    x.attempts = a.nextAttempts;
    assert.equal(resolveOfflineProfile(x, () => { throw new Error('Must reuse'); }).nodes[0].attemptId, firstId);
  }
});

test('different same-lane validated simultaneous launches remain ambiguous', () => {
  const x = input();
  x.metadata.push({ ...x.metadata[0], pid: 456, startedUTC: stamp(now - 1000), sessionId: sid });
  x.processes.push({ pid: 456, startedAt: now - 1000, identityMatched: true });
  const out = resolveOfflineProfile(x, () => { throw new Error('No allocation'); });
  assert.equal(out.nodes[0].attemptId, null);
  assert.ok(out.nodes[0].diagnostics.includes('AMBIGUOUS_ATTEMPT'));
  assert.deepEqual(out.nextAttempts, []);
});

const binding = (x, receipt) => {
  assert.equal(typeof profileModule.bindOfflineWorkerReceipt, 'function', 'explicit receipt binder required');
  return profileModule.bindOfflineWorkerReceipt(x, { externalAgentId: agent, lane: 'bp-author', launchAt: now - 10000 }, receipt);
};
function receipt(x) {
  return { path: 'workers/bp-author/receipt.json', value: { manager: 'blueprints', tier: 'kimi1', lane: 'bp-author', pid: 123,
    task: '/approved/metadata/workers/bp-author/TASK.md', log: '/approved/metadata/workers/bp-author/worker.jsonl',
    startedUTC: x.metadata[0].startedUTC, state: 'launched-first-tool-pending' } };
}
test('explicit approved dispatcher receipt binds the registry launch without virtual receipt or private data export', () => {
  const x = input(), actual = receipt(x);
  assert.deepEqual(binding(x, actual), { receiptPath: actual.path, logPath: x.metadata[0].logPath, pid: 123, launchAt: now - 10000 });
  assert.equal(actual.value.state, 'launched-first-tool-pending');
});
test('worker receipt path and actual lane/PID/start/log must match explicit profile and registry authority', () => {
  for (const change of [
    (x, r) => { delete x.profile.agents[0].approvedAttemptPaths[0].workerReceiptPath; },
    (x, r) => { r.path = 'workers/bp-author2/receipt.json'; },
    (x, r) => { r.value.lane = 'bp-author2'; },
    (x, r) => { r.value.pid = 456; },
    (x, r) => { r.value.startedUTC = stamp(now - 5000); },
    (x, r) => { r.value.log = '/private/worker.jsonl'; },
    (x, r) => { x.metadata[0].logPath = 'workers/bp-author2/worker.jsonl'; },
  ]) {
    const x = input(), r = receipt(x); change(x, r);
    assert.throws(() => binding(x, r), /INVALID_PROFILE|RECEIPT_BINDING_MISMATCH/);
  }
});
test('worker binding honors an explicit resumed launch and rejects stale receipt generation', () => {
  const x = input(); Object.assign(x.metadata[0], { startedUTC: stamp(now - 60000000), resumedUTC: stamp(now - 10000), resumed_session: sid, sessionId: sid });
  const r = receipt(x); Object.assign(r.value, { resumedUTC: x.metadata[0].resumedUTC, resumed_session: sid });
  assert.equal(binding(x, r).launchAt, now - 10000);
  delete r.value.resumedUTC; delete r.value.resumed_session;
  assert.throws(() => binding(x, r), /RECEIPT_BINDING_MISMATCH/);
});
