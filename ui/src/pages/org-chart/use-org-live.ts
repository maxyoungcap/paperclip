import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCompanyLiveEvent } from '../../context/LiveUpdatesProvider';
import { orgChartApi } from '../../api/org-chart';
import { queryKeys } from '../../lib/queryKeys';

export const orgLiveKey = (companyId: string) => [...queryKeys.org(companyId), 'live'] as const;
const refreshEvents = new Set(['heartbeat.run.queued', 'heartbeat.run.status', 'agent.status', 'activity.logged', 'agent.runtime_state.updated']);
export function useOrgLive(companyId: string | null, days: number) {
  const client = useQueryClient();
  useCompanyLiveEvent(event => {
    if (companyId && event.companyId === companyId && refreshEvents.has(event.type)) {
      void client.invalidateQueries({ queryKey: orgLiveKey(companyId) });
    }
  });
  return useQuery({
    queryKey: [...orgLiveKey(companyId ?? ''), 'chart', days],
    queryFn: () => orgChartApi.chart(companyId!, days), enabled: !!companyId, staleTime: 5000,
    // Only active work needs elapsed-conditioned forecast refreshes. Idle charts
    // use the existing company socket, focus/reconnect, and manual retry.
    refetchInterval: query => query.state.data?.agents.some(agent => agent.activeCount > 0 || agent.queuedCount > 0) ? 30_000 : false,
  });
}
