import { describe, expect, it } from 'vitest';
import type { Db } from '@paperclipai/db';
import type { AuthorizationActor } from '../authorization.js';
import { buildOrgAgentOperations, readRecordedBilling } from './operations.js';

describe('recorded agent operations boundaries', () => {
  it('does not read any billing for a non-board actor even when run and agent IDs are known', async () => {
    const db = { select: () => { throw new Error('Non-board billing read'); } } as unknown as Db;
    const result = await readRecordedBilling(db, { type: 'agent' } as AuthorizationActor, 'company', ['agent'], ['run'], { start: 0, end: Date.now() }, false);
    expect(result.byAgent.size).toBe(0);
  });

  it('withholds billing when the bounded source inventory is incomplete', async () => {
    const db = { select: () => { throw new Error('Incomplete evidence cannot describe all billing kinds'); } } as unknown as Db;
    const result = await readRecordedBilling(db, { type: 'board' } as AuthorizationActor, 'company', ['agent'], ['run'], { start: 0, end: Date.now() }, true);
    expect(result).toMatchObject({ incomplete: true });
    expect(result.byAgent.size).toBe(0);
  });

  it('retains visible run records while hiding placeholders and not duplicating their assigned task', () => {
    const task = { taskId: 'task', runId: 'active', identifier: 'T1', title: 'Visible', taskType: 'build', status: 'running', startedAt: 100, finishedAt: null, blocker: null, canReview: false };
    const operations = buildOrgAgentOperations({ status: 'working', fresh: true, billing: { kind: 'credits', basis: 'recorded_run', observedAt: 123 },
      active: [task, { ...task, taskId: null, runId: null, title: 'Restricted placeholder' }],
      queued: [{ ...task, runId: 'queued', status: 'queued' }], assigned: [{ ...task, runId: null, status: 'todo' }], schedulingReason: null });
    expect(operations.currentTasks.map(row => row.runId)).toEqual(['active', 'queued']);
    expect(operations.idleReason).toBeNull();
    expect(operations.billing.kind).toBe('credits');
    expect(operations.allowance).toMatchObject({ state: 'unknown', remainingPercent: null, remainingLabel: null, observedAt: null, resetsAt: null, shared: null });
    expect(JSON.stringify(operations)).not.toContain('Restricted placeholder');
  });

  it('keeps stale evidence unknown and does not claim that an invisible task means the agent has no work', () => {
    const result = buildOrgAgentOperations({ status: 'working', fresh: false, active: [], queued: [], assigned: [], schedulingReason: null });
    expect(result.idleReason).toContain('unknown');
    expect(result.currentTasks).toEqual([]);
    expect(result.allowance.state).toBe('unknown');
  });
});
