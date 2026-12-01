/** Isolated, credential-free evidence fixtures. Never starts agent execution. */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAgentLifecycle, configureAgentLifecycle } from '../src/modules/agent-lifecycle/index.js';
import { createAgentLifecycleEffects } from '../src/services/agent-lifecycle.js';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { eq } from 'drizzle-orm';
import { activityLog, companies, createDb, heartbeatRuns, issues, taskReviewDecisions, type Db } from '@paperclipai/db';

/** Trusted synthetic data only: lifecycle owns all agent writes, while host/provider
 * preparation, durable agent files, wake notifications and execution scheduling
 * are deliberately absent. The synthetic driver records no provider verification. */
export function createOrgFixtureLifecycle(db: Db) {
  const effects = {
    ...createAgentLifecycleEffects(),
    setupRequiresPreparation: async () => false,
    environmentRequiresNewPlugin: async () => false,
    notifyWork: async () => {},
    beforeStatusChange: async () => {},
    beforeConnectionEligibilityRestore: async () => {},
    prepareHire: async (_db: Db, _companyId: string, data: Parameters<ReturnType<typeof createAgentLifecycle>['requestHire']>[1]) => data,
    initializeHire: async () => {},
    lockConfigurationInteractions: async (_db: Db, _id: string, _data: unknown, options: Parameters<ReturnType<typeof createAgentLifecycle>['updateConfiguration']>[2]) => options,
    prepareConfiguration: async (_db: Db, _current: unknown, data: Parameters<ReturnType<typeof createAgentLifecycle>['updateConfiguration']>[1]) => data,
    completeConfiguration: async () => {},
  };
  const worker = configureAgentLifecycle(db, effects, {
    requiredPluginIds: async () => [],
    runHost: async () => 'complete',
    runPlugin: async () => 'complete',
    // No onReady callback: no heartbeat/dispatch scheduler exists in this script.
  });
  return { commands: createAgentLifecycle(db, effects), settle: worker.process, close: worker.stop };
}

async function main() {
const url = process.env.DATABASE_URL;
if (!url || process.env.PAPERCLIP_ORG_FIXTURE !== 'true') throw new Error('Set DATABASE_URL and PAPERCLIP_ORG_FIXTURE=true for an isolated local fixture database');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Fixture writes require a loopback database');
const db = createDb(url), now = Date.now(), minute = 60_000, day = 86_400_000;
const name = 'Org Chart Lab (local fixtures)';
const [previous] = await db.select().from(companies).where(eq(companies.name, name));
if (previous) {
  console.log(JSON.stringify({ companyId: previous.id, prefix: previous.issuePrefix, reused: true }));
  await db.$client.end(); process.exit(0);
}
const companyId = randomUUID(), prefix = `ORG${companyId.slice(0, 3).toUpperCase()}`;
const ids = Object.fromEntries(['Maya', 'Alex', 'Devon', 'Sam', 'Casey', 'Rae', 'Jules', 'Quinn', 'Kai', 'Lee', 'Robin', 'Sky'].map(n => [n, randomUUID()]));
let issueNumber = 0;
const taskIds: Record<string, string> = {}, runIds: Record<string, string> = {};
await db.insert(companies).values({ id: companyId, name, issuePrefix: prefix, issueCounter: 1000, requireBoardApprovalForNewAgents: false });
const lifecycle = createOrgFixtureLifecycle(db);
  for (const [name, id] of Object.entries(ids)) {
    const lead = ['Alex', 'Devon', 'Sam'].includes(name);
    await lifecycle.commands.requestHire(companyId, { id, name, role: name === 'Maya' ? 'ceo' : lead ? 'manager' : 'engineer',
      title: name === 'Maya' ? 'Company coordinator' : name === 'Alex' ? 'Platform lead' : name === 'Devon' ? 'Operations lead' : name === 'Sam' ? 'Quality lead' : 'Product engineer',
      reportsTo: name === 'Maya' ? null : lead ? ids.Maya : ['Jules', 'Quinn', 'Kai'].includes(name) ? ids.Devon : ['Robin', 'Sky'].includes(name) ? ids.Sam : ids.Alex,
      adapterType: ['Casey', 'Sam'].includes(name) ? 'claude_local' : 'codex_local',
      runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: true, maxConcurrentRuns: name === 'Casey' ? 2 : 1 } },
      status: name === 'Devon' ? 'paused' : 'idle',
      metadata: { syntheticOrgFixture: true },
      pauseReason: name === 'Devon' ? 'Monthly budget limit' : null, pausedAt: name === 'Devon' ? new Date(now - 60 * minute) : null,
    });
    await lifecycle.settle(id);
  }
await db.transaction(async tx => {
  async function task(key: string, title: string, agent: string, status = 'todo', type = 'build') {
    const id = randomUUID(); taskIds[key] = id; issueNumber++;
    await tx.insert(issues).values({ id, companyId, title, identifier: `${prefix}-${issueNumber}`, issueNumber,
      assigneeAgentId: ids[agent], status, kvLabels: { type },
      unblockDescriptor: status === 'blocked' ? { owner: 'board', action: 'Security approval for the deployment' } : null });
    return id;
  }
  async function run(key: string, agent: string, taskId: string, start: number, finish: number | null, extra: Record<string, unknown> = {}) {
    const id = randomUUID(); runIds[key] = id;
    await tx.insert(heartbeatRuns).values({ id, companyId, agentId: ids[agent]!, issueId: taskId, scopeKind: 'issue',
      status: finish === null ? 'running' : 'succeeded', startedAt: new Date(start), finishedAt: finish === null ? null : new Date(finish),
      runtimeMode: 'legacy', driverKind: ['Casey', 'Sam'].includes(agent) ? 'claude' : 'codex', contextSnapshot: { issueId: taskId }, ...extra });
    return id;
  }
  for (const [agent, title, elapsed] of [
    ['Alex', 'Ship the release pipeline', 10], ['Casey', 'Improve document imports', 6], ['Rae', 'Prototype the validation API', 3],
    ['Jules', 'Deploy the security update', 12], ['Kai', 'Recover the stale runtime', 8], ['Lee', 'Finish the queue processor', 5],
  ] as const) {
    const taskId = await task(agent, title, agent, agent === 'Jules' ? 'blocked' : agent === 'Casey' ? 'in_review' : 'in_progress');
    await run(`${agent}-active`, agent, taskId, now - elapsed * minute, null,
      agent === 'Kai' ? { controllerLeaseExpiresAt: new Date(now - minute) } : {});
    const count = agent === 'Rae' ? 2 : 6;
    for (let n = 0; n < count; n++) {
      const historyTask = await task(`${agent}-history-${n}`, `${agent} build ${n + 1}`, agent, 'done');
      const finish = now - (n + 1) * day;
      await run(`${agent}-history-${n}`, agent, historyTask, finish - (20 + 10 * n) * minute, finish);
    }
  }
  const queued = await task('queued', 'Next committed queue candidate', 'Lee', 'todo');
  await tx.insert(heartbeatRuns).values({ id: randomUUID(), companyId, agentId: ids.Lee!, issueId: queued, scopeKind: 'issue', status: 'queued', contextSnapshot: { issueId: queued } });
  await task('assigned', 'Plan the next onboarding test', 'Quinn', 'todo', 'test');
  const accepted = await task('accepted', 'Publish the integration guide', 'Alex', 'done', 'docs');
  const acceptedRun = await run('accepted', 'Alex', accepted, now - 2 * day, now - 2 * day + 20 * minute);
  const revision = await task('revision', 'Harden the task export', 'Casey', 'done');
  const one = await run('revision-one', 'Alex', revision, now - 2 * day + 60 * minute, now - 2 * day + 80 * minute);
  const two = await run('revision-two', 'Casey', revision, now - 2 * day + 100 * minute, now - 2 * day + 130 * minute);
  await run('revision-overlap', 'Casey', revision, now - 2 * day + 110 * minute, now - 2 * day + 125 * minute);
  const retry = await run('technical-retry', 'Casey', revision, now - 2 * day + 155 * minute, now - 2 * day + 165 * minute, { status: 'failed', retryOfRunId: two });
  const three = await run('revision-three', 'Casey', revision, now - 2 * day + 160 * minute, now - 2 * day + 190 * minute);
  for (const [taskId, runId, agent, outcome, submittedAt, decidedAt] of [
    [accepted, acceptedRun, 'Alex', 'accepted', now - 2 * day + 20 * minute, now - 2 * day + 25 * minute],
    [revision, one, 'Alex', 'changes_requested', now - 2 * day + 80 * minute, now - 2 * day + 90 * minute],
    [revision, two, 'Casey', 'changes_requested', now - 2 * day + 130 * minute, now - 2 * day + 145 * minute],
    [revision, three, 'Casey', 'accepted', now - 2 * day + 190 * minute, now - 2 * day + 200 * minute],
  ] as const) await tx.insert(taskReviewDecisions).values({ companyId, issueId: taskId, runId, submitterAgentId: ids[agent]!,
    reviewerType: 'agent', reviewerId: ids.Sam!, outcome, submittedAt: new Date(submittedAt), decidedAt: new Date(decidedAt) });
  await tx.insert(activityLog).values({ companyId, actorType: 'agent', actorId: ids.Maya!, action: 'issue.updated', entityType: 'issue', entityId: revision,
    agentId: ids.Maya!, createdAt: new Date(now - 2 * day + 95 * minute), details: { changes: { assigneeAgentId: { from: ids.Alex, to: ids.Casey } } } });
  void retry;
});
await lifecycle.close();
const result = { companyId, prefix, agents: ids, tasks: taskIds, runs: runIds };
await mkdir('../tmp', { recursive: true });
await writeFile('../tmp/org-chart-fixture.json', JSON.stringify(result, null, 2));
console.log(JSON.stringify(result));
await db.$client.end();
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) await main();
