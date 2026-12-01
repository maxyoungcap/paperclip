// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent, OrgLiveChart } from '@paperclipai/shared';
import { ConnectivityProvider, createConnectivityStore, type ConnectivityStore } from '../../lib/connectivity';
import { OrgChart } from '../OrgChart';
import { orgLiveKey } from './use-org-live';
import { queryKeys } from '../../lib/queryKeys';
import { orgChartApi } from '../../api/org-chart';

vi.mock('../../api/org-chart', () => ({ orgChartApi: { chart: vi.fn() } }));
vi.mock('../../lib/router', () => ({ useLocation: () => ({ search: '' }), Link: ({ to, children }: { to: string; children: React.ReactNode }) => <a href={to}>{children}</a> }));
vi.mock('../../context/CompanyContext', () => ({ useCompany: () => ({ selectedCompanyId: 'company-1' }) }));
vi.mock('../../context/BreadcrumbContext', () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: () => {} }) }));
vi.mock('../../hooks/useCloudInstance', () => ({ useCloudInstance: () => false }));
vi.mock('../../hooks/useHiddenSettings', () => ({ useHiddenSettings: () => ({ hidden: new Set() }) }));
vi.mock('../../hooks/useResourceMemberships', () => ({
  useResourceMemberships: () => ({ data: undefined }),
  useResourceMembershipMutation: () => ({ isPending: false, isError: false, mutate: () => {} }),
}));
// Avatar/star/composer integrations do not decide availability or camera state.
vi.mock('../../components/AgentAvatar', () => ({ AgentAvatar: () => null }));
vi.mock('../../components/StarToggle', () => ({ StarToggle: () => null }));
vi.mock('../../components/task-chat/composer-run-settings', () => ({ composerDefaultModel: () => '', readComposerRunSettings: () => ({ effort: null }) }));

const key = [...orgLiveKey('company-1'), 'chart', 7];
const tree = [{ id: 'agent-a', name: 'Agent A', role: 'engineer', status: 'idle', reports: [] }];
const agents = [{ id: 'agent-a', name: 'Agent A', companyId: 'company-1', role: 'engineer', title: 'Engineer', adapterType: 'process', adapterConfig: {} } as Agent];
const chart: OrgLiveChart = {
  evaluatedAt: 2_000, coverage: [],
  agents: [{ agentId: 'agent-a', status: 'available', activeCount: 0, queuedCount: 0, capacity: 1, activeTasks: [], availability: { kind: 'now', reason: null, evaluatedAt: 2_000, earliestAt: null, latestAt: null, sampleCount: 0, basis: 'Recorded capacity' } }],
};

describe('live org chart evidence', () => {
  let client: QueryClient;
  let store: ConnectivityStore;
  let root: Root;
  let container: HTMLDivElement;
  beforeEach(() => {
    client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(key, chart);
    store = createConnectivityStore({ browserOnline: true, probe: async () => ({ reachable: true }) });
    container = document.createElement('div'); document.body.append(container); root = createRoot(container);
  });
  afterEach(() => { act(() => root.unmount()); container.remove(); client.clear(); store.dispose(); });
  async function render() {
    await act(async () => root.render(<QueryClientProvider client={client}><ConnectivityProvider store={store}><OrgChart embedded orgTree={tree} agents={agents} /></ConnectivityProvider></QueryClientProvider>));
  }
  const card = () => container.querySelector('[data-org-agent-id="agent-a"]')!;
  const availableCount = () => container.querySelector('[aria-label="Agent status summary"] span strong')!.textContent;

  it('withholds card availability and summary counts offline without replacing the chart or resetting its camera', async () => {
    await render();
    expect(card().textContent).toContain('Available now');
    expect(availableCount()).toBe('1');
    const originalCard = card();
    const camera = container.querySelector('[data-testid="org-chart-card-layer"]')!.getAttribute('style');
    await act(async () => store.setBrowserOnline(false));
    expect(client.getQueryState(key)?.error).toBeNull();
    expect(card()).toBe(originalCard);
    expect(card().textContent).toContain('Availability unknown');
    expect(card().textContent).not.toContain('Available now');
    expect(availableCount()).toBe('?');
    expect(container.querySelector('[data-testid="org-chart-card-layer"]')!.getAttribute('style')).toBe(camera);
    await act(async () => store.setBrowserOnline(true));
    expect(card().textContent).toContain('Available now');
    expect(availableCount()).toBe('1');
  });

  it.each(['paused', 'retrying'] as const)('does not turn a %s cached read into current availability', async state => {
    client.getQueryCache().find({ queryKey: key })!.setState(state === 'paused'
      ? { fetchStatus: 'paused', error: null }
      : { fetchStatus: 'fetching', fetchFailureReason: new TypeError('Failed to fetch'), error: null });
    await render();
    expect(card().textContent).toContain('Availability unknown');
    expect(availableCount()).toBe('?');
  });

  it('refreshes live evidence when the company hierarchy is invalidated after an agent change', async () => {
    const refreshed: OrgLiveChart = { ...chart, agents: chart.agents.map(agent => ({ ...agent, status: 'paused', availability: { ...agent.availability, kind: 'paused', reason: 'Setup changed' } })) };
    vi.mocked(orgChartApi.chart).mockResolvedValue(refreshed);
    client.setQueryData([...orgLiveKey('another-company'), 'chart', 7], chart);
    await render();
    expect(card().textContent).toContain('Available now');
    await act(async () => { await client.invalidateQueries({ queryKey: queryKeys.org('company-1') }); });
    await vi.waitFor(() => expect(card().textContent).toContain('Paused'));
    expect(card().textContent).not.toContain('Available now');
    expect(client.getQueryState([...orgLiveKey('another-company'), 'chart', 7])?.isInvalidated).toBe(false);
  });

  it('preserves available evidence during a healthy background refresh', async () => {
    client.getQueryCache().find({ queryKey: key })!.setState({ fetchStatus: 'fetching', error: null, fetchFailureReason: null });
    await render();
    expect(card().textContent).toContain('Available now');
    expect(availableCount()).toBe('1');
  });
});
