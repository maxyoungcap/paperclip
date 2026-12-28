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
vi.mock('../../lib/router', () => ({ useLocation: () => ({ search: '' }), Link: ({ to, children, onClick }: { to: string; children: React.ReactNode; onClick?: React.MouseEventHandler }) => <a href={to} onClick={event => { event.preventDefault(); onClick?.(event); }}>{children}</a> }));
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
    agents[0].adapterConfig = {};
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
  it('shows configured model and honest missing operational fields inline', async () => {
    agents[0].adapterConfig = { model: 'explicit-long-model' };
    await render();
    expect(card().textContent).toContain('Configured:');
    expect(card().textContent).toContain('explicit-long-model');
    expect(card().textContent).toContain('Recorded billing: Not reported');
    expect(card().textContent).toContain('Remaining allowance: Not reported');
    expect(card().textContent).toContain('Resets: Not reported');
    expect(card().textContent).toContain('Idle reason not recorded');
    expect(card().textContent).not.toContain('First pass unknown');
  });

  it('keeps zero allowance, separate reset and current task links, but withholds stale operational facts', async () => {
    const tasks = [1, 2, 3].map(n => ({ taskId: `task-${n}`, identifier: `OPS-${n}`, title: `Current task ${n}`, runId: null, status: 'todo', startedAt: null, finishedAt: null, blocker: null, canReview: false, taskType: null }));
    client.setQueryData(key, { ...chart, agents: [{ ...chart.agents[0], operations: {
      billing: { kind: 'mixed', basis: 'recorded_run', observedAt: 2_000 },
      allowance: { state: 'reported', remainingLabel: null, remainingPercent: 0, resetsAt: 2_000_000_000_000, observedAt: 2_000, reason: null, shared: true },
      idleReason: 'Waiting for a recorded assignment', currentTasks: tasks,
    } }] });
    await render();
    expect(card().textContent).toContain('Recorded billing: Mixed');
    expect(card().textContent).toContain('Remaining allowance: 0%');
    expect(card().textContent).toContain('Shared account');
    expect(card().querySelector('time')?.getAttribute('datetime')).toBe(new Date(2_000_000_000_000).toISOString());
    const links = card().querySelectorAll('a');
    expect([...links].map(link => link.getAttribute('href'))).toEqual(['/issues/OPS-1', '/issues/OPS-2']);
    await act(async () => links[0].dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
    expect(card().getAttribute('aria-expanded')).toBe('false');
    expect(card().textContent).toContain('View all 3 tasks');
    const originalCard = card();
    await act(async () => store.setBrowserOnline(false));
    expect(card()).toBe(originalCard);
    expect(card().textContent).toContain('Remaining allowance: Not reported');
    expect(card().textContent).not.toContain('Remaining allowance: 0%');
    expect(card().textContent).not.toContain('Waiting for a recorded assignment');
  });

});
