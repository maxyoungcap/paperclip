// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import type { ExternalObserverSourceProjection, AgentCapacityEvidence, CapacityEvidenceResponse } from '@paperclipai/shared';
import { OrgChart } from '../OrgChart';
import { externalObserversApi } from '../../api/external-observers';
import { accessApi } from '../../api/access';
import { orgChartApi } from '../../api/org-chart';
import { ConnectivityProvider, createConnectivityStore, type ConnectivityStore } from '../../lib/connectivity';

vi.mock('../../api/external-observers', () => ({ externalObserversApi: { sources: vi.fn(), source: vi.fn(), agent: vi.fn(), capacityEvidence: vi.fn() } }));
vi.mock('../../api/access', () => ({ accessApi: { getCurrentBoardAccess: vi.fn() } }));
vi.mock('../../api/org-chart', () => ({ orgChartApi: { chart: vi.fn() } }));
vi.mock('../../api/companies-query', () => ({ useAccountIdentity: () => ({ userId: 'admin', settled: true, current: true }) }));
const companyRef = { current: 'company-1' };
vi.mock('../../context/CompanyContext', () => ({ useCompany: () => ({ selectedCompanyId: companyRef.current }) }));
vi.mock('../../context/BreadcrumbContext', () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: () => {} }) }));
vi.mock('../../context/LiveUpdatesProvider', () => ({ useCompanyLiveEvent: () => {} }));
vi.mock('../../hooks/useCloudInstance', () => ({ useCloudInstance: () => false }));
vi.mock('../../hooks/useHiddenSettings', () => ({ useHiddenSettings: () => ({ hidden: new Set() }) }));
vi.mock('../../hooks/useResourceMemberships', () => ({ useResourceMemberships: () => ({ data: undefined }), useResourceMembershipMutation: () => ({ isPending: false, isError: false, mutate: () => {} }) }));
vi.mock('../../components/AgentAvatar', () => ({ AgentAvatar: () => null }));
vi.mock('../../components/StarToggle', () => ({ StarToggle: () => null }));
vi.mock('../../lib/router', () => ({ useLocation: () => ({ search: '' }), Link: ({ to, children, ...props }: any) => <a href={to} {...props}>{children}</a> }));

const SOURCE_1 = '11111111-1111-4111-8111-111111111111';
const SOURCE_2 = '22222222-2222-4222-8222-222222222222';
const EPOCH = '33333333-3333-4333-8333-333333333333';

function projection(now: number, sourceId: string, matchedLabel: string): ExternalObserverSourceProjection {
  const workerId = `${matchedLabel}-worker`;
  return { source: { origin: 'external_observation', sourceId, companyId: 'company-1', displayName: `Fleet ${matchedLabel}`, collectorEpoch: EPOCH, lastSequence: 1,
    collectedAt: now, receivedAt: now, freshness: 'fresh', coverage: { complete: true, enrolledCount: 2, observedCount: 2 }, retentionDays: 7,
    capacity: { state: 'available', batchLimit: 4096, byteLimit: 268435456, acceptedBatches: 1, acceptedBytes: 1000 } },
    agents: [
      { origin: 'external_observation', externalAgentId: `${matchedLabel}-manager`, sourceId, displayName: `Manager ${matchedLabel}`, roleKind: 'manager', providerKind: 'claude', reportsToExternalAgentId: null, observation: null },
      { origin: 'external_observation', externalAgentId: workerId, sourceId, displayName: `Worker ${matchedLabel}`, roleKind: 'worker', providerKind: 'kimi', reportsToExternalAgentId: `${matchedLabel}-manager`, observation: {
        externalAgentId: workerId, attemptId: 'attempt-1', externalSessionId: 'session-1', reportsToExternalAgentId: `${matchedLabel}-manager`,
        roleKind: 'worker', providerKind: 'kimi', configuredModel: 'configured-model', reportedModel: null,
        state: 'working', reportedState: 'working', reasonCode: 'task_tool_verified', freshness: 'fresh', collectedAt: now, receivedAt: now,
        configuredBillingRoute: { kind: 'subscription_lane', basis: 'configured_route' }, recordedBilling: { kind: 'unknown', basis: 'unavailable' },
        allowance: { state: 'unknown', remainingLabel: null, remainingPercent: null, resetsAt: null, observedAt: null, shared: null, reason: 'no_authorized_passive_observation' },
        assignments: [{ sourceKey: 'redmine', projectKey: 'buildme', ticketId: '9192', state: 'assigned', url: 'https://desk.capbpm.com/issues/9192' }],
        evidence: { receiptRef: 'receipt-1', parserVersion: 1, processIdentityMatched: true, attemptStartedAt: now - 2000,
          sessionBound: true, lastSuccessfulTaskToolAt: now - 1000, lastSuccessfulTaskToolKind: 'source_read', terminal: null,
          sourceObservedAt: now, freshness: 'fresh', coverage: 'complete' },
      } },
    ] };
}

function evidence(now: number, sourceId: string, matched = 2, native: { occupied: number; expiresAt: number } | null = null): AgentCapacityEvidence {
  return { schemaVersion: 1, companyId: 'company-1', sourceId, collectorEpoch: EPOCH, sampledAt: now, expiresAt: now + 45_000,
    scope: 'partial_manager_capture',
    coverage: { complete: false, managerReceipts: 4, managersMatched: matched, managersUnverified: 4 - matched, workersSampled: 0, workerTotal: null },
    counts: { managerLowerBound: matched },
    verifiedSourceActivity: null, verifiedSourceActivityReason: 'task_evidence_not_captured',
    availableCapacity: null, availableCapacityReason: 'incomplete_census',
    allowance: { state: 'unknown', reason: 'no_authorized_passive_observation' },
    nativeOccupied: native, nativeReason: native ? 'qualified_root_tool_witness' : 'no_native_witness',
    provenance: { captureSchemaVersion: 1, sourceVersion: 'capacity-evidence/1', coverageReason: 'PARTIAL_MANAGER_CENSUS_NO_ARGV_OR_TASK_ACTIVITY_ATTESTATION' },
    holds: { pausedTaskIds: ['9149', '9151'], closedScope: false } };
}
function available(now: number, sourceId: string, matched = 2, native: { occupied: number; expiresAt: number } | null = null): CapacityEvidenceResponse {
  return { origin: 'local_capacity_evidence', companyId: 'company-1', sourceId, collectorEpoch: EPOCH,
    state: 'available', reason: null, evidence: evidence(now, sourceId, matched, native), readAt: now };
}

describe('local capacity evidence panel in the existing org chart', () => {
  let client: QueryClient, store: ConnectivityStore, container: HTMLDivElement, root: Root;
  beforeEach(() => {
    vi.resetAllMocks();
    companyRef.current = 'company-1';
    client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    store = createConnectivityStore({ browserOnline: true, probe: async () => ({ reachable: true }) });
    container = document.createElement('div'); document.body.append(container); root = createRoot(container);
    const now = Date.now();
    vi.mocked(accessApi.getCurrentBoardAccess).mockResolvedValue({ user: null, userId: 'admin', source: 'session', keyId: null, isInstanceAdmin: true, companyIds: ['company-1'] });
    const one = projection(now, SOURCE_1, 'one'), two = projection(now, SOURCE_2, 'two');
    vi.mocked(externalObserversApi.sources).mockResolvedValue({ sources: [one.source, two.source] });
    vi.mocked(externalObserversApi.source).mockImplementation(async (_c, id) => id === SOURCE_1 ? one : two);
    vi.mocked(externalObserversApi.agent).mockImplementation(async (_c, id, agentId) => ({ source: (id === SOURCE_1 ? one : two).source, agent: (id === SOURCE_1 ? one : two).agents.find(a => a.externalAgentId === agentId)! }));
    vi.mocked(externalObserversApi.capacityEvidence).mockImplementation(async (_c, id) => available(now, id, id === SOURCE_1 ? 2 : 1));
    vi.mocked(orgChartApi.chart).mockResolvedValue({ evaluatedAt: now, agents: [], coverage: [] });
    document.documentElement.style.cssText = '--org-leader-width:300;--org-manager-width:280;--org-member-width:248;--org-live-card-height:256;--org-gap:24;--org-level-gap:60;--org-padding:24;--org-sparse-padding:24;--org-fit-zoom-max:1;--org-sparse-fit-zoom-max:1;--org-live-summary-height:100;';
  });
  afterEach(() => { act(() => root.unmount()); container.remove(); client.clear(); store.dispose(); vi.useRealTimers(); });
  async function flush(times = 6) {
    for (let i = 0; i < times; i++) await act(async () => {
      if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
      else await new Promise(resolve => setTimeout(resolve, 0));
    });
  }
  async function render() {
    await act(async () => { root.render(<QueryClientProvider client={client}><ConnectivityProvider store={store}><OrgChart embedded orgTree={[]} agents={[]} /></ConnectivityProvider></QueryClientProvider>); });
    await flush(8);
  }
  async function openDetails(workerId: string) {
    const card = container.querySelector(`[data-org-external-id="${workerId}"]`) as HTMLElement;
    expect(card).not.toBeNull();
    card.focus();
    await act(async () => card.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    await flush();
    return document.querySelector('[role="dialog"]') as HTMLElement;
  }
  // The evidence queries are ['external-observers', userId, companyId, 'capacity-evidence', sourceId];
  // the separate board-access cache entry also carries the 'capacity-evidence' literal and must not
  // be counted here — purging targets only the private evidence values.
  const evidenceQueryOnly = (query: { queryKey: readonly unknown[] }) =>
    query.queryKey[0] === 'external-observers' && query.queryKey.includes('capacity-evidence');
  it('renders the actual API response lower bound with honest unknowns for the selected source only', async () => {
    await render();
    const dialog = await openDetails('one-worker');
    const panel = dialog.querySelector('[data-capacity-evidence]');
    expect(panel?.getAttribute('data-capacity-evidence')).toBe(SOURCE_1);
    expect(panel?.querySelector('[data-capacity-lower-bound]')?.textContent).toBe('Managers physically observed: 2 of 4 receipts (lower bound) · 2 unverified');
    expect(panel?.textContent).toContain('worker total: Unknown');
    expect(panel?.textContent).toContain('Verified source activity: Unknown');
    expect(panel?.textContent).toContain('Available capacity: Unknown');
    expect(panel?.textContent).toContain('Native occupied: Unknown');
    expect(panel?.textContent).toContain('partial manager capture');
    expect(vi.mocked(externalObserversApi.capacityEvidence)).toHaveBeenCalledWith('company-1', SOURCE_1);
    expect(vi.mocked(externalObserversApi.capacityEvidence).mock.calls.filter(([c]) => c === SOURCE_2)).toHaveLength(0);
    // Existing details (task links, recorded evidence) retained alongside the panel.
    expect(dialog.querySelector('a[href="https://desk.capbpm.com/issues/9192"]')).not.toBeNull();
    expect(dialog.textContent).not.toMatch(/Run agent|Pause agent|Accept work/);
  });
  it('shows fresh native witness occupancy only while fresh', async () => {
    const now = Date.now();
    vi.mocked(externalObserversApi.capacityEvidence).mockResolvedValue(available(now, SOURCE_1, 2, { occupied: 3, expiresAt: now + 40_000 }));
    await render();
    const dialog = await openDetails('one-worker');
    expect(dialog.querySelector('[data-capacity-native]')?.textContent).toContain('Native occupied witness: 3 of 4');
    // Observer storage capacity remains a separate fact, not agent capacity.
    expect(dialog.querySelector('[aria-label="Local capacity evidence (partial)"]')?.textContent).toContain('Observer storage capacity above is separate');
  });
  it('withdraws expired values on a local deadline without polling, re-fitting camera or touching native counts', async () => {
    const now = Date.now();
    vi.useFakeTimers(); vi.setSystemTime(now);
    vi.mocked(externalObserversApi.capacityEvidence).mockResolvedValue(available(now - 44_500, SOURCE_1, 2));
    await render();
    const dialog = await openDetails('one-worker');
    const panel = dialog.querySelector('[data-capacity-evidence]')!;
    expect(panel.textContent).toContain('2 of 4 receipts');
    const camera = container.querySelector('[data-testid="org-chart-card-layer"]')!.getAttribute('style');
    const native = container.querySelector('[aria-label="Agent status summary"]')!.textContent;
    const calls = vi.mocked(externalObserversApi.capacityEvidence).mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(501); });
    await flush(4);
    expect(panel.textContent).not.toContain('of 4 receipts');
    expect(panel.textContent).toContain('every value is Unknown');
    expect(panel.textContent).toContain('Local capacity evidence has expired');
    expect(container.querySelector('[data-testid="org-chart-card-layer"]')!.getAttribute('style')).toBe(camera);
    expect(container.querySelector('[aria-label="Agent status summary"]')!.textContent).toBe(native);
    expect(vi.mocked(externalObserversApi.capacityEvidence).mock.calls.length).toBe(calls);
  });
  it('lets the operator refresh expired evidence without reopening the dialog or polling', async () => {
    const now = Date.now(); vi.useFakeTimers(); vi.setSystemTime(now);
    vi.mocked(externalObserversApi.capacityEvidence).mockResolvedValue(available(now - 44_500, SOURCE_1, 2));
    await render();
    const dialog = await openDetails('one-worker');
    await act(async () => { await vi.advanceTimersByTimeAsync(501); }); await flush(4);
    const panel = dialog.querySelector('[data-capacity-evidence]')!;
    expect(panel.textContent).toContain('has expired');
    const refresh = Array.from(panel.querySelectorAll('button')).find(b => b.textContent === 'Refresh evidence');
    expect(refresh).toBeDefined();
    const before = vi.mocked(externalObserversApi.capacityEvidence).mock.calls.length;
    vi.mocked(externalObserversApi.capacityEvidence).mockResolvedValue(available(Date.now(), SOURCE_1, 3));
    await act(async () => { refresh!.click(); }); await flush(8);
    expect(panel.textContent).toContain('3 of 4 receipts');
    expect(panel.textContent).not.toContain('has expired');
    expect(vi.mocked(externalObserversApi.capacityEvidence).mock.calls.length).toBe(before + 1);
  });

  it('reports a failed access recheck instead of silently leaving old values after Refresh', async () => {
    await render(); const dialog = await openDetails('one-worker');
    const panel = dialog.querySelector('[data-capacity-evidence]')!;
    expect(panel.textContent).toContain('2 of 4 receipts');
    const before = vi.mocked(externalObserversApi.capacityEvidence).mock.calls.length;
    vi.mocked(accessApi.getCurrentBoardAccess).mockRejectedValueOnce(Object.assign(new Error('Unavailable'), { status: 503 }));
    const refresh = Array.from(panel.querySelectorAll('button')).find(b => b.textContent === 'Refresh evidence')!;
    await act(async () => { refresh.click(); }); await flush(8);
    expect(panel.querySelector('[role=alert]')?.textContent).toContain('could not be refreshed');
    expect(panel.textContent).not.toContain('2 of 4 receipts');
    expect(vi.mocked(externalObserversApi.capacityEvidence).mock.calls.length).toBe(before);
    vi.mocked(externalObserversApi.capacityEvidence).mockResolvedValue(available(Date.now(), SOURCE_1, 3));
    const retry = Array.from(panel.querySelectorAll('button')).find(b => b.textContent === 'Retry')!;
    await act(async () => { retry.click(); }); await flush(8);
    expect(panel.textContent).toContain('3 of 4 receipts');
  });

  it('a 403 denies, purges cached values and shows denied latch; explicit recheck restores', async () => {
    await render();
    const dialog = await openDetails('one-worker');
    expect(dialog.textContent).toContain('2 of 4 receipts');
    vi.mocked(externalObserversApi.capacityEvidence).mockRejectedValue(Object.assign(new Error('Denied'), { status: 403 }));
    await act(async () => { await client.invalidateQueries({ predicate: evidenceQueryOnly }); });
    await flush(4);
    expect(dialog.textContent).not.toContain('of 4 receipts');
    expect(dialog.textContent).toContain('Local capacity evidence access denied');
    expect(client.getQueryCache().findAll({ predicate: evidenceQueryOnly }).every(q => q.state.data === undefined)).toBe(true);
    const calls = vi.mocked(externalObserversApi.capacityEvidence).mock.calls.length;
    let resolveAccess!: (value: Awaited<ReturnType<typeof accessApi.getCurrentBoardAccess>>) => void;
    vi.mocked(accessApi.getCurrentBoardAccess).mockImplementation(() => new Promise(resolve => { resolveAccess = resolve; }));
    const button = Array.from(dialog.querySelectorAll('button')).find(b => b.textContent === 'Recheck access')!;
    await act(async () => { button.click(); });
    expect(vi.mocked(externalObserversApi.capacityEvidence).mock.calls.length).toBe(calls); // recheck first, no cached-auth recovery
    const fresh = available(Date.now(), SOURCE_1, 2);
    vi.mocked(externalObserversApi.capacityEvidence).mockResolvedValue(fresh);
    await act(async () => { resolveAccess({ user: null, userId: 'admin', source: 'session', keyId: null, isInstanceAdmin: true, companyIds: ['company-1'] }); });
    await flush(6);
    expect(dialog.textContent).toContain('2 of 4 receipts');
  });
  it('company or source change clears old counts; the other source renders its own', async () => {
    await render();
    const dialog = await openDetails('one-worker');
    expect(dialog.textContent).toContain('2 of 4 receipts');
    await act(async () => document.querySelector('[role="dialog"]')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    await flush(4);
    const dialog2 = await openDetails('two-worker');
    expect(dialog2.querySelector('[data-capacity-evidence]')?.getAttribute('data-capacity-evidence')).toBe(SOURCE_2);
    expect(dialog2.querySelector('[data-capacity-lower-bound]')?.textContent).toContain('1 of 4 receipts');
    expect(dialog2.textContent).not.toContain('2 of 4 receipts');
    // Company change without access clears the panel entirely (no stale counts).
    vi.mocked(accessApi.getCurrentBoardAccess).mockResolvedValue({ user: null, userId: 'admin', source: 'session', keyId: null, isInstanceAdmin: true, companyIds: ['company-2'] });
    companyRef.current = 'company-2';
    await act(async () => { root.render(<QueryClientProvider client={client}><ConnectivityProvider store={store}><OrgChart embedded orgTree={[]} agents={[]} /></ConnectivityProvider></QueryClientProvider>); });
    await flush(6);
    expect(document.querySelector('[data-capacity-evidence]')).toBeNull();
    expect(container.textContent).not.toContain('of 4 receipts');
  });
  it('PEER immediately withholds old capacity evidence after same-source epoch rotation', async () => {
    await render();
    const dialog = await openDetails('one-worker');
    expect(dialog.textContent).toContain('2 of 4 receipts');
    const newEpoch = '44444444-4444-4444-8444-444444444444';
    const key = ['external-observers','admin','company-1','source',SOURCE_1];
    const old = client.getQueryData<ExternalObserverSourceProjection>(key)!;
    expect(old.source.collectorEpoch).toBe(EPOCH);
    // The real source response changes epoch; any future capacity fetch is
    // unresolved, so cached old-epoch evidence must not bridge the boundary.
    let resolveNew!: (value: CapacityEvidenceResponse) => void;
    vi.mocked(externalObserversApi.capacityEvidence).mockImplementation(() => new Promise(resolve => { resolveNew=resolve; }));
    await act(async () => { client.setQueryData(key, {
      ...old, source: { ...old.source, collectorEpoch:newEpoch, lastSequence:null },
      agents: old.agents.map(agent => ({...agent,observation:null})),
    }); });
    await flush(6);
    expect(client.getQueryData<ExternalObserverSourceProjection>(key)!.source.collectorEpoch).toBe(newEpoch);
    expect(dialog.textContent).toContain('No assignment recorded'); // updated details from new source
    expect(dialog.textContent).not.toContain('2 of 4 receipts');
    expect(dialog.textContent).not.toContain('Native occupied witness:');
    expect(client.getQueryCache().findAll({predicate:q=>evidenceQueryOnly(q)&&q.queryKey.at(-1)===EPOCH})).toHaveLength(0);
    // A late old-epoch envelope under the NEW query key must remain withheld.
    await act(async()=>{resolveNew(available(Date.now(),SOURCE_1,2));});await flush(6);
    expect(dialog.textContent).not.toContain('2 of 4 receipts');
    expect(dialog.textContent).toContain('every value is Unknown');
    const capacityKey=['external-observers','admin','company-1','capacity-evidence',SOURCE_1,newEpoch];
    const nestedOld={...available(Date.now(),SOURCE_1,2),collectorEpoch:newEpoch};
    await act(async()=>{client.setQueryData(capacityKey,nestedOld);});await flush(4);
    expect(dialog.textContent).not.toContain('2 of 4 receipts');
    // Matching fresh evidence is accepted normally; the fix is not a blanket hide.
    const fresh={...nestedOld,evidence:{...nestedOld.evidence!,collectorEpoch:newEpoch}};
    await act(async()=>{client.setQueryData(capacityKey,fresh);});await flush(4);
    expect(dialog.textContent).toContain('2 of 4 receipts');
  });

  it('retains permission denial across epoch rotation until fresh explicit recheck', async () => {
    await render();
    const dialog=await openDetails('one-worker');
    expect(dialog.textContent).toContain('2 of 4 receipts');
    vi.mocked(externalObserversApi.capacityEvidence).mockRejectedValue(Object.assign(new Error('Denied'),{status:403}));
    await act(async()=>{await client.invalidateQueries({predicate:evidenceQueryOnly});});await flush(6);
    expect(dialog.textContent).toContain('Local capacity evidence access denied');
    const before=vi.mocked(externalObserversApi.capacityEvidence).mock.calls.length;
    const key=['external-observers','admin','company-1','source',SOURCE_1];
    const old=client.getQueryData<ExternalObserverSourceProjection>(key)!;
    const newEpoch='44444444-4444-4444-8444-444444444444';
    const fresh={...available(Date.now(),SOURCE_1,3),collectorEpoch:newEpoch};
    fresh.evidence={...fresh.evidence!,collectorEpoch:newEpoch};
    vi.mocked(externalObserversApi.capacityEvidence).mockResolvedValue(fresh);
    await act(async()=>{client.setQueryData(key,{...old,source:{...old.source,collectorEpoch:newEpoch}});});await flush(6);
    expect(dialog.textContent).toContain('Local capacity evidence access denied');
    expect(dialog.textContent).not.toContain('3 of 4 receipts');
    expect(vi.mocked(externalObserversApi.capacityEvidence).mock.calls.length).toBe(before);
    const accessBefore=vi.mocked(accessApi.getCurrentBoardAccess).mock.calls.length;
    const button=Array.from(dialog.querySelectorAll('button')).find(b=>b.textContent==='Recheck access')!;
    await act(async()=>{button.click();});await flush(6);
    expect(vi.mocked(accessApi.getCurrentBoardAccess).mock.calls.length).toBe(accessBefore+1);
    expect(dialog.textContent).toContain('3 of 4 receipts');
  });

});
