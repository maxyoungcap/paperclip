import { useEffect, useMemo, useRef, useState } from 'react';
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ExternalObserverSourceProjection, ExternalObserverAgentProjection } from '@paperclipai/shared';
import { accessApi, type CurrentBoardAccess } from '../../api/access';
import { useAccountIdentity } from '../../api/companies-query';
import { externalObserversApi } from '../../api/external-observers';
import { useCompanyLiveEvent } from '../../context/LiveUpdatesProvider';
import { useConnectivity } from '../../lib/connectivity';
import { queryViewKind, useQueryView } from '../../components/QueryView';
import { queryKeys } from '../../lib/queryKeys';
import type { ChartHierarchyNode } from './layout';

export interface ExternalChartItem { source: ExternalObserverSourceProjection['source']; agent: ExternalObserverAgentProjection; ready: boolean }
export const externalNodeKey = (sourceId: string, agentId: string) => `external:${sourceId}:${agentId}`;
export const denied = (error: unknown) => !!error && typeof error === 'object' && 'status' in error && [401, 403].includes(Number(error.status));
const invalidationEvents = new Set(['activity.logged', 'agent.status', 'agent.runtime_state.updated']);
export function observerAuthority(companyId: string | null, userId: string | null, access: CurrentBoardAccess | undefined) {
  if (!companyId || !access || (userId ? access.userId !== userId : access.source !== 'local_implicit')) return false;
  // Exact SERVER source follows the existing native local_trusted boundary.
  return access.source === 'local_implicit' || (access.isInstanceAdmin === true && access.companyIds.includes(companyId));
}

/** Separate administrative evidence; never merged into native run/cost/availability metrics. */
export function useExternalObservers(companyId: string | null) {
  const identity = useAccountIdentity();
  const client = useQueryClient();
  const connectivity = useConnectivity();
  const access = useQuery({
    queryKey: [...queryKeys.access.currentBoardAccess, 'observer', identity.userId],
    queryFn: () => accessApi.getCurrentBoardAccess(),
    enabled: identity.current === true && identity.settled === true, staleTime: 30_000,
  });
  const accessView = useQueryView(access);
  const eligible = identity.current && identity.settled && observerAuthority(companyId, identity.userId, access.data) && !denied(access.error);
  const prefix = ['external-observers', identity.userId, companyId] as const;
  const scopeKey = JSON.stringify([identity.userId, companyId]);
  const [deniedScope, setDeniedScope] = useState<string | null>(null);
  const [rechecking, setRechecking] = useState(false);
  const currentContext = useRef({ scopeKey, userId: identity.userId, current: identity.current, settled: identity.settled });
  currentContext.current = { scopeKey, userId: identity.userId, current: identity.current, settled: identity.settled };
  useEffect(() => { setRechecking(false); }, [scopeKey]);
  const accessDenied = deniedScope === scopeKey;
  const index = useQuery({
    queryKey: [...prefix, 'sources'], queryFn: () => externalObserversApi.sources(companyId!),
    enabled: eligible && !accessDenied && accessView.kind === 'ready', staleTime: 5000,
  });
  const indexView = useQueryView(index);
  const sourceIds = eligible && !accessDenied && !denied(index.error) ? index.data?.sources.slice(0, 20).map(source => source.sourceId) ?? [] : [];
  const reads = useQueries({ queries: sourceIds.map(sourceId => ({
    queryKey: [...prefix, 'source', sourceId], queryFn: () => externalObserversApi.source(companyId!, sourceId),
    enabled: eligible && accessView.kind === 'ready' && indexView.kind === 'ready', staleTime: 5000,
  })) });
  const newlyDenied = denied(access.error) || (eligible && (denied(index.error) || reads.some(read => denied(read.error))));
  const forbidden = accessDenied || newlyDenied;
  useCompanyLiveEvent(event => {
    if (eligible && !forbidden && event.companyId === companyId && invalidationEvents.has(event.type)) {
      void client.invalidateQueries({ queryKey: prefix });
    }
  });
  // Revoke administrative cached data on an authoritative denial. Cached native data is untouched.
  useEffect(() => {
    if (newlyDenied && !accessDenied) {
      setDeniedScope(scopeKey);
      client.removeQueries({ queryKey: prefix });
    }
  }, [newlyDenied, accessDenied, client, scopeKey]);

  const items: ExternalChartItem[] = [];
  if (eligible && !forbidden) {
    reads.forEach(read => {
      if (!read.data) return;
      const ready = accessView.kind === 'ready' && indexView.kind === 'ready' && queryViewKind(read, connectivity.status) === 'ready';
      for (const agent of read.data.agents) items.push({ source: read.data.source, agent, ready });
    });
  }
  // One deadline-driven local render withdraws expired evidence. No request or polling timer.
  const [clockVersion, expire] = useState(0);
  const expiryKey = JSON.stringify(items.map(({ source, agent }) => [source.sourceId, source.collectedAt, source.receivedAt,
    agent.observation?.collectedAt, agent.observation?.receivedAt, agent.observation?.evidence.sourceObservedAt, agent.observation?.evidence.lastSuccessfulTaskToolAt]));
  useEffect(() => {
    const now = Date.now();
    const deadlines = items.flatMap(({ source, agent }) => [
      ...[source.collectedAt, source.receivedAt, agent.observation?.collectedAt, agent.observation?.receivedAt, agent.observation?.evidence.sourceObservedAt]
        .flatMap(at => at == null ? [] : [at + 45_001]),
      ...(agent.observation?.state === 'working' && agent.observation.evidence.lastSuccessfulTaskToolAt != null
        ? [agent.observation.evidence.lastSuccessfulTaskToolAt + 120_001] : []),
    ]);
    const next = Math.min(...deadlines.filter(at => at > now));
    if (!Number.isFinite(next)) return;
    const timer = window.setTimeout(() => expire(n => n + 1), next - now);
    return () => window.clearTimeout(timer);
  }, [expiryKey, clockVersion]);

  const hierarchy = useMemo(() => externalForest(items), [items.map(({ agent }) => `${agent.sourceId}:${agent.externalAgentId}:${agent.reportsToExternalAgentId}:${agent.displayName}`).join('|')]);
  return { eligible, forbidden, items, hierarchy, rechecking,
    loading: eligible && !forbidden && (index.isPending || reads.some(read => read.isPending)),
    failed: eligible && !forbidden && (indexView.kind === 'error' || reads.some(read => queryViewKind(read, connectivity.status) === 'error')),
    retry: async () => {
      if (rechecking) return;
      setRechecking(true);
      try {
        // A denial latch cannot be cleared using cached authorization. Re-read
        // the current board boundary first, retaining private-data withholding.
        const refreshed = await access.refetch();
        const context = currentContext.current;
        if (context.scopeKey !== scopeKey || !context.current || !context.settled || !refreshed.isSuccess || refreshed.error
          || !observerAuthority(companyId, context.userId, refreshed.data)) return;
        if (forbidden) client.removeQueries({ queryKey: prefix });
        setDeniedScope(null);
        void client.invalidateQueries({ queryKey: prefix });
      } finally { if (currentContext.current.scopeKey === scopeKey) setRechecking(false); }
    },
  };
}

export function externalForest(items: ExternalChartItem[]): ChartHierarchyNode[] {
  const nodes = new Map<string, ChartHierarchyNode>();
  for (const { agent } of items) {
    const id = externalNodeKey(agent.sourceId, agent.externalAgentId);
    nodes.set(id, { id, name: agent.displayName, role: agent.roleKind, status: 'unknown', reports: [] });
  }
  const roots: ChartHierarchyNode[] = [];
  for (const { agent } of items) {
    const id = externalNodeKey(agent.sourceId, agent.externalAgentId), node = nodes.get(id)!;
    const parent = agent.reportsToExternalAgentId && nodes.get(externalNodeKey(agent.sourceId, agent.reportsToExternalAgentId));
    if (parent && parent !== node) parent.reports.push(node); else roots.push(node);
  }
  return roots;
}

export function externalEvidence(item: ExternalChartItem, now = Date.now()) {
  const o = item.agent.observation;
  const freshAt = (at: number | null) => at !== null && at <= now && now - at <= 45_000;
  const fresh = item.ready && item.source.freshness === 'fresh' && o?.freshness === 'fresh'
    && freshAt(item.source.collectedAt) && freshAt(item.source.receivedAt) && freshAt(o.collectedAt) && freshAt(o.receivedAt)
    && freshAt(o.evidence.sourceObservedAt);
  const taskTime = o?.evidence.lastSuccessfulTaskToolAt;
  const expiredWork = o?.state === 'working' && (taskTime == null || taskTime > now || now - taskTime > 120_000);
  const state = fresh && !expiredWork ? o.state : 'unknown';
  const reasons: Record<string, string> = {
    task_tool_verified: 'Successful task-specific tool evidence', coordination_only: 'Coordination evidence only',
    no_task_evidence: 'Task-specific activity not verified', process_unverified: 'Process identity not verified',
    evidence_incomplete: 'Evidence incomplete; activity unknown', collector_stale: 'Observer evidence is stale',
    work_evidence_old: 'Task evidence is old; activity unknown', attempt_returned: 'Attempt returned; acceptance not implied',
    turn_limit: 'Attempt reached its turn limit', limit_reported: 'Limit reported; allowance unknown', attempt_error: 'Attempt stopped with an error',
  };
  return { state, fresh, reason: !o ? 'No observation recorded' : !fresh ? 'Updates paused or evidence stale; activity unknown'
    : expiredWork ? reasons.work_evidence_old : reasons[o.reasonCode] ?? 'Activity unknown' };
}
