import { test } from 'node:test';
import assert from 'node:assert/strict';
import { acceptanceConfig, permittedRead, checkProjection, effectiveState, withOwnedBrowser, cardStatePattern } from './verify-external-observer.mjs';

const company = '11111111-1111-4111-8111-111111111111';
const source = '22222222-2222-4222-8222-222222222222';
const manager = '33333333-3333-4333-8333-333333333333';
const worker = '44444444-4444-4444-8444-444444444444';
const base = 'http://127.0.0.1:3120';
const env = () => ({ PAPERCLIP_OBSERVER_ACCEPTANCE: 'true', PAPERCLIP_OBSERVER_BASE_URL: base });
function manifest() {
  return { schemaVersion: 1, ownedIsolatedInstance: true, baseUrl: base, companyId: company, sourceId: source, companyPrefix: 'OBS',
    expectedCommit: 'a'.repeat(40), provenance: { kind: 'synthetic_fixture', snapshotAt: '2026-12-01T21:00:00Z', evidenceRef: 'root-reviewed-fixture.json' },
    agents: [
      { externalAgentId: manager, displayName: 'Manager', parentId: null, roleKind: 'manager', providerKind: 'claude', observation: null },
      { externalAgentId: worker, displayName: 'Worker', parentId: manager, roleKind: 'worker', providerKind: 'kimi', observation: {
        reportedModel: 'kimi-k3', configuredModel: null, configuredBillingRoute: 'subscription_lane', reportedState: 'unknown',
        assignments: [{ sourceKey: 'redmine', projectKey: 'buildme', ticketId: '9192' }],
      } },
    ], deadline: null, invalidation: null };
}
function projection() {
  const now = 1800000000000;
  return { source: { origin: 'external_observation', sourceId: source, companyId: company, displayName: 'Isolated source', collectorEpoch: source,
    lastSequence: 1, collectedAt: now, receivedAt: now, freshness: 'fresh', coverage: { complete: true, enrolledCount: 2, observedCount: 1 }, retentionDays: 7,
    capacity: { state: 'available', batchLimit: 4096, byteLimit: 268435456, acceptedBatches: 1, acceptedBytes: 1000 } }, agents: manifest().agents.map(a => ({
    origin: 'external_observation', sourceId: source, externalAgentId: a.externalAgentId, displayName: a.displayName,
    reportsToExternalAgentId: a.parentId, roleKind: a.roleKind, providerKind: a.providerKind,
    observation: a.observation && { ...a.observation,
      externalAgentId: a.externalAgentId, attemptId: source, externalSessionId: source, reportsToExternalAgentId: a.parentId,
      roleKind: a.roleKind, providerKind: a.providerKind, state: 'unknown', reasonCode: 'no_task_evidence', freshness: 'fresh', collectedAt: now, receivedAt: now,
      evidence: { receiptRef: source, parserVersion: 1, processIdentityMatched: false, attemptStartedAt: now - 10000, sessionBound: true,
        lastSuccessfulTaskToolAt: null, lastSuccessfulTaskToolKind: null, terminal: null, sourceObservedAt: now, freshness: 'fresh', coverage: 'complete' },
      configuredBillingRoute: { kind: 'subscription_lane', basis: 'configured_route' },
      recordedBilling: { kind: 'unknown', basis: 'unavailable' },
      allowance: { state: 'unknown', remainingLabel: null, remainingPercent: null, resetsAt: null, observedAt: null, shared: null, reason: 'no_authorized_passive_observation' },
      assignments: a.observation.assignments.map(t => ({ ...t, state: 'assigned', url: `https://desk.capbpm.com/issues/${t.ticketId}` })),
    },
  })) };
}
test('requires opt-in and exact manifest target before any acceptance work', () => {
  for (const e of [{}, { ...env(), PAPERCLIP_OBSERVER_ACCEPTANCE: 'false' }, { ...env(), PAPERCLIP_OBSERVER_BASE_URL: 'http://127.0.0.1:3121' }]) {
    assert.throws(() => acceptanceConfig(e, manifest()), /OPT_IN_REQUIRED|TARGET_MISMATCH/);
  }
  const c = acceptanceConfig(env(), manifest()); assert.equal(c.companyId, company); assert.equal(c.sourceId, source);
});
test('rejects live preview ports, remote/userinfo/query URLs and non-isolated manifests', () => {
  for (const url of ['http://127.0.0.1:3100', 'http://127.0.0.1:3110', 'https://example.com:3120', 'http://user:password@127.0.0.1:3120', `${base}/?demo=true`]) {
    const m = manifest(); m.baseUrl = url; assert.throws(() => acceptanceConfig({ ...env(), PAPERCLIP_OBSERVER_BASE_URL: url }, m), /UNSAFE_TARGET/);
  }
  const m = manifest(); m.ownedIsolatedInstance = false; assert.throws(() => acceptanceConfig(env(), m), /INVALID_MANIFEST/);
});
test('rejects secret/unknown fields, fake identity/provenance and non-closed hierarchy', () => {
  for (const change of [m => { m.token = 'DO_NOT_COPY'; }, m => { m.companyId = 'demo'; },
    m => { m.provenance.kind = 'live_fleet_verified'; }, m => { m.agents[1].parentId = company; },
    m => { m.agents[0].parentId = worker; }, m => { m.agents[1].externalAgentId = manager; }]) {
    const m = manifest(); change(m); assert.throws(() => acceptanceConfig(env(), m), /INVALID_MANIFEST/);
  }
});
test('permits only fixed local GET/HEAD reads, never ingestion, provider quota or foreign companies', () => {
  const c = acceptanceConfig(env(), manifest());
  assert.equal(permittedRead('GET', `${base}/api/companies/${company}/org-observers/${source}`, c), true);
  for (const [method, url] of [['POST', `${base}/api/companies/${company}/org-observers/${source}/batches`],
    ['GET', `${base}/api/companies/${company}/costs/quota-windows`], ['GET', `${base}/api/companies/${source}/org-observers`],
    ['GET', `https://desk.capbpm.com/issues/9192`], ['GET', `${base}/api/companies/${company}/org-observers/${manager}`]]) {
    assert.equal(permittedRead(method, url, c), false);
  }
});
test('compares exact source/agent identity and model/routing/task facts without native records or invented allowance', () => {
  const c = acceptanceConfig(env(), manifest()); assert.equal(checkProjection(c, projection()), true);
  for (const change of [p => { p.source.sourceId = company; }, p => { p.agents[1].reportedModel = 'other'; p.agents[1].observation.reportedModel = 'other'; },
    p => { p.agents[1].observation.allowance.remainingPercent = 0; }, p => { p.agents[1].observation.recordedBilling.kind = 'metered_api'; },
    p => { p.agents[1].observation.assignments[0].url = 'javascript:bad'; }, p => { p.agents.push(p.agents[0]); }]) {
    const p = projection(); change(p); assert.throws(() => checkProjection(c, p), /PROJECTION_MISMATCH/);
  }
});
test('refuses an otherwise matching API projection that includes private raw fields', () => {
  const c = acceptanceConfig(env(), manifest());
  for (const key of ['rawLog', 'env', 'observerFence']) {
    const p = projection(); p.agents[1].observation[key] = 'DO_NOT_COPY';
    assert.throws(() => checkProjection(c, p), /PROJECTION_MISMATCH/);
  }
});
test('an owned browser is closed even when setup fails before page acceptance starts', async () => {
  let closed = false;
  const browser = { close: async () => { closed = true; } };
  await assert.rejects(() => withOwnedBrowser(browser, async () => { throw new Error('SETUP_FAILED'); }), /SETUP_FAILED/);
  assert.equal(closed, true);
});
test('source clock expires independently of fresh collection/receive clocks in acceptance oracle', () => {
  const now = 1800000000000, p = projection(), a = p.agents[1];
  Object.assign(p.source, { freshness: 'fresh', collectedAt: now, receivedAt: now });
  Object.assign(a.observation, { state: 'working', freshness: 'fresh', collectedAt: now, receivedAt: now,
    evidence: { coverage: 'complete', sourceObservedAt: now - 40000, lastSuccessfulTaskToolAt: now - 40001 } });
  assert.equal(effectiveState(p, a, now), 'working');
  assert.equal(effectiveState(p, a, now + 5001), 'unknown');
});
test('OV1 state pattern matches the actual card aria-label and rejects a different state', () => {
  const unknown = 'Andy the Architect: External observation. Unknown. Eligibility unknown. Open recorded details';
  const working = 'Andy the Architect: External observation. Working. Eligibility unknown. Open recorded details';
  assert.equal(cardStatePattern('unknown').test(unknown), true);
  assert.equal(cardStatePattern('unknown').test(working), false);
  assert.equal(cardStatePattern('working').test(working), true);
  assert.equal(cardStatePattern('working').test(unknown), false);
});

const approvedRoot = '/Users/molotchko/.codex/worktrees/paperclip-observer-acceptance';
const approvedFiles = [
  `${approvedRoot}/node_modules/.pnpm/vite@8.2.2_@types+node@24.13.3_esbuild@0.28.2_jiti@2.7.0_tsx@4.23.15_yaml@2.9.1/node_modules/vite/dist/client/env.mjs`,
  `${approvedRoot}/node_modules/.pnpm/@mdxeditor+editor@4.2.3_@codemirror+language@6.12.4_@lezer+highlight@1.2.3_@types+react-dom@1_lj23lqi6qwipqlhe6v6wndetk4/node_modules/@mdxeditor/editor/dist/style.css`,
];
const assetEnv = () => ({ ...env(), PAPERCLIP_OBSERVER_APPROVED_ASSETS: JSON.stringify({ worktreeRoot: approvedRoot, paths: approvedFiles }) });
const assetURL = path => `${base}/@fs${path}`;
test('actual Vite boot assets and observed favicon endpoints are admitted only as pinned local reads', () => {
  const c = acceptanceConfig(assetEnv(), manifest());
  for (const path of ['/@react-refresh', '/favicon.svg', '/favicon-32x32.png', '/favicon-16x16.png', ...approvedFiles.map(p => `/@fs${p}`)]) {
    assert.equal(permittedRead('GET', `${base}${path}`, c), true, path);
    assert.equal(permittedRead('HEAD', `${base}${path}`, c), true, path);
    assert.equal(permittedRead('POST', `${base}${path}`, c), false, path);
  }
  assert.equal(permittedRead('GET', assetURL(approvedFiles[0]), acceptanceConfig(env(), manifest())), false, 'no implicit asset enrollment');
});
test('asset approval refuses arbitrary roots, package files, encodings and traversal without changing manifest shape', () => {
  const valid = { worktreeRoot: approvedRoot, paths: approvedFiles };
  for (const approval of [
    { ...valid, worktreeRoot: '/' }, { ...valid, worktreeRoot: `${approvedRoot}/..` },
    { ...valid, paths: [approvedFiles[0], approvedFiles[0]] },
    { ...valid, paths: [approvedFiles[0].replace(approvedRoot, `${approvedRoot}-other`), approvedFiles[1]] },
    { ...valid, paths: [`${approvedRoot}/.env`, approvedFiles[1]] },
    { ...valid, paths: [approvedFiles[0].replace('/dist/client/env.mjs', '/dist/client/private.mjs'), approvedFiles[1]] },
    { ...valid, paths: [approvedFiles[0].replace('/node_modules/.pnpm/', '/node_modules/.pnpm/../.pnpm/'), approvedFiles[1]] },
    { ...valid, paths: [approvedFiles[0].replace('env.mjs', '%65nv.mjs'), approvedFiles[1]] },
    { ...valid, extra: true },
  ]) assert.throws(() => acceptanceConfig({ ...env(), PAPERCLIP_OBSERVER_APPROVED_ASSETS: JSON.stringify(approval) }, manifest()), /INVALID_ASSET_APPROVAL/);
  const m = manifest(); m.approvedAssetPaths = approvedFiles;
  assert.throws(() => acceptanceConfig(assetEnv(), m), /INVALID_MANIFEST/);
});
test('request guard denies encoded/dot traversal, lookalikes, arbitrary @fs and foreign-origin assets', () => {
  const c = acceptanceConfig(assetEnv(), manifest());
  for (const url of [
    assetURL(`${approvedFiles[0]}.map`), assetURL(approvedFiles[0].replace(approvedRoot, `${approvedRoot}-other`)),
    assetURL(`${approvedRoot}/.env`), assetURL(approvedFiles[0].replace('env.mjs', '%65nv.mjs')),
    assetURL(approvedFiles[0]).replace('/dist/client/', '/dist/client/../client/'),
    assetURL(approvedFiles[0]).replace('/dist/client/', '/dist/client/%2e%2e/client/'),
    assetURL(approvedFiles[0]).replace('/dist/client/', '/dist/client/%252e%252e/client/'),
    assetURL(approvedFiles[0]).replace('/node_modules/', '%2fnode_modules/'),
    `${assetURL(approvedFiles[0])}?path=/api/secrets`, `${assetURL(approvedFiles[0])}#extra`,
    assetURL(approvedFiles[0]).replace(base, 'http://127.0.0.1:3121'),
    assetURL(approvedFiles[0]).replace(base, 'https://example.com:3120'),
    `${base}/@react-refresh/extra`, `${base}/@react-refresh?path=/api/secrets`, `${base}/favicon.svg?path=/api/secrets`, `${base}/favicon.svg/extra`, `${base}/@fs-extra${approvedFiles[0]}`,
    `${base}/src/../api/secrets`,
  ]) assert.equal(permittedRead('GET', url, c), false, url);
});

const qualifiedBootstrapPaths = ['/api/instance/settings/experimental', '/api/workspace-preferences/me', `/api/companies/${company}/primary-agent/me`, '/fonts/InterVariable.woff2'];
for (const path of qualifiedBootstrapPaths) test(`qualified shell bootstrap exact read ${path}`, () => {
  const c = acceptanceConfig(env(), manifest());
  assert.equal(permittedRead('GET', `${base}${path}`, c), true);
  assert.equal(permittedRead('HEAD', `${base}${path}`, c), true);
  for (const method of ['POST', 'PATCH', 'PUT', 'DELETE']) assert.equal(permittedRead(method, `${base}${path}`, c), false);
});
test('new bootstrap reads deny fields, queries, traversal, siblings, foreign companies and origins', () => {
  const c = acceptanceConfig(env(), manifest());
  for (const path of qualifiedBootstrapPaths) {
    for (const suffix of ['?companyId='+source, '?path=/api/secrets', '#extra', '/child', '-lookalike']) {
      assert.equal(permittedRead('GET', `${base}${path}${suffix}`, c), false, path+suffix);
    }
    for (const origin of ['http://127.0.0.1:3121', 'https://example.com:3120', 'http://user:pass@127.0.0.1:3120']) {
      assert.equal(permittedRead('GET', `${origin}${path}`, c), false, origin+path);
    }
  }
  for (const path of [`/api/companies/${source}/primary-agent/me`, `/api/companies/${company}/primary-agent/other`,
    '/api/workspace-preferences/other', '/api/instance/settings/experimental/../secrets', '/api/instance/settings/%65xperimental',
    '/fonts/Other.woff2', '/fonts/%49nterVariable.woff2', `/api/companies/${company}/providers/quota`]) {
    assert.equal(permittedRead('GET', `${base}${path}`, c), false, path);
  }
});

test('qualified same-company connection-name metadata admits only exact GET and HEAD', () => {
  const c = acceptanceConfig(env(), manifest());
  const url = base + '/api/companies/' + company + '/ai-connections';
  assert.equal(permittedRead('GET', url, c), true);
  assert.equal(permittedRead('HEAD', url, c), true);
});
test('connection-name exception refuses mutations, queries, fragments, children, lookalikes and other authorities', () => {
  const c = acceptanceConfig(env(), manifest());
  const url = base + '/api/companies/' + company + '/ai-connections';
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) assert.equal(permittedRead(method, url, c), false, method);
  for (const other of [
    url + '?agentId=' + manager, url + '?', url + '#', url + '#extra',
    url + '/', url + '/usage', url + '/' + manager + '/usage', url + '/refresh',
    url + '-other', url.replace('ai-connections', 'ai-connection-pools'),
    url.replace(company, source), url.replace(base, 'http://127.0.0.1:3121'),
    url.replace(base, 'https://example.com:3120'), url.replace('http://', 'http://user:password@'),
    url.replace('/ai-connections', '/x/../ai-connections'),
    url.replace('/ai-connections', '/%2e/ai-connections'),
    url.replace('/ai-connections', '/%252e/ai-connections'),
    url.replace('/ai-connections', '/ai-%63onnections'),
  ]) for (const method of ['GET', 'HEAD']) assert.equal(permittedRead(method, other, c), false, other);
});
