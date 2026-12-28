// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import type { ExternalObserverSourceProjection, ExternalObserverObservationProjection, Agent } from '@paperclipai/shared';
import { OrgChart } from '../OrgChart';
import { externalObserversApi } from '../../api/external-observers';
import { accessApi } from '../../api/access';
import { orgChartApi } from '../../api/org-chart';
import { ConnectivityProvider, createConnectivityStore, type ConnectivityStore } from '../../lib/connectivity';

vi.mock('../../api/external-observers', () => ({ externalObserversApi: { sources: vi.fn(), source: vi.fn(), agent: vi.fn() } }));
vi.mock('../../api/access', () => ({ accessApi: { getCurrentBoardAccess: vi.fn() } }));
vi.mock('../../api/org-chart', () => ({ orgChartApi: { chart: vi.fn() } }));
vi.mock('../../api/companies-query', () => ({ useAccountIdentity: () => ({ userId: 'admin', settled: true, current: true }) }));
vi.mock('../../context/CompanyContext', () => ({ useCompany: () => ({ selectedCompanyId: 'company-1' }) }));
vi.mock('../../context/BreadcrumbContext', () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: () => {} }) }));
vi.mock('../../context/LiveUpdatesProvider', () => ({ useCompanyLiveEvent: () => {} }));
vi.mock('../../hooks/useCloudInstance', () => ({ useCloudInstance: () => false }));
vi.mock('../../hooks/useHiddenSettings', () => ({ useHiddenSettings: () => ({ hidden: new Set() }) }));
vi.mock('../../hooks/useResourceMemberships', () => ({ useResourceMemberships: () => ({ data: undefined }), useResourceMembershipMutation: () => ({ isPending: false, isError: false, mutate: () => {} }) }));
vi.mock('../../components/AgentAvatar', () => ({ AgentAvatar: () => null }));
vi.mock('../../components/StarToggle', () => ({ StarToggle: () => null }));
vi.mock('../../lib/router', () => ({ useLocation: () => ({ search: '' }), Link: ({ to, children, ...props }: any) => <a href={to} {...props}>{children}</a> }));

const managerId = 'manager-1', workerId = 'agent-a';
function projection(now = Date.now()): ExternalObserverSourceProjection {
  const observation: ExternalObserverObservationProjection = {
    externalAgentId: workerId, attemptId: 'attempt-1', externalSessionId: 'session-1', reportsToExternalAgentId: managerId,
    roleKind: 'worker', providerKind: 'kimi', configuredModel: 'configured-model', reportedModel: 'kimi-k3',
    state: 'working', reportedState: 'working', reasonCode: 'task_tool_verified', freshness: 'fresh', collectedAt: now, receivedAt: now,
    configuredBillingRoute: { kind: 'subscription_lane', basis: 'configured_route' }, recordedBilling: { kind: 'unknown', basis: 'unavailable' },
    allowance: { state: 'unknown', remainingLabel: null, remainingPercent: null, resetsAt: null, observedAt: null, shared: null, reason: 'no_authorized_passive_observation' },
    assignments: [{ sourceKey: 'redmine', projectKey: 'buildme', ticketId: '9192', state: 'assigned', url: 'https://desk.capbpm.com/issues/9192' }],
    evidence: { receiptRef: 'receipt-1', parserVersion: 1, processIdentityMatched: true, attemptStartedAt: now - 2000,
      sessionBound: true, lastSuccessfulTaskToolAt: now - 1000, lastSuccessfulTaskToolKind: 'source_read', terminal: null,
      sourceObservedAt: now, freshness: 'fresh', coverage: 'complete' },
  };
  return { source: { origin: 'external_observation', sourceId: 'source-1', companyId: 'company-1', displayName: 'Real local fleet', collectorEpoch: 'epoch-1', lastSequence: 1,
    collectedAt: now, receivedAt: now, freshness: 'fresh', coverage: { complete: true, enrolledCount: 2, observedCount: 2 }, retentionDays: 7,
    capacity: { state: 'available', batchLimit: 4096, byteLimit: 268435456, acceptedBatches: 1, acceptedBytes: 1000 } },
    agents: [
      { origin: 'external_observation', externalAgentId: managerId, sourceId: 'source-1', displayName: 'Mary the Manager', roleKind: 'manager', providerKind: 'claude', reportsToExternalAgentId: null, observation: null },
      { origin: 'external_observation', externalAgentId: workerId, sourceId: 'source-1', displayName: 'Andy the Architect', roleKind: 'worker', providerKind: 'kimi', reportsToExternalAgentId: managerId, observation },
    ] };
}

describe('external observations in the existing org chart', () => {
  let client: QueryClient, store: ConnectivityStore, container: HTMLDivElement, root: Root;
  beforeEach(() => {
    vi.resetAllMocks();
    client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    store = createConnectivityStore({ browserOnline: true, probe: async () => ({ reachable: true }) });
    container = document.createElement('div'); document.body.append(container); root = createRoot(container);
    const data = projection();
    vi.mocked(accessApi.getCurrentBoardAccess).mockResolvedValue({ user: null, userId: 'admin', source: 'session', keyId: null, isInstanceAdmin: true, companyIds: ['company-1'] });
    vi.mocked(externalObserversApi.sources).mockResolvedValue({ sources: [data.source] });
    vi.mocked(externalObserversApi.source).mockResolvedValue(data);
    vi.mocked(externalObserversApi.agent).mockResolvedValue({ source: data.source, agent: data.agents[1] });
    vi.mocked(orgChartApi.chart).mockResolvedValue({ evaluatedAt: Date.now(), agents: [], coverage: [] });
    document.documentElement.style.cssText = '--org-leader-width:300;--org-manager-width:280;--org-member-width:248;--org-live-card-height:256;--org-gap:24;--org-level-gap:60;--org-padding:24;--org-sparse-padding:24;--org-fit-zoom-max:1;--org-sparse-fit-zoom-max:1;--org-live-summary-height:100;';
  });
  afterEach(() => { act(() => root.unmount()); container.remove(); client.clear(); store.dispose(); vi.useRealTimers(); });
  async function render(native = false) {
    const agents = native ? [{ id: workerId, name: 'Native Agent', role: 'engineer', adapterType: 'process', adapterConfig: {} } as Agent] : [];
    const tree = native ? [{ id: workerId, name: 'Native Agent', role: 'engineer', status: 'idle', reports: [] }] : [];
    await act(async () => { root.render(<QueryClientProvider client={client}><ConnectivityProvider store={store}><OrgChart embedded orgTree={tree} agents={agents} /></ConnectivityProvider></QueryClientProvider>); });
    // Flush the real dependent React Query renders; no clock sleep or network.
    for (let i = 0; i < 6; i++) await act(async () => {
      if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
      else await new Promise(resolve => setTimeout(resolve, 0));
    });
  }
  it('renders a real tagged manager/worker hierarchy with zero native agents and separate source counts', async () => {
    await render();
    expect(container.textContent).toContain('Mary the Manager'); expect(container.textContent).toContain('Andy the Architect');
    expect(container.querySelectorAll('[data-org-external-id]').length).toBe(2);
    expect(container.querySelector('[aria-label="External observation summary"]')?.textContent).toContain('2');
    expect(container.querySelector('[aria-label="Agent status summary"]')?.textContent).toContain('0 agents');
    expect(container.querySelectorAll('[data-external-reporting-edge]').length).toBe(1);
    expect(container.textContent).toContain('Remaining allowance: Unknown');
  });
  it.each(['session', 'board_key', 'local_implicit_extra', 'unknown'])('does not request or expose observer sources for non-admin $0 responses', async source => {
    vi.mocked(accessApi.getCurrentBoardAccess).mockResolvedValue({ user: null, userId: 'admin', source, keyId: null, isInstanceAdmin: false, companyIds: ['company-1'] });
    await render();
    expect(externalObserversApi.sources).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('Real local fleet'); expect(container.querySelector('[data-org-external-id]')).toBeNull();
  });
  it('uses the exact current server local_implicit authority despite a false DB admin flag and empty memberships', async () => {
    vi.mocked(accessApi.getCurrentBoardAccess).mockResolvedValue({ user: null, userId: 'admin', source: 'local_implicit', keyId: null, isInstanceAdmin: false, companyIds: [] });
    await render();
    expect(externalObserversApi.sources).toHaveBeenCalledWith('company-1');
    expect(container.textContent).toContain('Andy the Architect');
    expect(container.querySelector('[data-org-external-id="agent-a"]')).not.toBeNull();
  });
  it('a 403 with cached source data withholds all external names/counts instead of a fixture fallback', async () => {
    await render(); expect(container.textContent).toContain('Andy the Architect');
    vi.mocked(externalObserversApi.source).mockRejectedValue(Object.assign(new Error('Denied'), { status: 403 }));
    await act(async () => { await client.invalidateQueries({ predicate: q => q.queryKey.includes('external-observers') }); });
    for (let i = 0; i < 3; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(container.textContent).not.toContain('Andy the Architect'); expect(container.textContent).not.toContain('Real local fleet');
    expect(container.textContent).not.toContain('Mary the Manager');
    expect(client.getQueryCache().findAll({ predicate: q => q.queryKey.includes('external-observers') }).every(q => q.state.data === undefined)).toBe(true);
  });
  it('keeps cached hierarchy and camera offline but withdraws current-work claims', async () => {
    await render();
    const card = container.querySelector('[data-org-external-id="agent-a"]')!;
    expect(card).not.toBeNull();
    const camera = container.querySelector('[data-testid="org-chart-card-layer"]')!.getAttribute('style');
    expect(card.textContent).toContain('Working');
    await act(async () => store.setBrowserOnline(false));
    expect(container.querySelector('[data-org-external-id="agent-a"]')).toBe(card);
    expect(card.textContent).toContain('Unknown'); expect(card.textContent).not.toContain('Available now');
    expect(container.querySelector('[data-testid="org-chart-card-layer"]')!.getAttribute('style')).toBe(camera);
  });
  it('clears observer data when the board-access read itself is revoked', async () => {
    await render(); expect(container.textContent).toContain('Andy the Architect');
    vi.mocked(accessApi.getCurrentBoardAccess).mockRejectedValue(Object.assign(new Error('Denied'), { status: 403 }));
    await act(async () => { await client.invalidateQueries({ predicate: q => q.queryKey.includes('current-board-access') }); });
    for (let i = 0; i < 3; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(container.textContent).not.toContain('Andy the Architect');
    expect(client.getQueryCache().findAll({ predicate: q => q.queryKey.includes('external-observers') }).every(q => q.state.data === undefined)).toBe(true);
  });
  it.each([true, false])('U2 explicitly rechecks board denial before observer recovery (restored=%s)', async restored => {
    await render();
    vi.mocked(accessApi.getCurrentBoardAccess).mockRejectedValue(Object.assign(new Error('Denied'), { status: 403 }));
    await act(async () => { await client.invalidateQueries({ predicate: q => q.queryKey.includes('current-board-access') }); });
    for (let i = 0; i < 3; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(container.textContent).not.toContain('Andy the Architect');
    const button = Array.from(container.querySelectorAll('button')).find(b => b.textContent === 'Recheck access');
    expect(button).toBeDefined();
    const sourceCalls = vi.mocked(externalObserversApi.sources).mock.calls.length;
    let resolveAccess!: (value: Awaited<ReturnType<typeof accessApi.getCurrentBoardAccess>>) => void;
    vi.mocked(accessApi.getCurrentBoardAccess).mockImplementation(() => new Promise(resolve => { resolveAccess = resolve; }));
    const data = projection(); data.agents[1].displayName = 'Freshly authorized worker';
    vi.mocked(externalObserversApi.source).mockResolvedValue(data);
    await act(async () => { button!.click(); });
    expect(vi.mocked(externalObserversApi.sources).mock.calls.length).toBe(sourceCalls);
    expect(container.querySelector('[data-org-external-id]')).toBeNull();
    await act(async () => { resolveAccess({ user: null, userId: 'admin', source: restored ? 'session' : 'local_implicit_extra', keyId: null,
      isInstanceAdmin: restored, companyIds: ['company-1'] }); });
    for (let i = 0; i < 6; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    if (restored) {
      expect(vi.mocked(externalObserversApi.sources).mock.calls.length).toBeGreaterThan(sourceCalls);
      expect(container.textContent).toContain('Freshly authorized worker'); expect(container.textContent).not.toContain('Andy the Architect');
    } else {
      expect(vi.mocked(externalObserversApi.sources).mock.calls.length).toBe(sourceCalls);
      expect(container.querySelector('[data-org-external-id]')).toBeNull(); expect(container.textContent).not.toContain('Freshly authorized worker');
    }
  });
  it('does not mix stale external working state into native metrics or native detail identity', async () => {
    const data = projection(Date.now() - 60000); vi.mocked(externalObserversApi.source).mockResolvedValue(data);
    await render(true);
    expect(container.querySelector('[data-org-agent-id="agent-a"]')?.textContent).toContain('Native Agent');
    expect(container.querySelector('[data-org-external-id="agent-a"]')?.textContent).toContain('Unknown');
    expect(container.querySelector('[aria-label="Agent status summary"]')?.textContent).not.toContain('2 agents');
  });
  it('opens read-only external details by keyboard with provenance and server task URL, never native actions', async () => {
    await render(); const card = container.querySelector('[data-org-external-id="agent-a"]') as HTMLElement;
    expect(card).not.toBeNull();
    card.focus(); await act(async () => card.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('External observation');
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Reported model: kimi-k3');
    expect(document.querySelector('[role="dialog"] a[href="https://desk.capbpm.com/issues/9192"]')).not.toBeNull();
    const text = document.querySelector('[role="dialog"]')?.textContent;
    expect(text).not.toMatch(/Accept work|Request changes|Run agent|Pause agent/);
    await act(async () => document.querySelector('[role="dialog"]')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    for (let i = 0; i < 3; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(card);
  });
  it.each([
    { name: 'different account', userId: 'someone-else', isInstanceAdmin: true, companyIds: ['company-1'] },
    { name: 'foreign company', userId: 'admin', isInstanceAdmin: true, companyIds: ['company-2'] },
  ])('does not fetch sources for $name even with an administrator-shaped response', async access => {
    vi.mocked(accessApi.getCurrentBoardAccess).mockResolvedValue({ user: null, source: 'session', keyId: null, ...access });
    await render(); expect(externalObserversApi.sources).not.toHaveBeenCalled();
    expect(container.querySelector('[data-org-external-id]')).toBeNull();
  });
  it('expires fresh source evidence on a local deadline without polling or replacing cards/camera', async () => {
    const now = Date.now(); vi.useFakeTimers(); vi.setSystemTime(now);
    const data = projection(now - 44000); vi.mocked(externalObserversApi.source).mockResolvedValue(data);
    await render(); const card = container.querySelector('[data-org-external-id="agent-a"]')!;
    expect(card.textContent).toContain('Working');
    const camera = container.querySelector('[data-testid="org-chart-card-layer"]')!.getAttribute('style');
    const calls = vi.mocked(externalObserversApi.source).mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(1001); });
    expect(card.textContent).toContain('Unknown');
    expect(container.querySelector('[data-org-external-id="agent-a"]')).toBe(card);
    expect(container.querySelector('[data-testid="org-chart-card-layer"]')!.getAttribute('style')).toBe(camera);
    expect(vi.mocked(externalObserversApi.source).mock.calls.length).toBe(calls);
  });
  it('withdraws an expiring task proof before the longer collector freshness window expires', async () => {
    const now = Date.now(); vi.useFakeTimers(); vi.setSystemTime(now);
    const data = projection(now); data.agents[1].observation!.evidence.lastSuccessfulTaskToolAt = now - 119000;
    vi.mocked(externalObserversApi.source).mockResolvedValue(data);
    await render(); const card = container.querySelector('[data-org-external-id="agent-a"]')!;
    expect(card.textContent).toContain('Working');
    await act(async () => { await vi.advanceTimersByTimeAsync(1001); });
    expect(card.textContent).toContain('Unknown'); expect(card.textContent).toContain('Task evidence is old');
  });
  it('U1 expires sourceObservedAt independently before fresh collector receipts, without polling or changing camera/native counts', async () => {
    const now = Date.now(); vi.useFakeTimers(); vi.setSystemTime(now);
    const data = projection(now), evidence = data.agents[1].observation!.evidence;
    evidence.attemptStartedAt = now - 50000;
    evidence.lastSuccessfulTaskToolAt = now - 40001;
    evidence.sourceObservedAt = now - 40000;
    vi.mocked(externalObserversApi.source).mockResolvedValue(data);
    await render(); const card = container.querySelector('[data-org-external-id="agent-a"]')!;
    expect(card.textContent).toContain('Working');
    const summary = () => container.querySelector('[aria-label="External observation summary"]')!.textContent;
    expect(summary()).toContain('classified working: 1');
    const camera = container.querySelector('[data-testid="org-chart-card-layer"]')!.getAttribute('style');
    const native = container.querySelector('[aria-label="Agent status summary"]')!.textContent;
    const calls = vi.mocked(externalObserversApi.source).mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(5001); });
    expect(card.textContent).toContain('Unknown'); expect(card.textContent).not.toContain('Working');
    expect(summary()).toContain('classified working: 0');
    expect(container.querySelector('[data-org-external-id="agent-a"]')).toBe(card);
    expect(container.querySelector('[data-testid="org-chart-card-layer"]')!.getAttribute('style')).toBe(camera);
    expect(container.querySelector('[aria-label="Agent status summary"]')!.textContent).toBe(native);
    expect(vi.mocked(externalObserversApi.source).mock.calls.length).toBe(calls);
  });
});
