import type { CSSProperties, FocusEventHandler, MouseEventHandler } from 'react';
import { Badge } from '../../components/ui/badge';
import { Card } from '../../components/ui/card';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '../../components/ui/sheet';
import { formatDateTime } from '../../lib/utils';
import { externalEvidence, type ExternalChartItem } from './use-external-observers';
import { CapacityEvidencePanel } from './CapacityEvidencePanel';

const labels = { working: 'Working', coordinating: 'Coordinating', starting: 'Starting', returned: 'Returned', limited: 'Limited', stopped: 'Stopped', unknown: 'Unknown' };
const routeLabels = { subscription_lane: 'Subscription lane (configured route)', api_lane: 'API lane (configured route)', unknown: 'Not reported' };
function recordedAt(at: number | null) { return at === null ? 'Not recorded' : formatDateTime(new Date(at), { includeSeconds: true, includeTimeZone: true }); }
function taskHref(url: string) {
  try { const parsed = new URL(url); return ['http:', 'https:'].includes(parsed.protocol) ? url : undefined; } catch { return undefined; }
}
function ExternalTask({ task }: { task: NonNullable<ExternalChartItem['agent']['observation']>['assignments'][number] }) {
  const href = taskHref(task.url);
  return href ? <a href={href} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2" onClick={e => e.stopPropagation()}>{task.projectKey} #{task.ticketId}</a>
    : <span>{task.projectKey} #{task.ticketId} · link unavailable</span>;
}

export function ExternalObserverCard({ item, selected, style, onOpen, onFocus, onClickCapture }: {
  item: ExternalChartItem; selected: boolean; style: CSSProperties;
  onOpen: (trigger: HTMLElement) => void; onFocus: FocusEventHandler<HTMLDivElement>;
  onClickCapture: MouseEventHandler<HTMLDivElement>;
}) {
  const evidence = externalEvidence(item), o = item.agent.observation;
  const tasks = o?.assignments ?? [];
  return <Card data-org-card data-org-external-id={item.agent.externalAgentId} data-org-external-source={item.source.sourceId}
    interactive role="button" tabIndex={0} aria-haspopup="dialog" aria-expanded={selected}
    aria-label={`${item.agent.displayName}: External observation. ${labels[evidence.state]}. Eligibility unknown. Open recorded details`}
    className="org-chart-agent-card org-live-agent-card absolute select-none" style={style}
    onFocus={onFocus} onClick={event => onOpen(event.currentTarget)} onClickCapture={onClickCapture}
    onKeyDown={event => { if (event.target === event.currentTarget && ['Enter', ' '].includes(event.key)) { event.preventDefault(); onOpen(event.currentTarget); } }}>
    <div className="min-w-0"><div className="truncate text-sm font-semibold" title={item.agent.displayName}>{item.agent.displayName}</div>
      <div className="truncate text-xs text-muted-foreground">{item.agent.roleKind} · {item.agent.providerKind}</div></div>
    <div className="flex min-w-0 items-center gap-2 text-xs"><span className="truncate" title={item.source.displayName}>External observation</span><Badge variant="outline">{labels[evidence.state]}</Badge></div>
    <div className="org-operation-line" title={o?.reportedModel ?? o?.configuredModel ?? undefined}>{o?.reportedModel ? `Reported model: ${o.reportedModel}` : `Configured model: ${o?.configuredModel ?? 'Not reported'}`}</div>
    <div className="org-operation-line" title={o ? routeLabels[o.configuredBillingRoute.kind] : undefined}>{o ? routeLabels[o.configuredBillingRoute.kind] : 'Billing route: Not reported'}</div>
    <div className="org-operation-line">Remaining allowance: Unknown</div>
    <div className="org-operation-line" title={evidence.reason}>{evidence.reason}</div>
    <div className="org-operation-line text-muted-foreground" title="Collected observation time; not a current availability forecast">Recorded: {recordedAt(o?.collectedAt ?? null)}</div>
    <div className="org-operation-tasks text-xs" aria-label="Last recorded external assignments">
      {tasks.length ? <>{tasks.slice(0, 2).map(task => <div className="truncate" key={`${task.sourceKey}:${task.projectKey}:${task.ticketId}`}><ExternalTask task={task} /></div>)}
        {tasks.length > 2 && <button type="button" className="underline" onClick={event => { event.stopPropagation(); onOpen(event.currentTarget); }}>View all {tasks.length} tasks</button>}</>
        : <span className="text-muted-foreground">No assignment recorded · eligibility unknown</span>}
    </div>
  </Card>;
}

export function ExternalObserverDetails({ item, onClose, returnFocus }: { item: ExternalChartItem; onClose: () => void; returnFocus: () => void }) {
  const evidence = externalEvidence(item), o = item.agent.observation;
  return <Sheet open onOpenChange={open => { if (!open) onClose(); }}><SheetContent className="overflow-y-auto" onCloseAutoFocus={event => { event.preventDefault(); returnFocus(); }}>
    <SheetHeader><SheetTitle>{item.agent.displayName}</SheetTitle><SheetDescription>External observation · {item.source.displayName}. Recorded evidence; no execution authority.</SheetDescription></SheetHeader>
    <div className="mt-6 flex flex-col gap-5 text-sm">
      <section aria-label="External evidence provenance" className="flex flex-col gap-2">
        <h3 className="font-semibold">{labels[evidence.state]} · eligibility unknown</h3><p>{evidence.reason}</p>
        <p>Role: {item.agent.roleKind} · Provider: {item.agent.providerKind}</p>
        <p>Reported model: {o?.reportedModel ?? 'Not reported'}</p><p>Configured model: {o?.configuredModel ?? 'Not reported'}</p>
        <p>Runner initialization reports the model; this is not independent provider attestation.</p>
        <p>Configured billing route: {o ? routeLabels[o.configuredBillingRoute.kind] : 'Not reported'}</p>
        <p>Recorded billing: Unknown</p><p>Remaining allowance: Unknown · no authorized passive observation</p>
        <p>Allowance reset: Not reported</p>
        <p>Collected: {recordedAt(o?.collectedAt ?? null)}</p><p>Received: {recordedAt(o?.receivedAt ?? null)}</p>
        <p>Freshness: {evidence.fresh ? 'Fresh recorded evidence' : 'Stale or unknown'}</p>
        <p>Coverage: {o?.evidence.coverage ?? 'unknown'} · source {item.source.coverage.observedCount}/{item.source.coverage.enrolledCount} observed{item.source.coverage.complete ? '' : ' (incomplete)'}</p>
        {o && <><p>Last reported state: {o.reportedState} (not a current eligibility promise)</p>
          <p>Last successful task-specific tool: {recordedAt(o.evidence.lastSuccessfulTaskToolAt)}</p>
          <p>Terminal evidence: {o.evidence.terminal?.kind ?? 'Not attributable'}</p></>}
        {item.source.capacity.state === 'full' && <p>Observer storage capacity reached; further evidence has not been accepted.</p>}
      </section>
      <CapacityEvidencePanel sourceId={item.source.sourceId} collectorEpoch={item.source.collectorEpoch} />
      <section aria-label="External source task links"><h3 className="font-semibold">Last recorded external assignments</h3>
        {o?.assignments.length ? <ul className="mt-2 space-y-2">{o.assignments.map(task => <li key={`${task.sourceKey}:${task.projectKey}:${task.ticketId}`}><ExternalTask task={task} /> · {task.state}</li>)}</ul>
          : <p>No assignment recorded. This does not prove there is no private work.</p>}
      </section>
      <p className="text-xs text-muted-foreground">External observations are separate from native availability, review, run and cost metrics. Source completion does not prove acceptance or deployment.</p>
    </div>
  </SheetContent></Sheet>;
}
