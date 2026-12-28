import { Button } from '../../components/ui/button';
import { useCompany } from '../../context/CompanyContext';
import { formatDateTime } from '../../lib/utils';
import { capacityWithheldLabels, useCapacityEvidence } from './use-capacity-evidence';

const nativeReasonLabels: Record<string, string> = {
  no_native_witness: 'no witness supplied', qualified_root_tool_witness: 'fresh recorded witness',
  stale_native_witness: 'witness expired', invalid_native_witness: 'witness failed validation',
  unsafe_native_witness: 'witness storage unsafe',
};

function recordedAt(at: number | null) { return at === null ? 'Not recorded' : formatDateTime(new Date(at), { includeSeconds: true, includeTimeZone: true }); }

/**
 * Separate read-only panel for the operator's local capacity evidence of ONE
 * selected enrolled source. Partial manager capture only: renders the physical
 * lower bound and honest Unknowns. Never merged into native availability/run/
 * cost metrics, never zero/free when data is missing, no authority actions.
 */
export function CapacityEvidencePanel({ sourceId, collectorEpoch }: { sourceId: string; collectorEpoch: string }) {
  const { selectedCompanyId } = useCompany();
  const capacity = useCapacityEvidence(selectedCompanyId, sourceId, collectorEpoch);
  if (!capacity.eligible && !capacity.forbidden) return null;
  const e = capacity.evidence;
  return <section aria-label="Local capacity evidence (partial)" data-capacity-evidence={sourceId} className="flex flex-col gap-2">
    <div className="flex items-center justify-between gap-2">
      <h3 className="font-semibold">Local capacity evidence (partial)</h3>
      {capacity.eligible && !capacity.forbidden && <Button type="button" variant="ghost" size="sm" disabled={capacity.loading || capacity.refreshing} onClick={capacity.retry}>{capacity.refreshing && !capacity.loading ? 'Refreshing…' : 'Refresh evidence'}</Button>}
    </div>
    {capacity.forbidden ? <p>Local capacity evidence access denied. <button className="underline" disabled={capacity.rechecking} onClick={capacity.retry}>Recheck access</button></p>
      : capacity.loading ? <p>Loading local capacity evidence…</p>
      : capacity.failed ? <span role="alert">Local capacity evidence could not be refreshed. Values are unknown. <button className="underline" onClick={capacity.retry}>Retry</button></span>
      : e ? <>
        <p data-capacity-lower-bound>Managers physically observed: <strong>{e.counts.managerLowerBound}</strong> of {e.coverage.managerReceipts} receipts (lower bound){e.coverage.managersUnverified ? ` · ${e.coverage.managersUnverified} unverified` : ''}</p>
        <p>Workers sampled: {e.coverage.workersSampled} · worker total: Unknown — this is not a worker census</p>
        <p>Verified source activity: Unknown — task-specific evidence is not captured</p>
        <p>Available capacity: Unknown — incomplete census</p>
        <p>Remaining allowance: Unknown — no authorized passive observation</p>
        <p data-capacity-native>{e.nativeOccupied ? `Native occupied witness: ${e.nativeOccupied.occupied} of 4 (fresh recorded witness, expires ${recordedAt(e.nativeOccupied.expiresAt)})` : `Native occupied: Unknown — ${nativeReasonLabels[e.nativeReason] ?? e.nativeReason}`}</p>
        <p className="text-muted-foreground">Scope: partial manager capture · paused tasks {e.holds.pausedTaskIds.join(', ') || 'none'} · closed scope: no</p>
        <p className="text-muted-foreground">Recorded: {recordedAt(e.sampledAt)} · expires {recordedAt(e.expiresAt)}. Observer storage capacity above is separate.</p>
      </> : <p data-capacity-withheld>{capacityWithheldLabels[capacity.withheldReason ?? ''] ?? 'Local capacity evidence unavailable'}; every value is Unknown — never zero, free or working.</p>}
    <p className="text-xs text-muted-foreground">Read-only recorded evidence. It grants no authority and proves nothing about unobserved workers.</p>
  </section>;
}
