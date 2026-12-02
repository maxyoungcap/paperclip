// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent, OrgAgentDetail } from '@paperclipai/shared';
import { ConnectivityProvider, createConnectivityStore, type ConnectivityStore } from '../../lib/connectivity';
import { OrgAgentDetails } from './OrgAgentDetails';
import { orgLiveKey } from './use-org-live';
import { orgChartApi } from '../../api/org-chart';

// Preserve the real query, connectivity and detail rendering. Only the external
// request and app-shell link boundary are replaced.
vi.mock('../../api/org-chart', () => ({ orgChartApi: { agent: vi.fn(), review: vi.fn() } }));
vi.mock('../../lib/router', () => ({ Link: ({ to, children, ...props }: { to: string; children: React.ReactNode }) => <a href={to} {...props}>{children}</a> }));

const key = [...orgLiveKey('company-1'), 'agent', 'agent-b', 7, ''];
const agent = { id: 'agent-b', companyId: 'company-1', name: 'Agent B', role: 'engineer', title: 'Engineer', urlKey: 'agent-b' } as Agent;
function detail(): OrgAgentDetail {
  // A's docs review remains in the all-type timeline even though the selected
  // historical type excludes it from reviews. These owners are independent.
  const timeline = [
    { id: 'review-a', at: 1_000, label: 'Accepted · submitted by Agent A', taskId: 'docs-task', runId: 'run-a', runAgentId: 'agent-a' },
    { id: 'unknown-owner', at: 900, label: 'Legacy review with unknown owner', taskId: 'legacy-task', runId: 'legacy-run', runAgentId: null },
  ];
  return {
    agent: { agentId: 'agent-b', status: 'available', capacity: 1, activeCount: 0, queuedCount: 0, activeTasks: [], availability: { kind: 'now', reason: null, evaluatedAt: 2_000, earliestAt: null, latestAt: null, sampleCount: 0, basis: 'Recorded runner capacity' } },
    period: { start: 0, end: 2_000 },
    metrics: { observedActiveMs: 3_000, eligibleMs: null, utilization: null, firstPass: null, reworkCount: null, reworkMs: null, reworkCoverage: 'unknown', technicalRetries: 0, tasks: [] },
    assignments: [], reviews: [{ id: 'review-a', taskId: 'docs-task', runId: 'run-a', submitterAgentId: 'agent-a', reviewerId: 'board', outcome: 'accepted', submittedAt: 500, decidedAt: 1_000, source: 'recorded' }], timeline, taskTypes: ['build', 'docs'], coverage: ['Historical evidence retained'],
  };
}

describe('org detail evidence and run navigation', () => {
  let client: QueryClient;
  let store: ConnectivityStore;
  let root: Root;
  let container: HTMLDivElement;
  beforeEach(() => {
    vi.mocked(orgChartApi.agent).mockReset();
    client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(key, detail());
    store = createConnectivityStore({ browserOnline: true, probe: async () => ({ reachable: true }) });
    container = document.createElement('div'); document.body.append(container); root = createRoot(container);
    vi.stubGlobal('CSS', { escape: (value: string) => value });
  });
  afterEach(() => { act(() => root.unmount()); container.remove(); store.dispose(); client.clear(); vi.unstubAllGlobals(); });
  async function render() {
    await act(async () => root.render(<QueryClientProvider client={client}><ConnectivityProvider store={store}><OrgAgentDetails companyId="company-1" agent={agent} days={7} onClose={() => {}} /></ConnectivityProvider></QueryClientProvider>));
  }
  const availability = () => document.querySelector('[aria-label="Current availability"]')!;

  it('keeps cached history but withholds current availability when connectivity goes offline before a query error', async () => {
    await render();
    expect(availability().textContent).toContain('Available now');
    await act(async () => store.setBrowserOnline(false));
    expect(client.getQueryState(key)?.error).toBeNull();
    expect(availability().textContent).not.toContain('Available now');
    expect(availability().textContent).toContain('Availability unknown');
    expect(document.body.textContent).toContain('Historical evidence retained');
    await act(async () => store.setBrowserOnline(true));
    expect(availability().textContent).toContain('Available now');
  });

  it.each(['paused', 'retrying'] as const)('withholds cached availability during a %s read without requiring a terminal error', async state => {
    const query = client.getQueryCache().find({ queryKey: key })!;
    query.setState(state === 'paused'
      ? { fetchStatus: 'paused', error: null }
      : { fetchStatus: 'fetching', fetchFailureReason: new TypeError('Failed to fetch'), error: null });
    await render();
    expect(availability().textContent).toContain('Availability unknown');
    expect(availability().textContent).not.toContain('Available now');
    expect(document.body.textContent).toContain('Historical evidence retained');
  });

  it('shows a quiet reconnecting status when the first read fails offline without cached details', async () => {
    const offlineReadError = new TypeError('Failed to fetch');
    vi.mocked(orgChartApi.agent).mockRejectedValue(offlineReadError);
    client.getQueryCache().find({ queryKey: key })!.setState({ data: undefined, status: 'error', error: new TypeError('Failed to fetch'), fetchStatus: 'paused' });
    await act(async () => store.setBrowserOnline(false));
    await render();
    // Observe the real mount refetch through completion, not an intermediate
    // render that still holds the manually seeded transient cache error.
    await act(async () => { await vi.waitFor(() => expect(client.getQueryState(key)?.fetchStatus).toBe('idle')); });
    expect(orgChartApi.agent).toHaveBeenCalledWith('company-1', 'agent-b', 7, '');
    expect(client.getQueryState(key)?.error).toBe(offlineReadError);
    expect(document.querySelector('[role="status"]')?.getAttribute('aria-label')).toContain('Reconnecting');
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(document.body.textContent).not.toContain('Failed to fetch');
  });

  it('retains cached history without a raw red error while an outage pauses refresh', async () => {
    client.getQueryCache().find({ queryKey: key })!.setState({ status: 'error', error: new TypeError('Failed to fetch'), fetchStatus: 'idle' });
    await render();
    expect(document.body.textContent).toContain('Historical evidence retained');
    expect(availability().textContent).toContain('Availability unknown');
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(document.body.textContent).not.toContain('Failed to fetch');
  });

  it('describes failed review recording without displaying a raw server code', async () => {
    const data = detail();
    data.assignments = [{ taskId: 'review-task', runId: 'review-run', identifier: 'ORG-1', title: 'Review this result', taskType: 'build', status: 'succeeded', startedAt: 0, finishedAt: 100, blocker: null, canReview: true }];
    client.setQueryData(key, data);
    vi.mocked(orgChartApi.review).mockRejectedValueOnce(Object.assign(new Error('FORBIDDEN'), { status: 403 }));
    await render();
    const history = [...document.querySelectorAll('details')].find(item => item.querySelector('summary')?.textContent?.startsWith('Completed runs'))!;
    await act(async () => { (history.querySelector('button') as HTMLButtonElement).click(); await vi.waitFor(() => expect(client.getMutationCache().getAll().at(-1)?.state.status).toBe('error'));  });
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    expect(document.querySelector('[role="alert"]')!.textContent).not.toContain('FORBIDDEN');
    expect(document.querySelector('[role="alert"]')!.textContent).toContain('permission');
    expect(document.body.textContent).toContain('Historical evidence retained');
  });

  it('keeps a healthy background refresh available while retaining cached history', async () => {
    client.getQueryCache().find({ queryKey: key })!.setState({ fetchStatus: 'fetching', error: null, fetchFailureReason: null });
    await render();
    expect(availability().textContent).toContain('Available now');
    expect(document.body.textContent).toContain('Historical evidence retained');
  });

  it('links an excluded review to its recorded submitting agent rather than the selected agent', async () => {
    client.setQueryData([...key.slice(0, -1), 'build'], { ...detail(), reviews: [] });
    await render();
    const filter = document.querySelector('select')!;
    await act(async () => { filter.value = 'build'; filter.dispatchEvent(new Event('change', { bubbles: true })); });
    const review = document.querySelector('[aria-label="Agent activity timeline"] li')!;
    expect(review.textContent).toContain('submitted by Agent A');
    expect(review.querySelector('a[href="/agents/agent-a/runs/run-a"]')).not.toBeNull();
    expect(review.querySelector('a[href="/agents/agent-b/runs/run-a"]')).toBeNull();
  });

  it('does not invent the selected agent as owner of an unattributed legacy run', async () => {
    await render();
    const legacy = document.querySelectorAll('[aria-label="Agent activity timeline"] li')[1]!;
    expect(legacy.textContent).toContain('Legacy review with unknown owner');
    expect(legacy.querySelector('a[href*="/runs/"]')).toBeNull();
  });
  it('shows every authorized current operational task in the existing drawer', async () => {
    const data = detail();
    data.agent.operations = {
      billing: { kind: 'unknown', basis: 'unavailable', observedAt: null },
      allowance: { state: 'unknown', remainingLabel: null, remainingPercent: null, resetsAt: null, observedAt: null, reason: null, shared: null },
      idleReason: null,
      currentTasks: [1, 2, 3].map(n => ({ taskId: `current-${n}`, identifier: `OPS-${n}`, title: `Operational task ${n}`, runId: null, status: 'todo', startedAt: null, finishedAt: null, blocker: null, canReview: false, taskType: null })),
    };
    client.setQueryData(key, data);
    await render();
    for (const n of [1, 2, 3]) expect(document.querySelector(`a[href="/issues/OPS-${n}"]`)?.textContent).toBe(`Operational task ${n}`);
    expect(document.body.textContent).toContain('Work and review quality');
  });

  it('filters appended current tasks by the selected task type and restores them when cleared', async () => {
    const data = detail();
    const tasks = ['docs', 'build'].map(type => ({ taskId: `current-${type}`, identifier: `OPS-${type}`, title: `Current ${type} task`, taskType: type, runId: null, status: 'todo', startedAt: null, finishedAt: null, blocker: null, canReview: false }));
    data.taskTypes = ['docs', 'build'];
    data.agent.operations = {
      billing: { kind: 'unknown', basis: 'unavailable', observedAt: null },
      allowance: { state: 'unknown', remainingLabel: null, remainingPercent: null, resetsAt: null, observedAt: null, reason: null, shared: null },
      idleReason: null, currentTasks: tasks,
    };
    data.assignments = [tasks[0]];
    client.setQueryData(key, data);
    client.setQueryData([...orgLiveKey('company-1'), 'agent', 'agent-b', 7, 'docs'], data);
    await render();
    const section = () => document.querySelector('[aria-label="Active and queued assignments"]')!;
    expect(section().textContent).toContain('Current docs task');
    expect(section().textContent).toContain('Current build task');
    const select = document.querySelector('select')!;
    await act(async () => { select.value = 'docs'; select.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(section().textContent).toContain('Current docs task');
    expect(section().textContent).not.toContain('Current build task');
    await act(async () => { select.value = ''; select.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(section().textContent).toContain('Current docs task');
    expect(section().textContent).toContain('Current build task');
  });

});
