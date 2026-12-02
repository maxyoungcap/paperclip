// Opt-in, read-only acceptance for a FUTURE root-owned isolated instance.
// No seed/enrollment/ingestion, process sampling or automatic server startup.
import { readFile, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { externalObservationSchema } from '../packages/shared/src/validators/external-observer.ts';

const fail = code => { throw new Error(code); };
const uuid = v => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);
const model = v => v === null || (typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:+-]{0,119}$/.test(v));
const plain = v => !!v && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype
  && Reflect.ownKeys(v).every(k => typeof k === 'string' && Object.getOwnPropertyDescriptor(v, k)?.enumerable === true
    && Object.hasOwn(Object.getOwnPropertyDescriptor(v, k), 'value'));
const shape = (v, keys) => plain(v) && Reflect.ownKeys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const text = (v, max = 160) => typeof v === 'string' && v.length > 0 && v.length <= max && !/[\x00-\x1f]/.test(v);
const states = ['working', 'coordinating', 'starting', 'returned', 'limited', 'stopped', 'unknown'];
const labels = { working: 'Working', coordinating: 'Coordinating', starting: 'Starting', returned: 'Returned', limited: 'Limited', stopped: 'Stopped', unknown: 'Unknown' };
function target(value) {
  let u; try { u = new URL(value); } catch { fail('UNSAFE_TARGET'); }
  if (!['http:', 'https:'].includes(u.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)
    || !u.port || Number(u.port) < 1024 || [3100, 3110, 54329, 54339, 13110].includes(Number(u.port))
    || u.username || u.password || u.search || u.hash || u.pathname !== '/' || ![u.origin, `${u.origin}/`].includes(value)) fail('UNSAFE_TARGET');
  return u.origin;
}
// Root supplies this separate approval only after realpath/ownership checks of
// the isolated checkout and these observed third-party files. No discovery or
// filesystem trust claim is made by this lexical request guard.
function approvedAssetPaths(env) {
  if (env.PAPERCLIP_OBSERVER_APPROVED_ASSETS === undefined) return Object.freeze([]);
  const input = env.PAPERCLIP_OBSERVER_APPROVED_ASSETS;
  if (typeof input !== 'string' || input.length > 16384) fail('INVALID_ASSET_APPROVAL');
  let approval; try { approval = JSON.parse(input); } catch { fail('INVALID_ASSET_APPROVAL'); }
  const canonical = p => typeof p === 'string' && p.length > 1 && p.length <= 4096
    && p.startsWith('/') && !/[\x00-\x20\x7f%?#\\]/.test(p) && resolve(p) === p;
  if (!shape(approval, ['worktreeRoot', 'paths']) || !canonical(approval.worktreeRoot)
    || !Array.isArray(approval.paths) || approval.paths.length !== 2 || new Set(approval.paths).size !== 2) fail('INVALID_ASSET_APPROVAL');
  const prefix = `${approval.worktreeRoot}/node_modules/.pnpm/`;
  const supported = [
    /^vite@[^/]+\/node_modules\/vite\/dist\/client\/env\.mjs$/,
    /^@mdxeditor\+editor@[^/]+\/node_modules\/@mdxeditor\/editor\/dist\/style\.css$/,
  ];
  if (approval.paths.some(p => !canonical(p) || !p.startsWith(prefix))
    || supported.some(pattern => approval.paths.filter(p => pattern.test(p.slice(prefix.length))).length !== 1)) fail('INVALID_ASSET_APPROVAL');
  return Object.freeze(approval.paths.map(p => `/@fs${p}`));
}
export function acceptanceConfig(env, m) {
  if (env.PAPERCLIP_OBSERVER_ACCEPTANCE !== 'true') fail('OPT_IN_REQUIRED');
  const origin = target(env.PAPERCLIP_OBSERVER_BASE_URL);
  if (!shape(m, ['schemaVersion', 'ownedIsolatedInstance', 'baseUrl', 'companyId', 'sourceId', 'companyPrefix', 'expectedCommit', 'provenance', 'agents', 'deadline', 'invalidation'])
    || m.schemaVersion !== 1 || m.ownedIsolatedInstance !== true || !uuid(m.companyId) || !uuid(m.sourceId)
    || !/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(m.companyPrefix) || !/^[0-9a-f]{40}$/.test(m.expectedCommit)
    || !shape(m.provenance, ['kind', 'snapshotAt', 'evidenceRef']) || !['real_metadata', 'synthetic_fixture'].includes(m.provenance.kind)
    || !/^\d{4}-\d{2}-\d{2}T/.test(m.provenance.snapshotAt) || !Number.isFinite(Date.parse(m.provenance.snapshotAt))
    || !/^[A-Za-z0-9_.-]{1,160}$/.test(m.provenance.evidenceRef) || !Array.isArray(m.agents) || m.agents.length < 1 || m.agents.length > 100) fail('INVALID_MANIFEST');
  if (target(m.baseUrl) !== origin) fail('TARGET_MISMATCH');
  const ids = new Set();
  for (const a of m.agents) {
    if (!shape(a, ['externalAgentId', 'displayName', 'parentId', 'roleKind', 'providerKind', 'observation']) || !uuid(a.externalAgentId)
      || ids.has(a.externalAgentId) || !text(a.displayName) || !(a.parentId === null || uuid(a.parentId))
      || !['manager', 'worker', 'reviewer', 'coordinator'].includes(a.roleKind) || !['claude', 'codex', 'kimi', 'zai', 'synthetic', 'other'].includes(a.providerKind)) fail('INVALID_MANIFEST');
    ids.add(a.externalAgentId);
    const o = a.observation;
    if (o !== null && (!shape(o, ['reportedModel', 'configuredModel', 'configuredBillingRoute', 'reportedState', 'assignments'])
      || !model(o.reportedModel) || !model(o.configuredModel) || !['subscription_lane', 'api_lane', 'unknown'].includes(o.configuredBillingRoute)
      || !states.includes(o.reportedState) || !Array.isArray(o.assignments) || o.assignments.length > 32
      || o.assignments.some(t => !shape(t, ['sourceKey', 'projectKey', 'ticketId']) || t.sourceKey !== 'redmine' || t.projectKey !== 'buildme' || !/^[1-9][0-9]{0,19}$/.test(t.ticketId)))) fail('INVALID_MANIFEST');
  }
  const parents = new Map(m.agents.map(a => [a.externalAgentId, a.parentId]));
  for (const a of m.agents) {
    const seen = new Set(); let id = a.externalAgentId;
    while (id !== null) { if (!parents.has(id) || seen.has(id)) fail('INVALID_MANIFEST'); seen.add(id); id = parents.get(id); }
  }
  if (m.deadline !== null && (!shape(m.deadline, ['externalAgentId', 'clock', 'timeoutMs']) || !ids.has(m.deadline.externalAgentId)
    || !['source', 'collected', 'received', 'task'].includes(m.deadline.clock) || !Number.isInteger(m.deadline.timeoutMs) || m.deadline.timeoutMs < 1 || m.deadline.timeoutMs > 46000)) fail('INVALID_MANIFEST');
  if (m.invalidation !== null && (!shape(m.invalidation, ['externalAgentId', 'minimumSequence', 'timeoutMs', 'expectedVisibleText']) || !ids.has(m.invalidation.externalAgentId)
    || !Number.isSafeInteger(m.invalidation.minimumSequence) || m.invalidation.minimumSequence < 0
    || !Number.isInteger(m.invalidation.timeoutMs) || m.invalidation.timeoutMs < 1 || m.invalidation.timeoutMs > 45000
    || !text(m.invalidation.expectedVisibleText, 200))) fail('INVALID_MANIFEST');
  return { ...m, baseUrl: origin, approvedAssetPaths: approvedAssetPaths(env) };
}

/** Fixed local GET/HEAD allowlist; especially excludes read-looking provider/auth refresh endpoints. */
export function permittedRead(method, value, c) {
  if (!c || !['GET', 'HEAD'].includes(method)) return false;
  let u; try { u = new URL(value); } catch { return false; }
  if (u.origin !== c.baseUrl || u.username || u.password) return false;
  // Reject traversal before WHATWG URL normalization can erase it. Never decode
  // an encoded path into an approved asset or API route.
  const rawPath = typeof value === 'string' ? /^https?:\/\/[^/?#]+([^?#]*)/i.exec(value)?.[1] : null;
  if (rawPath === null || rawPath === undefined || /[\x00-\x20\x7f\\]/.test(rawPath)
    || /(?:^|\/)\.{1,2}(?:\/|$)/.test(rawPath) || /%(?:2e|2f|5c|00|25)/i.test(rawPath)) return false;
  const p = u.pathname;
  if (p.startsWith('/@fs')) return !u.search && !u.hash && c.approvedAssetPaths?.includes(p) === true;
  if (!p.startsWith('/api/')) return p === '/' || p === `/${c.companyPrefix}/agents/all`
    || /^\/(assets|src|node_modules|@vite|brand)\//.test(p)
    || (!u.search && !u.hash && ['/@react-refresh', '/favicon.ico', '/favicon.svg', '/favicon-32x32.png', '/favicon-16x16.png', '/fonts/InterVariable.woff2'].includes(p));
  // Source-qualified shell bootstrap reads. Experimental settings may initialize
  // the isolated instance's singleton; root explicitly permits that fixture GET.
  // Preferences/primary-agent reads do not create agents. No queries/children.
  if (['/api/instance/settings/experimental', '/api/workspace-preferences/me',
    `/api/companies/${c.companyId}/primary-agent/me`].includes(p)) return !u.search && !u.hash;
  // Exact company-scoped saved connection-name metadata only (source-qualified).
  // Uses the already-approved settings bootstrap; no usage/refresh/credential API.
  if (p === `/api/companies/${c.companyId}/ai-connections`) return !u.search && !u.hash && !/[?#]/.test(value);
  if (/quota|oauth|connections|secrets|invoke|wakeup|refresh|launch|cost-events/.test(p)) return false;
  if (['/api/health', '/api/auth/get-session', '/api/cli-auth/me', '/api/companies', '/api/instance/settings', '/api/instance/config'].includes(p)) return true;
  const root = `/api/companies/${c.companyId}`;
  if (p === root) return true;
  const tail = p.startsWith(`${root}/`) ? p.slice(root.length + 1) : null;
  if (['agents', 'org', 'org-live', 'live-runs', 'resource-memberships/me', 'projects', 'goals', 'issues', 'approvals', 'dashboard', 'activity', 'execution-environments', 'environment-capabilities', 'user-directory', 'org-observers'].includes(tail)) return true;
  const s = `org-observers/${c.sourceId}`;
  return tail === s || tail === `${s}/status` || c.agents.some(a => tail === `${s}/agents/${a.externalAgentId}`);
}
function same(a, b) { return a === b; }
function safePublicTree(value, depth = 0) {
  if (depth > 20) return false;
  if (value === null || typeof value !== 'object') return ['string', 'number', 'boolean'].includes(typeof value) || value === null;
  if (Array.isArray(value)) return value.length <= 10000 && value.every(v => safePublicTree(v, depth + 1));
  const privateKeys = new Set(['rawLog', 'rawLogs', 'command', 'commands', 'prompt', 'cookie', 'password', 'secret', 'apiKey', 'accountId', 'filePath', 'approvedRoot', 'observerFence']);
  return plain(value) && Object.entries(value).every(([key, item]) => !privateKeys.has(key) && safePublicTree(item, depth + 1));
}
export function checkProjection(c, p) {
  const bad = () => fail('PROJECTION_MISMATCH');
  if (!safePublicTree(p) || !plain(p) || p.source?.origin !== 'external_observation' || p.source.sourceId !== c.sourceId || p.source.companyId !== c.companyId
    || !Array.isArray(p.agents) || p.agents.length !== c.agents.length || new Set(p.agents.map(a => a.externalAgentId)).size !== c.agents.length) bad();
  if (!shape(p, ['source', 'agents']) || !shape(p.source, ['origin', 'sourceId', 'companyId', 'displayName', 'collectorEpoch', 'lastSequence', 'collectedAt', 'receivedAt', 'freshness', 'coverage', 'retentionDays', 'capacity'])
    || !shape(p.source.coverage, ['complete', 'enrolledCount', 'observedCount'])
    || !shape(p.source.capacity, ['state', 'batchLimit', 'byteLimit', 'acceptedBatches', 'acceptedBytes'])) bad();
  for (const expected of c.agents) {
    const a = p.agents.find(a => a.externalAgentId === expected.externalAgentId);
    if (!shape(a, ['origin', 'sourceId', 'externalAgentId', 'displayName', 'reportsToExternalAgentId', 'roleKind', 'providerKind', 'observation'])
      || a.origin !== 'external_observation' || a.sourceId !== c.sourceId || a.displayName !== expected.displayName
      || a.reportsToExternalAgentId !== expected.parentId || a.roleKind !== expected.roleKind || a.providerKind !== expected.providerKind) bad();
    const o = a.observation, e = expected.observation;
    if (e === null) { if (o !== null) bad(); continue; }
    if (!o || !same(o.reportedModel, e.reportedModel) || !same(o.configuredModel, e.configuredModel) || o.reportedState !== e.reportedState
      || o.configuredBillingRoute?.kind !== e.configuredBillingRoute || o.configuredBillingRoute?.basis !== 'configured_route'
      || o.recordedBilling?.kind !== 'unknown' || o.recordedBilling?.basis !== 'unavailable'
      || o.allowance?.state !== 'unknown' || ['remainingLabel', 'remainingPercent', 'resetsAt', 'observedAt', 'shared'].some(k => o.allowance[k] !== null)
      || o.allowance.reason !== 'no_authorized_passive_observation' || !Array.isArray(o.assignments) || o.assignments.length !== e.assignments.length) bad();
    const fields = [...Object.keys(externalObservationSchema.shape), 'reportedState', 'freshness', 'collectedAt', 'receivedAt'];
    if (!shape(o, fields) || o.assignments.some(t => !shape(t, ['sourceKey', 'projectKey', 'ticketId', 'state', 'url']))) bad();
    const { reportedState, freshness, collectedAt, receivedAt, ...base } = o;
    base.assignments = o.assignments.map(({ url, ...tuple }) => tuple);
    if (!externalObservationSchema.safeParse(base).success || o.externalAgentId !== a.externalAgentId || o.roleKind !== a.roleKind
      || o.providerKind !== a.providerKind || o.reportsToExternalAgentId !== a.reportsToExternalAgentId) bad();
    for (const t of e.assignments) {
      if (!o.assignments.some(x => x.sourceKey === t.sourceKey && x.projectKey === t.projectKey && x.ticketId === t.ticketId && x.url === `https://desk.capbpm.com/issues/${t.ticketId}`)) bad();
    }
  }
  return true;
}
export function effectiveState(p, agent, now) {
  const o = agent.observation, freshAt = at => Number.isFinite(at) && at <= now && now - at <= 45000;
  if (!o || p.source.freshness !== 'fresh' || o.freshness !== 'fresh' || o.evidence.coverage !== 'complete'
    || ![p.source.collectedAt, p.source.receivedAt, o.collectedAt, o.receivedAt, o.evidence.sourceObservedAt].every(freshAt)) return 'unknown';
  if (o.state === 'working' && (!Number.isFinite(o.evidence.lastSuccessfulTaskToolAt) || o.evidence.lastSuccessfulTaskToolAt > now || now - o.evidence.lastSuccessfulTaskToolAt > 120000)) return 'unknown';
  return o.state;
}
export function cardStatePattern(state) {
  if (!states.includes(state)) fail('INVALID_STATE');
  return new RegExp(`\\. ${labels[state]}\\. Eligibility unknown\\.`);
}
export async function withOwnedBrowser(browser, work) {
  try { return await work(browser); } finally { await browser.close(); }
}

/** Only main activates a new browser, after explicit target/manifest guards. Never invoked by import/tests. */
export async function verifyExternalObserver(env = process.env) {
  if (env.PAPERCLIP_OBSERVER_ACCEPTANCE !== 'true') fail('OPT_IN_REQUIRED');
  target(env.PAPERCLIP_OBSERVER_BASE_URL);
  if (!env.PAPERCLIP_OBSERVER_MANIFEST) fail('MANIFEST_REQUIRED');
  const c = acceptanceConfig(env, JSON.parse(await readFile(env.PAPERCLIP_OBSERVER_MANIFEST, 'utf8')));
  const { chromium, expect } = await import('@playwright/test');
  const browser = await chromium.launch({ headless: true, ...(env.PAPERCLIP_BROWSER_EXECUTABLE ? { executablePath: env.PAPERCLIP_BROWSER_EXECUTABLE } : {}) });
  return withOwnedBrowser(browser, async () => {
  const context = await browser.newContext({ viewport: { width: 1528, height: 1000 }, serviceWorkers: 'block' });
  const blocked = { nonRead: 0, outsideAllowlist: 0, socket: 0 }, events = [], pageErrors = [];
  await context.route('**/*', async route => {
    if (!permittedRead(route.request().method(), route.request().url(), c)) {
      blocked[!['GET', 'HEAD'].includes(route.request().method()) ? 'nonRead' : 'outsideAllowlist']++;
      return route.abort('blockedbyclient');
    }
    return route.continue();
  });
  await context.routeWebSocket('**', socket => {
    const url = new URL(socket.url()), expected = new URL(c.baseUrl);
    if (url.host !== expected.host || url.protocol !== (expected.protocol === 'https:' ? 'wss:' : 'ws:') || url.pathname !== `/api/companies/${c.companyId}/events/ws`) {
      blocked.socket++; return socket.close();
    }
    const server = socket.connectToServer();
    server.onMessage(message => {
      try { const x = JSON.parse(String(message)); if (x.companyId === c.companyId && x.type === 'activity.logged' && x.payload?.action === 'company.updated') events.push({ at: Date.now() }); } catch {}
      socket.send(message); // The actual unmodified server event, never a synthetic event.
    });
  });
  const page = await context.newPage(); page.setDefaultTimeout(15000);
  page.on('pageerror', () => pageErrors.push('PAGE_ERROR'));
  let sourceUIReads = 0;
  const sourcePath = `/api/companies/${c.companyId}/org-observers/${c.sourceId}`;
  page.on('request', request => { if (request.method() === 'GET' && new URL(request.url()).pathname === sourcePath) sourceUIReads++; });
  const get = async path => {
    const url = `${c.baseUrl}${path}`; if (!permittedRead('GET', url, c)) fail('READ_NOT_ALLOWED');
    const response = await context.request.get(url, { maxRedirects: 0, timeout: 15000 });
    if (response.status() !== 200) fail('READ_REFUSED');
    return response.json();
  };
  const report = { passed: false, qualification: 'not_run', provenance: c.provenance.kind, evidenceIndependentlyCollected: false,
    sourceAgents: c.agents.length, nativeAgents: 0, readOnly: true, deadline: 'not_prepared', invalidation: 'not_prepared', blocked };
  let artifacts;
  const card = id => page.locator(`[data-org-external-source="${c.sourceId}"][data-org-external-id="${id}"]`);
  try {
    const health = await get('/api/health'); if (health.commit !== c.expectedCommit) fail('WRONG_SOURCE_COMMIT');
    if (!['ok', 'healthy'].includes(health.status)) fail('INSTANCE_NOT_READY');
    const access = await get('/api/cli-auth/me');
    if (!(access.source === 'local_implicit' || (access.isInstanceAdmin === true && access.companyIds?.includes(c.companyId)))) fail('ADMIN_AUTHORITY_REQUIRED');
    const company = await get(`/api/companies/${c.companyId}`);
    if (company.id !== c.companyId || company.issuePrefix !== c.companyPrefix) fail('WRONG_COMPANY');
    const native = await get(`/api/companies/${c.companyId}/agents`); if (!Array.isArray(native) || native.length) fail('ZERO_NATIVE_REQUIRED');
    const index = await get(`/api/companies/${c.companyId}/org-observers`);
    if (index.sources?.length !== 1 || index.sources[0].sourceId !== c.sourceId) fail('EXACT_SOURCE_REQUIRED');
    let p = await get(sourcePath); checkProjection(c, p);
    artifacts = await mkdtemp(join(tmpdir(), 'paperclip-observer-acceptance-'));
    await page.goto(`${c.baseUrl}/${c.companyPrefix}/agents/all`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('[data-org-external-id]')).toHaveCount(c.agents.length);
    await expect(page.locator('[data-org-agent-id]')).toHaveCount(0);
    await expect(page.getByLabel('Agent status summary')).toContainText('0 agents');
    await expect(page.locator('[data-external-reporting-edge]')).toHaveCount(c.agents.filter(a => a.parentId !== null).length);
    for (const a of c.agents) {
      await expect(card(a.externalAgentId)).toContainText(a.displayName);
      const observed = p.agents.find(n => n.externalAgentId === a.externalAgentId);
      await expect(card(a.externalAgentId)).toHaveAttribute('aria-label', cardStatePattern(effectiveState(p, observed, Date.now())));
      await expect(card(a.externalAgentId)).toContainText('Remaining allowance: Unknown');
    }
    const selected = c.agents.find(a => a.observation) ?? c.agents[0];
    await card(selected.externalAgentId).focus(); await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog'); await expect(dialog).toContainText('External observation');
    await expect(dialog.getByRole('button', { name: /Run agent|Pause agent|Accept work|Request changes|Record accepted/ })).toHaveCount(0);
    if (selected.observation) {
      await expect(dialog).toContainText(`Reported model: ${selected.observation.reportedModel ?? 'Not reported'}`);
      await expect(dialog).toContainText('Recorded billing: Unknown');
      for (const t of selected.observation.assignments) await expect(dialog.locator(`a[href="https://desk.capbpm.com/issues/${t.ticketId}"]`)).toHaveCount(1);
    }
    await page.keyboard.press('Escape'); await expect(dialog).toBeHidden(); await expect(card(selected.externalAgentId)).toBeFocused();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(card(selected.externalAgentId)).toBeVisible();
    if (await page.evaluate(() => document.documentElement.scrollWidth > 390)) fail('MOBILE_PAGE_OVERFLOW');
    for (const a of c.agents) if (await card(a.externalAgentId).evaluate(el => el.scrollHeight > el.clientHeight)) fail('CARD_CONTENT_OVERFLOW');
    await page.screenshot({ path: join(artifacts, 'mobile.png') });
    await page.setViewportSize({ width: 1528, height: 1000 });
    await page.screenshot({ path: join(artifacts, 'desktop.png') });
    if (c.deadline) {
      p = await get(sourcePath); const a = p.agents.find(a => a.externalAgentId === c.deadline.externalAgentId), o = a?.observation;
      if (!o || effectiveState(p, a, Date.now()) !== 'working') fail('FRESH_DEADLINE_FIXTURE_REQUIRED');
      const at = { source: o.evidence.sourceObservedAt, collected: o.collectedAt, received: o.receivedAt, task: o.evidence.lastSuccessfulTaskToolAt }[c.deadline.clock];
      const due = at + (c.deadline.clock === 'task' ? 120001 : 45001);
      if (!Number.isFinite(at) || due <= Date.now() || due - Date.now() > c.deadline.timeoutMs) fail('DEADLINE_OUTSIDE_BOUND');
      const camera = await page.getByTestId('org-chart-card-layer').getAttribute('style'), reads = sourceUIReads;
      await expect(card(a.externalAgentId)).toHaveAttribute('aria-label', /\. Unknown\. Eligibility unknown\./, { timeout: c.deadline.timeoutMs });
      await expect(page.getByLabel('External observation summary')).toContainText(`classified working: ${p.agents.filter(agent => effectiveState(p, agent, Date.now()) === 'working').length}`);
      if (await page.getByTestId('org-chart-card-layer').getAttribute('style') !== camera) fail('DEADLINE_CAMERA_CHANGED');
      if (sourceUIReads !== reads) fail('DEADLINE_POLLED_SOURCE');
      await expect(page.getByLabel('Agent status summary')).toContainText('0 agents');
      report.deadline = 'passed';
    }
    if (c.invalidation) {
      p = await get(sourcePath);
      if (p.source.lastSequence === null || c.invalidation.minimumSequence <= p.source.lastSequence) fail('NEW_SEQUENCE_REQUIRED');
      const targetAgent = c.agents.find(a => a.externalAgentId === c.invalidation.externalAgentId);
      await card(targetAgent.externalAgentId).focus(); await page.keyboard.press('Enter'); await expect(dialog).toBeVisible();
      const camera = await page.getByTestId('org-chart-card-layer').getAttribute('style'), eventCount = events.length;
      const response = page.waitForResponse(async response => {
        if (response.request().method() !== 'GET' || new URL(response.url()).pathname !== sourcePath || response.status() !== 200) return false;
        try { return (await response.json()).source.lastSequence >= c.invalidation.minimumSequence; } catch { return false; }
      }, { timeout: c.invalidation.timeoutMs });
      console.log('READY_FOR_ROOT_PREPARED_OBSERVER_BATCH'); // Root, not this verifier, owns any external trigger.
      await response;
      await expect.poll(() => events.length, { timeout: c.invalidation.timeoutMs }).toBeGreaterThan(eventCount);
      await expect(dialog).toContainText(c.invalidation.expectedVisibleText);
      if (await page.getByTestId('org-chart-card-layer').getAttribute('style') !== camera) fail('INVALIDATION_CAMERA_CHANGED');
      await expect(dialog.getByRole('heading', { name: targetAgent.displayName, exact: true })).toBeVisible();
      await page.keyboard.press('Escape'); await expect(card(targetAgent.externalAgentId)).toBeFocused();
      report.invalidation = 'passed';
    }
    if ((await get(`/api/companies/${c.companyId}/agents`)).length !== 0) fail('NATIVE_AGENTS_CHANGED');
    if (pageErrors.length) fail('BROWSER_PAGE_ERROR');
    report.corePassed = true;
    report.passed = report.deadline === 'passed' && report.invalidation === 'passed';
    report.qualification = report.passed ? 'complete_read_only_acceptance' : 'partial_read_only_acceptance';
    report.provenanceNotice = c.provenance.kind === 'synthetic_fixture' ? 'Fixture acceptance only; not a real fleet connection.' : 'Compared with root-supplied reviewed real metadata; verifier did not collect or attest processes/providers.';
    return { ...report, artifacts };
  } finally {
    if (artifacts) await writeFile(join(artifacts, 'receipt.json'), JSON.stringify(report, null, 2), { mode: 0o600 });
  }
  });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  verifyExternalObserver().then(result => { console.log(JSON.stringify(result, null, 2)); if (!result.passed) process.exitCode = 2; }).catch(error => {
    console.error(JSON.stringify({ passed: false, error: /^[A-Z_]+$/.test(error.message) ? error.message : 'OBSERVER_ACCEPTANCE_FAILED' }));
    process.exitCode = 1;
  });
}
