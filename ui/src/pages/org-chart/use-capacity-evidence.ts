import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { AgentCapacityEvidence, CapacityEvidenceResponse } from '@paperclipai/shared';
import { accessApi } from '../../api/access';
import { useAccountIdentity } from '../../api/companies-query';
import { externalObserversApi } from '../../api/external-observers';
import { queryKeys } from '../../lib/queryKeys';
import { denied, observerAuthority } from './use-external-observers';

/** Typed unknown reasons; never counts. Missing/unavailable data is Unknown, never zero/free. */
export const capacityWithheldLabels: Record<string, string> = {
  snapshot_disabled: 'Local capacity evidence is not configured for this source',
  snapshot_missing: 'Local capacity evidence is unavailable',
  snapshot_stale: 'Local capacity evidence has expired',
  snapshot_invalid: 'Local capacity evidence failed validation and is withheld',
  binding_mismatch: 'Local capacity evidence does not match the current source binding',
};

export interface CapacityEvidenceView {
  /** Projected evidence with local deadline expiry applied, or null when unknown/expired. */
  evidence: AgentCapacityEvidence | null;
  response: CapacityEvidenceResponse | undefined;
}

/**
 * Read-only consumer of the local capacity-evidence snapshot for ONE selected
 * enrolled source. Reuses the existing board-access eligibility, 401/403
 * latch, cache purge and permission-recheck pattern; it is never weakened:
 * no request-supplied paths, no new polling, no POSTs, no authority.
 */
export function useCapacityEvidence(companyId: string | null, sourceId: string | null, collectorEpoch: string | null) {
  const identity = useAccountIdentity();
  const client = useQueryClient();
  const access = useQuery({
    queryKey: [...queryKeys.access.currentBoardAccess, 'capacity-evidence', identity.userId],
    queryFn: () => accessApi.getCurrentBoardAccess(),
    enabled: identity.current === true && identity.settled === true, staleTime: 30_000,
  });
  const eligible = Boolean(identity.current && identity.settled && sourceId && collectorEpoch
    && observerAuthority(companyId, identity.userId, access.data) && !denied(access.error));
  const prefix = [...queryKeys.externalObservers.capacityEvidence(identity.userId, companyId ?? '', sourceId ?? '', collectorEpoch ?? '')] as const;
  const scopeKey = JSON.stringify([identity.userId, companyId, sourceId, collectorEpoch]);
  // Authorization denial belongs to the user/company/source, not an epoch.
  const denialScopeKey = JSON.stringify([identity.userId, companyId, sourceId]);
  const previousScope = useRef({ scopeKey, prefix });
  useEffect(() => {
    const previous = previousScope.current;
    if (previous.scopeKey !== scopeKey) {
      // Epoch changes never inherit cached evidence from the previous epoch.
      void client.cancelQueries({ queryKey: previous.prefix, exact: true });
      client.removeQueries({ queryKey: previous.prefix, exact: true });
      previousScope.current = { scopeKey, prefix };
    }
  }, [client, scopeKey]);
  const [deniedScope, setDeniedScope] = useState<string | null>(null);
  const [rechecking, setRechecking] = useState(false);
  const [refreshFailureScope, setRefreshFailureScope] = useState<string | null>(null);
  const currentContext = useRef({ scopeKey, userId: identity.userId, current: identity.current, settled: identity.settled });
  currentContext.current = { scopeKey, userId: identity.userId, current: identity.current, settled: identity.settled };
  useEffect(() => { setRechecking(false); }, [scopeKey]);
  const accessDenied = deniedScope === denialScopeKey;
  const query = useQuery({
    queryKey: prefix, queryFn: () => externalObserversApi.capacityEvidence(companyId!, sourceId!),
    enabled: eligible && !accessDenied, staleTime: 5000,
  });
  const newlyDenied = denied(access.error) || (eligible && denied(query.error));
  const forbidden = accessDenied || newlyDenied;
  // Revoke cached evidence on an authoritative denial. Never a fixture fallback.
  useEffect(() => {
    if (newlyDenied && !accessDenied) {
      setDeniedScope(denialScopeKey);
      client.removeQueries({ queryKey: prefix });
    }
  }, [newlyDenied, accessDenied, client, denialScopeKey]);

  // One deadline-driven local render withdraws expired values. No request or polling timer.
  const [clockVersion, expire] = useState(0);
  const candidateResponse = query.data;
  const matchesCurrentBinding = candidateResponse?.companyId === companyId
    && candidateResponse.sourceId === sourceId && candidateResponse.collectorEpoch === collectorEpoch;
  const response = matchesCurrentBinding ? candidateResponse : undefined;
  const candidateEvidence = response?.state === 'available' ? response.evidence : null;
  // A late response can carry an old epoch even under the new cache key.
  const evidence = candidateEvidence?.companyId === companyId && candidateEvidence.sourceId === sourceId
    && candidateEvidence.collectorEpoch === collectorEpoch ? candidateEvidence : null;
  const expiryKey = JSON.stringify([scopeKey, evidence?.sampledAt, evidence?.expiresAt, evidence?.nativeOccupied?.expiresAt]);
  useEffect(() => {
    const now = Date.now();
    const deadlines = [evidence?.expiresAt, evidence?.nativeOccupied?.expiresAt]
      .flatMap(at => at == null ? [] : [at + 1]).filter(at => at > now);
    const next = Math.min(...deadlines);
    if (!Number.isFinite(next)) return;
    const timer = window.setTimeout(() => expire(n => n + 1), next - now);
    return () => window.clearTimeout(timer);
  }, [expiryKey, clockVersion]);

  const now = Date.now();
  const expired = Boolean(evidence && now > evidence.expiresAt);
  const projected = !evidence || expired ? null
    : evidence.nativeOccupied && now > evidence.nativeOccupied.expiresAt
      ? { ...evidence, nativeOccupied: null, nativeReason: 'stale_native_witness' as const } : evidence;
  return {
    eligible, forbidden, rechecking, refreshing: rechecking || query.isFetching,
    loading: eligible && !forbidden && query.isPending,
    failed: eligible && !forbidden && (query.isError || refreshFailureScope === scopeKey),
    response, evidence: projected,
    withheldReason: expired ? 'snapshot_stale' : response?.reason,
    retry: async () => {
      if (rechecking) return;
      setRechecking(true);
      setRefreshFailureScope(null);
      try {
        // A denial latch cannot be cleared using cached authorization. Re-read
        // the current board boundary first, retaining private-data withholding.
        const refreshed = await access.refetch();
        const context = currentContext.current;
        if (context.scopeKey !== scopeKey || !context.current || !context.settled) return;
        if (refreshed.isSuccess !== true || refreshed.error || !observerAuthority(companyId, context.userId, refreshed.data)) {
          setRefreshFailureScope(scopeKey);
          return;
        }
        if (forbidden) client.removeQueries({ queryKey: prefix });
        setDeniedScope(null);
        await client.invalidateQueries({ queryKey: prefix });
      } catch {
        if (currentContext.current.scopeKey === scopeKey) setRefreshFailureScope(scopeKey);
      } finally { if (currentContext.current.scopeKey === scopeKey) setRechecking(false); }
    },
  };
}
