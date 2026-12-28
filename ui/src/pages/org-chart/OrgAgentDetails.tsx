import { useMemo, useState } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Agent, OrgAssignment } from '@paperclipai/shared';
import { Link } from '../../lib/router';
import { agentUrl, formatDateTime, formatDurationMs } from '../../lib/utils';
import { orgChartApi } from '../../api/org-chart';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '../../components/ui/sheet';
import { Button } from '../../components/ui/button';
import { Badge } from '../../components/ui/badge';
import { availabilityLabel, orgStatusLabels } from './live-format';
import { orgLiveKey } from './use-org-live';
import { QueryErrorState, QueryPlaceholder, useQueryView } from '../../components/QueryView';
import { describeError } from '../../api/errors';

const timestamp = (at: number) => formatDateTime(new Date(at), { includeSeconds: true, includeTimeZone: true });
export function TaskLink({ item }: { item: Pick<OrgAssignment, 'taskId' | 'identifier' | 'title'> }) {
  return item.taskId ? <Link className="underline underline-offset-2 hover:text-primary" to={`/issues/${item.identifier ?? item.taskId}`} onClick={e => e.stopPropagation()}>{item.title}</Link> : <span>{item.title}</span>;
}

export function OrgAgentDetails({ companyId, agent, days, onClose }: { companyId: string; agent: Agent; days: number; onClose: () => void }) {
  const [taskType, setTaskType] = useState('');
  const [historyLimit, setHistoryLimit] = useState(100);
  const client = useQueryClient();
  const query = useQuery({
    queryKey: [...orgLiveKey(companyId), 'agent', agent.id, days, taskType],
    queryFn: () => orgChartApi.agent(companyId, agent.id, days, taskType), staleTime: 5000, placeholderData: keepPreviousData,
    refetchInterval: current => current.state.data?.agent.activeCount ? 30_000 : false,
  });
  const view = useQueryView(query);
  const liveEvidenceReady = view.kind === 'ready';
  const review = useMutation({
    mutationFn: (input: { taskId: string; runId: string; outcome: 'accepted' | 'changes_requested' }) => orgChartApi.review(companyId, input.taskId, input.runId, input.outcome),
    onSuccess: () => { void client.invalidateQueries({ queryKey: orgLiveKey(companyId) }); },
  });
  const data = query.data;
  const taskById = useMemo(() => new Map(data?.assignments.flatMap(item => item.taskId ? [[item.taskId, item] as const] : []) ?? []), [data?.assignments]);
  const active = useMemo(() => {
    const assignments = data?.assignments.filter(item => item.status === 'running' || item.status === 'queued' || !item.runId) ?? [];
    const represented = new Set(assignments.map(item => item.taskId));
    return [...assignments, ...(data?.agent.operations?.currentTasks ?? []).filter(item => item.taskId && !represented.has(item.taskId) && (!taskType || item.taskType === taskType))];
  }, [data?.assignments, data?.agent.operations?.currentTasks, taskType]);
  const history = data?.assignments.filter(item => item.runId && item.status !== 'running' && item.status !== 'queued') ?? [];
  function runLink(runId: string, agentId = agent.id) {
    return <Link className="underline underline-offset-2" to={`/agents/${agentId}/runs/${runId}`}>Inspect run</Link>;
  }
  function assignment(item: OrgAssignment, index: number) {
    return <li key={item.runId ?? `${item.taskId}:${index}`} className="flex flex-col gap-2 py-3">
      <div className="text-sm font-medium"><TaskLink item={item} /></div>
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <Badge variant="outline">{item.status.replaceAll('_', ' ')}</Badge>
        {item.startedAt !== null && <span className="font-mono">{formatDurationMs((item.finishedAt ?? data?.period.end ?? Date.now()) - item.startedAt)} elapsed</span>}
        {item.runId && runLink(item.runId)}
      </div>
      {item.blocker && <p className="text-sm">Waiting on: {item.blocker}</p>}
      {item.canReview && item.taskId && item.runId && <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" disabled={review.isPending || query.isPlaceholderData} onClick={() => review.mutate({ taskId: item.taskId!, runId: item.runId!, outcome: 'accepted' })}>Record accepted</Button>
        <Button size="sm" variant="outline" disabled={review.isPending || query.isPlaceholderData} onClick={() => review.mutate({ taskId: item.taskId!, runId: item.runId!, outcome: 'changes_requested' })}>Record changes requested</Button>
      </div>}
    </li>;
  }
  return <Sheet open onOpenChange={open => { if (!open) onClose(); }}>
    <SheetContent className="w-full overflow-y-auto sm:max-w-xl" onCloseAutoFocus={event => {
      event.preventDefault(); document.querySelector<HTMLElement>(`[data-org-agent-id="${CSS.escape(agent.id)}"]`)?.focus();
    }}>
      <SheetHeader>
        <SheetTitle>{agent.name}</SheetTitle>
        <SheetDescription>{agent.title || agent.role} · Last {days} {days === 1 ? 'day' : 'days'}</SheetDescription>
        <Link className="text-sm underline underline-offset-2" to={agentUrl(agent)}>Open full agent overview</Link>
      </SheetHeader>
      <div className="flex flex-col gap-6 px-4 pb-6">
        {(view.kind === 'loading' || view.kind === 'reconnecting') && <QueryPlaceholder size="inline" label={view.kind === 'reconnecting' ? 'Reconnecting agent activity' : 'Loading agent activity'} />}
        {view.kind === 'error' && <QueryErrorState size="inline" error={view.error} action="refresh agent activity" onRetry={view.retry} />}
        {data && <>
          <section className="flex flex-col gap-2" aria-label="Current availability">
            <div className="flex flex-wrap gap-2"><Badge variant="outline">{liveEvidenceReady ? orgStatusLabels[data.agent.status] : 'Unknown'}</Badge><span className="text-sm font-medium">{availabilityLabel(data.agent.availability, Date.now(), !liveEvidenceReady)}</span></div>
            {!liveEvidenceReady && <p role="status" className="text-xs text-muted-foreground">Live evidence cannot currently be refreshed. Availability is unknown; the recorded details below are retained.</p>}
            <p className="text-sm text-muted-foreground">{!liveEvidenceReady && 'Last recorded: '}{data.agent.activeCount} active {data.agent.activeCount === 1 ? 'run' : 'runs'} · {data.agent.queuedCount} queued · {data.agent.capacity ?? 'Unknown'} runner {data.agent.capacity === 1 ? 'slot' : 'slots'}</p>
            {data.agent.availability.reason && <p className="text-sm">{data.agent.availability.reason}</p>}
            <p className="text-xs text-muted-foreground">{data.agent.availability.basis}</p>
            <p className="text-xs font-mono text-muted-foreground">Evaluated {timestamp(data.agent.availability.evaluatedAt)}{(data.agent.availability.kind === 'range' || data.agent.availability.reason === 'Insufficient history') && ` · ${data.agent.availability.sampleCount} surviving samples`}</p>
            {data.agent.availability.kind === 'range' && <p className="text-xs font-mono">{timestamp(data.agent.availability.earliestAt!)} – {timestamp(data.agent.availability.latestAt!)}</p>}
          </section>
          <section className="flex flex-col gap-3" aria-label="Historical metrics" aria-busy={query.isFetching}>
            {query.isPlaceholderData && <p role="status" className="text-xs text-muted-foreground">Loading the selected period or task type…</p>}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">Work and review quality</h3>
              <label className="flex items-center gap-2 text-xs">Task type
                <select className="rounded-md border border-input bg-background p-2 text-base sm:text-sm" value={taskType} onChange={event => setTaskType(event.target.value)}>
                  <option value="">All recorded types</option>{data.taskTypes.map(type => <option key={type} value={type}>{type}</option>)}
                </select>
              </label>
            </div>
            <p className="text-xs font-mono text-muted-foreground">{timestamp(data.period.start)} – {timestamp(data.period.end)}</p>
            <dl className="grid grid-cols-2 gap-4 text-sm">
              <div><dt className="text-muted-foreground">Observed active time</dt><dd className="font-mono">{formatDurationMs(data.metrics.observedActiveMs)}</dd></div>
              <div><dt className="text-muted-foreground">First-pass acceptance</dt><dd>{data.metrics.firstPass ? `${Math.round(data.metrics.firstPass.rate * 100)}% (${data.metrics.firstPass.accepted}/${data.metrics.firstPass.reviewed} first reviews)` : 'Unknown · no recorded first reviews'}</dd></div>
              <div><dt className="text-muted-foreground">Returns for changes</dt><dd>{data.metrics.reworkCount === null ? 'Unknown' : `${data.metrics.reworkCount} recorded returns`}</dd></div>
              <div><dt className="text-muted-foreground">Revision execution</dt><dd>{data.metrics.reworkMs === null ? 'Unknown' : formatDurationMs(data.metrics.reworkMs)}{data.metrics.reworkCoverage === 'incomplete' ? ' · incomplete coverage' : ''}</dd></div>
            </dl>
            <p className="text-xs text-muted-foreground">Technical retries: {data.metrics.technicalRetries}. Retries are separate from review-driven rework. Overlapping execution counts once.</p>
          </section>
          <section aria-label="Active and queued assignments" className="flex flex-col gap-2">
            <h3 className="text-sm font-semibold">Active and queued assignments</h3>
            {active.length ? <ul className="divide-y divide-border">{active.map(assignment)}</ul> : <p className="text-sm text-muted-foreground">No recorded active or queued assignments.</p>}
          </section>
          <details className="flex flex-col gap-2" open>
            <summary className="cursor-pointer text-sm font-semibold">Task contributions</summary>
            <p className="py-2 text-xs text-muted-foreground">Inspect the tasks, decisions and runs behind these totals. Cross-task overlaps are merged in the agent total.</p>
            <ul className="divide-y divide-border">{data.metrics.tasks.slice(0, historyLimit).map(task => <li key={task.taskId} className="flex flex-col gap-2 py-3 text-sm">
              <TaskLink item={taskById.get(task.taskId) ?? { taskId: task.taskId, identifier: null, title: 'Related task' }} />
              <p className="font-mono text-xs">Active {formatDurationMs(task.activeMs)} · Revision {data.metrics.reworkMs === null ? 'unknown' : formatDurationMs(task.reworkMs)}</p>
              <div className="flex flex-wrap gap-2 text-xs">{task.reviewIds.map(id => <a key={id} className="underline" href={`#org-review-${id}`}>Review decision</a>)}{task.runIds.map(id => <span key={id}>{runLink(id)}</span>)}</div>
            </li>)}</ul>
          </details>
          <section className="flex flex-col gap-2" aria-label="Review decisions">
            <h3 className="text-sm font-semibold">Review decisions</h3>
            {data.reviews.length ? <ul className="divide-y divide-border">{data.reviews.slice(0, historyLimit).map(item => <li key={item.id} id={`org-review-${item.id}`} className="flex flex-col gap-2 py-3 text-sm">
              <p className="font-medium">{item.outcome === 'accepted' ? 'Accepted' : 'Changes requested'} · {item.source === 'native' ? 'native completion review' : 'recorded review'}</p>
              <TaskLink item={taskById.get(item.taskId) ?? { taskId: item.taskId, identifier: null, title: 'Related task' }} />
              <p className="text-xs font-mono">Submitted {timestamp(item.submittedAt)} · Reviewed {timestamp(item.decidedAt)}</p>
              <p className="text-xs text-muted-foreground">Submitter {item.submitterName ?? item.submitterAgentId} · Reviewer {item.reviewerName ?? item.reviewerId}</p>
              {runLink(item.runId, item.submitterAgentId)}
            </li>)}</ul> : <p className="text-sm text-muted-foreground">No attributable review outcomes are recorded. Pending reviews and task status changes do not count.</p>}
          </section>
          <details>
            <summary className="cursor-pointer text-sm font-semibold">Completed runs and review recording ({history.length})</summary>
            <p className="py-2 text-xs text-muted-foreground">Record a decision against the submitted run. This saves evidence without changing the task or starting work.</p>
            {review.error && <p role="alert" className="text-sm text-destructive">Could not record review: {describeError(review.error).body}</p>}
            {review.isSuccess && <p role="status" className="text-sm">Review recorded.</p>}
            <ul className="divide-y divide-border">{history.slice(0, historyLimit).map(assignment)}</ul>
          </details>
          <section aria-label="Agent activity timeline" className="flex flex-col gap-2">
            <h3 className="text-sm font-semibold">Activity</h3>
            <ol className="divide-y divide-border">{data.timeline.slice(0, historyLimit).map(item => <li key={item.id} className="flex flex-col gap-2 py-3 text-sm">
              <time className="font-mono text-xs text-muted-foreground" dateTime={new Date(item.at).toISOString()}>{timestamp(item.at)}</time>
              <p>{item.label}</p>
              <div className="flex flex-wrap gap-3 text-xs">{item.taskId && <TaskLink item={taskById.get(item.taskId) ?? { taskId: item.taskId, identifier: null, title: 'Related task' }} />}{item.runId && (item.runAgentId ? runLink(item.runId, item.runAgentId) : <span className="text-muted-foreground">Run owner unknown</span>)}</div>
            </li>)}</ol>
            {!data.timeline.length && <p className="text-sm text-muted-foreground">No recorded activity in this period.</p>}
          </section>
          {Math.max(history.length, data.timeline.length, data.metrics.tasks.length, data.reviews.length) > historyLimit && <Button variant="outline" onClick={() => setHistoryLimit(limit => limit + 100)}>Show 100 more records</Button>}
          <section className="flex flex-col gap-2 text-xs text-muted-foreground" aria-label="Evidence coverage">
            <h3 className="font-semibold text-foreground">Evidence coverage</h3>
            {data.coverage.map(note => <p key={note}>{note}</p>)}
            <p>Task types and runner identity must be recorded for a forecast. Current task labels provide the type breakdown; changes to those labels can change the cohort.</p>
          </section>
        </>}
      </div>
    </SheetContent>
  </Sheet>;
}
